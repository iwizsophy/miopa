import type { DatabaseSync } from "node:sqlite";
import type { PreparationInputs, Problem, Target } from "./cache-prepare-inputs";
import { prepareStaging, preparationState } from "./cache-prepare-store";
import { windowFailure } from "./cache-prepare-window";
import { confirmPolicy, readBody } from "./cache-maintenance";
import { inspectBody } from "./cache-verify";
import { LocalDelivery } from "./check-delivery";
import { failureResult, GitHubCheck, listedFiles } from "./check-github";
import { eligibleRelease, releaseCandidates, retainedVersions, startupTags, type ReleasePolicy } from "./github-release-policy";
import { githubToken, GitHubReleases, GitHubIntegrityError } from "./github-releases";
import { compatibleLockIntegrity, matchesLockIntegrity } from "./lock-integrity";
import { policyDigest } from "./policy-store";
import { offlineDeadline } from "./release-access";
import type { ReleaseProof } from "./release-attestation";
import { sha256, sourceKey } from "./release-cache";
import { derivedMetadata } from "./release-catalog";
import { cachedEvidence } from "./release-evidence";
import { compareMetadata, decodeMetadata, type ReleaseFiles } from "./release-metadata";

type Pending = { target: Target; files: ReleaseFiles; proof?: ReleaseProof };
type Action = (Problem | { status: "READY" | "DOWNLOAD" | "RECHECK"; reason: string }) & { until?: number };
export type PreparationEntry = {
  name: string; version: string; projects: string[]; status: Action["status"]; reason: string;
  offlineUntil: string | null; offlineGraceHours: number; offline?: string;
};
const block = (reason: string): Problem => ({ status: "BLOCKED", reason });

function remoteProblem(error: unknown): Problem {
  const failure = failureResult(error);
  return { status: failure.status === "ERROR" ? "UNCONFIRMED" : "BLOCKED", reason: failure.reasonCode ?? "GITHUB_UNCONFIRMED" };
}

// Plan against all requested versions together. A new download must not
// force another project (or an unrelated existing body) out of the cache.
function retention(db: DatabaseSync | undefined, rule: ReleasePolicy, requested: string[]) {
  const existing = db?.prepare("SELECT version FROM archives WHERE source=? AND bytes IS NOT NULL")
    .all(sourceKey(rule)).map(row => String(row.version)) ?? [];
  const resident = new Set(existing);
  const keep = retainedVersions(rule, [...new Set([...existing, ...requested])]);
  const evicts = [...retainedVersions(rule, existing)].some(version => !keep.has(version));
  return { resident, keep, evicts };
}

async function metadata(db: DatabaseSync | undefined, client: GitHubReleases, target: Target, files: ReleaseFiles) {
  if (!files.metadata) return;
  const { rule, version } = target;
  const asset = files.metadata;
  const record = db?.prepare("SELECT bytes FROM metadata WHERE source=? AND version=? AND derived=0 AND digest=?")
    .get(sourceKey(rule), version, asset.digest);
  const cached = record?.bytes instanceof Uint8Array && Buffer.from(record.bytes);
  const bytes = cached && cached.length === asset.size && sha256(cached) === asset.digest
    ? cached : await client.publishedMetadata(rule.repository, asset);
  try {
    const descriptor = decodeMetadata(bytes, rule, version, files.archive, "published");
    return { descriptor, record: { archiveDigest: files.archive.digest, derived: false, digest: asset.digest, bytes } };
  } catch { throw new GitHubIntegrityError("Invalid release metadata."); }
}

async function verify(target: Target, files: ReleaseFiles, bytes: Buffer, published: Awaited<ReturnType<typeof metadata>>) {
  try {
    if (bytes.length !== files.archive.size || sha256(bytes) !== files.archive.digest) throw new Error();
    const archive = await inspectBody(target.rule, target.version, bytes);
    if (published) compareMetadata(published.descriptor, archive);
    for (const { integrity, hash } of target.constraints.values()) {
      if ((integrity !== undefined && !await matchesLockIntegrity(bytes, integrity)) ||
          (hash !== undefined && !archive.pathname.endsWith("/" + hash + ".tgz"))) throw new Error();
    }
    return published?.record ?? derivedMetadata(archive, files);
  } catch { throw new GitHubIntegrityError("Invalid GitHub archive or lockfile constraint."); }
}

