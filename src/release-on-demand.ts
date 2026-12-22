import { MissingReleaseArchive, releaseCandidates, retainedVersions, type ReleasePolicy, type ReleaseTag } from "./github-release-policy";
import { githubToken, GitHubReleases } from "./github-releases";
import { localTarballMarker, type LocalArchive, type LocalPackages } from "./local-packages";
import { RegistrySourceError } from "./package-sources";
import { cachedArchive, releasePath } from "./release-archive";
import { ReleaseCache, sourceKey } from "./release-cache";
import { ReleaseCatalog, derivedMetadata, type CatalogEntry } from "./release-catalog";

type Catalog = { client: GitHubReleases; tags: Map<string, ReleaseTag | null> };
type Descriptor = { archive: LocalArchive; digest: string; size: number };
type Download = { archive: LocalArchive; entry: CatalogEntry; bytes: Buffer; published?: LocalArchive };

function descriptor(archive: LocalArchive): LocalArchive {
  const pathname = archive.pathname.replace(localTarballMarker, localTarballMarker + archive.manifest.version + "/");
  return { file: archive.file, manifest: archive.manifest, integrity: archive.integrity, pathname };
}

// Each resolver owns one configured name. Keep verified manifests, never
// evicted archive bodies, between the metadata request and the tarball GET.
export class ReleaseOnDemand {
  private readonly known = new Map<string, Descriptor>();
  private readonly loading = new Map<string, Promise<Download | undefined>>();
  private listing?: Promise<Map<string, LocalArchive>>;
  private catalog?: Promise<Catalog>;
  private readonly key: string;
  private readonly releases: ReleaseCatalog;

  constructor(private readonly rule: ReleasePolicy, private readonly cache: ReleaseCache, private readonly local: LocalPackages) {
    this.key = sourceKey(rule);
    this.releases = new ReleaseCatalog(rule, cache);
  }

  remember(archive: LocalArchive, digest: string, size: number): LocalArchive {
    const record = descriptor(archive);
    this.known.set(archive.manifest.version, { archive: record, digest, size });
    return record;
  }

  private async list(): Promise<Catalog> {
    const client = new GitHubReleases(await githubToken());
    const tags = releaseCandidates(this.rule, await client.tags(this.rule.repository));
    return { client, tags };
  }

  private currentCatalog(): Promise<Catalog> {
    // Share concurrent reads only. A later request can see newly published releases.
    return this.catalog ??= this.list().finally(() => { this.catalog = undefined; });
  }

  // Another gate using this configuration may have populated the cache.
  // Only trust those new entries after the same checks used at startup.
  private async readNewEntries(): Promise<void> {
    const entries = this.cache.entries(this.key);
    for (const version of retainedVersions(this.rule, [...entries.keys()])) {
      const digest = entries.get(version)!;
      const known = this.known.get(version);
      if (known && known.digest !== digest) throw new Error("Cached release digest changed.");
      if (!known) {
        const archive = await cachedArchive(this.rule, this.cache, version, digest, this.local);
        this.remember(archive, digest, archive.size);
      }
    }
  }

  private async download(version: string, catalog?: Catalog, selected?: CatalogEntry): Promise<Download | undefined> {
    const { client, tags } = catalog ?? await this.currentCatalog();
    const tag = tags.get(version);
    if (tag === undefined) return;
    if (!tag) throw new Error("Multiple release tags identify the same version.");
    const entry = selected ?? await this.releases.entry(client, tag, "download");
    const { bytes, archive } = await this.releases.download(client, version, entry, this.local);
    if (!entry.archive) entry.update = derivedMetadata(archive, entry.files);
    await this.readNewEntries();
    return { bytes, archive, entry };
  }

  private publish(version: string, result: Download): LocalArchive {
    // Stage and commit synchronously. No other request may interleave writes
    // to the connection's staging table, even for a different package.
    const verified = new Map<string, string>();
    for (const [cached, digest] of this.cache.entries(this.key)) {
      if (this.known.get(cached)?.digest === digest) verified.set(cached, digest);
    }
    const { digest } = result.entry.files.archive;
    verified.set(version, digest);
    this.cache.commitDownload(this.rule, verified, version, digest, result.bytes, result.entry.update);
    return this.remember(result.archive, digest, result.bytes.length);
  }

  private async load(version: string, catalog?: Catalog, hash?: string, selected?: CatalogEntry): Promise<LocalArchive | undefined> {
    let pending = this.loading.get(version);
    if (!pending) {
      pending = this.download(version, catalog, selected).finally(() => { this.loading.delete(version); });
      this.loading.set(version, pending);
    }
    const result = await pending;
    // Check each caller's lock independently, before recording the first
    // digest or evicting a previously verified version.
    if (!result || (hash && !result.archive.pathname.endsWith("/" + hash + ".tgz"))) return;
    const archive = result.published ??= this.publish(version, result);
    // Metadata never retains bodies. An exact request can still serve its
    // verified bytes if keepLatest evicted that version during publication.
    if (catalog && !hash) return archive;
    return { ...archive, readBytes: () => result.bytes };
  }

