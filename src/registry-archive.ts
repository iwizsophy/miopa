import { createHash } from "node:crypto";
import semver from "semver";
import { localTarballMarker } from "./local-packages";
import { extractTarballPackageName } from "./package-name";
import {
  hasInvalidArchiveMarker, RegistrySourceError, registryTarballMarker, registryTarballPath,
  standardTarballPath, standardTarballVersion
} from "./package-sources";
import type { RegistryRules } from "./registry-rules";

type JsonObject = Record<string, unknown>;

type TarballResolution = {
  integrity?: unknown;
  packageName: string;
  tarballUrl: string;
  version: string;
};

export function resolveProxyTarballPathname(tarballUrl: string, registryUrl: URL): string {
  const upstreamUrl = new URL(tarballUrl);
  if (extractTarballPackageName(upstreamUrl.pathname)) {
    return upstreamUrl.pathname;
  }

  if (upstreamUrl.origin !== registryUrl.origin || registryUrl.pathname === "/") {
    return upstreamUrl.pathname;
  }

  const registryBasePath = registryUrl.pathname.endsWith("/")
    ? registryUrl.pathname
    : `${registryUrl.pathname}/`;
  if (!upstreamUrl.pathname.startsWith(registryBasePath)) {
    return upstreamUrl.pathname;
  }

  const strippedPathname = `/${upstreamUrl.pathname.slice(registryBasePath.length)}`;
  return extractTarballPackageName(strippedPathname) ? strippedPathname : upstreamUrl.pathname;
}

// Keep the installer and preflight on the same version and tarball routing rules.
export function validateTarballs(metadata: JsonObject, packageName: string, registry: URL, assigned: boolean, rules: RegistryRules) {
  const pinned = rules.hasPinnedVersions(packageName);
  if (rules.enforced) {
    for (const [version, entry] of Object.entries((metadata.versions ?? {}) as Record<string, JsonObject>)) {
      // Loose SemVer spellings would match ranges while missing the exact digest.
      if (pinned && (version.trim() !== version || semver.valid(version) !== version.split("+", 1)[0])) throw new Error();
      if (assigned) continue;
      const tarball = (entry.dist as JsonObject | undefined)?.tarball;
      if (tarball === undefined && !rules.pin(packageName, version)) continue;
      if (typeof tarball !== "string") throw new Error();
      const path = resolveProxyTarballPathname(tarball, registry);
      const target = extractTarballPackageName(path);
      if (target && target !== packageName) throw new Error();
      if (!pinned) continue;
      const suffix = path.slice(path.indexOf("/-/"));
      if (!target || path.startsWith("//") || suffix.startsWith(localTarballMarker) ||
          suffix.startsWith(registryTarballMarker) || hasInvalidArchiveMarker(path, suffix)) throw new Error();
    }
  }
}

export function verifyIntegrity(buffer: Buffer, integrity: unknown): boolean {
  if (typeof integrity !== "string") return false;
  const hashes = integrity.trim().split(/\s+/).map(token => token.split("?", 1)[0]);
  for (const algorithm of ["sha512", "sha384", "sha256"]) {
    if (!hashes.some(hash => hash.startsWith(algorithm + "-"))) continue;
    const digest = createHash(algorithm).update(buffer).digest("base64");
    return hashes.includes(`${algorithm}-${digest}`);
  }
  return false;
}

export function resolveTarballFromMetadata(
  packageName: string,
  requestPathname: string,
  upstreamMetadata: JsonObject,
  registryUrl: URL,
  assignedRegistry: boolean,
  rules: RegistryRules
): TarballResolution | null {
  const canonicalPath = `/${packageName}${requestPathname.slice(requestPathname.indexOf("/-/"))}`;
  const assignedPath = assignedRegistry && canonicalPath.startsWith(`/${packageName}${registryTarballMarker}`);
  const versions = (upstreamMetadata.versions ?? {}) as Record<string, JsonObject>;
  const bound = rules.hasPinnedVersions(packageName);
  const owners = new Map<string, string | null>();
  let selected: (TarballResolution & { path: string }) | undefined;

  for (const [version, record] of Object.entries(versions)) {
    const dist = record.dist as JsonObject | undefined;
    if (typeof dist?.tarball !== "string") continue;
    const versionPath = assignedPath ? registryTarballPath(packageName, version) : standardTarballPath(packageName, version);
    if (!bound && assignedPath && versionPath !== canonicalPath) continue;
    if (assignedRegistry && !URL.canParse(dist.tarball, registryUrl)) {
      throw new RegistrySourceError("The assigned registry returned an invalid archive URL.");
    }
    const tarballUrl = new URL(dist.tarball, assignedRegistry ? registryUrl : undefined).href;
    const archive = { integrity: dist.integrity, packageName, tarballUrl, version };
    if (!bound && assignedPath) return archive;

    const advertised = resolveProxyTarballPathname(tarballUrl, registryUrl);
    const path = extractTarballPackageName(advertised) === packageName
      ? "/" + packageName + advertised.slice(advertised.indexOf("/-/")) : advertised;
    if (!bound) {
      if (path === canonicalPath) return archive;
      continue;
    }

    // Both the version-bound client path and the underlying registry path
    // need a unique owner, including when an unlisted version claims them.
    owners.set(path, owners.has(path) ? null : version);
    if (versionPath !== canonicalPath) continue;
    if (assignedRegistry && !assignedPath && path !== canonicalPath) return null;
    selected = { ...archive, path };
  }

  if (!selected || owners.get(selected.path) !== selected.version) return null;
  if (owners.has(canonicalPath) && owners.get(canonicalPath) !== selected.version) return null;
  // An alias is permitted upstream, but never borrow another version's
  // standard filename, even after that release disappears from metadata.
  const claimedVersion = standardTarballVersion(packageName, selected.path);
  if (claimedVersion !== selected.version && semver.valid(claimedVersion)) return null;
  return selected;
}