// The first check may be minutes older than the last one. Do not hand out a
// plan ID or claim an offline pass for a deadline already reached at reporting.
export function finalizePreparationChecks(input: PreparationInputs, entries: PreparationEntry[], now = Date.now()) {
  const windowReason = windowFailure(input, now);
  const expired = input.deadline !== undefined && now >= input.deadline;
  for (const entry of entries) {
    const end = entry.offlineUntil && Date.parse(entry.offlineUntil);
    if (entry.status === "BLOCKED" || entry.status === "UNCONFIRMED") {
      if (end && end <= now) entry.offlineUntil = null;
      continue;
    }
    // A planned RECHECK can show a short current grant. A completed
    // offline check must cover the requested instant, even after a race.
    const short = entry.status === "READY" && end && input.until !== undefined && end <= input.until;
    if (!windowReason && !expired && !short && (!end || end > now)) continue;
    entry.status = "UNCONFIRMED";
    entry.reason = windowReason ?? (expired ? "POLICY_UNAVAILABLE" : short ? "GITHUB_GRANT_TOO_SHORT" : "GITHUB_RECHECK");
    entry.offlineUntil = null;
    if (entry.offline) entry.offline = "ERROR";
  }
  const incomplete = expired || windowReason === "UNTIL_ELAPSED" || input.failures.length || entries.some(item => item.status === "UNCONFIRMED");
  const blocked = windowReason === "POLICY_DEADLINE" || entries.some(item => item.status === "BLOCKED");
  return { exitCode: incomplete ? 2 : blocked ? 1 : 0, windowReason };
}

// The same local delivery rules apply to the current deadline on a blocked
// plan and to the final check after applying a plan.
export function preparedDelivery(input: PreparationInputs) {
  const delivery = new LocalDelivery();
  const github = new GitHubCheck(input.options, false, false, false, undefined, delivery);
  return {
    async check({ rule, version, constraints }: Target) {
      for (const { hash, integrity } of constraints.values()) {
        const result = await github.inspect(rule, version, integrity, hash);
        if (result.status !== "PASS") return { offline: result.status, reason: result.reasonCode };
      }
      const end = delivery.releases.get(rule.name + "@" + version);
      const until = end && Math.min(end, input.deadline ?? Infinity);
      if (!until || Date.now() >= until) return { offline: "ERROR", reason: "GITHUB_RECHECK" };
      return { offline: "PASS", until };
    },
    [Symbol.dispose]() { github.close(); }
  };
}