  metadata(): Promise<Map<string, LocalArchive>> {
    return this.listing ??= this.discover().finally(() => { this.listing = undefined; });
  }

  private async discover(): Promise<Map<string, LocalArchive>> {
    const available = new Map(this.local.byName.get(this.rule.name));
    try { await this.readNewEntries(); }
    catch { throw new RegistrySourceError("Cannot verify the cached GitHub release."); }
    const addCached = () => {
      for (const [version, digest] of this.cache.entries(this.key)) {
        const known = this.known.get(version);
        if (known?.digest === digest && !available.has(version)) available.set(version, known.archive);
      }
    };
    let catalog: Catalog;
    try { catalog = await this.currentCatalog(); }
    catch {
      addCached();
      if (!available.size) throw new RegistrySourceError("GitHub Releases is unavailable for this package.");
      return available;
    }
    let failed = false;
    const resident = this.cache.entries(this.key);
    // Metadata alone is never indexed as a local body or served offline.
    for (const [version, tag] of catalog.tags) {
      if (available.has(version)) continue;
      try {
        if (!tag) throw new Error("Ambiguous release.");
        const known = this.known.get(version);
        if (known && resident.get(version) === known.digest) {
          available.set(version, known.archive);
          continue;
        }
        const entry = await this.releases.entry(catalog.client, tag, "list");
        if (known && (entry.files.archive.digest !== known.digest || entry.files.archive.size !== known.size)) {
          throw new Error("Published bytes changed.");
        }
        if (entry.archive) {
          if (known) this.releases.verify(entry, known.archive);
          this.releases.save(version, entry);
          available.set(version, descriptor(entry.archive));
          continue;
        }
        const archive = known?.archive ?? await this.load(version, catalog, undefined, entry);
        if (archive) available.set(version, archive);
      } catch (error) {
        if (error instanceof MissingReleaseArchive) continue;
        failed = true;
        console.warn("Cannot verify GitHub release %s@%s. Skipping this release.", this.rule.name, version);
      }
    }
    addCached();
    if (failed && !available.size) throw new RegistrySourceError("Cannot verify GitHub releases for this package.");
    return available;
  }

  private async findLegacy(hash: string): Promise<LocalArchive | undefined> {
    // A digest-only request does not authorize publishing unrelated releases.
    // Verify its hash before committing, and stop at the first match.
    let catalog: Catalog;
    try { catalog = await this.currentCatalog(); }
    catch { throw new RegistrySourceError("GitHub Releases is unavailable for this package."); }
    let failed = false;
    for (const [version, tag] of catalog.tags) {
      if (this.known.has(version) || this.local.byName.get(this.rule.name)?.has(version)) continue;
      try {
        if (!tag) throw new Error("Ambiguous release.");
        const entry = await this.releases.entry(catalog.client, tag, "download");
        if (entry.archive && !entry.archive.pathname.endsWith("/" + hash + ".tgz")) continue;
        const archive = await this.load(version, catalog, hash, entry);
        if (archive) return archive;
      } catch (error) { if (!(error instanceof MissingReleaseArchive)) failed = true; }
    }
    if (failed) throw new RegistrySourceError("Cannot verify all candidates for the requested GitHub release.");
    return undefined;
  }

  async tarball(suffix: string): Promise<LocalArchive | undefined> {
    const target = releasePath(this.rule, suffix);
    if (!target) return;
    const { hash } = target;
    let { version } = target;
    if (!version || (!this.known.has(version) && this.cache.entries(this.key).has(version))) {
      try { await this.readNewEntries(); }
      catch { throw new RegistrySourceError("Cannot verify the cached GitHub release."); }
    }
    if (!version && hash) {
      version = [...this.known.values()].find(entry => entry.archive.pathname.endsWith("/" + hash + ".tgz"))?.archive.manifest.version;
      if (!version) return this.findLegacy(hash);
    }
    if (!version) return;
    let archive = this.local.byName.get(this.rule.name)?.get(version);
    const known = this.known.get(version);
    if (known && hash && !known.archive.pathname.endsWith("/" + hash + ".tgz")) return;
    if (!archive && known && this.cache.entries(this.key).get(version) === known.digest) {
      const bytes = this.cache.bytes(this.key, version);
      archive = { ...known.archive, readBytes: () => bytes };
    }
    if (!archive) {
      try { archive = await this.load(version, undefined, hash); }
      catch (error) {
        if (error instanceof MissingReleaseArchive) return;
        throw new RegistrySourceError("Cannot fetch and verify the requested GitHub release.");
      }
    }
    if (hash && !archive?.pathname.endsWith("/" + hash + ".tgz")) return;
    return archive;
  }
}
