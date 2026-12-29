import { extname } from "node:path";
import semver from "semver";
import { derivePackageNameFromPackagePath, extractPackageNameFromPnpmPackageKey } from "./lockfile-names";
import type { LockIntegrity } from "./lock-integrity";
import { isRegistryPackageName } from "./package-name";
import { parsePolicyJson } from "./policy-json";
import { pnpmDependencyGroups, pnpmDocuments, type PnpmDocument } from "./pnpm-lock";

// Location identifies an installed npm path or a pnpm package, never a download URL.
// Source fields are internal inputs to routing comparisons and may contain secrets.
export type LockedPackage = {
  name: string;
  // npm's client scope lookup is case-sensitive. Miopa policy keys are canonical.
  clientName?: string;
  alias?: string;
  version?: string;
  location: string;
  pnpmBoot?: true;
  resolved?: string;
  registry?: string;
  routeSpec?: string;
  integrity?: LockIntegrity;
  hasInstallScript: boolean;
  direct: boolean;
  kind: "registry" | "external" | "local";
};

// Optional graph evidence for impact analysis. Keep untrusted requirements
// and locations internal. Ordinary lockfile inspections need no graph.
export type LockEdge = {
  parent?: LockedPackage; child: LockedPackage; alias: string; requirement?: string;
  parentContext?: string; childContext?: string;
};

type Entry = Record<string, unknown>;
type LockPurpose = "scan" | "inspection" | "generation" | "prune";
const aliasTarget = /^npm:((?:@[^/]+\/)?[^@]+)(?:@.*)?$/;
const httpSource = /^https?:/i;
const groups = ["dependencies", "devDependencies", "optionalDependencies"];
const nonRegistry = /^(?:file:|link:|workspace:|git[+:]|git@[^:]+:|ssh:|github:|gitlab:|bitbucket:|https?:)/i;
const workspace = /^(?:link|workspace):/i;

function object(value: unknown): Entry {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
  return value as Entry;
}

function string(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error();
  return value;
}

function name(value: unknown) {
  if (!isRegistryPackageName(value)) throw new Error();
  return value.toLowerCase();
}

function scriptFlag(entry: Entry): boolean {
  for (const value of [entry.hasInstallScript, entry.requiresBuild]) {
    if (value !== undefined && typeof value !== "boolean") throw new Error();
  }
  return entry.hasInstallScript === true || entry.requiresBuild === true;
}

function exact(version: string): boolean {
  return version.trim() === version && semver.valid(version) === version.split("+", 1)[0];
}

function sourceFields(source: Entry, resolved: unknown, registry?: unknown) {
  return {
    ...(resolved !== undefined && { resolved: string(resolved) }),
    ...(registry !== undefined && { registry: string(registry) }),
    ...(source.integrity !== undefined && { integrity: string(source.integrity) })
  };
}

// An npm dependency can be nested under its parent or hoisted into an ancestor.
function npmLocation(parent: string, dependency: string, packages: Entry): string | undefined {
  let prefix = parent;
  while (true) {
    const location = (prefix ? prefix + "/" : "") + "node_modules/" + dependency;
    if (Object.hasOwn(packages, location)) return location;
    if (!prefix) return;
    prefix = prefix.slice(0, Math.max(0, prefix.lastIndexOf("/")));
  }
}

