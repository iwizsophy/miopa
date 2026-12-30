import { statisticsLines, type CheckStatistics } from "./check-stats";
import type { checkError, CheckOutcome } from "./check-advice";
import type { PreviewFailure } from "./policy-preview";
import type { LockedPackage } from "./inspection-lock";

export type Decision = CheckOutcome<"PASS" | "WARN" | "REMOTE" | "SKIP" | "BLOCK" | "MISSING" | "BYPASS" | "ERROR"> & {
  source: "registry" | "assigned" | "github" | "local" | "external" | "workspace" | "unknown";
  checks?: Record<string, string>;
  delivery?: "LOCAL" | "NEEDS_REGISTRY" | "SKIP" | "MISSING" | "BLOCKED" | "BYPASS" | "UNKNOWN";
  currentStatus?: string;
  currentReason?: string;
  currentReasonCode?: string;
};

export type PackageResult = Decision & Pick<LockedPackage, "name" | "alias" | "version">;
type Mode = { requireLocal?: boolean; stats?: CheckStatistics; simulation?: boolean; freshGithub?: boolean; verificationPreview?: boolean };
export type VerificationSummary = {
  currentExitCode: number; currentRevision?: number; requiredRevision?: number;
  signature: "NOT_CONFIGURED" | "VERIFIED" | "OFFLINE" | "REJECTED" | "UNCONFIRMED";
  currentFailure?: PreviewFailure;
  failure?: PreviewFailure;
};
type Counts = Record<Decision["status"] | "total", number>;
export type Completed = { packages: PackageResult[]; summary: Counts; exitCode: number; policyRevision?: number; verification?: VerificationSummary };
export type CheckResult = Completed | ReturnType<typeof checkError>;
export type ProjectResult = CheckResult & { name: string; status: "OK" | "FAIL" | "ERROR" };

function counts(): Counts {
  return { total: 0, PASS: 0, REMOTE: 0, WARN: 0, SKIP: 0, BLOCK: 0, BYPASS: 0, MISSING: 0, ERROR: 0 };
}

function countPackages(summary: Counts, packages: PackageResult[]) {
  summary.total += packages.length;
  for (const { status } of packages) summary[status]++;
}

export function checkResult(packages: PackageResult[], policyRevision?: number): Completed {
  const summary = counts();
  countPackages(summary, packages);
  const exitCode = summary.ERROR ? 2 : summary.BLOCK || summary.BYPASS || summary.MISSING ? 1 : 0;
  return { packages, summary, exitCode, policyRevision };
}

function modeLines(mode: Mode) {
  if (mode.requireLocal) return ["Local delivery required: assuming empty client caches. Registry access counts as missing."];
  if (mode.verificationPreview) return ["Verification preview: required decisions, with current decisions in parentheses. No settings or grants changed."];
  return mode.freshGithub ? ["Fresh GitHub check: simulating an empty GitHub archive cache. Local sources are workstation-specific."] : [];
}

function actions(suggestions: string[]) {
  return suggestions.map(hint => "  - " + hint);
}

function label(pkg: Pick<PackageResult, "name" | "version">) {
  return pkg.name + (pkg.version ? "@" + pkg.version : "");
}

function resultLines(result: CheckResult, mode: Mode, grouped = false) {
  if ("error" in result) return ["ERROR " + result.error + " [" + result.reasonCode + "]", ...actions(result.suggestions)];
  const { policyRevision, packages, summary, verification } = result;
  return [
    ...(verification ? ["Policy signature: " + verification.signature + ". Current exit " + verification.currentExitCode +
      ", required exit " + result.exitCode + "."] : []),
    ...(verification?.currentFailure && verification.currentFailure.reasonCode !== verification.failure?.reasonCode
      ? ["Current: [" + verification.currentFailure.reasonCode + "] " + verification.currentFailure.reason,
        ...actions(verification.currentFailure.suggestions)] : []),
    ...(verification?.failure && !packages.length
      ? ["[" + verification.failure.reasonCode + "] " + verification.failure.reason, ...actions(verification.failure.suggestions)] : []),
    ...(policyRevision ? [(mode.simulation ? "Simulation: " : "") + "Shared policy revision " + policyRevision] : []),
    ...packages.flatMap(pkg => [
      pkg.status + " " + label(pkg) + (pkg.alias ? " (alias " + pkg.alias + ")" : "") +
        " [" + pkg.source + "] " + (pkg.delivery ? "[" + pkg.delivery + "] " : "") + pkg.reason + (pkg.currentStatus ? " (current: " + pkg.currentStatus + (pkg.currentReasonCode ? " " + pkg.currentReasonCode : "") + ")" : "") +
        (pkg.reasonCode ? " [" + pkg.reasonCode + "]" : ""),
      ...(!grouped && pkg.suggestions ? actions(pkg.suggestions) : [])
    ]),
    Object.entries(summary).map(([key, count]) => key + "=" + count).join(" ")
  ];
}

export function singleReport(result: CheckResult, mode: Mode, json: boolean) {
  const lines = json ? [JSON.stringify({ ...result, ...mode })] : [...modeLines(mode), ...resultLines(result, mode), ...statisticsLines(mode.stats)];
  return { lines, exitCode: result.exitCode };
}

// Group only identical findings. Keep aliases, route-specific evidence and
// current status on the original rows. Count each project once per issue.
function groupIssues(projects: ProjectResult[]) {
  type Issue = Pick<PackageResult, "name" | "version" | "source" | "status" | "reason"> & {
    reasonCode: NonNullable<PackageResult["reasonCode"]>; suggestions: string[]; projects: string[];
  };
  const groups = new Map<string, Issue>();
  for (const project of projects) {
    if ("error" in project) continue;
    const seen = new Set<string>();
    for (const { name, version, source, status, reasonCode, reason, suggestions } of project.packages) {
      if (!reasonCode) continue;
      const key = JSON.stringify([name, version, source, status, reasonCode, reason]);
      if (seen.has(key)) continue;
      seen.add(key);
      let issue = groups.get(key);
      if (!issue) {
        issue = { name, version, source, status, reasonCode, reason, suggestions, projects: [] };
        groups.set(key, issue);
      }
      issue.projects.push(project.name);
    }
  }
  return [...groups.values()];
}

export function projectsReport(projects: ProjectResult[], mode: Mode, json: boolean) {
  const summary = { total: projects.length, ok: 0, failed: 0, errors: 0, packages: counts() };
  for (const project of projects) {
    if (project.status === "ERROR") summary.errors++;
    else if (project.status === "FAIL") summary.failed++;
    else summary.ok++;
    if ("packages" in project) countPackages(summary.packages, project.packages);
  }
  const exitCode = summary.errors ? 2 : summary.failed ? 1 : 0;
  const issues = groupIssues(projects);
  const lines = json ? [JSON.stringify({ projects, issues, summary, exitCode, ...mode })] : [
    ...modeLines(mode),
    ...projects.flatMap(project => [
      project.status + " " + project.name,
      ...resultLines(project, mode, true).map(line => "  " + line)
    ]),
    ...(issues.length ? ["Affected projects and suggested actions:"] : []),
    ...issues.flatMap(issue => [
      issue.status + " " + label(issue) + " [" + issue.source + "] [" + issue.reasonCode + "] " +
        issue.reason + " (" + issue.projects.join(", ") + ")",
      ...actions(issue.suggestions)
    ]),
    "Projects: " + summary.total + " (ok: " + summary.ok + ", failed: " + summary.failed + ", errors: " + summary.errors + ")",
    ...statisticsLines(mode.stats)
  ];
  return { lines, exitCode };
}
