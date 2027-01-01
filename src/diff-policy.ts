import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import npa from "npm-package-arg";
import semver from "semver";
import { parseDocument } from "yaml";
import { evaluatePackageVersion, getPackageEntry, hasPassRule, parseAllowlist, pinnedIntegrity } from "./allowlist";
import { registryUrl } from "./client-routing";
import { parseConfigFile } from "./config";
import type { Review } from "./diff-dependencies";
import { requireObject, type Settings } from "./doctor-client";
import { releasePolicies, releaseSettings } from "./github-release-policy";
import { reservations, reservationReviews } from "./name-reservations";
import { normalizeRegistryUrl } from "./npmrc";
import { isRegistryPackageName } from "./package-name";
import { loadPackageSources } from "./package-sources";
import type { PolicyDocument } from "./policy-document";
import { policySource } from "./policy-source";
import { securityPolicy, type SecurityPolicy } from "./security-policy";
import type { Allowlist, AllowlistPackageEntry, StartCommandOptions } from "./types";

type ReadSnapshot = (file: string) => Promise<string | undefined>;

function controls(config: Pick<StartCommandOptions, "packageSources" | "githubReleases" | "security" | "unreserve">) {
  const sources = loadPackageSources(config.packageSources, []);
  const releases = new Map([...releasePolicies(config.githubReleases)].map(([key, rule]) =>
    [key, releaseSettings(rule)] as const));
  return { sources, releases, security: securityPolicy(config.security), unreserve: config.unreserve };
}

// Compare only versioned settings. Do not expand environment variables or read user-level defaults.
async function snapshot(server: string, configFile: string, read: ReadSnapshot) {
  const config = parseConfigFile((await read(configFile)) ?? "{}", "Miopa config");
  const mode = config.mode ?? "enforce";
  if (!["enforce", "record", "through"].includes(mode)) throw new Error();
  if (config.port !== undefined && (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535)) throw new Error();

  const allowlistPath = path.resolve(server, config.allowlistPath ?? "miopa.allowlist.json");
  const text = await read(allowlistPath);
  const allowlist = text === undefined ? undefined : await parseAllowlist(text);
  if (allowlist && !Object.keys(allowlist.packages).every(isRegistryPackageName)) throw new Error();
  return {
    mode, ...controls(config), allowlist, allowlistPath,
    sharedPolicy: config.sharedPolicy && policySource(config.sharedPolicy),
    upstream: config.upstreamRegistry && normalizeRegistryUrl(config.upstreamRegistry),
    localDir: config.localDir && path.resolve(server, config.localDir)
  };
}

function compareSecurity(old: SecurityPolicy | undefined, next: SecurityPolicy | undefined, changes: Review[]) {
  if (!old) return;
  const previous = old.malware;
  const current = next?.malware;
  if (previous && (!current || (previous.action === "block" && current.action === "warn") ||
      current.maxAgeHours > previous.maxAgeHours || current.refreshHours > previous.refreshHours ||
      (current.historyDays ?? 30) < (previous.historyDays ?? 30))) {
    changes.push({ code: "OSV_WEAKENED", subject: "security.malware", reason: "OSV protection or history retention was reduced." });
  }
  if (old.minimumMs > (next?.minimumMs ?? 0) ||
      (old.minimumMs && next?.minimumMs && [...next.exceptions].some(spec => !old.exceptions.has(spec)))) {
    changes.push({ code: "RELEASE_AGE_WEAKENED", subject: "security.releaseAge", reason: "Shorter waiting period or new exemption." });
  }
  for (const [name, range] of old.denylist) {
    const blocked = next?.denylist.get(name);
    if (!blocked || !semver.subset(range.raw, blocked.raw, { includePrerelease: true })) {
      changes.push({ code: "DENYLIST_WEAKENED", subject: name, reason: "Previously blocked versions may be permitted." });
    }
  }
}

function expanded(old: Allowlist | undefined, name: string, entry: AllowlistPackageEntry) {
  const previous = getPackageEntry(old, name);
  if (hasPassRule(previous)) return false;
  // Pins use exact string equality; a pass also admits prereleases excluded by a '*' range.
  // Combining independent rules with "||" lets node-semver collapse a
  // wildcard and silently lose separately approved prerelease alternatives.
  const ranges = (previous?.manual ?? []).flatMap(rule => rule.kind === "range" ? [rule.value] : []);
  return [...entry.generated, ...(entry.manual ?? [])].some(rule => {
    if (rule.kind === "pass") return true;
    if (rule.kind === "pin") return !evaluatePackageVersion(old, name, rule.value).allowed;
    return new semver.Range(rule.value).set.some(alternative => {
      const spec = alternative.join(" ") || "*";
      return !ranges.some(range => semver.subset(spec, range));
    });
  });
}

