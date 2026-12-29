import path from "node:path";
import { eligibleRelease, type ReleasePolicy } from "./github-release-policy";
import { invalidLockfile, type LockedPackage } from "./inspection-lock";
import { compatibleLockIntegrity, type LockIntegrity } from "./lock-integrity";
import { readImpactLock } from "./policy-impact";
import { readProjects } from "./policy-projects";
import { describe, diagnostic, githubProblem, type Diagnostic, type ReleaseProblem } from "./release-findings";
import type { ReleaseProjection } from "./release-projection";

type Availability = "AVAILABLE" | "MISSING" | "BLOCK" | "ERROR";
type Outcome = { status: "AVAILABLE" } | ({ status: Exclude<Availability, "AVAILABLE"> } & Diagnostic);
type Comparison = {
  name: string; version: string; before: Outcome; after: Outcome;
  change: "LOST" | "GAINED" | "EXISTING" | "UNCHANGED" | "UNKNOWN";
};
type Project = Partial<Diagnostic> & {
  name: string; status: "IMPACT" | "OK" | "EXISTING" | "ERROR"; packages: Comparison[];
};

function unavailable(issue: ReleaseProblem): Outcome {
  const missing = issue.reasonCode === "GITHUB_ARCHIVE_MISSING";
  const { reasonCode, reason, suggestions } = issue;
  return { status: issue.status === "ERROR" ? "ERROR" : missing ? "MISSING" : "BLOCK", reasonCode, reason, suggestions };
}

// Model a new machine, not the publisher's caches, grants, .npmrc or routes.
// Look only at packages in this release. The policy is unchanged on both sides.
async function availability(projection: ReleaseProjection, rule: ReleasePolicy, version: string,
  integrity: LockIntegrity | undefined, after: boolean): Promise<Outcome> {
  if (rule.suspended?.has(version)) {
    return { status: "BLOCK", ...diagnostic("VERSION_SUSPENDED", "Internal version suspended by shared policy.") };
  }
  if (!eligibleRelease(rule, version)) {
    return { status: "BLOCK", ...diagnostic("GITHUB_POLICY_BLOCK", "Locked version outside the configured release ranges.") };
  }
  try {
    const { tags, candidates, failure } = await projection.select(rule, after);
    if (failure?.status === "ERROR") return unavailable(failure);
    const tag = candidates.get(version);
    if (tag === undefined) {
      return { status: "MISSING", ...(tags.some(item => item.version === version)
        ? diagnostic("GITHUB_NOT_SELECTED", "Locked version not selected on first startup.")
        : diagnostic("GITHUB_RELEASE_MISSING", "No published release for the locked version.")) };
    }
    if (failure) return unavailable(failure);
    const listing = await projection.listed(rule, tag);
    if ("status" in listing) return unavailable(listing);
    // Apply known hashes symmetrically when both views refer to identical bytes.
    const digest = "files" in listing ? listing.files.archive.digest : listing.proposed.digest;
    const local = projection.proposed.get(rule.name)!;
    const matches = digest === local.digest ? local.matchesIntegrity : undefined;
    const descriptor = "files" in listing && listing.verified;
    const hash = descriptor ? Buffer.from(descriptor.integrity.slice(7), "base64").toString("base64url") : undefined;
    if (integrity !== undefined && !(matches ? matches(integrity) : compatibleLockIntegrity(integrity, digest, hash))) {
      return { status: "BLOCK", ...diagnostic("GITHUB_INTEGRITY_MISMATCH", "Invalid or conflicting lockfile integrity.") };
    }
    return { status: "AVAILABLE" };
  } catch (error) {
    return unavailable(githubProblem(error));
  }
}

async function compare(projection: ReleaseProjection, rule: ReleasePolicy, version: string,
  integrity: LockIntegrity | undefined): Promise<Comparison> {
  const before = await availability(projection, rule, version, integrity, false);
  const after = await availability(projection, rule, version, integrity, true);
  const change = before.status === "ERROR" || after.status === "ERROR" ? "UNKNOWN" : before.status === "AVAILABLE"
    ? after.status === "AVAILABLE" ? "UNCHANGED" : "LOST"
    : after.status === "AVAILABLE" ? "GAINED" : "EXISTING";
  return { name: rule.name, version, before, after, change };
}

export async function releaseProjects(projection: ReleaseProjection, rules: ReadonlyMap<string, ReleasePolicy>,
  list: Awaited<ReturnType<typeof readProjects>>, directory: string) {
  const projects: Project[] = [];
  const summary = { total: list.length, affected: 0, errors: 0 };
  for (const project of list) {
    projection.assertCurrent();
    const { name } = project;
    let locked: LockedPackage[];
    try {
      locked = await readImpactLock(path.resolve(directory, project.lockfile));
    } catch {
      projects.push({ name, status: "ERROR", packages: [], ...diagnostic("LOCKFILE_INVALID", invalidLockfile) });
      summary.errors++;
      continue;
    }
    const distinct = new Map<string, Comparison>();
    for (const row of locked) {
      if (row.kind !== "registry" || !row.version || !projection.proposed.has(row.name)) continue;
      const item = await compare(projection, rules.get(row.name)!, row.version, row.integrity);
      // Retain differing outcomes for duplicate versions with conflicting
      // integrity constraints, but never expose their lockfile values.
      distinct.set(JSON.stringify(item), item);
    }
    const packages = [...distinct.values()];
    const affected = packages.some(item => item.change === "LOST");
    const error = packages.some(item => item.change === "UNKNOWN");
    const existing = packages.some(item => item.change === "EXISTING");
    if (affected) summary.affected++;
    if (error) summary.errors++;
    projects.push({ name, packages, status: error ? "ERROR" : affected ? "IMPACT" : existing ? "EXISTING" : "OK" });
  }
  return { projects, summary };
}

export function releaseProjectLines({ projects, summary }: Awaited<ReturnType<typeof releaseProjects>>) {
  const lines = projects.flatMap(project => [
    project.status + " " + project.name,
    ...describe(project),
    ...project.packages.flatMap(item => [
      "  " + item.change + " " + item.name + "@" + item.version + " " + item.before.status + " -> " + item.after.status,
      ...(item.before.status === "AVAILABLE" ? [] : ["  Before", ...describe(item.before)]),
      ...(item.after.status === "AVAILABLE" ? [] : ["  After", ...describe(item.after)])
    ])
  ]);
  return [...lines, "Projects affected: " + summary.affected + "/" + summary.total + " (errors: " + summary.errors + ")"];
}
