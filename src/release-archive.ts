import { eligibleRelease, standardReleaseVersion, type ReleasePolicy } from "./github-release-policy";
import { assertNoLocalConflict, inspectArchive, localTarballMarker, type LocalArchive, type LocalPackages } from "./local-packages";
import { ReleaseCache, sha256, sourceKey } from "./release-cache";

export function localArchiveHash(suffix: string): string | undefined {
  if (!suffix.startsWith(localTarballMarker)) return;
  const hash = /^([A-Za-z0-9_-]{86})\.tgz$/.exec(suffix.slice(localTarballMarker.length))?.[1];
  if (hash && Buffer.from(hash, "base64url").toString("base64url") === hash) return hash;
}

// Shared by the request handler and the offline lockfile route check.
export function releasePath(rule: ReleasePolicy, suffix: string): { version?: string; hash?: string } | undefined {
  if (!rule.onDemand) return;
  const version = standardReleaseVersion(rule, suffix);
  if (version) return { version };
  if (!suffix.startsWith(localTarballMarker)) return;
  const path = suffix.slice(localTarballMarker.length);
  const slash = path.indexOf("/");
  const hash = localArchiveHash(localTarballMarker + path.slice(slash + 1));
  if (!hash) return;
  if (slash === -1) return { hash };
  const requested = path.slice(0, slash);
  if (eligibleRelease(rule, requested)) return { version: requested, hash };
}

export async function verifyArchive(rule: ReleasePolicy, version: string, bytes: Buffer, local: LocalPackages,
  onInvalid?: () => void) {
  let archive: LocalArchive;
  try {
    archive = await inspectArchive("GitHub Releases " + rule.repository + "@" + version, bytes);
    if (archive.manifest.name !== rule.name || archive.manifest.version !== version) {
      throw new Error("Archive package name or version does not match " + rule.name + "@" + version);
    }
  } catch (error) {
    onInvalid?.();
    throw error;
  }
  // Local conflicts do not disprove the publisher's metadata.
  assertNoLocalConflict(local.byName, { name: rule.name, version, integrity: archive.integrity });
  return archive;
}

export async function cachedArchive(rule: ReleasePolicy, cache: ReleaseCache, version: string, digest: string, local: LocalPackages, size?: number) {
  const key = sourceKey(rule);
  const readBytes = () => cache.bytes(key, version);
  const bytes = readBytes();
  if (sha256(bytes) !== digest) throw new Error("Cached SHA-256 mismatch for " + rule.name + "@" + version);
  if (size !== undefined && bytes.length !== size) throw new Error("Cached release size does not match GitHub for " + version);
  return { ...await verifyArchive(rule, version, bytes, local), size: bytes.length, readBytes };
}
