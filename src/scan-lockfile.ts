import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import semver from "semver";
import { parseDocument } from "yaml";

import { localTarballMarker } from "./local-packages";
import { derivePackageNameFromPackagePath, extractPackageNameFromPnpmPackageKey } from "./lockfile";
import { resolveRegistryForPackage } from "./npmrc";
import { isRegistryPackageName } from "./package-name";
import { hasInvalidArchiveMarker, matchPackageSource, type loadRegistryRouting } from "./package-sources";
import { publicNpm } from "./security-policy";

type Routing = Awaited<ReturnType<typeof loadRegistryRouting>>;
type Entry = Record<string, unknown>;
type Collect = (name: unknown, version: unknown, resolved?: unknown, registry?: unknown) => void;
const nonRegistry = /^(?:file:|link:|workspace:|git[+:]|git@[^:]+:|ssh:|github:|gitlab:|bitbucket:)/i;

function object(value: unknown): Entry {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
  return value as Entry;
}

function string(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error();
  return value;
}

function publicSource(name: string, location: unknown, registry: unknown, routing: Routing): boolean {
  const resolved = location === undefined ? undefined : string(location);
  if (resolved && nonRegistry.test(resolved)) return false;
  const archive = resolved ? new URL(resolved, "https://relative.invalid/") : undefined;
  if (archive && (archive.pathname.includes(localTarballMarker) ||
      hasInvalidArchiveMarker(archive.pathname, archive.pathname.slice(archive.pathname.indexOf("/-/"))))) return false;
  const url = registry !== undefined ? new URL(string(registry))
    : resolved && /^(?:[a-z][\w+.-]*:|\/\/)/i.test(resolved) ? archive : undefined;
  if (url) {
    if (!/^https?:$/.test(url.protocol)) return false;
    if (publicNpm(url)) return true;
    if (!routing.selfRegistryUrls.some(base => new URL(base).origin === url.origin)) return false;
  }
  const source = matchPackageSource(routing.packageSources, name);
  return source !== "local" && publicNpm(source ?? resolveRegistryForPackage(routing.npmConfig, name));
}

function npmEntries(lock: Entry, add: Collect) {
  function visit(name: string, entry: Entry) {
    if (entry.link === true || entry.inBundle === true || entry.bundled === true) return;
    const version = string(entry.version);
    if (nonRegistry.test(version)) return;
    // Legacy direct URLs do not establish the real package version. Let the
    // origin check exclude private archives and reject unknown public versions.
    if (/^https?:/i.test(version)) return add(entry.name ?? name, undefined, version);
    const alias = /^npm:((?:@[^/]+\/)?[^@]+)@(.+)$/.exec(version);
    add(alias?.[1] ?? entry.name ?? name, alias?.[2] ?? version, entry.resolved);
  }
  if (lock.lockfileVersion !== undefined && lock.lockfileVersion !== 1) {
    if (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) throw new Error();
    // Legacy dependencies can omit origins. Use them only if there are no installed package records.
    let installed = false;
    for (const [key, value] of Object.entries(object(lock.packages))) {
      const name = derivePackageNameFromPackagePath(key);
      const entry = object(value);
      if (name) {
        installed = true;
        visit(name, entry);
      }
    }
    if (installed || lock.dependencies === undefined) return;
  }
  const pending = [object(lock.dependencies)];
  while (pending.length) {
    for (const [name, value] of Object.entries(pending.pop()!)) {
      const entry = object(value);
      visit(name, entry);
      if (entry.dependencies !== undefined) pending.push(object(entry.dependencies));
    }
  }
}