export async function planPreparation(db: DatabaseSync | undefined, input: PreparationInputs) {
  const state = preparationState(db, input.targets);
  const entries: PreparationEntry[] = [];
  const pending: Pending[] = [];
  const requested = new Map<ReleasePolicy, string[]>();
  for (const { rule, version } of input.targets) {
    const versions = requested.get(rule) ?? [];
    if (eligibleRelease(rule, version)) versions.push(version);
    requested.set(rule, versions);
  }
  const policies = new Map<ReleasePolicy, ReturnType<typeof retention>>();
  const identities: unknown[] = [];
  const checked = Date.now();
  let client: GitHubReleases | undefined;
  let policyFailure = false;
  using local = preparedDelivery(input);
  async function inspect(target: Target): Promise<Action> {
    const { rule, version } = target;
    if (target.problem) return target.problem;
    if (rule.suspended?.has(version)) return block("VERSION_SUSPENDED");
    if (!eligibleRelease(rule, version)) return block("GITHUB_POLICY_BLOCK");
    if (!rule.offlineGraceHours) return block("OFFLINE_DISABLED");
    if (input.until !== undefined) {
      const reason = input.deadline !== undefined && input.deadline <= input.until ? "POLICY_DEADLINE" :
        checked + rule.offlineGraceHours * 3_600_000 <= input.until ? "OFFLINE_GRACE_TOO_SHORT" : undefined;
      if (reason) return { ...block(reason), until: db && (await local.check(target)).until };
    }
    const key = sourceKey(rule);
    const capacity = policies.get(rule) ?? retention(db, rule, requested.get(rule)!);
    policies.set(rule, capacity);
    if (!capacity.keep.has(version) || (!capacity.resident.has(version) && capacity.evicts)) return block("RETENTION_LIMIT");
    if (!client && !policyFailure) {
      try { await confirmPolicy(input.options); }
      catch { policyFailure = true; }
      if (!policyFailure) client = new GitHubReleases(await githubToken());
    }
    if (!client) return { status: "UNCONFIRMED", reason: "POLICY_UNAVAILABLE" };
    const tags = await client.tags(rule.repository);
    const candidates = releaseCandidates(rule, tags);
    const tag = candidates.get(version);
    if (!tag) return block(tag === null ? "GITHUB_RELEASE_AMBIGUOUS" : "GITHUB_RELEASE_MISSING");
    if (!rule.onDemand) {
      const selected = startupTags(rule, tags);
      if (selected.some(t => !candidates.get(t.version))) return block("GITHUB_RELEASE_AMBIGUOUS");
      if (!capacity.resident.has(version) && !selected.includes(tag)) return block("GITHUB_NOT_SELECTED");
      const available = new Set([...capacity.keep, ...selected.map(t => t.version)]);
      if (!retainedVersions(rule, [...available]).has(version)) return block("RETENTION_LIMIT");
    }
    const { attested, ...files } = await listedFiles(db, rule, tag, client, true);
    const published = await metadata(db, client, target, files);
    const expected = published && Buffer.from(published.descriptor.integrity.slice(7), "base64").toString("base64url");
    for (const { integrity, hash } of target.constraints.values()) {
      if ((hash && expected && hash !== expected) ||
          (integrity !== undefined && !compatibleLockIntegrity(integrity, files.archive.digest, expected ?? hash))) {
        return block("GITHUB_INTEGRITY_MISMATCH");
      }
    }
    const proof = attested?.proof;
    const item = { target, files, proof };
    // Bind the reviewed release and both assets without storing any archive
    // or metadata buffers in the plan or including credentials in its output.
    const identity = (asset: typeof files.archive | undefined) => asset && [asset.id, asset.name, asset.digest, asset.size];
    identities.push([tag.id, tag.tagName, identity(files.archive), identity(files.metadata), proof?.commit]);
    if (!db || !capacity.resident.has(version)) {
      pending.push(item);
      return { status: "DOWNLOAD", reason: "GITHUB_CACHE_MISS" };
    }
    const { bytes } = readBody(db, rule, version);
    if (!bytes) return block("GITHUB_CACHE_INVALID");
    await verify(target, files, bytes, published);
    const deadline = offlineDeadline(db, rule, key, version, client.credential);
    const evidence = !rule.requireAttestation || cachedEvidence(db, rule, version, files.archive.digest);
    const missing = db.prepare("SELECT 1 FROM missing_archives WHERE source=? AND version=?").get(key, version);
    if (deadline && evidence && !missing) {
      if (input.until !== undefined && deadline <= input.until) {
        pending.push(item);
        return { status: "RECHECK", reason: "GITHUB_GRANT_TOO_SHORT", until: deadline };
      }
      return { status: "READY", reason: "VERIFIED", until: Math.min(deadline, input.deadline ?? Infinity) };
    }
    pending.push(item);
    return { status: "RECHECK", reason: evidence ? "GITHUB_RECHECK" : "GITHUB_ATTESTATION_MISSING" };
  }

  for (const target of input.targets) {
    const result: Action = await inspect(target).catch(remoteProblem);
    const { rule, version, projects } = target;
    entries.push({ name: rule.name, version, projects: [...projects], status: result.status, reason: result.reason,
      offlineUntil: result.until ? new Date(result.until).toISOString() : null,
      offlineGraceHours: rule.offlineGraceHours });
  }
  const { exitCode, windowReason } = finalizePreparationChecks(input, entries);
  const planId = exitCode ? null : policyDigest(JSON.stringify([
    "prepare-v1", input.fingerprint, state, client?.credential, entries, identities
  ]));
  return { input, checked, state, entries, pending, client, exitCode, windowReason, planId };
}

export type PreparationPlan = Awaited<ReturnType<typeof planPreparation>>;

export async function stagePreparation(db: DatabaseSync | undefined, plan: PreparationPlan) {
  const staging = await prepareStaging();
  for (const { target, files, proof } of plan.pending) {
    try {
      const { rule, version } = target;
      const client = plan.client!;
      const existing = db && readBody(db, rule, version).bytes;
      const bytes = existing ?? await client.download(rule.repository, files.archive);
      const record = await verify(target, files, bytes, await metadata(db, client, target, files));
      staging.add(target, existing ? undefined : bytes, record, proof);
    } catch (error) {
      staging.close();
      // Other rows retain their original actions. A single bad archive
      // stops publication but says nothing about a sibling's integrity.
      const problem = remoteProblem(error);
      Object.assign(plan.entries[plan.input.targets.indexOf(target)], problem);
      plan.exitCode = problem.status === "BLOCKED" ? 1 : 2;
      plan.planId = null;
      return;
    }
  }
  return staging;
}