function comparePinnedIntegrity(
  old: Allowlist | undefined, next: Allowlist | undefined, name: string, changes: Review[], sharedReview = false
) {
  const previous = getPackageEntry(old, name);
  if (!previous) return;
  // A pass or range can still grant a version after its exact pin disappears.
  // Compare pins independently of which rule grants the version on either side.
  const checked = new Set<string>();
  for (const rule of [...(previous.manual ?? []), ...previous.generated]) {
    if (rule.kind !== "pin" || !rule.integrity || checked.has(rule.value)) continue;
    checked.add(rule.value);
    if (!sharedReview && !evaluatePackageVersion(next, name, rule.value).allowed) continue;
    const current = pinnedIntegrity(next, name, rule.value);
    if (current !== rule.integrity) {
      changes.push({
        code: "ALLOWLIST_INTEGRITY", subject: name + "@" + rule.value,
        reason: current ? "Approved archive digest changed." : "Archive digest no longer required."
      });
    }
  }
  // A new hash can prevent delivery even if both lists grant the version.
  // The regular project diff reports relaxations only.
  const candidate = sharedReview && getPackageEntry(next, name);
  if (!candidate) return;
  for (const rule of [...(candidate.manual ?? []), ...candidate.generated]) {
    if (rule.kind !== "pin" || !rule.integrity || checked.has(rule.value)) continue;
    checked.add(rule.value);
    if (evaluatePackageVersion(old, name, rule.value).allowed) {
      changes.push({ code: "ALLOWLIST_INTEGRITY", subject: name + "@" + rule.value,
        reason: "A previously allowed version now requires an approved archive digest." });
    }
  }
}

function compareControls(old: ReturnType<typeof controls>, next: ReturnType<typeof controls>, changes: Review[]) {
  for (const name of new Set([...old.sources.keys(), ...next.sources.keys()])) {
    if (String(old.sources.get(name)) !== String(next.sources.get(name))) {
      changes.push({ code: "PACKAGE_SOURCE_CHANGED", subject: name, reason: "Package source assignment changed." });
    }
  }
  for (const name of new Set([...old.releases.keys(), ...next.releases.keys()])) {
    if (!isDeepStrictEqual(old.releases.get(name), next.releases.get(name))) {
      changes.push({ code: "GITHUB_RELEASES_CHANGED", subject: name, reason: "GitHub Releases policy changed." });
    }
  }
  changes.push(...reservationReviews(reservations(old.sources, old.releases.keys()),
    reservations(next.sources, next.releases.keys()), next.sources, next.unreserve, old.unreserve));
  compareSecurity(old.security, next.security, changes);
}

export function compareSharedPolicy(previous: PolicyDocument | undefined, candidate: PolicyDocument): Review[] {
  if (!previous) {
    return [{ code: "POLICY_ADDED", subject: "policy", reason: "No policy file at this path in the base commit." }];
  }
  const changes: Review[] = [];
  compareControls(controls(previous), controls(candidate), changes);
  const before = previous.suspendedVersions ?? {};
  const after = candidate.suspendedVersions ?? {};
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    for (const version of new Set([...Object.keys(before[name] ?? {}), ...Object.keys(after[name] ?? {})])) {
      const oldReason = before[name]?.[version]?.reason;
      const newReason = after[name]?.[version]?.reason;
      if (oldReason === newReason) continue;
      const subject = name + "@" + version;
      if (!newReason) changes.push({ code: "VERSION_RESUMED", subject, reason: "Suspension removed. Verify the source and archive before resuming." });
      else if (!oldReason) changes.push({ code: "VERSION_SUSPENDED", subject, reason: "Delivery suspended. Run miopa release impact to review locked dependencies." });
      else changes.push({ code: "SUSPENSION_REASON_CHANGED", subject, reason: "Suspension reason changed." });
    }
  }
  if (previous.expiresAt && (!candidate.expiresAt || Date.parse(candidate.expiresAt) > Date.parse(previous.expiresAt))) {
    changes.push({ code: "EXPIRY_EXTENDED", subject: "expiresAt", reason: "Policy expiration extended or removed." });
  }

  const old = previous.allowlist;
  const next = candidate.allowlist;
  // An omitted shared list imposes no restriction. An empty one denies all registry versions.
  if (!old && next) {
    changes.push({ code: "ALLOWLIST_ENABLED", subject: "allowlist", reason: "New restrictions on registry versions." });
  } else if (old && !next) {
    changes.push({ code: "ALLOWLIST_REMOVED", subject: "allowlist", reason: "Shared allowlist no longer enforced." });
  }
  if (old) {
    for (const [name, entry] of Object.entries(next?.packages ?? {})) {
      if (expanded(old, name, entry)) {
        changes.push({ code: "ALLOWLIST_EXPANDED", subject: name, reason: "Allowlist may permit additional versions." });
      }
    }
    for (const [name, entry] of Object.entries(old.packages)) {
      if (next && expanded(next, name, entry)) {
        changes.push({ code: "ALLOWLIST_RESTRICTED", subject: name, reason: "Allowlist may exclude previously allowed versions." });
      }
      comparePinnedIntegrity(old, next, name, changes, true);
    }
  }
  return changes.sort((a, b) => a.code.localeCompare(b.code) || a.subject.localeCompare(b.subject));
}

