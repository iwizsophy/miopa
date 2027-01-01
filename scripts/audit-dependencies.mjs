import { spawnSync } from "node:child_process";

const levels = ["info", "low", "moderate", "high", "critical"];

// A nonzero npm exit can mean findings, an unavailable service, or a broken
// invocation. Never print registry response bodies or pass an unverified report.
function classify({ status, stdout, error, signal }) {
  if (error || signal || status === null || (status !== 0 && !stdout?.trim())) return { status: "AUDIT_UNAVAILABLE" };
  let report;
  try { report = JSON.parse(stdout); }
  catch { return { status: "AUDIT_INVALID" }; }
  if (report?.error || report?.message) return { status: "AUDIT_UNAVAILABLE" };
  const packages = report?.vulnerabilities;
  const counts = report?.metadata?.vulnerabilities;
  const deps = report?.metadata?.dependencies;
  if (report?.auditReportVersion !== 2 || !packages || typeof packages !== "object" || Array.isArray(packages) ||
      !Number.isSafeInteger(deps?.prod) || deps.prod <= 0 || !Number.isSafeInteger(deps.total) || deps.total <= 0 ||
      !levels.every(level => Number.isSafeInteger(counts?.[level]) && counts[level] >= 0)) return { status: "AUDIT_INVALID" };
  const issues = Object.values(packages);
  if (issues.length !== counts.total || counts.total > deps.total ||
      levels.some(level => issues.filter(entry => entry?.severity === level).length !== counts[level]) ||
      levels.reduce((sum, level) => sum + counts[level], 0) !== counts.total) return { status: "AUDIT_INVALID" };
  if (counts.high || counts.critical) return { status: "AUDIT_BLOCKED", counts };
  return status === 0 ? { status: "PASS", counts } : { status: "AUDIT_UNAVAILABLE" };
}

// Use only the two public Miopa locks. No user projects, configured
// upstream registries, package scripts or automatic fixes are involved.
export function auditDependencies(consumer, run = spawnSync) {
  const failures = [];
  for (const [label, cwd, scope] of [
    ["source runtime", process.cwd(), "--omit=dev"],
    ["source including development", process.cwd(), "--include=dev"],
    ["installed archive", consumer, "--omit=dev"]
  ]) {
    // In offline mode npm can emit a clean v2 report without contacting the registry.
    const result = run(process.execPath, [process.env.npm_execpath, "audit", "--offline=false", "--package-lock-only", scope,
      "--include=optional", "--include=peer", "--audit-level=high", "--json", "--ignore-scripts",
      "--registry=https://registry.npmjs.org/"], {
      cwd, encoding: "utf8", timeout: 120_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true
    });
    const { status, counts } = classify(result);
    const summary = counts ? " " + levels.map(level => level + "=" + counts[level]).join(" ") : "";
    console.log("npm audit (" + label + "): " + status + summary);
    if (status !== "PASS") failures.push(label + ": " + status);
  }
  if (failures.length) throw new Error("Release audit failed: " + failures.join(", "));
}
