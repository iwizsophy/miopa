import { parseArgs } from "node:util";
import { cachedOptions } from "./policy-store";
import { resolveStartCommandOptions } from "./config";
import { releaseCandidates, type ReleasePolicy } from "./github-release-policy";
import { githubToken, GitHubReleases } from "./github-releases";
import { assertNoLocalConflict, loadLocalPackages, type LocalPackages } from "./local-packages";
import { loadRegistryRouting } from "./package-sources";
import { cachedArchive } from "./release-archive";
import { ReleaseCache, sourceKey } from "./release-cache";
import { ReleaseCatalog, derivedMetadata } from "./release-catalog";

export const refreshUsage = "miopa refresh [package] [--config <path>]";

async function refreshPackage(rule: ReleasePolicy, client: GitHubReleases, cache: ReleaseCache, local: LocalPackages) {
  const catalog = new ReleaseCatalog(rule, cache);
  const key = sourceKey(rule);
  const checked = await catalog.validation.list(client, "refresh");
  if (!rule.onDemand) {
    const versions = [...cache.entries(key).keys()].filter(version => cache.access.available(key, version)).length;
    return { name: rule.name, versions, archives: 0 };
  }
  const tags = releaseCandidates(rule, checked);
  const retained = cache.entries(key);
  let archives = 0;
  try {
    for (const [version, tag] of tags) {
      if (!tag) throw new Error("Ambiguous release " + version);
      const entry = await catalog.entry(client, tag, "refresh");
      const { files, archive, update } = entry;
      const asset = files.archive;
      const cached = retained.has(version)
        ? await cachedArchive(rule, cache, version, asset.digest, local, asset.size) : undefined;
      if (archive && update) {
        assertNoLocalConflict(local.byName, { name: rule.name, version, integrity: archive.integrity });
        if (cached) catalog.verify(entry, cached);
        cache.stageMetadata(key, version, update);
      } else {
        // A legacy release has no metadata asset. Derive it again without
        // importing the body or changing the archive retention policy.
        if (!cached) archives++;
        const checked = cached ?? (await catalog.download(client, version, entry, local)).archive;
        cache.stageMetadata(key, version, derivedMetadata(checked, files));
      }
    }
    cache.commitMetadata(key, true, catalog.validation.assertCurrent);
    return { name: rule.name, versions: tags.size, archives };
  } finally { cache.clearMetadataStaging(); }
}

export async function runRefresh(args: string[], cwd: string) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    config: { type: "string", multiple: true }
  } });
  if (positionals.length > 1) throw new Error(refreshUsage);
  const options = await cachedOptions(await resolveStartCommandOptions((values.config ?? []).map(file => "--config=" + file), cwd));
  const { releases, importDirectory, imports } = await loadRegistryRouting(options);
  const rules = [...releases.values()].filter(rule => !positionals.length || rule.name === positionals[0].toLowerCase());
  if (!rules.length) throw new Error("No matching githubReleases package.");
  const local = await loadLocalPackages(options.localDir, { directory: importDirectory, archives: imports });
  const client = new GitHubReleases(await githubToken());
  const cache = await ReleaseCache.open(options);
  const results = [];
  const failures: string[] = [];
  try {
    for (const rule of rules) {
      try { results.push(await refreshPackage(rule, client, cache, local)); }
      catch (error) {
        failures.push(rule.name + ": " + (error instanceof Error ? error.message : "unknown error"));
      }
    }
  } finally { cache.close(); }
  if (failures.length) {
    throw new Error("Metadata refresh failed for " + failures.join(", ") + ". Unverified updates were not published.");
  }
  return results;
}
