import path from "node:path";
import { PinConflictError } from "./allowlist";
import { ReviewError, type ReviewContext } from "./allowlist-plan";
import { parseInspectionLock, type LockedPackage } from "./inspection-lock";
import { localTarballMarker } from "./local-packages";
import { pinCandidates } from "./lockfile";
import { normalizeRegistryUrl, resolveRegistryForPackage } from "./npmrc";
import { extractTarballPackageName } from "./package-name";
import {
  hasInvalidArchiveMarker, isWithinRegistry, matchPackageSource, registryTarballMarker, registryTarballPath, standardTarballPath
} from "./package-sources";
import { maxPolicyBytes } from "./policy-source";
import { parseProjects } from "./policy-projects";
import { localArchiveHash } from "./release-archive";

export type ProjectUse = {
  projects: { name: string; versions: number }[];
  usedBy: Map<string, Set<string>>;
};

type Evidence = { registry?: string; archive?: string; prefix?: string };

// Translate a Miopa URL to a comparable archive identity. Standard URLs
// for local releases do not identify the archive bytes until downloaded.
function gateArchive(url: URL, name: string, version: string, assigned: string, mappedRegistry: boolean) {
  const suffix = url.pathname.slice(url.pathname.indexOf("/-/"));
  if (extractTarballPackageName(url.pathname) !== name || hasInvalidArchiveMarker(url.pathname, suffix)) throw new Error();
  if (suffix.startsWith(localTarballMarker)) {
    const target = suffix.slice(localTarballMarker.length);
    const slash = target.indexOf("/");
    const hash = localArchiveHash(localTarballMarker + target.slice(slash + 1));
    if (assigned !== "local" || !hash || (slash >= 0 && target.slice(0, slash) !== version)) throw new Error();
    return hash;
  }
  const mapped = suffix.startsWith(registryTarballMarker);
  if (mapped && (!mappedRegistry || "/" + name + suffix !== registryTarballPath(name, version))) throw new Error();
  const standard = standardTarballPath(name, version);
  const pathname = decodeURIComponent(url.pathname);
  if (assigned === "local") {
    if (pathname !== standard) throw new Error();
    return;
  }
  return new URL((mapped ? standard : pathname).slice(1), assigned).href + url.search;
}

// A lockfile is not a client configuration. Compare explicit evidence only.
// Miopa URLs identify the configured source, not a second upstream registry.
function origin(row: LockedPackage, routing: ReviewContext["routing"]): Evidence {
  const { name, version, registry, resolved, routeSpec, alias } = row;
  if (!version) throw new Error();
  const source = matchPackageSource(routing.packageSources, name);
  const aliasSource = alias && matchPackageSource(routing.packageSources, alias);
  if (aliasSource && String(aliasSource) !== String(source)) throw new Error();
  const assigned = source === "local" ? "local" : (source ?? resolveRegistryForPackage(routing.npmConfig, name)).href;
  const result: Evidence = {};
  if (routeSpec && !routeSpec.startsWith("catalog:")) result.prefix = routeSpec.split(":", 1)[0];
  const base = registry && normalizeRegistryUrl(registry);
  if (base) result.registry = routing.selfRegistryUrls.includes(base) ? assigned : base;
  if (resolved) {
    const url = new URL(resolved, base ?? routing.selfRegistryUrls[0]);
    if (!isWithinRegistry(new URL("/", url), url)) throw new Error();
    const gate = routing.selfRegistryUrls.some(base => isWithinRegistry(new URL(base), url));
    if (gate) {
      if (result.registry && result.registry !== assigned) throw new Error();
      result.registry = assigned;
      result.archive = gateArchive(url, name, version, assigned, source instanceof URL);
    } else {
      if (source === "local") throw new Error();
      const standard = standardTarballPath(name, version);
      const pathname = decodeURIComponent(url.pathname);
      if (pathname.endsWith(standard)) {
        const inferred = new URL(pathname.slice(0, -standard.length) + "/", url.origin).href;
        if (result.registry && result.registry !== inferred) throw new Error();
        result.registry = inferred;
      }
      url.pathname = pathname;
      result.archive = url.origin + url.pathname + url.search;
    }
  }
  if (source) {
    if (result.registry && assigned !== result.registry) throw new Error();
    result.registry = assigned;
  }
  return result;
}

export async function collectProjects(file: string, read: (file: string, limit?: number) => Promise<string>,
  routing: ReviewContext["routing"], pins: ReturnType<typeof pinCandidates>): Promise<ProjectUse> {
  let list: ReturnType<typeof parseProjects>;
  try { list = parseProjects(await read(file, maxPolicyBytes)); }
  catch { throw new ReviewError("PROJECT_LIST_INVALID", "Check project names and relative lockfile paths in --projects."); }
  const usedBy = new Map<string, Set<string>>();
  const evidence = new Map<string, Evidence>();
  const projects = [];
  for (const { name, lockfile } of list) {
    const target = path.resolve(path.dirname(file), lockfile);
    try {
      const rows = parseInspectionLock(target, (await read(target)).replace(/^\uFEFF/, ""), "generation");
      const keys = new Set<string>();
      for (const row of rows) {
        if (row.kind !== "registry" || !row.version) continue;
        const key = row.name + "@" + row.version;
        const prior = evidence.get(key) ?? {};
        try {
          const next = origin(row, routing);
          for (const field of ["registry", "archive", "prefix"] as const) {
            if (next[field] && prior[field] && next[field] !== prior[field]) throw new Error();
            prior[field] ??= next[field];
          }
          // A custom archive and its registry may appear in different locks.
          if (prior.registry && prior.registry !== "local" && prior.archive &&
              !isWithinRegistry(new URL(prior.registry), new URL(prior.archive))) throw new Error();
        } catch {
          throw new ReviewError("SOURCE_CONFLICT", "Review the locked sources for " + key + " in " + name + ".", 1);
        }
        evidence.set(key, prior);
        keys.add(key);
        const uses = usedBy.get(key) ?? new Set<string>();
        uses.add(name);
        usedBy.set(key, uses);
      }
      pins.add(rows);
      projects.push({ name, versions: keys.size });
    } catch (error) {
      if (error instanceof PinConflictError || error instanceof ReviewError && error.exitCode === 1) throw error;
      throw new ReviewError("LOCKFILE_INVALID", "Check the lockfile and archive digests for " + name + ".");
    }
  }
  return { projects, usedBy };
}
