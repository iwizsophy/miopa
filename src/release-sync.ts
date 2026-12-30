import { lstat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { githubToken, GitHubReleases, GitHubSession } from "./github-releases";
import { releaseSettings, retainedVersions, selectReleases, type ReleasePolicy } from "./github-release-policy";
import { readRegularFile, type LocalPackages } from "./local-packages";
import { cachedArchive } from "./release-archive";
import { ReleaseResolver } from "./release-on-demand";
import { ReleaseCache, releaseCacheFile, sha256, sourceKey } from "./release-cache";
import { ReleaseCatalog, derivedMetadata } from "./release-catalog";
import type { EffectiveOptions } from "./policy-document";

async function checkLocalHistory(rule: ReleasePolicy, cache: ReleaseCache, local: LocalPackages) {
  const key = sourceKey(rule);
  for (const [version, archive] of local.byName.get(rule.name) ?? []) {
    const known = cache.rememberedDigest(key, version);
    if (known && sha256(await readRegularFile(archive.file)) !== known) {
      throw new Error("Conflicting bytes for " + rule.name + "@" + version + " in " + archive.file);
    }
  }
}

async function refresh(rule: ReleasePolicy, client: GitHubReleases, cache: ReleaseCache, local: LocalPackages) {
  const key = sourceKey(rule);
  const verified = new Map<string, string>();
  const catalog = new ReleaseCatalog(rule, cache);
  const tags = await catalog.validation.list(client, "start");
  const existing = cache.entries(key);
  for (const tag of selectReleases(rule, tags)) {
    // An attested on-demand source has a mandatory descriptor. Warm its
    // metadata, but defer every new tarball until an actual body request.
    const lazy = rule.requireAttestation && rule.onDemand;
    const entry = await catalog.entry(client, tag, lazy ? "list" : "download");
    if (lazy && !existing.has(tag.version)) {
      if (entry.update) cache.stageMetadata(key, tag.version, entry.update);
      continue;
    }
    const asset = entry.files.archive;
    let archive;
    if (existing.has(tag.version)) {
      archive = await cachedArchive(rule, cache, tag.version, asset.digest, local, asset.size);
      catalog.verify(entry, archive);
    } else {
      const fetched = await catalog.download(client, tag.version, entry, local);
      archive = fetched.archive;
      cache.stage(tag.version, asset.digest, fetched.bytes);
    }
    if (entry.update) cache.stageMetadata(key, tag.version, entry.update);
    else if (rule.onDemand && !entry.archive) cache.stageMetadata(key, tag.version, derivedMetadata(archive, entry.files));
    verified.set(tag.version, asset.digest);
  }
  // Historical versions may still be served even though they were not selected for download.
  const available = new Map([...cache.entries(key), ...verified]);
  for (const version of retainedVersions(rule, [...available.keys()])) {
    if (verified.has(version)) continue;
    const digest = available.get(version)!;
    await cachedArchive(rule, cache, version, digest, local);
    verified.set(version, digest);
  }
  cache.commit(rule, verified, { guard: catalog.validation.assertCurrent });
}

type Source = {
  settings: ReturnType<typeof releaseSettings>;
  resolver: ReleaseResolver;
  owners: number;
  retire(): Promise<void>;
};

export type SyncedReleases = {
  session: GitHubSession;
  sources: ReadonlyMap<string, Source>;
  get(name: string): ReleaseResolver | undefined;
  close(): Promise<void>;
};

// Share unchanged resolvers across immutable routing snapshots. In particular,
// unrelated policy edits must not discover new startup-only releases or
// reset the credential's Retry-After deadline, even across an empty mapping.
export async function syncGitHubReleases(
  options: EffectiveOptions, rules: ReadonlyMap<string, ReleasePolicy>, local: LocalPackages, previous?: SyncedReleases
): Promise<SyncedReleases> {
  const session = previous?.session ?? new GitHubSession();
  const sources = new Map<string, Source>();
  const changed: ReleasePolicy[] = [];
  for (const [name, rule] of rules) {
    const source = previous?.sources.get(name);
    if (source && isDeepStrictEqual(source.settings, releaseSettings(rule))) sources.set(name, source);
    else changed.push(rule);
  }

  // Do not take ownership of old resources until the new batch is ready.
  if (changed.length || options.suspendedVersions && Object.keys(options.suspendedVersions).length) {
    await loadBatch(options, changed, local, session, sources);
  }
  for (const source of sources.values()) source.owners++;
  return {
    session, sources,
    get: name => sources.get(name)?.resolver,
    async close() {
      const retiring = [...sources.values()].filter(source => --source.owners === 0);
      sources.clear();
      await Promise.all(retiring.map(source => source.retire()));
    }
  };
}

// Sources opened together share a SQLite connection and a single sweep.
async function loadBatch(
  options: EffectiveOptions, rules: ReleasePolicy[], local: LocalPackages,
  session: GitHubSession, sources: Map<string, Source>
) {
  // Local-only suspensions need no new database or GitHub credentials.
  if (!rules.length) {
    try { await lstat(releaseCacheFile(options)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
  const cache = await ReleaseCache.open(options);
  try {
    if (options.suspendedVersions) cache.revokeSuspended(options.suspendedVersions);
    if (!rules.length) return cache.close();
    for (const rule of rules) cache.activate(rule);
    const client = new GitHubReleases(await githubToken(), session);
    for (const rule of rules) {
      await checkLocalHistory(rule, cache, local);
      try {
        await refresh(rule, client, cache, local);
      } catch (error) {
        console.warn("GitHub Releases sync failed for %s (%s). Only verified local versions can be served. %s",
          rule.name, rule.repository, error instanceof Error ? error.message : "unknown error");
      } finally {
        cache.clearStaging();
      }
    }
    cache.beginServing(rules);
    const resolvers = new Map<string, ReleaseResolver>();
    for (const rule of rules) {
      await checkLocalHistory(rule, cache, local);
      const resolver = new ReleaseResolver(rule, cache, local, session);
      resolvers.set(rule.name, resolver);
      const entries = cache.entries(sourceKey(rule));
      for (const version of retainedVersions(rule, [...entries.keys()])) {
        const archive = await cachedArchive(rule, cache, version, entries.get(version)!, local);
        resolver.remember(archive, entries.get(version)!, archive.size);
      }
    }
    // Clean idle gates as well as busy ones. Request paths independently check
    // the exact deadline, including after sleep. Never overlap background runs.
    let background: Promise<void> | undefined;
    async function sweep() {
      const pending = [...resolvers.entries()].filter(([, resolver]) => resolver.due());
      if (!pending.length) return;
      const client = new GitHubReleases(await githubToken(), session);
      for (const [name, resolver] of pending) {
        if (resolvers.has(name)) await resolver.revalidate(client);
      }
    }
    const timer = setInterval(() => {
      background ??= sweep().catch(error => {
        console.warn("GitHub background revalidation failed:", error instanceof Error ? error.message : "unknown error");
      }).finally(() => { background = undefined; });
    }, 60_000);
    timer.unref();
    for (const rule of rules) {
      sources.set(rule.name, {
        settings: releaseSettings(rule), resolver: resolvers.get(rule.name)!, owners: 0,
        async retire() {
          resolvers.delete(rule.name);
          if (resolvers.size) {
            cache.dropSnapshot(rule);
            return;
          }
          clearInterval(timer);
          try { await background; } finally { cache.close(); }
        }
      });
    }
  } catch (error) { cache.close(); throw error; }
}
