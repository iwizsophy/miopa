import type { SuspendedVersions } from "./policy-document";
import picomatch from "picomatch";
import semver from "semver";
import { isInstallablePackageName } from "./package-name";

export type GitHubReleaseRule = {
  repository: string;
  assetPattern: string;
  versionRange: string;
  keepLatest?: number;
  keepVersions?: string[];
  onDemand?: boolean;
  requireAttestation?: boolean;
  revalidateIntervalMinutes?: number;
  offlineGraceHours?: number;
};

export type ReleasePolicy = Required<GitHubReleaseRule> & {
  name: string;
  matchesAsset: (name: string) => boolean;
  suspended?: ReadonlySet<string>;
};

function validRange(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && semver.validRange(value) !== null;
}

export function validRepository(repository: unknown): repository is string {
  return typeof repository === "string" && /^[a-z\d-]+\/[a-z\d._-]+$/i.test(repository) &&
    ![".", ".."].includes(repository.split("/")[1]);
}

export function releasePolicies(input: unknown, suspendedVersions?: SuspendedVersions): Map<string, ReleasePolicy> {
  const rules = new Map<string, ReleasePolicy>();
  if (input === undefined) return rules;
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected an object for githubReleases.");
  for (const [key, value] of Object.entries(input)) {
    const name = key.toLowerCase();
    if (!isInstallablePackageName(key) || rules.has(name)) throw new Error("Invalid or duplicate githubReleases package: " + key);
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).some(k => !["repository", "assetPattern", "versionRange", "keepLatest", "keepVersions", "onDemand", "requireAttestation",
          "revalidateIntervalMinutes", "offlineGraceHours"].includes(k))) {
      throw new Error("Invalid githubReleases settings for " + key);
    }
    const { repository, assetPattern, versionRange, keepLatest = 3, keepVersions = [], onDemand = false, requireAttestation = false,
      revalidateIntervalMinutes = 5, offlineGraceHours = 72 } = value;
    if (!validRepository(repository)) throw new Error("Expected GitHub owner/repo for " + key);
    if (typeof assetPattern !== "string" || !assetPattern.trim() || /[\/\\\x00-\x1f]/.test(assetPattern)) {
      throw new Error("Expected an assetPattern matching a filename for " + key);
    }
    if (!validRange(versionRange)) throw new Error("Invalid versionRange for " + key);
    if (!Number.isSafeInteger(keepLatest) || keepLatest < 1) throw new Error("keepLatest must be a positive integer for " + key);
    if (!Array.isArray(keepVersions) || !keepVersions.every(validRange)) throw new Error("Invalid keepVersions for " + key);
    if (typeof requireAttestation !== "boolean") throw new Error("requireAttestation must be a boolean for " + key);
    if (typeof onDemand !== "boolean") throw new Error("onDemand must be a boolean for " + key);
    if (!Number.isInteger(revalidateIntervalMinutes) || revalidateIntervalMinutes < 0 || revalidateIntervalMinutes > 5) {
      throw new Error("revalidateIntervalMinutes must be an integer from 0 to 5 for " + key);
    }
    if (!Number.isInteger(offlineGraceHours) || offlineGraceHours < 0 || offlineGraceHours > 72) {
      throw new Error("offlineGraceHours must be an integer from 0 to 72 for " + key);
    }
    const matchesAsset = picomatch(assetPattern, { windows: false, nocase: false, nonegate: true });
    // An edit to the explanatory note alone must not trigger a new startup sync.
    const suspended = suspendedVersions && Object.hasOwn(suspendedVersions, name)
      ? new Set(Object.keys(suspendedVersions[name])) : undefined;
    rules.set(name, { name, ...(suspended && { suspended }), repository: repository.toLowerCase(), assetPattern, versionRange, keepLatest,
      // Retention and policy comparisons must agree across processes.
      keepVersions: [...new Set<string>(keepVersions)].sort(), onDemand, requireAttestation, revalidateIntervalMinutes, offlineGraceHours, matchesAsset });
  }
  return rules;
}

