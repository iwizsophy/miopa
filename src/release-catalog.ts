import type { ReleaseProof } from "./release-attestation";
import { attestedRelease, matchesProof } from "./release-evidence";
import { ReleaseValidation } from "./release-validation";
import { GitHubIntegrityError, GitHubAccessError, type GitHubReleases } from "./github-releases";
import { MissingReleaseArchive, selectAsset, type ReleaseAsset, type ReleasePolicy, type ReleaseTag } from "./github-release-policy";
import type { LocalArchive, LocalPackages } from "./local-packages";
import { verifyArchive } from "./release-archive";
import { sha256, sourceKey, type CachedMetadata, type ReleaseCache } from "./release-cache";
import { compareMetadata, decodeMetadata, encodeMetadata, releaseFiles, type ReleaseFiles } from "./release-metadata";

export type CatalogEntry = { files: ReleaseFiles; proof?: ReleaseProof; archive?: LocalArchive; update?: CachedMetadata };

export function derivedMetadata(archive: LocalArchive, files: ReleaseFiles): CachedMetadata {
  const bytes = encodeMetadata(archive, files.archive, "derived");
  return { archiveDigest: files.archive.digest, derived: true, digest: sha256(bytes), bytes };
}

// A listing may include asset summaries. Use them to validate a cache hit.
// Fetch the full paginated asset list for misses, refreshes and body requests.
export class ReleaseCatalog {
  private readonly key: string;
  readonly validation: ReleaseValidation;

  constructor(private readonly rule: ReleasePolicy, private readonly cache: ReleaseCache) {
    this.key = sourceKey(rule);
    this.validation = new ReleaseValidation(rule, cache);
  }

  private files(version: string, assets: ReleaseAsset[]): ReleaseFiles {
    const files = this.rule.onDemand || this.rule.requireAttestation ? releaseFiles(this.rule, version, assets)
      : { archive: selectAsset(this.rule, version, assets) };
    const previous = this.cache.rememberedDigest(this.key, version);
    if (previous !== undefined && previous !== files.archive.digest) {
      throw new GitHubIntegrityError("Published bytes changed for version " + version);
    }
    return files;
  }

  private reject(version: string, { files: { archive, metadata } }: CatalogEntry): void {
    if (metadata) this.cache.rememberMismatch(this.key, version, archive.digest, metadata.digest);
  }

  verify(entry: CatalogEntry, actual: LocalArchive): void {
    if (!entry.archive) return;
    try { compareMetadata(entry.archive, actual); }
    catch (error) {
      this.reject(actual.manifest.version, entry);
      throw error;
    }
  }

  private checkHistory(version: string, { archive, metadata }: ReleaseFiles): void {
    if (metadata && this.cache.hasMismatch(this.key, version, archive.digest, metadata.digest)) {
      throw new Error("Release metadata previously failed archive verification for " + version);
    }
  }

  private reuse(version: string, files: ReleaseFiles, saved: CachedMetadata): LocalArchive | undefined {
    if (saved.archiveDigest !== files.archive.digest || saved.derived !== !files.metadata ||
        (files.metadata && (saved.digest !== files.metadata.digest || saved.bytes.length !== files.metadata.size)) ||
        sha256(saved.bytes) !== saved.digest) return;
    try {
      return decodeMetadata(saved.bytes, this.rule, version, files.archive, saved.derived ? "derived" : "published");
    } catch {
      // An outdated or damaged cache entry can be rebuilt from its source.
      return undefined;
    }
  }

  async entry(client: GitHubReleases, tag: ReleaseTag, mode: "list" | "download" | "refresh"): Promise<CatalogEntry> {
    this.validation.assertCurrent();
    this.cache.access.track(this.key, tag.version);
    let entry: CatalogEntry;
    try {
      entry = await this.readEntry(client, tag, mode);
    } catch (error) {
      if (this.rule.requireAttestation || error instanceof GitHubAccessError || error instanceof GitHubIntegrityError || error instanceof MissingReleaseArchive) {
        this.validation.failure(error, tag.version);
      }
      throw error;
    }
    this.validation.confirm(tag.version, entry.proof);
    return entry;
  }

  private async readEntry(client: GitHubReleases, tag: ReleaseTag, mode: "list" | "download" | "refresh"): Promise<CatalogEntry> {
    const { version } = tag;
    if (!this.rule.onDemand && !this.rule.requireAttestation) {
      return { files: this.files(version, await client.assets(this.rule.repository, tag)) };
    }
    const missing = this.cache.missingArchive(this.key, version);
    const saved = mode === "refresh" ? undefined : this.cache.metadata(this.key, version);
    if (mode === "list" && !missing && saved && tag.assets?.length) {
      // A partial embedded list may omit the matching asset altogether.
      if (tag.assets.some(asset => asset.state === "uploaded" && this.rule.matchesAsset(asset.name) &&
          asset.name.toLowerCase().endsWith(".tgz"))) {
        const files = this.files(version, tag.assets);
        this.checkHistory(version, files);
        const archive = this.reuse(version, files, saved);
        if (archive) {
          if (!this.rule.requireAttestation) return { files, archive };
          // Only a complete, matching immutable pair with an active grant
          // can avoid the per-release asset request on a warm listing.
          const proof = this.cache.access.proof(this.key, version);
          if (proof && matchesProof(proof, tag, files) && this.cache.access.available(this.key, version)) {
            return { files, archive, proof };
          }
        }
      }
    }
    const files = this.files(version, await client.assets(this.rule.repository, tag));
    // Only the full listing or a successful direct retry can restore a
    // missing version. Never refetch the body just to check the listing.
    if (missing && mode !== "download") {
      if (missing.assetId === files.archive.id) await client.confirmArchive(this.rule.repository, files.archive);
      this.cache.clearMissing(this.key, version);
    }
    if (this.rule.requireAttestation) {
      this.checkHistory(version, files);
      return attestedRelease(client, this.rule, tag, files, { cache: this.cache, refresh: mode === "refresh" });
    }
    if (mode !== "refresh") this.checkHistory(version, files);
    const cached = saved && this.reuse(version, files, saved);
    if (cached) return { files, archive: cached };
    if (!files.metadata) return { files };
    let bytes: Buffer;
    try {
      bytes = await client.download(this.rule.repository, files.metadata);
    } catch (error) {
      // A damaged JSON response invalidates this update, not the verified .tgz.
      // Pass access errors through so a denial still revokes the repository.
      if (error instanceof GitHubIntegrityError) {
        throw new Error("Release metadata failed integrity verification for " + version, { cause: error });
      }
      throw error;
    }
    if (mode === "refresh") this.checkHistory(version, files);
    const archive = decodeMetadata(bytes, this.rule, version, files.archive, "published");
    const update = { archiveDigest: files.archive.digest, derived: false, digest: files.metadata.digest, bytes };
    return { files, archive, update };
  }

  async download(client: GitHubReleases, version: string, entry: CatalogEntry, local: LocalPackages) {
    let bytes: Buffer;
    try {
      bytes = await client.download(this.rule.repository, entry.files.archive);
    } catch (error) {
      this.validation.failure(error, version);
      throw error;
    }
    this.validation.assertCurrent();
    const archive = await verifyArchive(this.rule, version, bytes, local, () => this.reject(version, entry));
    this.verify(entry, archive);
    if (this.cache.missingArchive(this.key, version)) this.cache.clearMissing(this.key, version);
    return { archive, bytes };
  }

  save(version: string, entry: CatalogEntry): void {
    if (entry.update) this.cache.saveMetadata(this.key, version, entry.update, this.validation.assertCurrent);
  }
}
