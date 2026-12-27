import npa from "npm-package-arg";
import semver from "semver";
import { eligibleRelease, type ReleasePolicy } from "./github-release-policy";
import { isInstallablePackageName } from "./package-name";
import { loadPackageSources, matchPackageSource } from "./package-sources";
import type { PolicyDocument } from "./policy-document";
import { diagnostic, githubProblem, problem, type Diagnostic, type ReleaseCode, type ReleaseProblem } from "./release-findings";
import type { Manifest, ReleaseProjection } from "./release-projection";

type Kind = "dependencies" | "optionalDependencies" | "peerDependencies";
type Step = { name: string; version?: string; range?: string; alias?: string; kind?: Kind; optional?: boolean };
type Edge = {
  parent: string; dependencyPath: Step[]; kind: Kind; optional: boolean; name: string; alias?: string; range?: string;
};
type Check = Edge & Partial<Diagnostic> & {
  status: "PASS" | "FAIL" | "WARN" | "REVIEW" | "ERROR"; version?: string; cycle?: boolean;
};

export function describeDependency(path: Step[]) {
  return path.map(({ name, version, range, alias, kind, optional }) => [
    name + (version || range ? "@" + (version ?? range) : ""),
    alias && "(alias " + alias + ")", kind === "peerDependencies" && "(peer)", optional && "(optional)"
  ].filter(Boolean).join(" ")).join(" -> ");
}

function optionalPeer(manifest: Manifest, key: string) {
  const meta = manifest.peerDependenciesMeta as Record<string, { optional?: unknown }> | undefined;
  return meta?.[key]?.optional === true;
}

function finding(edge: Edge, problem: ReleaseProblem): Check {
  return { ...edge, ...problem, status: edge.optional && problem.status !== "ERROR" ? "WARN" : problem.status };
}

// Names and URLs from metadata are untrusted. Only an explicit policy mapping
// can initiate a lookup. Never use a manifest URL or print an invalid spec.
function parseEdge(edge: Edge, spec: string, internal: (name: string) => boolean): ReleaseProblem | string | undefined {
  const invalid = (code: ReleaseCode, reason: string) => problem("FAIL", code, reason);
  const alias = edge.name;
  if (!isInstallablePackageName(alias)) {
    edge.name = "(invalid)";
    return invalid("DEPENDENCY_NAME_INVALID", "Invalid dependency name.");
  }
  let range = spec.trim() || "*";
  if (/^npm:/i.test(range)) {
    try {
      const parsed = npa.resolve(alias, range);
      if (parsed.type !== "alias" || !isInstallablePackageName(parsed.subSpec.name)) throw new Error();
      edge.alias = alias;
      edge.name = parsed.subSpec.name.toLowerCase();
      range = parsed.subSpec.rawSpec;
    } catch {
      return invalid("DEPENDENCY_ALIAS_INVALID", "Invalid npm alias.");
    }
    if (edge.name !== alias && internal(alias)) return invalid("ALIAS_CONFLICT", "An assigned name cannot alias another package.");
  }
  if (!internal(edge.name)) return;
  if (!range || !semver.validRange(range)) return invalid("DEPENDENCY_SPEC_INVALID", "Expected a SemVer range for an internal dependency.");
  return range.replace(/\s+/g, " ");
}

// Bound both deep chains and the number of paths through a branching graph.
// Stopping early must never produce a successful report.
const maxDepth = 64;
const maxChecks = 10_000;