function destination(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error();
  return /\$\{[^}]+\}/.test(value) ? value : registryUrl(value).href;
}

function npmRoutes(text: string) {
  // A client uses the last assignment. Miopa ignores self references when
  // selecting the upstream, so an earlier definition can still affect routing.
  const routes = new Map<string, [string, string][]>();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^[#;]/.test(trimmed)) continue;
    const index = trimmed.indexOf("=");
    const key = trimmed.slice(0, index < 0 ? undefined : index).trim().replace(/^(["'])(.*)\1$/, "$2");
    const normalized = key.toLowerCase();
    if (!/^(?:registry|@[^/:\s]+:registry|scope|replace-registry-host)$/.test(normalized)) continue;
    const value = trimmed.slice(index + 1).trim().replace(/\s+[;#].*$/, "").replace(/^(["'])(.*)\1$/, "$2");
    if (index < 0 || !value) throw new Error();
    const assignments = routes.get(normalized) ?? [];
    assignments.push([key, normalized.endsWith("registry") ? destination(value) : value]);
    routes.set(normalized, assignments);
  }
  return routes;
}

function dependencySpecs(value: unknown) {
  const specs = new Map<string, string>();
  if (value === undefined) return specs;
  for (const [key, spec] of Object.entries(requireObject(value, "pnpm workspace"))) {
    if (!key.trim() || typeof spec !== "string" || !spec.trim()) throw new Error();
    specs.set(key, spec.trim());
  }
  return specs;
}

function catalogSources(settings: Settings) {
  const sources = new Map<string, string>();
  function inspect(catalog: string, value: unknown) {
    for (const [name, spec] of dependencySpecs(value)) {
      if (!isRegistryPackageName(name)) throw new Error();
      try {
        if (["version", "range", "tag"].includes(npa.resolve(name, spec).type)) continue;
      } catch {
        // pnpm named registries and other custom protocols are unknown to npm.
        // Keep these references for review without resolving or printing them.
      }
      sources.set(JSON.stringify([catalog, name]), spec);
    }
  }
  inspect("catalog", settings.catalog);
  if (settings.catalogs !== undefined) {
    for (const [name, entries] of Object.entries(requireObject(settings.catalogs, "catalogs"))) {
      inspect("catalogs." + name, entries);
    }
  }
  return sources;
}

function routing(file: string, text: string) {
  if (file === ".npmrc") return { routes: npmRoutes(text) };
  const doc = parseDocument(text);
  if (doc.errors.length || doc.warnings.length) throw new Error();
  const settings = doc.contents === null ? {} : requireObject(doc.toJS(), "pnpm workspace");
  // Both pnpm formats are supported: scope -> URL and URL -> { scopes, prefix }.
  const routes = new Map<string, string>();
  for (const [key, value] of Object.entries(settings)) {
    if (key === "registry" || /^@[^/:\s]+:registry$/.test(key)) routes.set(key, destination(value));
    if (key !== "registries" && key !== "namedRegistries") continue;
    for (const [name, entry] of Object.entries(requireObject(value, key))) {
      if (key === "namedRegistries" || typeof entry === "string") {
        routes.set(key + ":" + name, destination(entry));
        continue;
      }
      const { scopes, prefix } = requireObject(entry, key);
      const url = destination(name);
      if (prefix !== undefined) {
        if (typeof prefix !== "string" || !prefix) throw new Error();
        routes.set("prefix:" + prefix, url);
      }
      if (scopes !== undefined) {
        if (!Array.isArray(scopes)) throw new Error();
        for (const scope of scopes) {
          if (typeof scope !== "string" || !scope) throw new Error();
          routes.set("scope:" + scope, url);
        }
      }
    }
  }
  return { routes, overrides: dependencySpecs(settings.overrides), catalogs: catalogSources(settings) };
}

export async function comparePolicy(
  project: string, serverDir: string, configFile: string, before: ReadSnapshot, after: ReadSnapshot
): Promise<Review[]> {
  const changes: Review[] = [];
  try {
    const old = await snapshot(serverDir, configFile, before);
    const next = await snapshot(serverDir, configFile, after);
    if (old.mode === "enforce" && next.mode !== "enforce") {
      changes.push({ code: "ENFORCE_DISABLED", subject: "mode", reason: "Allowlist enforcement was disabled." });
    }
    const previousPolicy = old.sharedPolicy;
    const currentPolicy = next.sharedPolicy;
    if (previousPolicy?.repository !== currentPolicy?.repository || previousPolicy?.ref !== currentPolicy?.ref ||
        previousPolicy?.path !== currentPolicy?.path) {
      changes.push({ code: "SHARED_POLICY_CHANGED", subject: "sharedPolicy", reason: "Shared policy source added, changed or removed." });
    } else if (previousPolicy && currentPolicy && (currentPolicy.refreshMinutes > previousPolicy.refreshMinutes ||
        currentPolicy.maxAgeHours > previousPolicy.maxAgeHours)) {
      changes.push({ code: "SHARED_POLICY_CHANGED", subject: "sharedPolicy", reason: "Shared policy refresh interval or maximum age increased." });
    }
    if (previousPolicy && currentPolicy && (!!previousPolicy.requireSignature !== !!currentPolicy.requireSignature ||
        !isDeepStrictEqual(previousPolicy.trustedKeys, currentPolicy.trustedKeys))) {
      changes.push({ code: "SHARED_POLICY_CHANGED", subject: "sharedPolicy", reason: "Shared policy signature requirement or trusted keys changed." });
    }
    if (previousPolicy && currentPolicy && !!previousPolicy.requireAttestation !== !!currentPolicy.requireAttestation) {
      changes.push({ code: "SHARED_POLICY_CHANGED", subject: "sharedPolicy", reason: "Shared release attestation requirement changed." });
    }
    if (old.upstream !== next.upstream) {
      changes.push({ code: "UPSTREAM_CHANGED", subject: "upstreamRegistry", reason: "Default upstream registry changed." });
    }
    if (old.localDir !== next.localDir) {
      changes.push({ code: "LOCAL_DIR_CHANGED", subject: "localDir", reason: "Local archive directory changed." });
    }
    compareControls(old, next, changes);
    if (old.allowlistPath !== next.allowlistPath) {
      changes.push({ code: "ALLOWLIST_PATH_CHANGED", subject: "allowlistPath", reason: "Allowlist file selection changed." });
    }
    for (const [name, entry] of Object.entries(next.allowlist?.packages ?? {})) {
      if (expanded(old.allowlist, name, entry)) {
        changes.push({ code: "ALLOWLIST_EXPANDED", subject: name, reason: "Allowlist may permit additional versions." });
      }
      if (next.allowlist) comparePinnedIntegrity(old.allowlist, next.allowlist, name, changes);
    }
    for (const dir of new Set([project, serverDir])) {
      for (const file of [".npmrc", "pnpm-workspace.yaml"]) {
        const fullPath = path.join(dir, file);
        const subject = (dir === project ? "project/" : "server/") + file;
        const previous = routing(file, await before(fullPath) ?? "");
        const current = routing(file, await after(fullPath) ?? "");
        if (!isDeepStrictEqual(previous.routes, current.routes)) {
          changes.push({ code: "REGISTRY_CHANGED", subject, reason: "Registry routing changed." });
        }
        if (!isDeepStrictEqual(previous.overrides, current.overrides)) {
          changes.push({ code: "OVERRIDES", subject, reason: "Dependency overrides changed." });
        }
        if (!isDeepStrictEqual(previous.catalogs, current.catalogs)) {
          changes.push({ code: "DIRECT_SPEC", subject, reason: "Catalog source reference changed." });
        }
      }
    }
    return changes;
  } catch {
    // Parsing errors can contain credentials, raw config values or absolute paths.
    throw new Error("Could not compare registry or policy settings.");
  }
}
