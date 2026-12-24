import { readFile } from "node:fs/promises";
import semver from "semver";
import { invalidLockfile, lockRecords } from "./inspection-lock";

import { localTarballMarker } from "./local-packages";
import { resolveRegistryForPackage } from "./npmrc";
import { hasInvalidArchiveMarker, matchPackageSource, type loadRegistryRouting } from "./package-sources";
import { publicNpm } from "./security-policy";

type Routing = Awaited<ReturnType<typeof loadRegistryRouting>>;
const nonRegistry = /^(?:file:|link:|workspace:|git[+:]|git@[^:]+:|ssh:|github:|gitlab:|bitbucket:)/i;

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

export async function scanLockfile(file: string, routing: Routing, add: (name: string, version: string) => void): Promise<void> {
  const seen = new Map<string, Set<string>>();
  try {
    const records = lockRecords(file, await readFile(file, "utf8"), "scan");
    for (const { name, version, resolved, registry, kind } of records) {
      if (kind === "local" || (kind === "external" && !/^https?:/i.test(resolved ?? ""))) continue;
      if (!publicSource(name, resolved, registry, routing)) continue;
      const exact = string(version);
      if (exact.trim() !== exact || semver.valid(exact) !== exact.split("+", 1)[0]) throw new Error();
      const versions = seen.get(name) ?? new Set<string>();
      versions.add(exact);
      seen.set(name, versions);
    }
  } catch {
    throw new Error(invalidLockfile);
  }
  for (const [name, versions] of seen) for (const version of versions) add(name, version);
}
