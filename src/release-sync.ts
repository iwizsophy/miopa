import { githubToken, GitHubReleases, GitHubSession } from "./github-releases";
import { retainedVersions, selectReleases, type ReleasePolicy } from "./github-release-policy";
import { readRegularFile, type LocalPackages } from "./local-packages";
import { cachedArchive } from "./release-archive";
import { ReleaseResolver } from "./release-on-demand";
import { ReleaseCache, sha256, sourceKey } from "./release-cache";
import { ReleaseCatalog, derivedMetadata } from "./release-catalog";
import type { StartCommandOptions } from "./types";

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
    const entry = await catalog.entry(client, tag, "download");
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

export async function syncGitHubReleases(options: StartCommandOptions, rules: ReadonlyMap<string, ReleasePolicy>, local: LocalPackages) {
  if (!rules.size) return;
  const cache = await ReleaseCache.open(options);
  try {
    for (const rule of rules.values()) cache.activate(rule);
    const session = new GitHubSession();
    const client = new GitHubReleases(await githubToken(), session);
    for (const rule of rules.values()) {
      await checkLocalHistory(rule, cache, local);
      try {
        await refresh(rule, client, cache, local);
      } catch (error) {
        console.warn("GitHub Releases sync for %s (%s) failed: %s. Using verified local versions only.",
          rule.name, rule.repository, error instanceof Error ? error.message : "unknown error");
      } finally {
        cache.clearStaging();
      }
    }
    cache.beginServing([...rules.values()]);
    const resolvers = new Map<string, ReleaseResolver>();
    for (const rule of rules.values()) {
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
      const pending = [...resolvers.values()].filter(resolver => resolver.due());
      if (!pending.length) return;
      const client = new GitHubReleases(await githubToken(), session);
      for (const resolver of pending) await resolver.revalidate(client);
    }
    const timer = setInterval(() => {
      background ??= sweep().catch(error => {
        console.warn("GitHub background revalidation failed:", error instanceof Error ? error.message : "unknown error");
      }).finally(() => { background = undefined; });
    }, 60_000);
    timer.unref();
    return { resolvers, close: async () => {
      clearInterval(timer);
      try { await background; } finally { cache.close(); }
    } };
  } catch (error) { cache.close(); throw error; }
}
