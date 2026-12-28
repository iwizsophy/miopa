import path from "node:path";
import semver from "semver";
import { readReviewFile } from "./diff-git";
import { parseInspectionLock, type LockedPackage, type LockEdge } from "./inspection-lock";
import { localTarballMarker } from "./local-packages";
import { extractTarballPackageName, isRegistryPackageName } from "./package-name";
import { standardTarballVersion } from "./package-sources";
import { localArchiveHash } from "./release-archive";
import { readProjects } from "./policy-projects";

function cacheKey(row: LockedPackage) {
  if (row.kind === "local") return;
  // Registry versions are exact. GitHub release keys omit build metadata.
  const version = row.version?.split("+", 1)[0];
  if (row.resolved?.includes("/-/")) {
    const url = new URL(row.resolved, "https://relative.invalid/");
    const marker = url.pathname.indexOf("/-/");
    if (marker > 0 && /^https?:$/.test(url.protocol)) {
      // Direct requests can use either a standard npm path or a Miopa
      // hash URL. An encoded scope and a literal slash name the same source.
      const name = extractTarballPackageName(url.pathname);
      const suffix = url.pathname.slice(marker);
      let release: string | undefined;
      if (suffix.startsWith(localTarballMarker)) {
        const path = suffix.slice(localTarballMarker.length);
        const slash = path.indexOf("/");
        release = slash < 0 ? version : path.slice(0, slash);
        if (!release || !isRegistryPackageName(name) ||
            !localArchiveHash(localTarballMarker + path.slice(slash + 1))) throw new Error();
      } else if (name) {
        release = standardTarballVersion(name, "/" + name + suffix);
      }
      if (release !== undefined) {
        const exact = semver.valid(release);
        if (!isRegistryPackageName(name) || ((row.kind === "registry" || row.alias) && row.name !== name) ||
            !exact || exact !== release.split("+", 1)[0] || (version && version !== exact)) throw new Error();
        return name + "@" + exact;
      }
    }
  }
  if (row.kind === "registry") return row.name + "@" + version;
}

export async function cacheProjects(file: string) {
  const used = new Map<string, Set<string>>();
  const unknown: string[] = [];
  for (const project of await readProjects(file)) {
    const lockfile = path.resolve(path.dirname(file), project.lockfile);
    const keys = new Set<string>();
    try {
      if (![".json", ".yaml", ".yml"].includes(path.extname(lockfile).toLowerCase())) throw new Error();
      const content = await readReviewFile(lockfile);
      if (content === undefined) throw new Error();
      const edges: LockEdge[] = [];
      for (const row of parseInspectionLock(lockfile, content, "prune", edges)) {
        const key = cacheKey(row);
        if (key) keys.add(key);
      }
      // A lock can record a different resolved URL for an explicit request.
      for (const { requirement, child } of edges) {
        if (requirement?.includes("/-/") && requirement !== child.resolved &&
            cacheKey({ ...child, resolved: requirement }) !== cacheKey(child)) throw new Error();
      }
    } catch {
      // Preserve the other projects' results, never the lock path or URL.
      unknown.push(project.name);
      continue;
    }
    // A proxy URL cannot distinguish repositories. Protect every source
    // with the same package and version, once per project.
    for (const key of keys) {
      const names = used.get(key) ?? new Set<string>();
      names.add(project.name);
      used.set(key, names);
    }
  }
  return { used, unknown };
}
