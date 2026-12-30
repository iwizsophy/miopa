import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { resolveInspectionOptions } from "./config";
import { listedFiles } from "./check-github";
import { GitHubIntegrityError, GitHubReleases, githubToken } from "./github-releases";
import { eligibleRelease, MissingReleaseArchive, releaseCandidates, startupTags, type ReleasePolicy } from "./github-release-policy";
import type { EffectiveOptions } from "./policy-document";
import { fetchPolicy, policySource } from "./policy-source";
import { policyDigest, readSnapshot } from "./policy-store";
import { AttestationError } from "./release-attestation";
import { sourceKey } from "./release-cache";
import type { ReleaseFiles } from "./release-metadata";

export type Availability = "NOT_CHECKED" | "MISSING" | "CONFLICT" | "UNKNOWN" | "NOT_SELECTED" | "STARTUP" | "ON_DEMAND";
type Listing = { availability: Availability; files?: ReleaseFiles; client?: GitHubReleases };

export async function confirmPolicy(options: EffectiveOptions) {
  if (!options.sharedPolicy) return;
  const body = await fetchPolicy(policySource(options.sharedPolicy));
  const saved = await readSnapshot(options);
  if (saved.document.revision !== options.policyRevision || policyDigest(body) !== saved.digest) {
    throw new Error("Shared policy changed.");
  }
}

// Scope pagination and authentication to a single invocation. The serving
// catalog also mutates grants and cache state, so use check's read-only path.
export class CacheRemote {
  private client?: Promise<GitHubReleases>;

  constructor(private readonly options: EffectiveOptions) {}

  async lookup(db: DatabaseSync, rule: ReleasePolicy, version: string): Promise<Listing> {
    if (!eligibleRelease(rule, version)) return { availability: "NOT_SELECTED" };
    // Avoid fetching any release under an already superseded policy.
    // The write guard checks again after the last network request.
    if (!this.client) await confirmPolicy(this.options);
    try {
      const client = await (this.client ??= githubToken().then(token => new GitHubReleases(token)));
      const tags = await client.tags(rule.repository);
      const tag = releaseCandidates(rule, tags).get(version);
      if (!tag) return { availability: tag === null ? "CONFLICT" : "MISSING" };
      const files = await listedFiles(db, rule, tag, client, true);
      const availability = rule.onDemand ? "ON_DEMAND" :
        startupTags(rule, tags).includes(tag) ? "STARTUP" : "NOT_SELECTED";
      return { availability, client, files };
    } catch (error) {
      return { availability: error instanceof MissingReleaseArchive ? "MISSING" :
        error instanceof GitHubIntegrityError || (error instanceof AttestationError && !error.incomplete) ? "CONFLICT" : "UNKNOWN" };
    }
  }
}

export function readBody(db: DatabaseSync, rule: Pick<ReleasePolicy, "name" | "repository" | "assetPattern">, version: string) {
  const row = db.prepare("SELECT digest, bytes FROM archives WHERE source = ? AND version = ?").get(sourceKey(rule), version);
  return { digest: row?.digest, bytes: row?.bytes instanceof Uint8Array ? Buffer.from(row.bytes.buffer, row.bytes.byteOffset, row.bytes.byteLength) : undefined };
}

export function checkDatabase(db: DatabaseSync) {
  const rows = db.prepare("PRAGMA integrity_check").all();
  if (rows.length !== 1 || rows[0].integrity_check !== "ok" ||
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'trigger'").get()) throw new Error("Invalid cache database.");
  // SQLite can report a healthy file even if required history is missing.
  // Check the schema before inspecting any payloads or contacting GitHub.
  db.exec(`SELECT source, version, digest, bytes FROM archives LIMIT 0;
    SELECT source, version, archiveDigest, derived, digest, bytes FROM metadata LIMIT 0;
    SELECT source, version, archiveDigest, digest FROM metadata_mismatches LIMIT 0;
    SELECT source, version, assetId FROM missing_archives LIMIT 0;
    SELECT source, version, checked, expires, suspended, credential FROM release_checks LIMIT 0;
    SELECT repository, revision FROM release_revisions LIMIT 0;
    SELECT source, policy FROM retention LIMIT 0`);
}

// Plan using one read snapshot. Never hold a write lock over a GitHub request.
// SQLite's connection-local data_version also detects a revoke-and-restore.
export function maintenanceGuard(db: DatabaseSync, options: EffectiveOptions, cwd: string,
  flags: { config?: string; "server-dir"?: string }) {
  const generation = () => db.prepare("PRAGMA data_version").get()!.data_version;
  const start = generation();
  return async (write: () => void, validate?: () => Promise<void>) => {
    await confirmPolicy(options);
    const current = await resolveInspectionOptions(cwd, flags);
    if (!isDeepStrictEqual(current, options)) throw new Error("Configuration changed.");
    await validate?.();
    db.exec("COMMIT; BEGIN IMMEDIATE");
    try {
      if (generation() !== start) throw new Error("Cache changed.");
      write();
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  };
}

export type MaintenanceGuard = ReturnType<typeof maintenanceGuard>;
