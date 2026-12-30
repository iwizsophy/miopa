import path from "node:path";
import { resolveInspectionOptions } from "./config";
import { inspectionArgs, inspectionError } from "./inspection";
import { inventory, openInventory, usageLines } from "./cache-inventory";
import { checkDatabase, maintenanceGuard } from "./cache-maintenance";
import { prepareUsage, runPrepare } from "./cache-prepare";
import { repairCache, repairLines } from "./cache-repair";
import { verifyCache, verifyLines } from "./cache-verify";
import { pruneCache, pruneLines } from "./cache-prune";

export const cacheUsage = `miopa cache list [--server-dir <dir>] [--config <path>] [--json]
  ${prepareUsage}
  miopa cache prune --projects <file> [--keep-latest <count>] [--apply] [--server-dir <dir>] [--config <path>] [--json]
  miopa cache verify [--server-dir <dir>] [--config <path>] [--json]
  miopa cache repair [--apply] [--server-dir <dir>] [--config <path>] [--json]
  List and verify are local. Prune and repair check GitHub and preview changes unless you specify --apply.
  Prepare checks GitHub online. Review --plan, then pass its ID to --apply to save only missing archives
  and recheck offline access. This does not prepare the npm cache, pnpm store or install scripts.
  Use --until with the same future timestamp (including Z or a UTC offset) for both plan and apply.
  Prune protects listed projects, keepVersions and the newest N regular versions (default 1).
  Only unreferenced older bodies listed for on-demand download can be removed.`;

const common = {
  "server-dir": { type: "string" }, config: { type: "string" }, json: { type: "boolean" }
} as const;

export async function runCache(args: string[], cwd: string) {
  const [command, ...rest] = args;
  if (command === "prepare") return runPrepare(rest, cwd);
  let error = cacheUsage;
  try {
    if (!["list", "prune", "verify", "repair"].includes(command)) throw new Error();
    const flags = inspectionArgs(rest, { ...common, projects: { type: "string" },
      "keep-latest": { type: "string" }, apply: { type: "boolean" } });
    const keep = flags["keep-latest"] ?? "1";
    if (!/^[1-9]\d*$/.test(keep) || !Number.isSafeInteger(Number(keep)) ||
        (command === "prune" ? !flags.projects : flags.projects || flags["keep-latest"] || (command !== "repair" && flags.apply))) throw new Error();
    const apply = !!flags.apply;
    error = "Cannot load the configuration or cached policy. Check the server directory and run miopa update-policy if needed.";
    const options = await resolveInspectionOptions(cwd, flags);
    error = "Cannot inspect the release database. Check the cache files and permissions. Preserve the original database.";
    const db = await openInventory(options, apply);
    try {
      const guard = db && apply ? maintenanceGuard(db, options, cwd, flags) : undefined;
      if (db && command !== "list") checkDatabase(db);
      const report = await inventory(db, options);
      if (command === "prune") {
        error = "Cannot plan cleanup. Check the projects file, package sources and shared policy. Retry with unchanged locks, configuration and cache.";
        const plan = await pruneCache(db, options, report, path.resolve(cwd, flags.projects!), Number(keep), apply, guard);
        return { exitCode: plan.exitCode, lines: flags.json ? [JSON.stringify(plan)] : pruneLines(plan) };
      }
      if (command === "verify" || command === "repair") {
        const { result, damage } = await verifyCache(db, report);
        if (command === "verify") {
          return { exitCode: result.exitCode, lines: flags.json ? [JSON.stringify(result)] : verifyLines(result) };
        }
        error = "Cannot repair the cache. Check local package sources, policy and concurrent changes. Preserve the database.";
        const repairs = await repairCache(db, options, damage, apply, guard);
        return { exitCode: repairs.exitCode, lines: flags.json ? [JSON.stringify(repairs)] : repairLines(repairs) };
      }
      const exitCode = 0;
      return { exitCode, lines: flags.json ? [JSON.stringify({ ...report, exitCode })] : usageLines(report) };
    } finally { db?.close(); }
  } catch { return inspectionError(args, error); }
}
