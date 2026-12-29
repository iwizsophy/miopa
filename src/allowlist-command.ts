import { PinConflictError } from "./allowlist";
import { ReviewError } from "./allowlist-plan";
import { resolveGenerateAllowlistCommandOptions } from "./config";
import { generateWithReport } from "./generate-allowlist";

export const allowlistUsage = "miopa generate-allowlist [[--logs <path>] [--lockfile <path>] | --projects <path>] [--out <path>] [--plan | --apply <planId>] [--server-dir <dir>] [--config <path>] [--policy-file <path>] [--json]";

type Plan = NonNullable<Awaited<ReturnType<typeof generateWithReport>>["report"]>;

function render(plan: Plan, applied: boolean) {
  const { summary, changes, mode, policyRevision, planId } = plan;
  return [
    (applied ? "Applied" : "Preview only") + " (" + mode + (policyRevision ? ", shared revision " + policyRevision : "") + ")",
    ...(plan.projects?.map(project => project.name + ": " + project.versions + " locked registry versions") ?? []),
    ...changes.map(row =>
      row.change + " " + row.name + "@" + row.version + " " + row.before.effective + " -> " + row.after.effective +
      (row.projects ? " [projects: " + (row.projects.join(", ") || "none listed") + "]" : "") +
      (row.manual ? " [manual]" : "") + (row.shared === null ? "" : row.shared ? " [shared match]" : " [shared block]") +
      (row.before.integrity || row.after.integrity ? " integrity " + (row.before.integrity ?? "none") + " -> " +
        (row.after.integrity ?? "none") : "") + (row.sharedIntegrity ? " shared integrity " + row.sharedIntegrity : "")),
    "Generated pins: " + summary.added + " added, " + summary.removed + " removed, " + summary.updated + " updated, " + summary.kept + " kept.",
    applied ? "Applied plan " + planId : "To save, repeat the inputs and replace --plan with --apply " + planId
  ];
}

export async function runGenerateAllowlist(args: string[], cwd: string) {
  const json = args.includes("--json");
  let invalid = true;
  try {
    const options = resolveGenerateAllowlistCommandOptions(args, cwd);
    invalid = false;
    const { next, report } = await generateWithReport(options);
    if (!report) return { lines: [`Generated allowlist at ${options.outPath} (${Object.keys(next.packages).length} packages).`], exitCode: 0 };
    const applied = !!options.apply;
    return { lines: json ? [JSON.stringify({ applied, ...report, exitCode: 0 })] : render(report, applied), exitCode: 0 };
  } catch (error) {
    // Raw parser and filesystem errors can include input paths and credentials.
    const failure = invalid ? new ReviewError("INVALID_OPTIONS", allowlistUsage) :
      error instanceof ReviewError ? error :
      error instanceof PinConflictError ? new ReviewError("PIN_CONFLICT",
        "Conflicting integrity for " + error.key + ". Verify the archive before changing a pin.", 1) :
      new ReviewError("GENERATION_FAILED", "Check the inputs, allowlist, integrity values and output directory.");
    const { reasonCode, exitCode, message } = failure;
    return { lines: [json ? JSON.stringify({ applied: false, error: message, reasonCode, exitCode }) :
      "ERROR [" + reasonCode + "] " + message], exitCode };
  }
}
