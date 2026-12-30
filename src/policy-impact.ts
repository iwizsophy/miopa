import { extname } from "node:path";
import { readReviewFile } from "./diff-git";
import { eligibleRelease, releasePolicies } from "./github-release-policy";
import { invalidLockfile, parseInspectionLock, type LockedPackage, type LockEdge } from "./inspection-lock";
import { archiveIntegrity } from "./lock-integrity";
import { loadPackageSources, matchPackageSource } from "./package-sources";
import type { PolicyDocument } from "./policy-document";
import { sourceKey } from "./release-cache";
import { comparePin, RegistryRules } from "./registry-rules";
import { denylistBlock, publicNpm, securityPolicy } from "./security-policy";

export type Impact = { name: string; version: string; before: string; after: string };

// Compare only the shared constraints on a registry request. An ALLOW here
// says nothing about availability, client routing or stricter local settings.
// A lock URL can point at Miopa itself, so it cannot identify the upstream.
function evaluator(doc?: PolicyDocument) {
  const rules = new RegistryRules(undefined, doc?.allowlist);
  const security = securityPolicy(doc?.security);
  const releases = releasePolicies(doc?.githubReleases);
  const sources = new Map(loadPackageSources(doc?.packageSources, []));
  for (const name of releases.keys()) sources.set(name, "local");

  function route(name: string) {
    const release = releases.get(name);
    // On-demand resolution accepts versioned archive paths that a
    // startup-only resolver may no longer serve for the same source.
    return release ? JSON.stringify([sourceKey(release), release.onDemand]) : String(matchPackageSource(sources, name));
  }

  function decision({ name, alias, integrity }: LockedPackage, version: string) {
    if (doc?.suspendedVersions?.[name]?.[version]) return "BLOCK suspended";
    const source = matchPackageSource(sources, name);
    const aliasSource = alias && matchPackageSource(sources, alias);
    if (aliasSource && String(aliasSource) !== String(source)) return "REVIEW alias source";
    const release = releases.get(name);
    if (release) {
      if (!eligibleRelease(release, version)) return "BLOCK GitHub version";
      // Offline diffs can identify a new requirement but cannot establish
      // whether the locked release actually has matching evidence.
      return release.requireAttestation ? "REVIEW GitHub attestation" : "ALLOW GitHub";
    }
    if (source === "local") return "ALLOW local";
    if (rules.enforced && !rules.match(name, version)) return "BLOCK allowlist";

    const pin = rules.pin(name, version);
    const match = pin && comparePin(pin, archiveIntegrity(integrity));
    if (match === "conflict") return "BLOCK integrity";
    const review: string[] = [];
    if (match === "unknown") review.push("integrity");

    // Without an explicit assignment, .npmrc could still select a private
    // registry. Only an explicit public route makes a denylist hit certain.
    if (security && (!source || publicNpm(source))) {
      const checks: string[] = [];
      if (denylistBlock(security, name, version)) {
        if (source) return "BLOCK denylist";
        checks.push("denylist");
      }
      const days = doc?.security?.releaseAge?.minimumDays;
      if (days && !security.exceptions.has(name + "@" + version)) checks.push("age=" + days + "d");
      if (security.malware) checks.push("OSV=" + security.malware.action);
      if (checks.length && !source) review.push("public");
      review.push(...checks);
    }
    if (review.length) {
      if (match === "match") review.unshift("pinned");
      return "REVIEW " + review.join(" ");
    }
    if (pin) return "ALLOW pinned";
    return !source ? "ALLOW" : publicNpm(source) ? "ALLOW public" : "ALLOW assigned";
  }

  return { decision, route };
}

export async function readImpactText(lockfile: string) {
  try {
    if (![".json", ".yaml", ".yml"].includes(extname(lockfile).toLowerCase())) throw new Error();
    const content = await readReviewFile(lockfile);
    if (content === undefined) throw new Error();
    return content;
  } catch {
    throw new Error(invalidLockfile);
  }
}

export async function readImpactLock(lockfile: string, edges?: LockEdge[]): Promise<LockedPackage[]> {
  return parseInspectionLock(lockfile, await readImpactText(lockfile), "inspection", edges);
}

export function impactComparison(previous: PolicyDocument | undefined, next: PolicyDocument) {
  // Compile the two policies once, then read one project at a time.
  const before = evaluator(previous);
  const after = evaluator(next);
  return async (lockfile: string): Promise<Impact[]> => {
    const rows = await readImpactLock(lockfile);
    const changes = new Map<string, Impact>();
    for (const row of rows) {
      if (row.kind !== "registry" || !row.version) continue;
      const { name, version } = row;
      const impact = { name, version, before: before.decision(row, version), after: after.decision(row, version) };
      // A repository, asset selector or registry URL may change even if the
      // same version remains eligible. Compare identities without printing them.
      if (impact.before === impact.after && !impact.after.startsWith("BLOCK") && before.route(name) !== after.route(name)) {
        impact.after = "REVIEW source";
      }
      // Keep differing outcomes for the same version, e.g. conflicting hashes
      // in two installation paths. Never emit lock URLs, digests or paths.
      if (impact.before !== impact.after) changes.set(JSON.stringify(impact), impact);
    }
    return [...changes.keys()].sort().map(key => changes.get(key)!);
  };
}

export function policyImpact(lockfile: string, previous: PolicyDocument | undefined, next: PolicyDocument) {
  return impactComparison(previous, next)(lockfile);
}
