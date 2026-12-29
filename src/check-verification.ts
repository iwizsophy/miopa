import { checkResult, type Completed, type PackageResult, type VerificationSummary } from "./check-report";
import type { InspectedClient } from "./doctor-client";
import { supportsFrozenInstall } from "./inspection";
import type { LockedPackage } from "./inspection-lock";
import { AttestationLocalError, loadRegistryRouting } from "./package-sources";
import type { EffectiveOptions } from "./policy-document";
import { previewFailure, type PolicyPreview, type PolicyView, type PreviewFailure } from "./policy-preview";

type Prepared = {
  options: EffectiveOptions;
  routing: Awaited<ReturnType<typeof loadRegistryRouting>>;
  gates: URL[];
  previous?: PackageResult[];
};
type Inspect = (state: Prepared) => Promise<PackageResult[] | undefined>;

function requireAttestations(options: EffectiveOptions): EffectiveOptions {
  const rules = Object.entries(options.githubReleases ?? {});
  if (!rules.some(([, rule]) => !rule.requireAttestation)) return options;
  return { ...options, githubReleases: Object.fromEntries(rules.map(([name, rule]) =>
    [name, { ...rule, requireAttestation: true }])) };
}

const expired = () => previewFailure("POLICY_EXPIRED", "The shared policy expired during inspection.");
const deadline = (view: PolicyView) => "options" in view ? view.deadline ?? Infinity : Infinity;

// Global startup failures apply even to an empty lock or a client with every
// package cached. Preserve the names from the lock, never data from a rejected
// policy, when explaining why installation cannot begin.
function stopped(rows: LockedPackage[], problem: PreviewFailure): Completed {
  const packages = rows.map(({ name, alias, version }) => ({ name, alias, version, source: "unknown" as const, ...problem }));
  return { ...checkResult(packages), exitCode: problem.status === "ERROR" ? 2 : 1 };
}

export async function compareVerification(rows: LockedPackage[], client: InspectedClient, preview: PolicyPreview,
  inspect: Inspect): Promise<Completed> {
  async function evaluate(view: PolicyView, strict: boolean, previous?: Completed) {
    if ("status" in view) return view;
    if (Date.now() >= deadline(view)) return expired();
    const options = strict ? requireAttestations(view.options) : view.options;
    if (previous && options === view.options) return previous;
    try {
      const { host, port } = options;
      if (host !== "127.0.0.1" && host !== "::1") return previewFailure("CONFIG_INVALID", "Run requires a numeric loopback address.");
      const gate = new URL("http://" + (host === "::1" ? "[::1]" : host) + ":" + port + "/");
      const routing = await loadRegistryRouting(options);
      if (new URL(client.registries.registry).href !== gate.href) {
        return previewFailure("CLIENT_REGISTRY_BYPASS", "The default client registry bypasses the temporary Miopa.", "BLOCK");
      }
      if (!supportsFrozenInstall(client)) {
        return previewFailure("LOCKFILE_INVALID", "Run requires pnpm lockfiles enabled and gitBranchLockfile disabled.");
      }
      const packages = await inspect({ options, routing, gates: [gate], previous: previous?.packages });
      if (!packages || Date.now() >= deadline(view)) return expired();
      return checkResult(packages, options.policyRevision);
    } catch (error) {
      if (error instanceof AttestationLocalError) return previewFailure("GITHUB_ATTESTATION_LOCAL", error.message, "BLOCK");
      return previewFailure("CONFIG_INVALID", "Could not prepare the local sources or registry policy.");
    }
  }

  const current = await evaluate(preview.current, false);
  const required = await evaluate(preview.required, true, preview.current === preview.required && "packages" in current ? current : undefined);
  // The second pass may outlive either grant. Assess both at the same
  // instant, including when they use different online/offline revisions.
  const now = Date.now();
  const initial = now >= deadline(preview.current) ? expired() : current;
  const baseline = "packages" in initial ? initial : stopped(rows, initial);
  const final = now >= deadline(preview.required) ? expired() : required;
  const comparison = "packages" in final ? final : stopped(rows, final);
  const signature: VerificationSummary["signature"] = "status" in preview.required ?
    (preview.required.status === "ERROR" ? "UNCONFIRMED" : "REJECTED") :
    !preview.required.document ? "NOT_CONFIGURED" : preview.required.offline ? "OFFLINE" : "VERIFIED";
  const verification: VerificationSummary = {
    currentExitCode: baseline.exitCode, currentRevision: baseline.policyRevision, requiredRevision: comparison.policyRevision,
    signature, currentFailure: "status" in initial ? initial : undefined, failure: "status" in final ? final : undefined
  };
  const packages = comparison.packages.map((row, index) => {
    const before = baseline.packages[index];
    return { ...row, currentStatus: before.status, currentReason: before.reason, currentReasonCode: before.reasonCode };
  });
  return { ...comparison, packages, verification };
}
