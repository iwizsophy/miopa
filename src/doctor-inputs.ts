import path from "node:path";
import npa from "npm-package-arg";
import { parse as parseYaml } from "yaml";
import { object, parseObject, readOptional, requireObject, type ClientRegistries, type Manager, type Settings } from "./doctor-client";
import { derivePackageNameFromPackagePath, extractPackageNameFromPnpmPackageKey } from "./lockfile";
import { isRegistryPackageName } from "./package-name";

export type DependencyInput = {
  name: string;
  alias?: string;
  from: string;
  spec?: string;
  resolved?: string;
  registry?: string;
  local?: boolean;
  review?: string;
  conditional?: boolean;
};

export function parseDependencySpec(input: DependencyInput, manager: Manager, settings: Settings, registries: ClientRegistries) {
  let spec = input.spec ?? "";
  if (manager === "pnpm" && spec.startsWith("catalog:")) {
    const name = spec.slice("catalog:".length);
    const catalog = name && name !== "default" ? object(settings.catalogs)[name] : settings.catalog ?? object(settings.catalogs).default;
    const configured = object(catalog)[input.name];
    if (typeof configured === "string") spec = configured;
  }
  const protocol = /^([\w.+-]+):/.exec(spec)?.[1];
  const prefix = manager === "pnpm" && protocol ? registries.prefixes.get(protocol) : undefined;
  if (prefix) {
    const value = spec.slice(spec.indexOf(":") + 1);
    spec = value.startsWith("@") || value.indexOf("@", 1) >= 0 ? "npm:" + value : value;
  }
  let parsed: ReturnType<typeof npa.resolve> | undefined;
  try { parsed = npa.resolve(input.name, spec); } catch { /* The caller reports unrecognized sources for review. */ }
  return { spec, parsed, prefix };
}

export function manifestInputs(manifest: Settings, from: string): DependencyInput[] {
  const entries: DependencyInput[] = [];
  const optional = manifest.optionalDependencies === undefined ? {} : requireObject(manifest.optionalDependencies, from);
  for (const group of ["dependencies", "optionalDependencies", "devDependencies", "peerDependencies"]) {
    if (manifest[group] === undefined) continue;
    for (const [name, spec] of Object.entries(requireObject(manifest[group], from))) {
      if (group === "dependencies" && Object.hasOwn(optional, name)) continue;
      if (typeof spec !== "string") throw new Error(`Invalid ${group} dependency in ${from}.`);
      entries.push({ name, spec, from });
    }
  }
  return entries;
}

function pnpmOverrideTarget(key: string, from: string): string {
  // pnpm permits one parent selector. A '>' following '@', a space or '|' is a version comparator.
  const parts = key.trim().split(/(?<=[^ @|])>/).map(part => part.trim());
  if (parts.length > 2 || parts.includes("") || (parts.length === 2 && parts[0].includes(":"))) {
    throw new Error(`Invalid pnpm override selector in ${from}.`);
  }
  return parts.at(-1)!.replace(/:(?:prod|optional|peer)$/, "");
}

export function overrideInputs(manager: Manager, root: Settings, settings: Settings, from: string): DependencyInput[] {
  const rules = manager === "npm" ? root.overrides : settings.overrides;
  if (rules === undefined) return [];
  const entries: DependencyInput[] = [];
  const declared = new Map(manifestInputs(root, from).map(item => [item.name, item.spec!]));
  function visit(value: unknown, parent?: string) {
    for (const [key, rule] of Object.entries(requireObject(value, from))) {
      const target = manager === "pnpm" ? pnpmOverrideTarget(key, from) : key;
      if (manager === "pnpm" && rule === "-") continue;
      let name = parent;
      if (target !== ".") {
        try { name = npa(target).name ?? undefined; } catch { name = undefined; }
      }
      if (!name || !isRegistryPackageName(name)) {
        entries.push({ name: "*", from, review: "override selector needs a source check" });
      } else if (typeof rule === "string") {
        const spec = rule.startsWith("$") ? declared.get(rule.slice(1)) : rule;
        if (spec === undefined) throw new Error(`Unresolved override reference in ${from}.`);
        const conditional = parent !== undefined || key !== name;
        entries.push({ name, spec, from, ...(conditional ? { conditional: true } : {}) });
      } else if (manager === "npm") visit(rule, name);
      else throw new Error(`Invalid override in ${from}.`);
    }
  }
  visit(rules);
  return entries;
}

function validateMappings(lock: Settings, keys: string[], file: string) {
  for (const key of keys) {
    if (key in lock) requireObject(lock[key], `${key} in ${file}`);
  }
}

function npmLockInputs(lock: Settings, from: string): DependencyInput[] {
  const result: DependencyInput[] = [];
  function add(name: string, entry: Settings) {
    if (entry.name !== undefined && !isRegistryPackageName(entry.name)) throw new Error(`Invalid package name in ${from}.`);
    for (const field of ["resolved", "version"]) if (entry[field] !== undefined && typeof entry[field] !== "string") {
      throw new Error(`Invalid ${field} in ${from}.`);
    }
    const target = typeof entry.name === "string" ? entry.name : name;
    result.push({ name: target, alias: name, from,
      spec: typeof entry.version === "string" ? entry.version : undefined,
      resolved: typeof entry.resolved === "string" ? entry.resolved : undefined,
      local: entry.link === true || entry.inBundle === true || entry.bundled === true });
  }
  if (lock.packages !== undefined) {
    for (const [location, value] of Object.entries(requireObject(lock.packages, from))) {
      const name = derivePackageNameFromPackagePath(location);
      const entry = requireObject(value, from);
      if (name) add(name, entry);
      result.push(...manifestInputs(entry, from));
    }
  } else {
    function visit(dependencies: unknown) {
      if (dependencies === undefined) return;
      for (const [name, value] of Object.entries(requireObject(dependencies, from))) {
        const entry = requireObject(value, from);
        add(name, entry);
        if (entry.requires !== undefined) result.push(...manifestInputs({ dependencies: entry.requires }, from));
        visit(entry.dependencies);
      }
    }
    visit(lock.dependencies);
  }
  return result;
}

