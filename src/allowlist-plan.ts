import { createHash } from "node:crypto";
import path from "node:path";
import semver from "semver";
import { evaluatePackageVersion, getPackageEntry, pinnedIntegrity } from "./allowlist";
import type { ProjectUse } from "./allowlist-projects";
import { resolveInspectionBase } from "./config";
import { readReviewFile } from "./diff-git";
import { resolveRegistryForPackage } from "./npmrc";
import { isRegistryPackageName } from "./package-name";
import { loadRegistryRouting, matchPackageSource } from "./package-sources";
import { applyPolicy, parsePolicy, policyReadOptions } from "./policy-document";
import { cachedOptions, previewReservations, workstationNames } from "./policy-store";
import { RegistryRules } from "./registry-rules";
import { denylistBlock, publicNpm, securityPolicy } from "./security-policy";
import type { Allowlist, GenerateAllowlistCommandOptions } from "./types";

export const digest = (text: string) => "sha256:" + createHash("sha256").update(text).digest("hex");

export class ReviewError extends Error {
  constructor(readonly reasonCode: string, message: string, readonly exitCode = 2) { super(message); }
}

// Review only the saved revision or an explicitly supplied document. A
// preview must not contact an upstream, activate a policy, or renew access.
export async function reviewContext(input: GenerateAllowlistCommandOptions) {
  const { cwd, config, serverDir, policyFile } = input;
  try {
    const base = await resolveInspectionBase(cwd, { config, "server-dir": serverDir });
    const file = policyFile && path.resolve(cwd, policyFile);
    const text = file && await readReviewFile(file, policyReadOptions);
    if (file && !text) throw new Error();
    const candidate = text ? await parsePolicy(text) : undefined;
    if (candidate?.expiresAt && Date.parse(candidate.expiresAt) <= Date.now()) throw new Error();
    const options = candidate
      ? applyPolicy(await workstationNames(base), await previewReservations(base, candidate))
      : await cachedOptions(base);
    const routing = await loadRegistryRouting(options);
    const { defaultRegistry, scopeRegistries } = routing.npmConfig;
    // Bind the plan to routing and policy inputs without including credentials.
    const contextId = digest(JSON.stringify([options, file, text, defaultRegistry, scopeRegistries, [...routing.packageSources]]));
    return { options, routing, contextId, policySource: candidate ? "file" : base.sharedPolicy ? "cache" : "none" };
  } catch {
    throw new ReviewError("POLICY_UNCONFIRMED",
      "Cannot confirm the server configuration, sources or shared policy. Check --server-dir and --config, refresh the saved policy or review --policy-file.");
  }
}

export type ReviewContext = Awaited<ReturnType<typeof reviewContext>>;

export function allowlistPlan(before: Allowlist | undefined, after: Allowlist, context: ReviewContext, use?: ProjectUse) {
  const { options, routing } = context;
  const shared = options.policyAllowlist;
  // Validate the whole allowlist, including manual pins with no generated row.
  const rules = (list?: Allowlist) => new RegistryRules(options.mode === "enforce" ? list : undefined, shared);
  const oldRules = rules(before);
  const newRules = rules(after);
  const security = securityPolicy(options.security);
  const changes = [];
  const summary = { added: 0, removed: 0, updated: 0, kept: 0 };
  for (const [name, entry] of Object.entries(after.packages)) {
    if (!isRegistryPackageName(name) || name !== name.toLowerCase()) {
      throw new ReviewError("ALLOWLIST_INVALID", "Review requires canonical registry package names.");
    }
    const previous = getPackageEntry(before, name);
    const manualList = { packages: { [name]: { manual: entry.manual, generated: [] } } };
    const oldPins = new Map(previous?.generated.map(pin => [pin.value, pin]));
    const newPins = new Map(entry.generated.map(pin => [pin.value, pin]));
    const versions = [...new Set([...oldPins.keys(), ...newPins.keys()])].sort(semver.compareBuild);
    const source = matchPackageSource(routing.packageSources, name);
    const npm = source !== "local" && publicNpm(source ?? resolveRegistryForPackage(routing.npmConfig, name));
    for (const version of versions) {
      const key = name + "@" + version;
      const oldPin = oldPins.get(version);
      const newPin = newPins.get(version);
      const manual = evaluatePackageVersion(manualList, name, version).allowed;
      const sharedMatch = shared ? evaluatePackageVersion(shared, name, version).allowed : null;
      const sharedHash = pinnedIntegrity(shared, name, version);
      const denied = npm && security && denylistBlock(security, name, version);
      const review = npm && security && (security.malware || security.minimumMs && !security.exceptions.has(key));
      function decision(list: Allowlist | undefined, active: RegistryRules) {
        const local = evaluatePackageVersion(list, name, version).allowed;
        const integrity = pinnedIntegrity(list, name, version);
        const blocked = (options.mode === "enforce" && !list) || (active.enforced && !active.match(name, version));
        const effective = source === "local" ? "LOCAL" : blocked || denied ? "BLOCK" :
          review ? "REVIEW" : "ALLOW";
        return { local, integrity, effective };
      }
      const change = !oldPin ? "ADD" : !newPin ? "REMOVE" : oldPin.integrity !== newPin.integrity ? "UPDATE" : "KEEP";
      if (change === "ADD") summary.added++;
      else if (change === "REMOVE") summary.removed++;
      else if (change === "UPDATE") summary.updated++;
      else summary.kept++;
      changes.push({
        name, version, change, manual, shared: sharedMatch, sharedIntegrity: sharedHash,
        projects: use ? [...(use.usedBy.get(key) ?? [])] : undefined,
        before: decision(before, oldRules), after: decision(after, newRules)
      });
    }
  }
  return { mode: options.mode, policySource: context.policySource, policyRevision: options.policyRevision,
    projects: use?.projects, changes, summary };
}
