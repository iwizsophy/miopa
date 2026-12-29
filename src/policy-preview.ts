import { createHash } from "node:crypto";
import { githubToken } from "./github-releases";
import { advice, type CheckReasonCode } from "./check-advice";
import { applyPolicy, parsePolicy, type EffectiveOptions, type PolicyDocument } from "./policy-document";
import { PolicySignatureError } from "./policy-signature";
import { PolicyOffline, PolicyResponseError, policySource, readRemotePolicy } from "./policy-source";
import { checkPolicyHistory, policyDigest, previewReservations, readSnapshot, workstationNames } from "./policy-store";
import type { StartCommandOptions } from "./types";

export type PreviewFailure = { status: "BLOCK" | "ERROR"; reason: string } & ReturnType<typeof advice>;
type View = { options: EffectiveOptions; document?: PolicyDocument; digest?: string; deadline?: number; offline?: boolean };
export type PolicyView = View | PreviewFailure;
export type PolicyPreview = { current: PolicyView; required: PolicyView };

export function previewFailure(code: CheckReasonCode, reason: string, status: "BLOCK" | "ERROR" = "ERROR"): PreviewFailure {
  return { status, ...advice(code), reason };
}

function rejected(error: unknown): PreviewFailure {
  if (error instanceof PolicySignatureError) return previewFailure(error.code, error.message, "BLOCK");
  if (error instanceof PolicyOffline || (error instanceof PolicyResponseError && error.rateLimited)) {
    return previewFailure("POLICY_UNAVAILABLE", "GitHub is temporarily unavailable for policy verification.");
  }
  if (error instanceof PolicyResponseError) {
    return previewFailure("POLICY_UNAVAILABLE", "Could not confirm GitHub policy access. Check repository, path and ref.");
  }
  return previewFailure("POLICY_CONFLICT", "Invalid, changed or older shared policy. Review the revision, contents and local sources.");
}

async function fallback(options: StartCommandOptions, error: unknown, allowOffline: boolean): Promise<PolicyView> {
  if (allowOffline && error instanceof PolicyOffline) {
    try {
      const { document, digest, deadline } = await readSnapshot(options);
      return { options: applyPolicy(options, document), document, digest, deadline, offline: true };
    } catch (cause) {
      // Even offline, report a known invalid signature distinctly from a
      // missing or expired cache. Neither can extend the last online grant.
      if (cause instanceof PolicySignatureError) return rejected(cause);
    }
  }
  return rejected(error);
}

// Read a single commit for the two decisions. An already mandatory signature
// must pass before any routing instructions in the downloaded document are used.
export async function previewPolicy(base: StartCommandOptions, auth?: { token: string | undefined },
  allowOffline = false): Promise<PolicyPreview> {
  const options = await workstationNames(base);
  const same = (view: PolicyView) => ({ current: view, required: view });
  if (!base.sharedPolicy) return same({ options });
  const source = policySource(base.sharedPolicy);
  const strict = { ...options, sharedPolicy: { ...base.sharedPolicy, requireSignature: true } };
  let remote;
  try {
    remote = await readRemotePolicy(source, auth, true);
  } catch (error) {
    const current = await fallback(options, error, allowOffline);
    return source.requireSignature ? same(current) : { current, required: await fallback(strict, error, allowOffline) };
  }

  let required: PolicyView | undefined;
  try { await remote.verify(); }
  catch (error) {
    required = await fallback(strict, error, allowOffline);
    if (source.requireSignature) return same(required);
  }
  // Signature verification precedes parsing under enforcement. A failure
  // (or a signed snapshot during an outage) must survive a separate error
  // in the optional policy body.
  const decisions = (current: PolicyView) => ({ current, required: required ?? current });
  try {
    const doc = await parsePolicy(remote.body);
    const deadline = doc.expiresAt ? Date.parse(doc.expiresAt) : Infinity;
    if (deadline <= Date.now()) return decisions(previewFailure("POLICY_EXPIRED", "Shared policy has expired."));
    await checkPolicyHistory(base, doc.revision, remote.body);
    const document = await previewReservations(base, doc);
    const current = { options: applyPolicy(options, document), document, digest: policyDigest(remote.body), deadline };
    return decisions(current);
  } catch (error) { return decisions(rejected(error)); }
}

// Keep snapshots private to one check invocation. Distinct config paths have
// independent revision floors even when they point at the same repository.
export class PolicyPreviews {
  private readonly entries = new Map<string, Promise<PolicyPreview>>();

  async resolve(base: StartCommandOptions) {
    const token = base.sharedPolicy ? await githubToken() : undefined;
    const credential = createHash("sha256").update(token ?? "").digest("hex");
    const key = JSON.stringify([base, credential]);
    let pending = this.entries.get(key);
    if (!pending) {
      pending = previewPolicy(base, { token }, true);
      this.entries.set(key, pending);
    }
    return pending;
  }
}
