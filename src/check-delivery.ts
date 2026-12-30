import { advice, checkError } from "./check-advice";
import { checkResult, type CheckResult, type PackageResult } from "./check-report";

// One instance per project. Keep only deadlines, never archive buffers
// or database handles, while later projects are being inspected.
export class LocalDelivery {
  readonly releases = new Map<string, number>();
  policyDeadline?: number;

  constructor(private readonly candidateExpiry?: string) {}

  finish(result: CheckResult, now: number): CheckResult {
    if ("error" in result) return result;
    if (this.candidateExpiry && now >= Date.parse(this.candidateExpiry)) {
      return checkError("POLICY_EXPIRED", "Candidate shared policy has expired.");
    }
    if (this.policyDeadline !== undefined && now >= this.policyDeadline) {
      return checkError("POLICY_UNAVAILABLE",
        "Shared policy expired during the local delivery check. Run miopa update-policy online.");
    }
    return checkResult(result.packages.map(pkg => requireDelivery(pkg, this.releases, now)), result.policyRevision);
  }
}

// Registry decisions authorize downloads, but a cold client still needs
// the upstream. Preserve policy warnings and never hide blocks or errors.
function requireDelivery(pkg: PackageResult, releases: ReadonlyMap<string, number>, now: number): PackageResult {
  if (pkg.source === "github" && pkg.status === "PASS" &&
      (releases.get(pkg.name + "@" + pkg.version) ?? 0) <= now) {
    return { ...pkg, status: "ERROR", delivery: "UNKNOWN", ...advice("GITHUB_RECHECK"),
      reason: "GitHub offline access expired during the local delivery check." };
  }
  if ((pkg.source === "registry" || pkg.source === "assigned") && (pkg.status === "PASS" || pkg.status === "WARN")) {
    const required = advice("REGISTRY_REQUIRED");
    return { ...pkg, status: "MISSING", delivery: "NEEDS_REGISTRY", currentStatus: pkg.status,
      currentReason: pkg.reason, currentReasonCode: pkg.reasonCode,
      reason: "Archive requires the upstream registry. " + pkg.reason, reasonCode: required.reasonCode,
      suggestions: [...(pkg.suggestions ?? []), ...required.suggestions] };
  }
  const delivery = { SKIP: "SKIP", MISSING: "MISSING", BLOCK: "BLOCKED", BYPASS: "BYPASS", ERROR: "UNKNOWN",
    PASS: "LOCAL", WARN: "UNKNOWN", REMOTE: "UNKNOWN" } as const;
  return { ...pkg, delivery: delivery[pkg.status] };
}