export async function checkReleaseDependencies(projection: ReleaseProjection,
  rules: ReadonlyMap<string, ReleasePolicy>, doc: PolicyDocument) {
  const sources = loadPackageSources(doc.packageSources, []);
  const internal = (name: string) => rules.has(name) || matchPackageSource(sources, name) !== undefined;
  const results: Check[] = [];
  let stopped = false;

  async function walk(manifest: Manifest, ancestors: Step[], inheritedOptional: boolean) {
    for (const kind of ["dependencies", "optionalDependencies", "peerDependencies"] as const) {
      for (const [key, spec] of Object.entries((manifest[kind] ?? {}) as Record<string, string>)) {
        if (stopped) return;
        if (kind === "dependencies" && Object.hasOwn(manifest.optionalDependencies ?? {}, key)) continue;
        const directOptional = kind === "optionalDependencies" ||
          (kind === "peerDependencies" && optionalPeer(manifest, key));
        const edge: Edge = { parent: manifest.name, dependencyPath: ancestors, kind, optional: inheritedOptional || directOptional, name: key.toLowerCase() };
        const parsed = parseEdge(edge, spec, internal);
        if (parsed === undefined) continue;
        const step: Step = { name: edge.name, alias: edge.alias, kind, optional: directOptional };
        if (typeof parsed === "string") step.range = parsed;
        edge.dependencyPath = [...ancestors, step];
        if (results.length >= maxChecks || ancestors.length > maxDepth) return stop(edge);
        if (typeof parsed !== "string") {
          results.push(finding(edge, parsed));
          continue;
        }
        edge.range = parsed;
        if (doc.suspendedVersions?.[edge.name]?.[parsed]) {
          results.push(finding(edge, problem("FAIL", "VERSION_SUSPENDED", "Required version suspended by shared policy.")));
          continue;
        }
        const rule = rules.get(edge.name);
        if (!rule) {
          results.push(finding(edge, problem("REVIEW", "DEPENDENCY_SOURCE_REVIEW", "No GitHub mapping. Check the assigned source separately.")));
          continue;
        }
        await follow(edge, rule, parsed, ancestors);
      }
    }
  }

  function stop(edge: Edge) {
    stopped = true;
    results.push(finding(edge, problem("ERROR", "DEPENDENCY_LIMIT", "Dependency graph exceeds the inspection limit.")));
  }

  async function follow(edge: Edge, rule: ReleasePolicy, range: string, ancestors: Step[]) {
    let selection;
    try {
      selection = await projection.select(rule, true);
    } catch (error) {
      results.push(finding(edge, githubProblem(error)));
      return;
    }
    projection.assertCurrent();
    const { tags, candidates, failure } = selection;
    if (failure?.status === "ERROR") {
      results.push(finding(edge, failure));
      return;
    }
    const matches = [...candidates.keys()].filter(v => semver.satisfies(v, range)).sort(semver.rcompare);
    if (!matches.length) {
      const matching = tags.filter(tag => semver.satisfies(tag.version, range));
      const issue = matching.some(tag => eligibleRelease(rule, tag.version))
        ? problem("FAIL", "GITHUB_NOT_SELECTED", "No matching version selected at startup.")
        : matching.some(tag => rule.suspended?.has(tag.version))
          ? problem("FAIL", "VERSION_SUSPENDED", "Matching version suspended by shared policy.")
        : matching.length ? problem("FAIL", "GITHUB_POLICY_BLOCK", "Matching versions outside the release policy.")
          : problem("FAIL", "GITHUB_RELEASE_MISSING", "No matching published release.");
      results.push(finding(edge, issue));
      return;
    }
    if (failure) {
      results.push(finding(edge, failure));
      return;
    }

    const start = results.length;
    const candidatesChecked: Check[] = [];
    for (const version of matches) {
      if (stopped) return;
      if (results.length >= maxChecks) return stop(edge);
      const identity = { ...edge.dependencyPath.at(-1)!, version };
      const evidence = await projection.manifest(rule, candidates.get(version)!);
      projection.assertCurrent();
      const row: Check = "status" in evidence ? { ...finding(edge, evidence), version } : { ...edge, version, status: "PASS" };
      row.dependencyPath = [...ancestors, identity];
      results.push(row);
      candidatesChecked.push(row);
      if ("status" in evidence) {
        if (evidence.reasonCode === "DEPENDENCY_LIMIT") stopped = true;
        continue;
      }
      if (ancestors.some(step => step.name === identity.name && step.version === version)) {
        row.cycle = true;
        continue;
      }
      const offset = results.length;
      await walk(evidence.manifest, row.dependencyPath, edge.optional);
      const children = results.slice(offset);
      const status = (["ERROR", "FAIL", "REVIEW"] as const).find(s => children.some(child => child.status === s));
      if (status) Object.assign(row, problem(status, "DEPENDENCY_FAILED", "A dependency of this version requires attention."));
    }

    // Do not choose a solver's version for it. One viable branch and one
    // unusable branch mean review, not certain success or certain failure.
    const outcomes = new Set(candidatesChecked.map(row => row.status));
    if (outcomes.size > 1 && !outcomes.has("ERROR")) {
      const note = diagnostic("DEPENDENCY_CANDIDATES_DIFFER", "Results differ across matching versions.");
      for (const row of candidatesChecked) {
        if (row.status !== "PASS") {
          row.suggestions = [...(row.suggestions ?? []), ...note.suggestions];
        }
      }
      for (let index = start; index < results.length; index++) {
        if (results[index].status === "FAIL") results[index].status = "REVIEW";
      }
    }
  }

  for (const { manifest } of projection.proposed.values()) {
    await walk(manifest, [{ name: manifest.name, version: manifest.version }], false);
  }
  return results;
}
