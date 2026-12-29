import semver from "semver";
import { validateUnreserve } from "./name-reservations";
import { parsePolicyJson } from "./policy-json";
import { releasePolicies, type GitHubReleaseRule } from "./github-release-policy";
import { isInstallablePackageName, isRegistryPackageName } from "./package-name";
import { loadPackageSources, matchPackageSource } from "./package-sources";
import { parseAllowlist } from "./allowlist";
import { mergeSecurity, mergeSources } from "./policy-merge";
import { maxPolicyBytes } from "./policy-source";
import { validTimestamp } from "./timestamp";
import type { Allowlist, StartCommandOptions } from "./types";

export const policyReadOptions = { maxBytes: maxPolicyBytes, preserveBOM: true } as const;

export type SuspendedVersions = Record<string, Record<string, { reason: string }>>;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validateSuspensions(input: unknown, assignments: StartCommandOptions["packageSources"]) {
  if (input === undefined) return;
  if (!record(input)) throw new Error();
  const sources = loadPackageSources(assignments, []);
  for (const [name, versions] of Object.entries(input)) {
    if (!isInstallablePackageName(name) || name !== name.toLowerCase() || matchPackageSource(sources, name) !== "local" ||
        !record(versions) || !Object.keys(versions).length) throw new Error();
    for (const [version, item] of Object.entries(versions)) {
      if (semver.valid(version) !== version || !record(item) || Object.keys(item).length !== 1 ||
          typeof item.reason !== "string" || !item.reason.trim() || item.reason.length > 240 ||
          /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(item.reason)) throw new Error();
    }
  }
}

export type PolicyDocument = {
  schemaVersion: 1;
  revision: number;
  suspendedVersions?: SuspendedVersions;
  unreserve?: string[];
  expiresAt?: string;
  security?: StartCommandOptions["security"];
  packageSources?: StartCommandOptions["packageSources"];
  githubReleases?: Record<string, Omit<GitHubReleaseRule, "keepLatest">>;
  allowlist?: Allowlist;
};

export async function parsePolicy(text: string): Promise<PolicyDocument> {
  try {
    if (Buffer.byteLength(text) > maxPolicyBytes) throw new Error();
    const doc = parsePolicyJson(text) as PolicyDocument;
    if (doc.schemaVersion !== 1 || !Number.isSafeInteger(doc.revision) || doc.revision < 1 ||
        Object.keys(doc).some(k => !["schemaVersion", "revision", "expiresAt", "unreserve", "suspendedVersions", "packageSources", "githubReleases", "security", "allowlist"].includes(k)) ||
        (doc.expiresAt !== undefined && !validTimestamp(doc.expiresAt)) ||
        (doc.packageSources === undefined && doc.githubReleases === undefined &&
          doc.security === undefined && doc.allowlist === undefined)) throw new Error();
    // Do not normalize the document in place. The raw bytes identify the
    // revision and history retention remains a workstation setting.
    const routes = sharedReleases({}, doc.githubReleases, mergeSources(undefined, doc.packageSources));
    validateSuspensions(doc.suspendedVersions, routes.packageSources);
    validateUnreserve(doc);
    mergeSecurity(undefined, doc.security);
    if (doc.allowlist !== undefined) {
      doc.allowlist = await parseAllowlist(JSON.stringify(doc.allowlist));
      // Registry lookups use canonical lower-case keys. Silently accepting a
      // mixed-case entry would make the reviewed grant impossible to match.
      for (const name of Object.keys(doc.allowlist.packages)) {
        if (!isRegistryPackageName(name) || name !== name.toLowerCase()) throw new Error();
      }
    }
    return doc;
  } catch {
    // Validation errors may include private package names or user input.
    throw new Error("Invalid shared policy. Check its schema, revision, expiration, sources, suspensions, security and allowlist.");
  }
}

export type EffectiveOptions = StartCommandOptions & {
  policyAllowlist?: Allowlist;
  policyRevision?: number;
  suspendedVersions?: SuspendedVersions;
  sharedReleaseNames?: ReadonlySet<string>;
};

// A shared release mapping owns its name. Reuse the same parser for startup,
// cached diagnostics and review, without mutating the signed-off JSON.
function sharedReleases(
  options: Pick<StartCommandOptions, "githubReleases" | "sharedPolicy">,
  input: PolicyDocument["githubReleases"], packageSources: StartCommandOptions["packageSources"]
) {
  if (input === undefined) return { packageSources };
  const rules = releasePolicies(input);
  const local = releasePolicies(options.githubReleases);
  const sources = new Map(loadPackageSources(packageSources, []));
  const sharedReleaseNames = new Set(rules.keys());
  for (const rule of Object.values(input)) {
    if (Object.hasOwn(rule, "keepLatest")) throw new Error("Set sharedPolicy.keepLatest on the workstation.");
  }
  for (const name of sharedReleaseNames) {
    if (local.has(name) || matchPackageSource(sources, name) instanceof URL) {
      throw new Error("Shared GitHub release conflicts with a configured package source.");
    }
    sources.set(name, "local");
  }
  const shared = Object.entries(input).map(([name, rule]) =>
    [name.toLowerCase(), { ...rule, keepLatest: options.sharedPolicy?.keepLatest,
      ...(options.sharedPolicy?.requireAttestation && { requireAttestation: true }) }]);
  return {
    packageSources: Object.fromEntries([...sources].map(([name, source]) => [name, String(source)])),
    githubReleases: { ...options.githubReleases, ...Object.fromEntries(shared) },
    sharedReleaseNames
  };
}

export function applyPolicy(options: StartCommandOptions, doc: PolicyDocument): EffectiveOptions {
  return {
    ...options,
    ...sharedReleases(options, doc.githubReleases, mergeSources(options.packageSources, doc.packageSources)),
    security: mergeSecurity(options.security, doc.security),
    policyAllowlist: doc.allowlist,
    suspendedVersions: doc.suspendedVersions,
    policyRevision: doc.revision
  };
}