function pnpmLockInputs(lock: Settings, from: string): DependencyInput[] {
  const result: DependencyInput[] = [];
  function dependencies(record: Settings) {
    for (const group of ["dependencies", "devDependencies", "optionalDependencies"]) {
      if (record[group] === undefined) continue;
      for (const [name, ref] of Object.entries(requireObject(record[group], from))) {
        const fields = typeof ref === "string" ? { version: ref } : requireObject(ref, from);
        if (fields.specifier !== undefined && typeof fields.specifier !== "string") throw new Error(`Invalid specifier in ${from}.`);
        if (typeof fields.version !== "string") throw new Error(`Invalid locked dependency in ${from}.`);
        if (typeof fields.specifier === "string") result.push({ name, spec: fields.specifier, from });
        const refSpec = fields.version;
        if (/^[a-z][\w.+-]*:/i.test(refSpec)) result.push({ name, spec: refSpec, from });
        else {
          const qualified = /^\/?((?:@[^/@]+\/)?[^/@:]+)@(.+)$/.exec(refSpec.split("(")[0]);
          if (qualified && isRegistryPackageName(qualified[1])) {
            result.push({ name: qualified[1], alias: name, spec: qualified[2], from });
          } else if (fields.specifier === undefined) {
            result.push({ name: extractPackageNameFromPnpmPackageKey(refSpec) ?? name, alias: name, from });
          }
        }
      }
    }
  }
  const importers = lock.importers === undefined ? [lock] : Object.values(requireObject(lock.importers, from));
  for (const importer of importers) dependencies(requireObject(importer, from));
  for (const snapshot of Object.values(requireObject(lock.snapshots ?? {}, from))) dependencies(requireObject(snapshot, from));
  for (const [key, value] of Object.entries(requireObject(lock.packages ?? {}, from))) {
    const entry = requireObject(value, from);
    const resolution = requireObject(entry.resolution, from);
    const parsed = /^\/?((?:@[^/@]+\/)?[^/@:]+)@(.+)$/.exec(key.split("(")[0]);
    const name = typeof entry.name === "string" ? entry.name : parsed?.[1] ?? extractPackageNameFromPnpmPackageKey(key);
    if (!isRegistryPackageName(name)) throw new Error(`Cannot identify a locked package in ${from}.`);
    const resolved = resolution.tarball ?? resolution.repo ?? resolution.directory;
    if ((resolved !== undefined && typeof resolved !== "string") || (resolution.registry !== undefined && typeof resolution.registry !== "string")) {
      throw new Error(`Invalid archive location in ${from}.`);
    }
    result.push({ name, from, resolved,
      registry: typeof resolution.registry === "string" ? resolution.registry : undefined,
      local: resolution.type === "directory",
      spec: resolution.type === "git" || resolution.repo ? "git:" : parsed?.[2] });
    dependencies(entry);
  }
  return result;
}

export async function readDoctorLock(root: string, manager: Manager) {
  const files = manager === "npm" ? ["npm-shrinkwrap.json", "package-lock.json"] : ["pnpm-lock.yaml"];
  for (const name of files) {
    const file = path.join(root, name);
    const text = await readOptional(file);
    if (text === undefined) continue;
    if (manager === "npm") {
      const lock = parseObject(text, file);
      if (lock.lockfileVersion === undefined && lock.dependencies === undefined) throw new Error(`Missing npm lockfile version in ${file}.`);
      if (![1, 2, 3].includes(Number(lock.lockfileVersion ?? 1))) throw new Error(`Unsupported npm lockfile version in ${file}.`);
      if (Number(lock.lockfileVersion) >= 2 && lock.packages === undefined) throw new Error(`Missing packages in ${file}.`);
      validateMappings(lock, ["packages", "dependencies"], file);
      return { file, content: text, inputs: npmLockInputs(lock, name) };
    }
    let lock;
    try { lock = parseYaml(text); }
    catch { throw new Error(`Invalid YAML in ${file}.`); }
    if (!lock || typeof lock !== "object" || Array.isArray(lock) || lock.lockfileVersion === undefined) {
      throw new Error(`Invalid pnpm lockfile in ${file}.`);
    }
    if (!/^(?:5|6|9)(?:\.\d+)?$/.test(String(lock.lockfileVersion))) throw new Error(`Unsupported pnpm lockfile version in ${file}.`);
    validateMappings(lock, ["packages", "importers", "snapshots", "dependencies", "devDependencies", "optionalDependencies"], file);
    return { file, content: text, inputs: pnpmLockInputs(lock, name) };
  }
  return { file: undefined, inputs: [] as DependencyInput[] };
}
