import type { PreparationInputs } from "./cache-prepare-inputs";
import type { PreparationPlan } from "./cache-prepare-plan";

export function windowFailure({ until, deadline }: PreparationInputs, now: number) {
  if (until === undefined) return;
  if (now >= until) return "UNTIL_ELAPSED";
  if (deadline !== undefined && deadline <= until) return "POLICY_DEADLINE";
}

// Show current deadlines first. Without a usable grant, the grace period
// gives only an estimate. Never use that estimate as a grant or in a plan ID.
export function preparationWindow({ input, entries, checked }: PreparationPlan) {
  if (input.until === undefined) return;
  let earliest = input.deadline ?? Infinity;
  let estimated = false;
  const packages: string[] = [];
  const affected = new Set<string>();
  for (const entry of entries) {
    if (!entry.offlineUntil && entry.status !== "DOWNLOAD" && entry.status !== "RECHECK" &&
        entry.reason !== "OFFLINE_GRACE_TOO_SHORT") continue;
    const time = entry.offlineUntil ? Date.parse(entry.offlineUntil) : checked + entry.offlineGraceHours * 3_600_000;
    if (time > earliest || time === input.deadline) continue;
    if (time < earliest) {
      earliest = time;
      packages.length = 0;
      affected.clear();
      estimated = false;
    }
    estimated ||= !entry.offlineUntil;
    packages.push(entry.name + "@" + entry.version);
    for (const name of entry.projects) affected.add(name);
  }
  const policy = earliest === input.deadline;
  const projects = policy ? input.projects : input.projects.filter(name => affected.has(name));
  return {
    until: new Date(input.until).toISOString(),
    earliestDeadline: Number.isFinite(earliest) ? { at: new Date(earliest).toISOString(), policy, estimated, packages, projects } : null
  };
}

export function windowLines(window: ReturnType<typeof preparationWindow>, reason?: string) {
  if (!window) return [];
  const { until, earliestDeadline: limit } = window;
  const lines = ["Offline access required through " + until + "."];
  if (limit) lines.push("Earliest deadline" + (limit.estimated ? " (estimate)" : "") + ": " + limit.at + " — " +
    (limit.policy ? "shared policy" : limit.packages.join(", ")) + " [" + limit.projects.join(", ") + "]");
  if (reason === "UNTIL_ELAPSED") lines.push("UNTIL_ELAPSED Choose a future end time and review a new plan.");
  if (reason === "POLICY_DEADLINE") lines.push("POLICY_DEADLINE Check the shared policy expiry and run miopa update-policy online.");
  return lines;
}