// Ignore the freshly compiled matcher
// when deciding whether to restart a source or report a configuration change.
export function releaseSettings({ matchesAsset, ...rule }: ReleasePolicy) {
  return rule;
}

export function protectedVersion(rule: ReleasePolicy, version: string): boolean {
  return rule.keepVersions.some(range => semver.satisfies(version, range));
}

export function eligibleRelease(rule: ReleasePolicy, version: string): boolean {
  const parsed = semver.parse(version);
  if (rule.suspended?.has(version) || !parsed || parsed.version !== version || parsed.prerelease.length) return false;
  return semver.satisfies(parsed, rule.versionRange) || protectedVersion(rule, version);
}

export function standardReleaseVersion(rule: ReleasePolicy, suffix: string): string | undefined {
  const basename = rule.name.slice(rule.name.lastIndexOf("/") + 1);
  const prefix = "/-/" + basename + "-";
  if (!rule.onDemand || !suffix.startsWith(prefix) || !suffix.endsWith(".tgz")) return undefined;
  const version = suffix.slice(prefix.length, -".tgz".length);
  return eligibleRelease(rule, version) ? version : undefined;
}

export function retainedVersions(rule: ReleasePolicy, versions: string[]): Set<string> {
  versions = versions.filter(version => !rule.suspended?.has(version));
  const protectedSet = new Set(versions.filter(version => protectedVersion(rule, version)));
  const tracking = versions.filter(version => !protectedSet.has(version) && semver.satisfies(version, rule.versionRange));
  return new Set([...protectedSet, ...tracking.sort(semver.rcompare).slice(0, rule.keepLatest)]);
}

export type ReleaseTag = { id: number; version: string; tagName?: string; immutable?: boolean; assets?: ReleaseAsset[] };

export function releaseCandidates(rule: ReleasePolicy, tags: ReleaseTag[]) {
  const candidates = new Map<string, ReleaseTag | null>();
  for (const tag of tags) {
    if (eligibleRelease(rule, tag.version)) candidates.set(tag.version, candidates.has(tag.version) ? null : tag);
  }
  return candidates;
}

export function startupTags(rule: ReleasePolicy, tags: ReleaseTag[]): ReleaseTag[] {
  tags = tags.filter(tag => !rule.suspended?.has(tag.version));
  const latest = semver.maxSatisfying(tags.map(tag => tag.version), rule.versionRange);
  return tags.filter(tag => tag.version === latest || protectedVersion(rule, tag.version));
}

export function selectReleases(rule: ReleasePolicy, tags: ReleaseTag[]): ReleaseTag[] {
  const selected = startupTags(rule, tags);
  if (new Set(selected.map(tag => tag.version)).size !== selected.length) throw new Error("Multiple release tags identify the same version.");
  if (!selected.length) throw new Error("No published stable release matches the configured versions.");
  return selected;
}

export type ReleaseAsset = { id: number; name: string; state: string; size: number; digest: string | null };
export type CheckedAsset = ReleaseAsset & { digest: string };

export class MissingReleaseArchive extends Error {
  constructor(message: string, readonly assetId?: number) { super(message); }
}

export function matchesReleaseArchive(rule: ReleasePolicy, file: string): boolean {
  return file.toLowerCase().endsWith(".tgz") && rule.matchesAsset(file);
}

export function selectAsset(rule: ReleasePolicy, version: string, assets: ReleaseAsset[]): CheckedAsset {
  const matches = assets.filter(asset => asset.state === "uploaded" && matchesReleaseArchive(rule, asset.name));
  if (!matches.length) throw new MissingReleaseArchive("Expected exactly one matching .tgz for " + version + ", found none.");
  if (matches.length > 1) throw new Error("Expected exactly one matching .tgz for " + version);
  return checkAsset(matches[0], version);
}

export function checkAsset(asset: ReleaseAsset, version: string): CheckedAsset {
  if (asset.state !== "uploaded" || !Number.isSafeInteger(asset.id) || asset.id < 1 || !Number.isSafeInteger(asset.size) || asset.size < 1 ||
      !asset.digest || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) throw new Error("Invalid asset size, ID or SHA-256 for " + version);
  return { ...asset, digest: asset.digest };
}
