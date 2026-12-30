import { openInventory } from "./cache-inventory";
import { checkDatabase, confirmPolicy } from "./cache-maintenance";
import { preparationInputs, type PrepareFlags } from "./cache-prepare-inputs";
import { finalizePreparationChecks, planPreparation, preparedDelivery, stagePreparation, type PreparationEntry, type PreparationPlan } from "./cache-prepare-plan";
import { preparationState, type PrepareStaging } from "./cache-prepare-store";
import { GitHubReleases, githubToken } from "./github-releases";
import { inspectionArgs, inspectionError } from "./inspection";
import { offlineDeadline } from "./release-access";
import { sourceKey } from "./release-cache";
import { preparationWindow, windowLines } from "./cache-prepare-window";
import { validTimestamp } from "./timestamp";

export const prepareUsage = "miopa cache prepare --projects <file> (--plan | --apply <planId>) [--until <timestamp>] [--server-dir <dir>] [--config <path>] [--json]";
const stale = "Preparation plan changed. Run miopa cache prepare --plan again and review the new plan ID.";

function report(plan: PreparationPlan, apply: boolean, json: boolean, error?: string, committed = false) {
  const { entries, input, planId } = plan;
  const exitCode = error ? 2 : plan.exitCode;
  const window = preparationWindow(plan);
  const result = { ...window, windowReason: plan.windowReason, apply, committed, planId: error ? null : planId, entries, skippedLocal: input.skipped, failures: input.failures, policyRevision: input.options.policyRevision,
    policyDeadline: input.deadline && new Date(input.deadline).toISOString(), error, exitCode };
  const lines = json ? [JSON.stringify(result)] : [
    ...windowLines(window, plan.windowReason),
    ...entries.map(entry => entry.status + " " + entry.name + "@" + entry.version + " [" + entry.projects.join(", ") + "] " +
      entry.reason + (entry.offlineUntil ? " until " + entry.offlineUntil : "") +
      (entry.reason === "OFFLINE_GRACE_TOO_SHORT" ? " Prepare closer to the requested time or choose an earlier end." : "") +
      (entry.reason === "RETENTION_LIMIT" ? " Review keepLatest and keepVersions." : "")),
    ...input.skipped.map(key => "SKIP " + key + " supplied locally."),
    ...input.failures.map(item => "UNCONFIRMED " + item.project + " " + item.reason),
    ...(error ? [(committed ? "Cache updated. " : "") + "ERROR " + error] : exitCode ? [
      committed ? "Cache updated. Offline checks failed. Review the reported versions." : "No changes applied. Resolve the reported problems first."
    ] :
      apply ? ["Offline check completed for the listed GitHub Releases versions."] : ["Plan only. Review before using --apply " + planId +
        (window ? " --until " + window.until : "")]),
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
  using local = preparedDelivery(input);
  const entries: PreparationEntry[] = [];
  try {
    // All-ready plans skip the transaction and its state comparison. Check
    // their snapshot here so a concurrent grant change also requires review.
    if (!committed && preparationState(db, input.targets) !== plan.state) return;
    for (const [index, target] of input.targets.entries()) {
      const { rule, version } = target;
      const item = plan.entries[index];
      const check = await local.check(target);
      // Re-read the committed grant with the reviewed credential. Another
      // process can shorten or revoke it while we verify the archive.
      const end = db && offlineDeadline(db, rule, sourceKey(rule), version, plan.client!.credential);
      const until = end && Math.min(end, input.deadline ?? Infinity);
      const offline = check.offline === "PASS" && (!until || Date.now() >= until) ? "ERROR" : check.offline;
      const reason = check.reason ?? (offline === "PASS" ? "VERIFIED" : "GITHUB_RECHECK");
      entries.push({ ...item, offline, status: offline === "PASS" ? "READY" : offline === "ERROR" ? "UNCONFIRMED" : "BLOCKED",
        reason, offlineUntil: offline === "PASS" ? new Date(until!).toISOString() : null });
    }
  } finally { db?.close(); }
  const { exitCode, windowReason } = finalizePreparationChecks(input, entries);
  return { ...plan, entries, exitCode, windowReason, planId: exitCode ? null : plan.planId };
}

export async function runPrepare(args: string[], cwd: string) {
  let error = prepareUsage;
  let staging: PrepareStaging | undefined;
  try {
    const flags = inspectionArgs(args, {
      projects: { type: "string" }, until: { type: "string" }, plan: { type: "boolean" }, apply: { type: "string" },
      "server-dir": { type: "string" }, config: { type: "string" }, json: { type: "boolean" }
    });
    if (!flags.projects || !!flags.plan === !!flags.apply || (flags.apply && !/^[a-f0-9]{64}$/.test(flags.apply))) throw new Error();
    if (flags.until !== undefined && (!validTimestamp(flags.until) || Date.parse(flags.until) <= Date.now())) {
      return inspectionError(args, "--until requires a future ISO 8601 timestamp with seconds and Z or an explicit UTC offset.");
    }
    const values = { ...flags, projects: flags.projects, until: flags.until === undefined ? undefined : Date.parse(flags.until) };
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
      const elapsed = await staging.commit(latest, plan.state, current.checked, plan.client!.credential);
      if (elapsed) {
        const status = finalizePreparationChecks(latest, plan.entries, elapsed.elapsedAt);
        return report({ ...plan, ...status, planId: null }, true, !!flags.json);
      }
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