function pnpmEntries(lock: Entry, add: Collect) {
  if (!["string", "number"].includes(typeof lock.lockfileVersion) || !/^(?:5|6|9)(?:\.\d+)?$/.test(String(lock.lockfileVersion))) throw new Error();
  // Ignore peer suffixes (v5 _peer, v6/v9 (peer)) when matching records and identifying sources.
  const baseKey = (key: string) => key.split("(", 1)[0].replace(/^\//, "").replace(/([/@]\d+\.\d+\.\d+[^_/@]*)_.+$/, "$1");
  const nonRegistryKey = (key: string) => nonRegistry.test(key) || /@(?:file|workspace|link|git[+:\w-]*):/i.test(key);
  function visit(key: string, entry: Entry, fallback?: string) {
    const source = entry.resolution === undefined ? {} : object(entry.resolution);
    if (source.type === "directory" || source.type === "git" || source.repo || source.directory) return;
    const bare = baseKey(key);
    // A matching resolved record already supplied the authoritative registry,
    // which may be different from the importer's current configuration.
    if (fallback && (indexed.has(bare) || indexed.has(`${fallback}@${bare}`))) return;
    if (fallback && /^https?:/i.test(bare)) return add(fallback, undefined, bare);
    const direct = /^((?:@[^/@]+\/)?[^/@:]+)@(https?:\/\/.+)$/i.exec(bare);
    if (direct) {
      add(entry.name ?? direct[1], entry.version, source.tarball ?? direct[2], source.registry);
      return;
    }
    if (nonRegistryKey(bare)) return;
    // Legacy pnpm can prefix a package key with the registry host.
    const prefix = /^([^/@:]+\.[^/@:]+(?::\d+)?)\/(.+)$/.exec(bare);
    const id = prefix && extractPackageNameFromPnpmPackageKey(prefix[2]) ? prefix[2] : bare;
    const registry = source.registry ?? (prefix && id !== bare ? "https://" + prefix[1] : undefined);
    const parsedName = extractPackageNameFromPnpmPackageKey(id);
    const name = entry.name ?? parsedName ?? fallback;
    const version = entry.version ?? (parsedName ? id.slice(parsedName.length + 1) : id);
    if (!fallback) {
      // v5 slash keys and legacy registry-prefixed keys can be referenced
      // from an importer by name and version alone.
      indexed.add(`${name}@${version}`);
    } else if (packages.length) {
      if (indexed.has(`${name}@${version}`)) return;
      // An importer-only file is supported, but a partial package index
      // cannot establish the origin of a missing public resolution.
      return add(name, undefined, source.tarball, registry);
    }
    add(name, version, source.tarball, registry);
  }
  // Importers can use an alias and omit registry information. Prefer the resolved package entries.
  const importers = lock.importers === undefined ? {} : object(lock.importers);
  const snapshots = lock.snapshots === undefined ? {} : object(lock.snapshots);
  const packages = lock.packages === undefined ? [] : Object.entries(object(lock.packages));
  // An absent registry record makes the scan incomplete even if other records exist.
  const indexed = new Set(packages.map(([key]) => baseKey(key)));
  for (const key of Object.keys(snapshots)) {
    const bare = baseKey(key);
    if (!nonRegistryKey(bare) && !indexed.has(bare)) throw new Error();
  }
  for (const [key, value] of packages) visit(key, object(value));
  const groups = ["dependencies", "devDependencies", "optionalDependencies"];
  if (lock.packages === undefined && lock.importers === undefined && !groups.some(key => key in lock)) throw new Error();
  for (const raw of [lock, ...Object.values(importers), ...Object.values(snapshots)]) {
    const importer = object(raw);
    for (const group of groups) {
      if (importer[group] === undefined) continue;
      for (const [name, ref] of Object.entries(object(importer[group]))) {
        const version = typeof ref === "string" ? ref : string(object(ref).version);
        const refKey = version.replace(/^npm:/, "");
        visit(Number(lock.lockfileVersion) < 6 ? refKey.replace(/^(\d+\.\d+\.\d+[^_/@]*)_.+$/, "$1") : refKey, {}, name);
      }
    }
  }
}

export async function scanLockfile(file: string, routing: Routing, add: (name: string, version: string) => void): Promise<void> {
  const seen = new Map<string, Set<string>>();
  function collect(rawName: unknown, version: unknown, resolved?: unknown, registry?: unknown) {
    if (!isRegistryPackageName(rawName)) throw new Error();
    const name = rawName.toLowerCase();
    if (!publicSource(name, resolved, registry, routing)) return;
    const exact = string(version);
    if (exact.trim() !== exact || semver.valid(exact) !== exact.split("+", 1)[0]) throw new Error();
    const versions = seen.get(name) ?? new Set<string>();
    versions.add(exact);
    seen.set(name, versions);
  }
  try {
    const content = await readFile(file, "utf8");
    const extension = extname(file).toLowerCase();
    if (extension === ".json") npmEntries(object(JSON.parse(content)), collect);
    else if (extension === ".yaml" || extension === ".yml") {
      const doc = parseDocument(content);
      if (doc.errors.length || doc.warnings.length) throw new Error();
      pnpmEntries(object(doc.toJS()), collect);
    } else throw new Error();
  } catch {
    // Parser and URL errors can contain credentials, paths and fragments of the lockfile.
    throw new Error("Invalid, unreadable or unsupported lockfile. Expected an npm or pnpm lockfile.");
  }
  for (const [name, versions] of seen) for (const version of versions) add(name, version);
}
