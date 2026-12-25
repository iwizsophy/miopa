import npa from "npm-package-arg";
import semver from "semver";
import { GitHubReleases, githubToken } from "./github-releases";
import {
  MissingReleaseArchive, releaseCandidates, selectAsset, startupTags,
  type ReleasePolicy, type ReleaseTag
} from "./github-release-policy";
import type { LocalArchive } from "./local-packages";
import { isInstallablePackageName } from "./package-name";
import { loadPackageSources, matchPackageSource } from "./package-sources";
import type { PolicyDocument } from "./policy-document";
import { releaseFiles } from "./release-metadata";

type Manifest = LocalArchive["manifest"];
type Kind = "dependencies" | "optionalDependencies" | "peerDependencies";
type Check = {
  parent: string; kind: Kind; optional: boolean; name: string; alias?: string; range?: string;
  status: "PASS" | "FAIL" | "WARN" | "REVIEW" | "ERROR"; version?: string; reason?: string;
};

// Only consider versions a fresh workstation could see. During a joint release
// the proposed tag can also displace an older startup-only version.
async function available(rule: ReleasePolicy, range: string, proposed: ReleaseTag | undefined,
  connect: () => Promise<GitHubReleases>): Promise<string | undefined> {
  const client = await connect();
  const published = await client.tags(rule.repository);
  // Rechecking the exact tag is idempotent. A different spelling (e.g.
  // v2.0.0 vs 2.0.0) creates an ambiguous version for the client.
  const tags = proposed && !published.some(tag => tag.tagName === proposed.tagName)
    ? [...published, proposed] : published;
  const candidates = releaseCandidates(rule, rule.onDemand ? tags : startupTags(rule, tags));
  const matches = [...candidates.keys()].filter(v => semver.satisfies(v, range)).sort(semver.rcompare);
  if (!rule.onDemand) {
    // Startup commits the selected batch atomically. Even an unrelated bad
    // retained version prevents a fresh client from receiving this package.
    if (!matches.length || [...candidates.values()].includes(null)) return;
    for (const tag of candidates.values()) {
      if (tag && tag.version !== proposed?.version && !await listed(client, rule, tag)) return;
    }
    return matches[0];
  }
  for (const version of matches) {
    const tag = candidates.get(version);
    if (!tag) continue;
    if (version === proposed?.version || await listed(client, rule, tag)) return version;
  }
}

async function listed(client: GitHubReleases, rule: ReleasePolicy, tag: ReleaseTag) {
  const assets = await client.assets(rule.repository, tag).catch(error => {
    if (error instanceof MissingReleaseArchive) return [];
    throw error;
  });
  try {
    if (rule.onDemand) releaseFiles(rule, tag.version, assets);
    else selectAsset(rule, tag.version, assets);
    return true;
  } catch {
    // A missing, invalid or ambiguous asset cannot satisfy this dependency.
    return false;
  }
}

function optionalPeer(manifest: Manifest, key: string) {
  const meta = manifest.peerDependenciesMeta as Record<string, { optional?: unknown }> | undefined;
  return meta?.[key]?.optional === true;
}

export async function checkReleaseDependencies(manifests: ReadonlyMap<string, Manifest>,
  rules: ReadonlyMap<string, ReleasePolicy>, doc: PolicyDocument, tagName: string) {
  const sources = loadPackageSources(doc.packageSources, []);
  const internal = (name: string) => rules.has(name) || matchPackageSource(sources, name) !== undefined;
  const results: Check[] = [];
  let client: Promise<GitHubReleases> | undefined;
  const connect = () => client ??= githubToken().then(token => new GitHubReleases(token));

  // Metadata validation already established string-valued dependency maps.
  // Never follow a registry, repository or URL supplied by the manifest.
  for (const [parent, manifest] of manifests) {
    for (const kind of ["dependencies", "optionalDependencies", "peerDependencies"] as const) {
      for (const [key, spec] of Object.entries((manifest[kind] ?? {}) as Record<string, string>)) {
        if (kind === "dependencies" && Object.hasOwn(manifest.optionalDependencies ?? {}, key)) continue;
        const optional = kind === "optionalDependencies" || (kind === "peerDependencies" && optionalPeer(manifest, key));
        const alias = key.toLowerCase();
        const entry: Check = { parent, kind, optional, name: alias, status: optional ? "WARN" : "FAIL" };
        let range = spec.trim() || "*";
        if (!isInstallablePackageName(key)) {
          results.push({ ...entry, name: "(invalid)", reason: "Invalid dependency name." });
          continue;
        }
        if (/^npm:/i.test(range)) {
          try {
            const parsed = npa.resolve(key, range);
            if (parsed.type !== "alias" || !parsed.subSpec.name) throw new Error();
            entry.alias = alias;
            entry.name = parsed.subSpec.name.toLowerCase();
            range = parsed.subSpec.rawSpec;
          } catch {
            results.push({ ...entry, reason: "Invalid npm alias." });
            continue;
          }
          if (entry.name !== alias && internal(alias)) {
            results.push({ ...entry, reason: "An assigned name cannot alias another package." });
            continue;
          }
        }
        if (!internal(entry.name)) continue;
        if (!range || !semver.validRange(range)) {
          results.push({ ...entry, reason: "Expected a SemVer range for an internal dependency." });
          continue;
        }
        entry.range = range;
        const rule = rules.get(entry.name);
        if (!rule) {
          results.push({ ...entry, status: optional ? "WARN" : "REVIEW",
            reason: "No GitHub mapping. Check the assigned source separately." });
          continue;
        }
        try {
          const sibling = manifests.get(entry.name);
          const proposed = sibling && { id: 0, version: sibling.version, tagName };
          const version = await available(rule, range, proposed, connect);
          results.push(version ? { ...entry, status: "PASS", version }
            : { ...entry, reason: "No matching version with an unambiguous release archive." });
        } catch {
          results.push({ ...entry, status: "ERROR", reason: "Could not inspect GitHub releases. Check access and connectivity." });
        }
      }
    }
  }
  return results;
}
