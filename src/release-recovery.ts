import semver from "semver";
import { readReviewFile } from "./diff-git";
import { releasePolicies, type ReleasePolicy } from "./github-release-policy";
import type { LockedPackage, LockEdge } from "./inspection-lock";
import { loadPackageSources, matchPackageSource } from "./package-sources";
import { parsePolicy, policyReadOptions } from "./policy-document";
import { githubProblem } from "./release-findings";
import { ReleaseProjection } from "./release-projection";

type Reference = { dependencyPath: string[]; range?: string };
export type Recovery = Reference & { candidate?: string; satisfiesRange?: boolean; suggestion: string };

function display(row: LockedPackage, alias?: string) {
  const id = row.name + (row.version && semver.valid(row.version) === row.version ? "@" + row.version : "");
  return alias && alias !== row.name ? id + " (alias " + alias + ")" : id;
}

// Use the lock's resolved edges, including hoisted dependencies. One shortest
// known path to each parent is enough. Never infer a range from a resolved pin.
export function references(matches: LockedPackage[], edges: LockEdge[]): Reference[] {
  const children = new Map<string, LockEdge[]>();
  const reached = new Map<string, LockEdge>();
  const queue: LockEdge[] = [];
  const visit = (edge: LockEdge) => {
    const key = edge.childContext ?? edge.child.location;
    if (reached.has(key)) return;
    reached.set(key, edge);
    queue.push(edge);
  };
  for (const edge of edges) {
    if (!edge.parent) visit(edge);
    else {
      const key = edge.parentContext ?? edge.parent.location;
      const list = children.get(key) ?? [];
      list.push(edge);
      children.set(key, list);
    }
  }
  for (const edge of queue) {
    for (const next of children.get(edge.childContext ?? edge.child.location) ?? []) visit(next);
  }

  const targets = new Map(matches.map(row => [JSON.stringify([row.location, row.alias ?? row.name]), row]));
  const seen = new Set<string>();
  const result = new Map<string, Reference>();
  for (const { child, parent, parentContext, alias, requirement } of edges) {
    const key = JSON.stringify([child.location, alias]);
    if (!targets.has(key)) continue;
    seen.add(key);
    const dependencyPath = [display(child, alias)];
    let current = parent;
    let context = parentContext;
    // Bound output even when reviewing a deep or cyclic lock.
    while (current && dependencyPath.length < 64) {
      const previous = reached.get(context ?? current.location);
      dependencyPath.unshift(display(current, previous?.alias));
      current = previous?.parent;
      context = previous?.parentContext;
    }
    if (current) dependencyPath.unshift("...");
    const spec = requirement?.replace(/^npm:(?:@[^/]+\/)?[^@]+@/i, "");
    const range = spec && semver.validRange(spec) && semver.satisfies(child.version!, spec)
      ? spec.replace(/\s+/g, " ") : undefined;
    const ref = { dependencyPath, range };
    result.set(JSON.stringify(ref), ref);
  }
  for (const [key, row] of targets) {
    if (!seen.has(key)) {
      const ref = { dependencyPath: [display(row, row.alias)] };
      result.set(JSON.stringify(ref), ref);
    }
  }
  return [...result.values()];
}

export async function suspensionPreview(file: string, name: string, version: string) {
  const text = await readReviewFile(file, policyReadOptions);
  if (!text) throw new Error();
  const doc = await parsePolicy(text);
  const assertCurrent = () => {
    if (doc.expiresAt && Date.now() >= Date.parse(doc.expiresAt)) throw new Error();
  };
  assertCurrent();
  const rule = releasePolicies(doc.githubReleases, doc.suspendedVersions).get(name);
  // GitHub release mappings only serve stable versions. Manual archives
  // may also contain prereleases, which the shared policy can suspend.
  if (rule && semver.prerelease(version)) throw new Error();
  if (!rule && matchPackageSource(loadPackageSources(doc.packageSources, []), name) !== "local") throw new Error();
  // The preview never edits the candidate or the local policy cache.
  if (rule) rule.suspended = new Set([...(rule.suspended ?? []), version]);
  const projection = new ReleaseProjection(new Map(), "", assertCurrent);
  let selection: ReturnType<ReleaseProjection["select"]> | undefined;
  let error: string | undefined;
  const results = new Map<string, Promise<boolean>>();

  async function replacement(release: ReleasePolicy, range?: string) {
    selection ??= projection.select(release, false);
    const { candidates, failure } = await selection;
    if (failure) {
      error = failure.reasonCode;
      return;
    }
    const versions = [...candidates.keys()].sort(semver.rcompare);
    // Prefer the newest compatible release. If all require a change, make
    // that explicit. Share listing checks across ranges and projects.
    const ordered = range ? [...versions.filter(v => semver.satisfies(v, range)), ...versions.filter(v => !semver.satisfies(v, range))] : versions;
    for (const v of ordered) {
      let available = results.get(v);
      if (!available) {
        available = projection.listed(release, candidates.get(v)!).then(listing => {
          if ("status" in listing && listing.status === "ERROR") error = listing.reasonCode;
          return "files" in listing;
        });
        results.set(v, available);
      }
      if (await available) return v;
      if (error) return;
    }
  }

  async function recover(ref: Reference): Promise<Recovery> {
    if (!rule) return { ...ref, suggestion: "Check the approved local archives and rebuild the lock with a permitted version." };
    let candidate: string | undefined;
    try {
      if (!error) candidate = await replacement(rule, ref.range);
    } catch (cause) { error = githubProblem(cause).reasonCode; }
    if (!candidate) return { ...ref, suggestion: error ? "Resolve the GitHub listing error and repeat the simulation."
      : "No eligible replacement found. Publish a corrected release or await a reviewed resumption." };
    const satisfiesRange = ref.range ? semver.satisfies(candidate, ref.range) : undefined;
    const action = satisfiesRange === undefined ? "Check the original dependency constraint."
      : satisfiesRange ? "The declared range permits this candidate." : "Change the requirement or update the parent package first.";
    return { ...ref, candidate, satisfiesRange, suggestion: action + " Regenerate the lock and run miopa check --fresh-github." };
  }

  return { revision: doc.revision, assertCurrent, recover, get error() { return error; } };
}
