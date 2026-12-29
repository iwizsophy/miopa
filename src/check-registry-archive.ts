import { createHash } from "node:crypto";
import semver from "semver";
import { advice, type CheckReasonCode } from "./check-advice";
import { parsePolicyJson } from "./policy-json";
import { inspectArchive, localTarballMarker } from "./local-packages";
import { matchesLockIntegrity, type LockIntegrity } from "./lock-integrity";
import { encodeMetadataRequestPath, extractTarballPackageName } from "./package-name";
import {
  fetchFromAssignedRegistry, hasInvalidArchiveMarker, isWithinRegistry, registryTarballMarker,
  registryTarballPath, standardTarballPath, standardTarballVersion
} from "./package-sources";
import { resolveProxyTarballPathname, resolveTarballFromMetadata, validateTarballs, verifyIntegrity } from "./registry-archive";
import { registryMetadata } from "./registry-metadata";
import { comparePin, type RegistryRules } from "./registry-rules";
import type { NpmConfig } from "./types";

export type ArchiveLock = { integrity?: LockIntegrity; assigned?: boolean; pathname?: string };
type Metadata = ReturnType<typeof registryMetadata>;

class ArchiveFailure extends Error {
  constructor(readonly status: "BLOCK" | "MISSING", readonly code: CheckReasonCode, message: string) { super(message); }
}

export function archiveFailure(error: unknown) {
  return error instanceof ArchiveFailure
    ? { status: error.status, reason: error.message, ...advice(error.code) }
    : { status: "ERROR" as const, ...advice("REGISTRY_UNAVAILABLE"), reason: "Could not retrieve or validate the registry response." };
}

// Apply registry base-path and authorization checks on every hop. The lockfile
// supplies a client path for comparison only, never a network destination.
async function request(registry: URL, url: URL, config: NpmConfig, accept: string) {
  if (!isWithinRegistry(registry, url)) throw new ArchiveFailure("BLOCK", "ARCHIVE_PATH_CONFLICT", "Archive is outside the configured registry.");
  const response = await fetchFromAssignedRegistry(registry, url, {
    method: "GET", headers: { accept }, signal: AbortSignal.timeout(30_000)
  }, config);
  if (response.status === 200 && !response.headers.has("content-range") && response.body) return response;
  await response.body?.cancel();
  if (response.status === 404 || response.status === 410) throw new ArchiveFailure("MISSING", "REGISTRY_MISSING", "Registry resource missing.");
  if (response.status === 401 || response.status === 403) throw new ArchiveFailure("BLOCK", "REGISTRY_ACCESS_DENIED", "Registry access denied.");
  throw new Error();
}

export async function archiveMetadata(registry: URL, config: NpmConfig, name: string, assigned: boolean, rules: RegistryRules) {
  const url = new URL(registry);
  url.pathname += encodeMetadataRequestPath(name).slice(1);
  const response = await request(registry, url, config, "application/json");
  const json = new TextDecoder("utf-8", { fatal: true }).decode(await response.arrayBuffer());
  const metadata = registryMetadata(parsePolicyJson(json), name, assigned);
  validateTarballs(metadata, name, registry, assigned, rules);
  return metadata;
}

export async function verifyRegistryArchive(registry: URL, config: NpmConfig, name: string, version: string,
  lock: ArchiveLock, metadata: Metadata, rules: RegistryRules) {
  const versions = metadata.versions as Record<string, { dist?: { shasum?: unknown; tarball?: unknown } }> | undefined;
  if (!versions) throw new Error();
  if (!Object.hasOwn(versions, version)) throw new ArchiveFailure("MISSING", "REGISTRY_MISSING", "Locked version not found in registry.");
  const versionPath = lock.assigned ? registryTarballPath : standardTarballPath;
  let path = lock.pathname ?? versionPath(name, version);
  const dist = versions[version].dist;
  // When the lock omits the path, use the URL that Miopa would advertise.
  // Assigned registries and pins always use a version-bound client path.
  if (!lock.pathname && !lock.assigned && !rules.hasPinnedVersions(name) && typeof dist?.tarball === "string") {
    path = resolveProxyTarballPathname(dist.tarball, registry);
    const suffix = path.slice(path.indexOf("/-/"));
    const claimed = standardTarballVersion(name, path);
    if ((claimed !== version && semver.valid(claimed)) || extractTarballPackageName(path) !== name || path.startsWith("//") ||
        suffix.startsWith(localTarballMarker) || suffix.startsWith(registryTarballMarker) ||
        hasInvalidArchiveMarker(path, suffix)) {
      throw new ArchiveFailure("BLOCK", "ARCHIVE_PATH_CONFLICT", "Invalid registry archive path.");
    }
  }
  const target = resolveTarballFromMetadata(name, path, metadata, registry, !!lock.assigned, rules);
  if (!target || target.version !== version) {
    throw new ArchiveFailure("BLOCK", "ARCHIVE_PATH_CONFLICT", "Registry archive path does not identify the locked version.");
  }
  const pin = rules.pin(name, version);
  if (pin && comparePin(pin, target.integrity) === "conflict") {
    throw new ArchiveFailure("BLOCK", "PIN_MISMATCH", "Registry integrity conflicts with the approved pin.");
  }
  if (!pin && !lock.integrity && !target.integrity) {
    throw new ArchiveFailure("BLOCK", "ARCHIVE_INTEGRITY_MISSING", "No integrity value for the archive.");
  }
  const response = await request(registry, new URL(target.tarballUrl), config, "application/octet-stream");
  const bytes = Buffer.from(await response.arrayBuffer());
  const shasum = dist?.shasum;
  if ((pin && !verifyIntegrity(bytes, pin)) ||
      (target.integrity !== undefined && !verifyIntegrity(bytes, target.integrity)) ||
      (shasum !== undefined && shasum !== createHash("sha1").update(bytes).digest("hex")) ||
      (lock.integrity !== undefined && !await matchesLockIntegrity(bytes, lock.integrity))) {
    throw new ArchiveFailure("BLOCK", "INTEGRITY_MISMATCH", "Archive integrity mismatch.");
  }
  const archive = await inspectArchive("Registry archive", bytes, "registry").catch(() => undefined);
  if (!archive || archive.manifest.name !== name || archive.manifest.version !== version) {
    throw new ArchiveFailure("BLOCK", "ARCHIVE_IDENTITY_MISMATCH", "Invalid archive or unexpected package name or version.");
  }
}
