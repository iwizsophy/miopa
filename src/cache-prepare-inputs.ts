import { readFile } from "node:fs/promises";
import path from "node:path";
import { lockedRoute, releaseConstraint } from "./check-route";
import { registryUrl } from "./client-routing";
import { resolveInspectionBase } from "./config";
import { readReviewFile } from "./diff-git";
import { inspectClient } from "./doctor-client";
import type { ReleasePolicy } from "./github-release-policy";
import { projectInput } from "./inspection";
import { parseInspectionLock } from "./inspection-lock";
import type { LockIntegrity } from "./lock-integrity";
import { loadRegistryRouting } from "./package-sources";
import { applyPolicy, policyReadOptions, type EffectiveOptions } from "./policy-document";
import { parseProjects } from "./policy-projects";
import { policyDigest, readSnapshot, workstationNames } from "./policy-store";
import { registryRules } from "./registry-rules";
import { releaseCacheFile, sha256 } from "./release-cache";

export type PrepareFlags = { "server-dir"?: string; config?: string; projects: string };
export type Constraint = { hash?: string; integrity?: LockIntegrity };
export type Problem = { status: "BLOCKED" | "UNCONFIRMED"; reason: string };
export type Target = {
  rule: ReleasePolicy; version: string; projects: Set<string>; constraints: Map<string, Constraint>;
  problem?: Problem;
};

async function fileHash(file: string) {
  try { return sha256(await readFile(file)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

// One explicit server configuration owns the cache. The client projects
// supply exact versions and routes, never an alternative release source.
export async function preparationInputs(cwd: string, flags: PrepareFlags) {
  const base = await workstationNames(await resolveInspectionBase(cwd, flags));
  const snapshot = base.sharedPolicy ? await readSnapshot(base) : undefined;
  const options: EffectiveOptions = snapshot ? applyPolicy(base, snapshot.document) : base;
  const routing = await loadRegistryRouting(options);
  const local = await routing.loadArchives();
  const gates = routing.selfRegistryUrls.map(registryUrl);
  if (!gates.length) throw new Error();
  await registryRules(options);
  const list = path.resolve(cwd, flags.projects);
  const content = await readReviewFile(list, policyReadOptions);
  if (!content) throw new Error();
  const targets = new Map<string, Target>();
  const failures: { project: string; reason: string }[] = [];
  const inputs: unknown[] = [list, policyDigest(content), options, releaseCacheFile(options), snapshot?.digest, snapshot?.deadline,
    await fileHash(options.configPath), options.mode === "enforce" && options.allowlistPath && await fileHash(options.allowlistPath)];
  const skipped = new Set<string>();
  for (const { name: project, lockfile } of parseProjects(content)) {
    let reason = "LOCKFILE_INVALID";
    try {
      const input = projectInput(path.dirname(list), { lockfile });
      const lock = await readReviewFile(input.file!);
      if (!lock) throw new Error();
      inputs.push(policyDigest(lock));
      const rows = parseInspectionLock(input.file!, lock).filter(row => {
        if (row.kind !== "registry" || !routing.releases.has(row.name)) return false;
        if (!local.byName.get(row.name)?.has(row.version!)) return true;
        skipped.add(row.name + "@" + row.version);
        return false;
      });
      if (!rows.length) continue;
      reason = "CLIENT_UNAVAILABLE";
      const client = await inspectClient(input.project, input.manager, undefined, { listedLock: true });
      reason = "CLIENT_ROUTE_UNKNOWN";
      for (const row of rows) {
        const rule = routing.releases.get(row.name)!;
        const version = row.version!;
        const key = row.name + "@" + version;
        let target = targets.get(key);
        if (!target) {
          target = { rule, version, projects: new Set(), constraints: new Map() };
          targets.set(key, target);
        }
        target.projects.add(project);
        const route = lockedRoute(row, { client, gates, routing });
        const constraint = "status" in route ? route : releaseConstraint(rule, version, route.suffix);
        if ("status" in constraint) {
          if (target.problem?.status !== "UNCONFIRMED") target.problem = {
            status: constraint.status === "ERROR" ? "UNCONFIRMED" : "BLOCKED",
            reason: constraint.reasonCode ?? "CLIENT_ROUTE_UNKNOWN"
          };
          continue;
        }
        const pin = { hash: constraint.hash, integrity: row.integrity };
        target.constraints.set(JSON.stringify(pin), pin);
      }
    } catch { failures.push({ project, reason }); }
  }
  const selected = [...targets.values()];
  inputs.push([...skipped], failures, selected.map(t => [t.rule.name, t.version, [...t.projects], [...t.constraints.keys()], t.problem]));
  return { options, targets: selected, skipped: [...skipped], failures, deadline: snapshot?.deadline,
    fingerprint: policyDigest(JSON.stringify(inputs)) };
}

export type PreparationInputs = Awaited<ReturnType<typeof preparationInputs>>;
