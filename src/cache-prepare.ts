import { openInventory } from "./cache-inventory";
import { checkDatabase, confirmPolicy } from "./cache-maintenance";
import { preparationInputs, type PrepareFlags } from "./cache-prepare-inputs";
import { finalizePreparationChecks, planPreparation, stagePreparation, type PreparationEntry, type PreparationPlan } from "./cache-prepare-plan";
import { preparationState, type PrepareStaging } from "./cache-prepare-store";
import { GitHubCheck } from "./check-github";
import { GitHubReleases, githubToken } from "./github-releases";
import { inspectionArgs, inspectionError } from "./inspection";
import { offlineDeadline } from "./release-access";
import { sourceKey } from "./release-cache";

export const prepareUsage = "miopa cache prepare --projects <file> (--plan | --apply <planId>) [--server-dir <dir>] [--config <path>] [--json]";
const stale = "Preparation plan changed. Run miopa cache prepare --plan again and review the new plan ID.";

function report(plan: PreparationPlan, apply: boolean, json: boolean, error?: string, committed = false) {
  const { entries, input, planId } = plan;
  const exitCode = error ? 2 : plan.exitCode;
  const result = { apply, committed, planId: error ? null : planId, entries, skippedLocal: input.skipped, failures: input.failures, policyRevision: input.options.policyRevision,
    policyDeadline: input.deadline && new Date(input.deadline).toISOString(), error, exitCode };
  const lines = json ? [JSON.stringify(result)] : [
    ...entries.map(entry => entry.status + " " + entry.name + "@" + entry.version + " [" + entry.projects.join(", ") + "] " +
      entry.reason + (entry.offlineUntil ? " until " + entry.offlineUntil : "") +
      (entry.reason === "RETENTION_LIMIT" ? " Review keepLatest and keepVersions." : "")),
    ...input.skipped.map(key => "SKIP " + key + " supplied locally."),
    ...input.failures.map(item => "UNCONFIRMED " + item.project + " " + item.reason),
    ...(error ? [(committed ? "Cache updated. " : "") + "ERROR " + error] : exitCode ? [
      committed ? "Cache updated. Offline checks failed. Review the reported versions." : "No changes applied. Resolve the reported problems first."
    ] :
      apply ? ["Offline check completed for the listed GitHub Releases versions."] : ["Plan only. Review before using --apply " + planId]),
    "Scope: Miopa's GitHub Releases cache only. Public dependencies and install scripts are outside this check."
  ];
  return { lines, exitCode };
}

async function readPlan(cwd: string, flags: PrepareFlags, apply?: string) {
  const inputs = await preparationInputs(cwd, flags);
  const db = await openInventory(inputs.options, false);
  try {
    if (db) checkDatabase(db);
    const plan = await planPreparation(db, inputs);
    if (apply && apply === plan.planId && plan.pending.length) {
      return { plan, staging: await stagePreparation(db, plan) };
    }
    return { plan };
  } finally { db?.close(); }
}

// Open a new connection and use check --offline's exact GitHub decision for
// each constraint. This must not reuse an in-memory download or a listing.
async function offlineCheck(plan: PreparationPlan, committed: boolean) {
  const { input } = plan;
  const db = await openInventory(input.options, false);
  const github = new GitHubCheck(input.options, false);
  const entries: PreparationEntry[] = [];
  try {
    // All-ready plans skip the transaction and its state comparison. Check
    // their snapshot here so a concurrent grant change also requires review.
    if (!committed && preparationState(db, input.targets) !== plan.state) return;
    for (const [index, target] of input.targets.entries()) {
      const { rule, version } = target;
      const item = plan.entries[index];
      let reason: string | undefined;
      let offline = "PASS";
      for (const { hash, integrity } of target.constraints.values()) {
        const result = await github.inspect(rule, version, integrity, hash);
        if (result.status !== "PASS") {
          reason = result.reasonCode;
          offline = result.status;
          break;
        }
      }
      const end = db && offlineDeadline(db, rule, sourceKey(rule), version, plan.client!.credential);
      const until = end && Math.min(end, input.deadline ?? Infinity);
      if (!until || Date.now() >= until) {
        if (offline === "PASS") offline = "ERROR";
        reason ??= "GITHUB_RECHECK";
      }
      entries.push({ ...item, offline, status: offline === "PASS" ? "READY" : offline === "ERROR" ? "UNCONFIRMED" : "BLOCKED",
        reason: reason ?? "VERIFIED", offlineUntil: offline === "PASS" ? new Date(until!).toISOString() : null });
    }
  } finally { github.close(); db?.close(); }
  const exitCode = finalizePreparationChecks(input, entries);
  return { ...plan, entries, exitCode, planId: exitCode ? null : plan.planId };
}

export async function runPrepare(args: string[], cwd: string) {
  let error = prepareUsage;
  let staging: PrepareStaging | undefined;
  try {
    const flags = inspectionArgs(args, {
      projects: { type: "string" }, plan: { type: "boolean" }, apply: { type: "string" },
      "server-dir": { type: "string" }, config: { type: "string" }, json: { type: "boolean" }
    });
    if (!flags.projects || !!flags.plan === !!flags.apply || (flags.apply && !/^[a-f0-9]{64}$/.test(flags.apply))) throw new Error();
    const values = { ...flags, projects: flags.projects };
    error = "Cannot inspect preparation inputs. Check --server-dir, the projects file, configuration, allowlist, cached policy and release history.";
    const result = await readPlan(cwd, values, flags.apply);
    const { plan } = result;
    staging = result.staging;
    if (!flags.apply || plan.exitCode) return report(plan, !!flags.apply, !!flags.json);
    if (plan.planId !== flags.apply) return report(plan, true, !!flags.json, stale);
    error = stale;
    // Downloads may take time. Recheck the release after the final body.
    const current = staging ? (await readPlan(cwd, values)).plan : plan;
    if (current.planId !== plan.planId) return report(current, true, !!flags.json, stale);
    // Even an all-ready plan may have changed during its online checks.
    if (plan.client) await confirmPolicy(plan.input.options);
    const latest = await preparationInputs(cwd, values);
    if (latest.fingerprint !== plan.input.fingerprint ||
        (plan.client && new GitHubReleases(await githubToken()).credential !== plan.client.credential)) {
      return report(plan, true, !!flags.json, stale);
    }
    if (staging) {
      error = "Cannot commit preparation. Check for concurrent changes, expired grants and cache permissions, then plan again.";
      await staging.commit(latest, plan.state, current.checked, plan.client!.credential);
    }
    try {
      const checked = await offlineCheck(plan, !!staging);
      return checked ? report(checked, true, !!flags.json, undefined, !!staging) : report(plan, true, !!flags.json, stale);
    } catch {
      const entries = plan.entries.map(entry => ({ ...entry, status: "UNCONFIRMED" as const,
        reason: "GITHUB_UNCONFIRMED", offline: "ERROR", offlineUntil: null }));
      return report({ ...plan, entries }, true, !!flags.json,
        "Cannot confirm offline readiness. Run miopa check --offline with the same projects and server directory.", !!staging);
    }
  } catch { return inspectionError(args, error); }
  finally { staging?.close(); }
}
