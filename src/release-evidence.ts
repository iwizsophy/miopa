import type { DatabaseSync } from "node:sqlite";
import type { ReleasePolicy, ReleaseTag } from "./github-release-policy";
import { GitHubIntegrityError, type GitHubReleases } from "./github-releases";
import type { LocalArchive } from "./local-packages";
import { savedProof } from "./release-access";
import { AttestationError, requireImmutable, type ReleaseProof } from "./release-attestation";
import { sha256, sourceKey, type CachedMetadata, type ReleaseCache } from "./release-cache";
import { compareMetadata, decodeMetadata, type ReleaseFiles } from "./release-metadata";

function sameAsset(a: ReleaseProof["archive"], b: ReleaseProof["archive"]) {
  return a.name === b.name && a.digest === b.digest && a.size === b.size;
}

export function matchesProof(saved: ReleaseProof, tag: ReleaseTag, files: ReleaseFiles) {
  return tag.immutable && saved.releaseId === tag.id && saved.tag === tag.tagName && files.metadata &&
    sameAsset(saved.archive, files.archive) && sameAsset(saved.metadata, files.metadata);
}

function metadataMatches(proof: ReleaseProof, record: CachedMetadata) {
  return !record.derived && record.archiveDigest === proof.archive.digest && proof.metadata.size === record.bytes.length &&
    proof.metadata.digest === record.digest && sha256(record.bytes) === record.digest;
}

// Explicit diagnostics always use a fresh statement. The gate can reuse a
// verified immutable release only after comparing the live identity and both
// assets. Rechecking access and enforcing suspensions remain separate.
export async function attestedRelease(client: GitHubReleases, rule: ReleasePolicy, tag: ReleaseTag, files: ReleaseFiles,
  { cache, refresh = false, previous: recorded }: { cache?: ReleaseCache; refresh?: boolean; previous?: ReleaseProof } = {}) {
  const { metadata } = requireImmutable(tag, files);
  const key = sourceKey(rule);
  // Compare each observation before the next request. A later outage
  // must never conceal a changed asset or commit already observed.
  const previous = recorded ?? cache?.access.proof(key, tag.version);
  if (previous && !matchesProof(previous, tag, files)) throw new AttestationError("GITHUB_ATTESTATION_INVALID");
  // A failed refresh suspends the grant. A later listing by itself cannot
  // restore that grant, even when the tag and both assets look unchanged.
  const reuseProof = previous && !refresh && cache?.access.available(key, tag.version);
  const proof = reuseProof ? previous : await client.attest(rule.repository, tag, files);
  if (previous && previous.commit !== proof.commit) throw new AttestationError("GITHUB_ATTESTATION_INVALID");
  const saved = !refresh && cache?.metadata(key, tag.version);
  const reuse = saved && metadataMatches(proof, saved);
  const bytes = reuse ? saved.bytes : await client.publishedMetadata(rule.repository, metadata);
  const update = reuse ? undefined : { archiveDigest: files.archive.digest, derived: false, digest: metadata.digest, bytes };
  try {
    const archive = decodeMetadata(bytes, rule, tag.version, files.archive, "published");
    return { files, proof, archive, update, bytes };
  } catch { throw new GitHubIntegrityError("Attested metadata does not match the GitHub archive listing."); }
}

function checkRecord(proof: ReleaseProof | undefined, record: CachedMetadata | undefined, rule: ReleasePolicy,
  version: string, digest: string, actual?: LocalArchive) {
  if (!proof || proof.archive.digest !== digest || !record || !metadataMatches(proof, record)) return;
  try {
    const descriptor = decodeMetadata(record.bytes, rule, version, proof.archive, "published");
    if (actual) compareMetadata(descriptor, actual);
    return descriptor;
  } catch { return; }
}

export function availableRelease(cache: ReleaseCache, rule: ReleasePolicy, version: string, actual: LocalArchive) {
  const key = sourceKey(rule);
  if (!cache.access.available(key, version)) return false;
  if (!rule.requireAttestation) return true;
  const proof = cache.access.proof(key, version);
  if (!proof || cache.hasMismatch(key, version, proof.archive.digest, proof.metadata.digest)) return false;
  return !!checkRecord(proof, cache.metadata(key, version), rule, version, cache.rememberedDigest(key, version)!, actual);
}

export function cachedEvidence(db: DatabaseSync, rule: ReleasePolicy, version: string, digest: string) {
  const key = sourceKey(rule);
  const proof = savedProof(db, key, version);
  if (!proof) return;
  const row = db.prepare(`SELECT m.* FROM metadata m LEFT JOIN metadata_mismatches x
    USING(source, version, archiveDigest, digest)
    WHERE m.source=? AND m.version=? AND m.derived=0 AND x.digest IS NULL`).get(key, version);
  if (!(row?.bytes instanceof Uint8Array)) return;
  return checkRecord(proof, { digest: String(row.digest), archiveDigest: String(row.archiveDigest), derived: false,
    bytes: Buffer.from(row.bytes) }, rule, version, digest);
}
