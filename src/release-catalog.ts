import type { GitHubReleases } from "./github-releases";
import { MissingReleaseArchive, selectAsset, type ReleaseAsset, type ReleasePolicy, type ReleaseTag } from "./github-release-policy";
import type { LocalArchive, LocalPackages } from "./local-packages";
import { verifyArchive } from "./release-archive";
import { sha256, sourceKey, type CachedMetadata, type ReleaseCache } from "./release-cache";
import { compareMetadata, decodeMetadata, encodeMetadata, releaseFiles, type ReleaseFiles } from "./release-metadata";

export type CatalogEntry = { files: ReleaseFiles; archive?: LocalArchive; update?: CachedMetadata };

export function derivedMetadata(archive: LocalArchive, files: ReleaseFiles): CachedMetadata {
  const bytes = encodeMetadata(archive, files.archive, "derived");
  return { archiveDigest: files.archive.digest, derived: true, digest: sha256(bytes), bytes };
}

// A listing may include asset summaries. Use them to validate a cache hit.
// Fetch the full paginated asset list for misses, refreshes and body requests.
export class ReleaseCatalog {
  private readonly key: string;

  constructor(private readonly rule: ReleasePolicy, private readonly cache: ReleaseCache) {
    this.key = sourceKey(rule);
  }

  private files(version: string, assets: ReleaseAsset[]): ReleaseFiles {
    const files = this.rule.onDemand ? releaseFiles(this.rule, version, assets)
      : { archive: selectAsset(this.rule, version, assets) };
    const previous = this.cache.rememberedDigest(this.key, version);
    if (previous !== undefined && previous !== files.archive.digest) {
      throw new Error("Published bytes changed for version " + version);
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
    const { version } = tag;
    if (!this.rule.onDemand) {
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
        if (archive) return { files, archive };
      }
    }
    let files: ReleaseFiles;
    try {
      files = this.files(version, await client.assets(this.rule.repository, tag));
    } catch (error) {
      if (error instanceof MissingReleaseArchive && !missing && (saved || mode === "refresh")) {
        this.cache.markMissing(this.key, version);
      }
      throw error;
    }
    // Only the full listing or a successful direct retry can restore a
    // missing version. Never refetch the body just to check the listing.
    if (missing && mode !== "download") {
      if (missing.assetId === files.archive.id) await client.confirmArchive(this.rule.repository, files.archive);
      this.cache.clearMissing(this.key, version);
    }
    if (mode !== "refresh") this.checkHistory(version, files);
    const cached = saved && this.reuse(version, files, saved);
    if (cached) return { files, archive: cached };
    if (!files.metadata) return { files };
    const bytes = await client.download(this.rule.repository, files.metadata);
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
      if (this.rule.onDemand && error instanceof MissingReleaseArchive) {
        this.cache.markMissing(this.key, version, error.assetId);
      }
      throw error;
    }
    const archive = await verifyArchive(this.rule, version, bytes, local, () => this.reject(version, entry));
    this.verify(entry, archive);
    if (this.rule.onDemand && this.cache.missingArchive(this.key, version)) this.cache.clearMissing(this.key, version);
    return { archive, bytes };
  }

  save(version: string, entry: CatalogEntry): void {
    if (entry.update) this.cache.saveMetadata(this.key, version, entry.update);
  }
}
