import semver from "semver";
import { version as clientVersion } from "../package.json";
import type { PolicyDocument } from "./policy-document";
import type { StartCommandOptions } from "./types";

// Keep this matrix explicit. A version number alone does not establish
// support for an untested patch, prerelease or a future schema.
const baselines = new Set(["0.15.0", "0.16.0", "0.17.0", "0.18.0", "0.19.0", "0.20.0", clientVersion]);
const changes = {
  SHARED_TRUST: "Older clients reject this workstation setting, even when disabled.",
  RELEASE_ATTESTATION: "Older clients reject the field even when it is false.",
  PNPM_DOCUMENTS: "The lockfile has separate boot and project documents.",
  PNPM_TAR: "This lockfile uses tar integrity instead of the compressed archive digest."
};

export function feature(code: keyof typeof changes, path: string) {
  return { code, path, requiredVersion: "0.16.0", reason: changes[code] };
}

export type CompatibilityInput = {
  source: "config" | "policy" | "cachedPolicy" | "lockfile" | "command";
  command?: string;
  index?: number;
  project?: string;
  revision?: number;
  features: (ReturnType<typeof feature> | {
    code: "CLI_COMMAND" | "CLI_OPTION"; path: string; requiredVersion: string; reason: string;
  })[];
  error?: string;
};

export function releaseFeatures(input: Pick<PolicyDocument, "githubReleases">) {
  return Object.entries(input.githubReleases ?? {}).flatMap(([name, rule]) =>
    Object.hasOwn(rule, "requireAttestation")
      ? [feature("RELEASE_ATTESTATION", "githubReleases." + name + ".requireAttestation")] : []);
}

export function configFeatures(input: StartCommandOptions) {
  const fields = ["requireSignature", "trustedKeys", "requireAttestation"];
  return [
    ...fields.flatMap(key => input.sharedPolicy && Object.hasOwn(input.sharedPolicy, key)
      ? [feature("SHARED_TRUST", "sharedPolicy." + key)] : []),
    ...releaseFeatures(input)
  ];
}

export function compatibilityReport(baseline: string, inputs: CompatibilityInput[], json: boolean,
  policy?: { revision: number; expiresAt: string | null }) {
  if (semver.valid(baseline) !== baseline) throw new Error();
  const known = baselines.has(baseline);
  // Develop packages can have the version of the previous release plus
  // "-dev.<run>". Only that exact development build can stand in for new
  // commands. A released baseline stays fixed even before our next version bump.
  const currentDev = baseline === clientVersion && !!semver.prerelease(clientVersion);
  const needsUpdate = (required: string) => !currentDev && semver.lt(baseline, required);
  const checks = inputs.map(input => {
    const incompatible = input.features.some(item => needsUpdate(item.requiredVersion));
    const status = !known || input.error ? "UNCONFIRMED" : incompatible ? "INCOMPATIBLE" : "COMPATIBLE";
    return { ...input, status };
  });
  const status = checks.some(item => item.status === "UNCONFIRMED") ? "UNCONFIRMED" :
    checks.some(item => item.status === "INCOMPATIBLE") ? "INCOMPATIBLE" : "COMPATIBLE";
  const exitCode = status === "UNCONFIRMED" ? 2 : status === "INCOMPATIBLE" ? 1 : 0;
  // This is a lower bound for detected features, not a claim about support
  // for versions older than the first entry in the matrix.
  const requiredVersion = semver.rsort([...new Set(inputs.flatMap(input =>
    input.features.map(item => item.requiredVersion)))])[0] ?? null;
  const actions: string[] = [];
  if (!known) actions.push("No compatibility data for this client. Check the exact version on developer machines and CI.");
  if (inputs.some(input => input.error)) actions.push("Resolve unconfirmed inputs and run this check again before rollout.");
  if (requiredVersion && known && needsUpdate(requiredVersion)) actions.push(
    "Update Miopa on developer machines and CI to at least " + requiredVersion + ". Check the installed version on each machine.",
    inputs.some(item => item.source === "command") ? "Recheck the required commands before updating CI." :
      "Recheck compatibility, then distribute the configuration, policy or lockfile."
  );
  const report = { ...policy, clientVersion, baseline, status, requiredVersion, checks, actions, exitCode };
  const lines = json ? [JSON.stringify(report)] : [
    "Miopa " + clientVersion + " | client " + baseline + " | " + status,
    ...checks.flatMap(item => [
      [item.status, item.source, item.index, item.command, item.project, item.revision && "revision " + item.revision, item.error].filter(Boolean).join(" "),
      ...item.features.map(f => "  " + f.path + " requires " + f.requiredVersion + " [" + f.code + "] " + f.reason)
    ]),
    ...actions.map((action, i) => (i + 1) + ". " + action)
  ];
  return { exitCode, lines };
}