function npmEntries(lock: Entry, purpose: LockPurpose, edges?: LockEdge[]): LockedPackage[] {
  const inspect = purpose !== "scan";
  const rows: LockedPackage[] = [];
  function visit(installed: string, location: string, entry: Entry, direct: boolean) {
    const local = entry.link === true || entry.inBundle === true || entry.bundled === true;
    const spec = entry.version === undefined && local ? "" : string(entry.version);
    const alias = /^npm:((?:@[^/]+\/)?[^@]+)@(.+)$/.exec(spec);
    const clientName = string(alias?.[1] ?? entry.name ?? installed);
    const actual = name(clientName);
    const installedName = name(installed);
    const version = alias?.[2] ?? spec;
    const directRef = nonRegistry.test(version);
    rows.push({
      name: actual, ...(clientName !== actual && { clientName }), direct, location,
      ...(actual !== installedName && { alias: installedName }),
      ...(version && !directRef && { version }), ...sourceFields(inspect ? entry : {}, directRef ? version : entry.resolved),
      kind: local || workspace.test(version) ? "local" : directRef ? "external" : "registry",
      hasInstallScript: inspect && scriptFlag(entry)
    });
  }

  if (lock.lockfileVersion !== undefined && lock.lockfileVersion !== 1) {
    if (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) throw new Error();
    const packages = object(lock.packages);
    const installed = new Map<string, LockedPackage>();
    const requestedNames = purpose === "prune" ? new Map<LockedPackage, string>() : undefined;
    const linkedProjects = new Set<string>();
    for (const [key, value] of Object.entries(packages)) {
      const entry = object(value);
      const derived = derivePackageNameFromPackagePath(key);
      if (!derived) continue;
      visit(derived, key, entry, !Object.hasOwn(packages, "") && key === "node_modules/" + derived);
      installed.set(key, rows[rows.length - 1]);
      if (purpose === "generation" && entry.link === true && typeof entry.resolved === "string") {
        linkedProjects.add(entry.resolved.replace(/^file:/i, "").replace(/^\.\//, ""));
      }
    }
    // Legacy dependencies can omit origins. Prefer installed records whenever present.
    // Pruning also needs to check root references when both indices are empty.
    if (installed.size || lock.dependencies === undefined || purpose === "prune") {
      for (const [key, value] of Object.entries(packages)) {
        const entry = object(value);
        const direct = !installed.has(key);
        for (const group of groups) {
          if (entry[group] === undefined || (!direct && group === "devDependencies")) continue;
          for (const [dep, requirement] of Object.entries(object(entry[group]))) {
            const alias = name(dep);
            // npm accepts an empty dependency range as a wildcard.
            const spec = requirement === "" ? "*" : string(requirement).trim();
            const location = npmLocation(key, dep, packages);
            const row = location && installed.get(location);
            if (!row) {
              // A linked project's own dependencies can be outside this lock.
              // Generate from installed records, keeping preflight checks strict.
              // Even an absent optional install can explicitly name a cached tarball.
              if (purpose === "prune" && httpSource.test(spec)) throw new Error();
              if (!inspect || group === "optionalDependencies" || (direct && key !== "" && linkedProjects.has(key))) continue;
              throw new Error();
            }
            row.direct ||= direct;
            edges?.push({ parent: installed.get(key), child: row, alias, requirement: spec });
            // An explicit tarball URL bypasses registry selection even if the host
            // and the locked version are indistinguishable from a registry entry.
            if (nonRegistry.test(spec) && !workspace.test(spec)) {
              row.kind = "external";
              row.resolved ??= spec;
            }
            const target = aliasTarget.exec(spec);
            // A hoisted install can have multiple incoming requests. Do not let
            // an alias silently rename a plain registry request (or vice versa).
            if (requestedNames && !nonRegistry.test(spec)) {
              const requested = target ? name(target[1]) : alias;
              const previous = requestedNames.get(row);
              if (previous && previous !== requested) throw new Error();
              requestedNames.set(row, requested);
            }
            if (target && name(target[1]) !== alias) {
              if (row.alias && row.name !== name(target[1])) throw new Error();
              row.name = name(target[1]);
              row.clientName = row.name === target[1] ? undefined : target[1];
              row.alias = alias;
            }
          }
        }
      }
      if (purpose === "prune" && lock.dependencies !== undefined) {
        // npm v2 nests workspace children under links in its legacy tree.
        // Compare archive identities, since the installed paths may differ.
        const legacy = npmEntries({ dependencies: lock.dependencies }, "inspection");
        if (!installed.size && legacy.length) throw new Error();
        const releases = new Set(rows.filter(row => row.kind === "registry").map(row => row.name + "@" + row.version));
        const downloads = new Set(rows.filter(row => row.kind !== "local").map(row => row.resolved));
        for (const row of legacy) {
          if (row.kind === "registry" && !releases.has(row.name + "@" + row.version)) throw new Error();
          // Explicit tarballs occupy the legacy version field. Compare
          // differing URLs by release, just as for direct requirements.
          if (row.kind === "external" && row.resolved && httpSource.test(row.resolved) && !downloads.has(row.resolved)) {
            const child = installed.get(row.location);
            if (!child || child.kind === "local") throw new Error();
            edges?.push({ child, alias: row.alias ?? row.name, requirement: row.resolved });
          }
        }
      }
      return rows;
    }
  }

  const installedEdges: LockEdge[] = [];
  const requirements = new Map<LockedPackage, Entry>();
  const pending: { dependencies: Entry; prefix: string; parent?: LockedPackage }[] =
    [{ dependencies: object(lock.dependencies), prefix: "" }];
  while (pending.length) {
    const { dependencies, prefix, parent } = pending.pop()!;
    for (const [dep, value] of Object.entries(dependencies)) {
      const entry = object(value);
      const location = prefix + "node_modules/" + dep;
      visit(dep, location, entry, !prefix);
      const child = rows[rows.length - 1];
      if (edges) {
        installedEdges.push({ parent, child, alias: child.alias ?? child.name });
        if (entry.requires !== undefined) requirements.set(child, object(entry.requires));
      }
      if (entry.dependencies !== undefined) pending.push({ dependencies: object(entry.dependencies), prefix: location + "/", parent: child });
    }
  }
  if (edges) {
    // In npm v1 the physical tree alone loses hoisted dependencies. Prefer
    // recorded requirements and fall back to placement for incomplete locks.
    const installed = Object.fromEntries(rows.map(row => [row.location, row]));
    const referenced = new Set<LockedPackage>();
    for (const [parent, requires] of requirements) {
      for (const [dep, value] of Object.entries(requires)) {
        const location = npmLocation(parent.location, dep, installed);
        if (!location) {
          if (purpose === "prune") throw new Error();
          continue;
        }
        const child = installed[location];
        referenced.add(child);
        edges.push({ parent, child, alias: name(dep), requirement: value === "" ? "*" : string(value).trim() });
      }
    }
    for (const edge of installedEdges) if (!referenced.has(edge.child)) edges.push(edge);
  }
  return rows;
}

// Peer suffixes identify installation contexts, not different package archives.
function baseKey(key: string) {
  return key.split("(", 1)[0].replace(/^\//, "").replace(/(^|[/@])(\d+\.\d+\.\d+[^_/@]*)_.+$/, "$1$2");
}

// Deduplicate archives, but keep different peer resolutions apart when
// following paths through pnpm snapshots (including older "_" suffixes).
function pnpmContext(row: LockedPackage, key: string) {
  return row.location + key.replace(/^\//, "").slice(baseKey(key).length);
}

const pnpmNamedKey = /^((?:@[^/@]+\/)?[^/@:]+)@(.+)$/;

function pnpmPackage(key: string, entry: Entry, fallback?: string, inspect = true, tar = false): LockedPackage {
  const source = entry.resolution === undefined ? {} : object(entry.resolution);
  if (source.revision !== undefined && (typeof source.revision !== "number" ||
      !Number.isSafeInteger(source.revision) || source.revision < 0)) throw new Error();
  const bare = baseKey(key);
  const explicit = pnpmNamedKey.exec(bare);
  const target = explicit && nonRegistry.test(explicit[2]) ? explicit[2] : nonRegistry.test(bare) ? bare : undefined;
  // Legacy pnpm can prefix a package key with the registry host.
  const prefix = /^([^/@:]+\.[^/@:]+(?::\d+)?)\/(.+)$/.exec(bare);
  // pnpm 12 stores named registries in the resolved key as well as in
  // importer specifiers. Keep the protocol even on transitive dependencies.
  const requested = explicit?.[2] ?? bare;
  const named = !target && /^[\w.+-]+:(.+)$/.exec(requested);
  const routeSpec = named && exact(named[1]) ? requested : undefined;
  const id = named && routeSpec ? (explicit ? explicit[1] + "@" : "") + named[1]
    : prefix && extractPackageNameFromPnpmPackageKey(prefix[2]) ? prefix[2] : bare;
  const registry = source.registry ?? (prefix && id !== bare ? "https://" + prefix[1] : undefined);
  const parsed = extractPackageNameFromPnpmPackageKey(id);
  const clientName = string(entry.name ?? parsed ?? (target ? explicit?.[1] : undefined) ?? fallback);
  const actual = name(clientName);
  const external = target || source.type === "directory" || source.type === "git" || source.repo || source.directory;
  if (parsed && !external && (actual !== name(parsed) ||
      (entry.version !== undefined && entry.version !== id.slice(parsed.length + 1)))) throw new Error();
  const rawVersion = entry.version ?? (parsed ? id.slice(parsed.length + 1) : external ? undefined : id);
  const version = rawVersion === undefined ? undefined : string(rawVersion);
  const fields = sourceFields(inspect ? source : {}, source.tarball ?? source.repo ?? source.directory ?? target, registry);
  return {
    name: actual, ...(clientName !== actual && { clientName }), ...(version && { version }),
    location: actual + "@" + (routeSpec ?? version ?? "external"), ...(routeSpec && { routeSpec }),
    kind: target && workspace.test(target) ? "local" : external ? "external" : "registry",
    ...fields,
    // pnpm revisions always pin the tar stream, including revision zero.
    ...(fields.integrity && (tar || source.revision !== undefined) && { integrity: { tar: fields.integrity } }),
    direct: false, hasInstallScript: inspect && scriptFlag(entry)
  };
}

function pnpmEntries({ lock, part }: PnpmDocument, purpose: LockPurpose, edges?: LockEdge[]): LockedPackage[] {
  const inspect = purpose !== "scan";
  if (lock.packages === undefined && lock.importers === undefined && !groups.some(key => key in lock)) throw new Error();
  const target = lock.settings === undefined ? undefined : object(lock.settings).integrityTarget;
  if (target !== undefined && target !== "resource" && target !== "tar") throw new Error();
  const packages = lock.packages === undefined ? [] : Object.entries(object(lock.packages));
  const rows = new Map<string, LockedPackage>();
  const indexed = new Map<string, LockedPackage[]>();
  type Binding = { alias: string; direct: boolean; routeSpec?: string; external?: string };
  const bindings = new Map<LockedPackage, Map<string, Binding>>();
  function record(key: string, entry: Entry, fallback?: string) {
    const row = pnpmPackage(key, entry, fallback, inspect, target === "tar");
    const lookup = row.location;
    if (part === "boot") {
      // Only graph identities cross document boundaries. Keep lookup keys in
      // their original pnpm form for aliases, named registries and snapshots.
      row.location = "boot:" + lookup;
      row.pnpmBoot = true;
    }
    // Deduplicate peer contexts only if their source and integrity agree.
    const identity = JSON.stringify([row.location, row.clientName, row.kind, row.registry, row.resolved, row.integrity]);
    const saved = rows.get(identity) ?? row;
    saved.hasInstallScript ||= row.hasInstallScript;
    rows.set(identity, saved);
    if (purpose === "prune" && saved.kind === "external") {
      // A transitive tarball may appear only in the key. Preserve that
      // request for comparison when the resolution names another URL.
      const bare = baseKey(key);
      const requested = pnpmNamedKey.exec(bare)?.[2] ?? bare;
      if (httpSource.test(requested) && requested !== saved.resolved) {
        edges?.push({ child: saved, alias: saved.name, requirement: requested });
      }
    }
    for (const alias of new Set(fallback ? [lookup] : [baseKey(key), lookup])) {
      const values = indexed.get(alias) ?? [];
      if (!values.includes(saved)) values.push(saved);
      indexed.set(alias, values);
    }
    return saved;
  }
  for (const [key, value] of packages) record(key, object(value));
  function references(raw: unknown, direct: boolean, parentKey?: string) {
    const importer = object(raw);
    const specifiers = importer.specifiers === undefined ? {} : object(importer.specifiers);
    for (const group of pnpmDependencyGroups(importer, direct && part === "boot")) {
      if (importer[group] === undefined) continue;
      for (const [dep, ref] of Object.entries(object(importer[group]))) {
        const alias = name(dep);
        const reference = typeof ref === "string" ? { version: ref } : object(ref);
        const key = string(reference.version).replace(/^npm:/, "");
        const requested = reference.specifier ?? (Object.hasOwn(specifiers, dep) ? specifiers[dep] : undefined);
        const spec = requested === undefined ? "" : string(requested).trim();
        const external = nonRegistry.test(spec) && !workspace.test(spec) ? spec : undefined;
        const routeSpec = !external && !/^(?:npm|workspace|link):/.test(spec) && /^[\w.+-]+:/.test(spec) ? spec : undefined;
        const bare = baseKey(key);
        let targets = indexed.get(bare) ?? indexed.get(dep + "@" + bare);
        if (!targets && extractPackageNameFromPnpmPackageKey(bare)) {
          targets = indexed.get(pnpmPackage(key, {}, dep).location);
        }
        if (!targets) {
          const row = record(key, {}, dep);
          // A matching key in the other inventory cannot resolve a missing package.
          if (part !== "single" && row.kind === "registry") throw new Error();
          // In a partial lock a missing resolution cannot establish origin.
          // The retrospective scanner filters private sources before requiring exact versions.
          if (packages.length && row.kind === "registry") delete row.version;
          targets = [row];
        }
        for (const row of targets) {
          // Two workspaces can request the same package from different named registries.
          if (row.routeSpec && routeSpec && !routeSpec.startsWith("catalog:") &&
              row.routeSpec.split(":", 1)[0] !== routeSpec.split(":", 1)[0]) throw new Error();
          const names = bindings.get(row) ?? new Map<string, Binding>();
          const binding = JSON.stringify([alias, routeSpec, external]);
          names.set(binding, { alias, direct: direct || !!names.get(binding)?.direct, routeSpec, external });
          bindings.set(row, names);
          if (edges && (!external || (purpose === "prune" && httpSource.test(external)))) {
            const parent = parentKey ? indexed.get(baseKey(parentKey))?.[0] : undefined;
            if (direct || parent) edges.push({
              parent, child: external ? { ...row, kind: "external", resolved: row.resolved ?? external } : row,
              alias, requirement: spec || undefined, childContext: pnpmContext(row, key),
              parentContext: parent && parentKey ? pnpmContext(parent, parentKey) : undefined
            });
          }
        }
      }
    }
  }
  if (part === "single") references(lock, true);
  if (lock.importers !== undefined) for (const raw of Object.values(object(lock.importers))) references(raw, true);
  if (lock.snapshots !== undefined) for (const [key, value] of Object.entries(object(lock.snapshots))) {
    const snapshot = object(value);
    const targets = indexed.get(baseKey(key));
    if (!targets) {
      if (pnpmPackage(key, snapshot, undefined, inspect).kind === "registry") throw new Error();
      record(key, snapshot);
    } else if (inspect && scriptFlag(snapshot)) {
      for (const row of targets) row.hasInstallScript = true;
    }
    references(snapshot, false, key);
  }
  if (inspect) for (const [key, value] of packages) references(value, false, key);
  return [...rows.values()].flatMap(row => {
    const names = bindings.get(row);
    if (!names) return [row];
    return [...names.values()].map(({ alias, direct, routeSpec, external }) => ({
      ...row, direct, ...(row.name !== alias && { alias }), ...(routeSpec && !row.routeSpec && { routeSpec }),
      ...(external && { kind: "external" as const, resolved: row.resolved ?? external })
    }));
  });
}

export const invalidLockfile = "Invalid, unreadable or unsupported lockfile. Expected an npm or pnpm lockfile.";

function validateRecords(records: LockedPackage[]) {
  for (const row of records) {
    if (row.version !== undefined ? !exact(row.version) : row.kind === "registry") throw new Error();
    if (row.registry !== undefined) {
      const base = new URL(row.registry);
      if (!/^https?:$/.test(base.protocol)) throw new Error();
    }
    if (row.resolved && row.kind === "registry") {
      const url = new URL(row.resolved, "https://relative.invalid/");
      if (!/^https?:$/.test(url.protocol)) row.kind = "external";
    }
  }
}

// Doctor also examines raw selectors and routes. Before trusting either
// inventory, validate its references against its own package index.
export function validatePnpmInventory(document: PnpmDocument) {
  try {
    validateRecords(pnpmEntries(document, "inspection"));
  } catch {
    throw new Error(invalidLockfile);
  }
}

// Use the same identities for scans, preflight checks and allowlist generation.
export function lockRecords(file: string, content: string, purpose: LockPurpose, edges?: LockEdge[]): LockedPackage[] {
  const extension = extname(file).toLowerCase();
  if (extension === ".json") return npmEntries(object(parsePolicyJson(content)), purpose, edges);
  if (extension !== ".yaml" && extension !== ".yml") throw new Error();
  return pnpmDocuments(content, file).flatMap(document => pnpmEntries(document, purpose, edges));
}

export function parseInspectionLock(
  file: string, content: string, purpose: "inspection" | "generation" | "prune" = "inspection", edges?: LockEdge[]
): LockedPackage[] {
  try {
    // Publish graph evidence only after every document and record is valid.
    const graph: LockEdge[] | undefined = edges || purpose === "prune" ? [] : undefined;
    const records = lockRecords(file, content, purpose, graph);
    // One conflicting alias or a shared npm install reached through both
    // registry and URL requirements could hide a reference during pruning.
    if (purpose === "prune") for (const { requirement, child } of graph!) {
      if (!requirement) continue;
      const target = aliasTarget.exec(requirement);
      if (target && name(target[1]) !== child.name) throw new Error();
      if (child.kind === "external" && (target || semver.validRange(requirement))) throw new Error();
    }
    validateRecords(records);
    if (edges && graph) for (const edge of graph) edges.push(edge);
    return records;
  } catch {
    // Parser and URL errors can contain credentials, paths and fragments of the lockfile.
    throw new Error(invalidLockfile);
  }
}
