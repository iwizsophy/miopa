import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { ReleaseAccess } from "./release-access";
import { defaultConfigName } from "./config";
import { retainedVersions, type ReleasePolicy } from "./github-release-policy";
import type { SuspendedVersions } from "./policy-document";
import type { StartCommandOptions } from "./types";

export function releaseCacheFile(options: StartCommandOptions): string {
  const configured = process.env.MIOPA_RELEASE_CACHE_DIR;
  if (configured !== undefined && !path.isAbsolute(configured)) throw new Error("MIOPA_RELEASE_CACHE_DIR must be an absolute path.");
  const base = process.platform === "win32" ? process.env.LOCALAPPDATA : process.env.XDG_CACHE_HOME;
  const homeFolder = process.platform === "win32" ? "AppData/Local" : process.platform === "darwin" ? "Library/Caches" : ".cache";
  const platformBase = base && path.isAbsolute(base) ? base : path.join(os.homedir(), homeFolder);
  const root = configured ?? path.join(platformBase, "miopa", "github-releases");
  const config = path.resolve(options.cwd, options.configPath || defaultConfigName);
  const id = createHash("sha256").update(process.platform === "win32" ? config.toLowerCase() : config).digest("hex");
  return path.join(root, id, "releases.sqlite");
}

export function sourceKey(rule: Pick<ReleasePolicy, "name" | "repository" | "assetPattern">): string {
  return JSON.stringify([rule.name, rule.repository, rule.assetPattern]);
}

export function retentionPolicy(rule: ReleasePolicy): string {
  return JSON.stringify([rule.versionRange, rule.keepLatest, rule.keepVersions, rule.onDemand, [...(rule.suspended ?? [])].sort(), rule.requireAttestation]);
}

export function sha256(bytes: Buffer): string {
  return "sha256:" + createHash("sha256").update(bytes).digest("hex");
}

export type CachedMetadata = { archiveDigest: string; derived: boolean; digest: string; bytes: Buffer };

export async function openReleaseDatabase(options: StartCommandOptions) {
  const file = releaseCacheFile(options);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    if (!(await lstat(file)).isFile()) throw new Error("Expected a regular release cache file.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA auto_vacuum=FULL; PRAGMA journal_mode=WAL;");
    db.exec("CREATE TABLE IF NOT EXISTS archives (source TEXT, version TEXT, digest TEXT NOT NULL, bytes BLOB, PRIMARY KEY(source, version)) WITHOUT ROWID");
    db.exec("CREATE TABLE IF NOT EXISTS retention (source TEXT PRIMARY KEY, policy TEXT NOT NULL) WITHOUT ROWID");
    db.exec(`CREATE TABLE IF NOT EXISTS metadata (
      source TEXT, version TEXT, archiveDigest TEXT NOT NULL, derived INTEGER NOT NULL,
      digest TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(source, version)
    ) WITHOUT ROWID`);
    db.exec(`CREATE TABLE IF NOT EXISTS metadata_mismatches (
      source TEXT, version TEXT, archiveDigest TEXT, digest TEXT,
      PRIMARY KEY(source, version, archiveDigest, digest)
    ) WITHOUT ROWID`);
    db.exec(`CREATE TABLE IF NOT EXISTS missing_archives (
      source TEXT, version TEXT, assetId INTEGER, PRIMARY KEY(source, version)
    ) WITHOUT ROWID`);
    return { db, access: new ReleaseAccess(db) };
  } catch (error) { db.close(); throw error; }
}

export class ReleaseCache {
  private readonly frozen = new Set<string>();
  private constructor(private readonly db: DatabaseSync, readonly access: ReleaseAccess) {}

  static async open(options: StartCommandOptions): Promise<ReleaseCache> {
    const { db, access } = await openReleaseDatabase(options);
    try {
      // Stage large protected ranges on disk; no network request holds a writer lock.
      db.exec("PRAGMA temp_store=FILE; CREATE TEMP TABLE pending(version TEXT PRIMARY KEY, digest TEXT, bytes BLOB)");
      db.exec("CREATE TEMP TABLE pending_metadata AS SELECT * FROM metadata WHERE 0");
      return new ReleaseCache(db, access);
    } catch (error) { db.close(); throw error; }
  }

  entries(key: string): Map<string, string> {
    const table = this.frozen.has(key) ? "snapshot" : "archives";
    const rows = this.db.prepare(`SELECT version, digest FROM ${table} WHERE source = ? AND bytes IS NOT NULL`).all(key);
    return new Map(rows.map(row => [String(row.version), String(row.digest)]));
  }

  // Include metadata-only versions and retained snapshots, but not digest-only history.
  managed(key: string): Set<string> {
    const rows = this.db.prepare(`SELECT version FROM archives WHERE source = ? AND bytes IS NOT NULL
      UNION SELECT version FROM metadata WHERE source = ?`).all(key, key);
    const versions = new Set(rows.map(row => String(row.version)));
    if (this.frozen.has(key)) {
      // Ordinary retention changes preserve a running startup snapshot. Revocation
      // or expiry in a different process must invalidate it immediately.
      this.db.prepare(`DELETE FROM snapshot WHERE source = ? AND NOT EXISTS
        (SELECT 1 FROM release_checks c WHERE c.source = snapshot.source AND c.version = snapshot.version)`).run(key);
      for (const version of this.entries(key).keys()) versions.add(version);
    }
    return versions;
  }

  rememberedDigest(key: string, version: string): string | undefined {
    const row = this.db.prepare("SELECT digest FROM archives WHERE source = ? AND version = ?").get(key, version);
    return row && String(row.digest);
  }

  // Never advertise the same disproved claim again, even after a restart.
  // A corrected JSON asset has a different digest and can be checked normally.
  rememberMismatch(key: string, version: string, archiveDigest: string, digest: string): void {
    this.db.prepare("INSERT OR IGNORE INTO metadata_mismatches VALUES (?, ?, ?, ?)")
      .run(key, version, archiveDigest, digest);
  }

  hasMismatch(key: string, version: string, archiveDigest: string, digest: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM metadata_mismatches
      WHERE source = ? AND version = ? AND archiveDigest = ? AND digest = ?`).get(key, version, archiveDigest, digest);
  }

  // An absent row allows normal discovery. A missing archive requires a
  // full asset list, and an individual 404 also requires checking that ID.
  missingArchive(key: string, version: string): { assetId?: number } | undefined {
    const row = this.db.prepare("SELECT assetId FROM missing_archives WHERE source = ? AND version = ?").get(key, version);
    if (row) return { assetId: row.assetId === null ? undefined : Number(row.assetId) };
  }

  markMissing(key: string, version: string, assetId?: number): void {
    this.db.prepare(`INSERT INTO missing_archives VALUES (?, ?, ?)
      ON CONFLICT(source, version) DO UPDATE SET assetId = excluded.assetId
      WHERE excluded.assetId IS NOT NULL AND assetId IS NOT excluded.assetId`).run(key, version, assetId ?? null);
  }

  clearMissing(key: string, version: string): void {
    this.db.prepare("DELETE FROM missing_archives WHERE source = ? AND version = ?").run(key, version);
  }

  metadata(key: string, version: string): CachedMetadata | undefined {
    const row = this.db.prepare("SELECT * FROM metadata WHERE source = ? AND version = ?").get(key, version);
    if (!(row?.bytes instanceof Uint8Array)) return;
    return { archiveDigest: String(row.archiveDigest), derived: row.derived === 1,
      digest: String(row.digest), bytes: Buffer.from(row.bytes) };
  }

  stageMetadata(key: string, version: string, record: CachedMetadata): void {
    this.db.prepare("INSERT INTO pending_metadata VALUES (?, ?, ?, ?, ?, ?)")
      .run(key, version, record.archiveDigest, Number(record.derived), record.digest, record.bytes);
  }

  clearMetadataStaging(): void { this.db.exec("DELETE FROM pending_metadata"); }

  private pinMetadata(key: string) {
    const conflict = this.db.prepare(`SELECT 1 FROM pending_metadata m JOIN archives a USING (source, version)
      WHERE m.source = ? AND m.archiveDigest <> a.digest LIMIT 1`).get(key);
    if (conflict) throw new Error("Published archive changed during metadata retrieval.");
    this.db.prepare(`INSERT OR IGNORE INTO archives
      SELECT source, version, archiveDigest, NULL FROM pending_metadata WHERE source = ?`).run(key);
  }

  // A refresh stages all versions without holding a writer lock across
  // network calls. Only a complete package may replace the old metadata.
  commitMetadata(key: string, replace: boolean, guard?: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      guard?.();
      this.pinMetadata(key);
      if (replace) this.db.prepare("DELETE FROM metadata WHERE source = ?").run(key);
      this.db.prepare("INSERT OR REPLACE INTO metadata SELECT * FROM pending_metadata WHERE source = ?").run(key);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  saveMetadata(key: string, version: string, record: CachedMetadata, guard: () => void): void {
    this.stageMetadata(key, version, record);
    try { this.commitMetadata(key, false, guard); } finally { this.clearMetadataStaging(); }
  }

  bytes(key: string, version: string): Buffer {
    const table = this.frozen.has(key) ? "snapshot" : "archives";
    const data = this.db.prepare(`SELECT bytes FROM ${table} WHERE source = ? AND version = ?`).get(key, version)?.bytes;
    if (!(data instanceof Uint8Array)) throw new Error("Cannot read cached GitHub release " + version);
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }

  clearStaging(): void { this.db.exec("DELETE FROM pending; DELETE FROM pending_metadata"); }

  // Register before the first network request. A slow or still-running older
  // gate must not overwrite the retention decisions of a new configuration.
  // A suspension follows the package even if the same revision switches
  // repositories, changes the pattern, or moves it to a manual local source.
  // Revoke old offline grants and bodies, keeping the immutable digest pins.
  revokeSuspended(suspensions: SuspendedVersions): void {
    const rows = this.db.prepare(`SELECT source, version FROM release_checks
      UNION SELECT source, version FROM archives WHERE bytes IS NOT NULL
      UNION SELECT source, version FROM metadata`).all();
    for (const row of rows) {
      const key = String(row.source);
      const [name, repository] = JSON.parse(key);
      const version = String(row.version);
      if (Object.hasOwn(suspensions, name) && Object.hasOwn(suspensions[name], version)) {
        this.access.restrict(repository, true, key, version);
      }
    }
  }

  activate(rule: ReleasePolicy): void {
    this.db.prepare(`INSERT INTO retention VALUES (?, ?) ON CONFLICT(source)
      DO UPDATE SET policy = excluded.policy WHERE policy <> excluded.policy`).run(sourceKey(rule), retentionPolicy(rule));
  }

  stage(version: string, digest: string, bytes: Buffer): void {
    this.db.prepare("INSERT INTO pending VALUES (?, ?, ?)").run(version, digest, bytes);
  }

  // Serialize the import's final rename with a concurrent release commit. Only the
  // digest is recorded here; manually imported bytes stay in the manual store.
  publishManual(rule: ReleasePolicy, version: string, digest: string, publish: () => void): void {
    const key = sourceKey(rule);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const known = this.rememberedDigest(key, version);
      if (known && known !== digest) throw new Error("Conflicting bytes for " + rule.name + "@" + version);
      if (!known) this.db.prepare("INSERT INTO archives VALUES (?, ?, ?, NULL)").run(key, version, digest);
      publish();
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  commitDownload(rule: ReleasePolicy, verified: ReadonlyMap<string, string>, version: string, digest: string, bytes: Buffer,
    metadata: CachedMetadata | undefined, guard: () => void): void {
    try {
      this.stage(version, digest, bytes);
      if (metadata) this.stageMetadata(sourceKey(rule), version, metadata);
      this.commit(rule, verified, { revalidateBeforePruning: true, guard });
    } finally { this.clearStaging(); }
  }

  commit(rule: ReleasePolicy, verified: ReadonlyMap<string, string>, options?: { revalidateBeforePruning?: boolean; guard?: () => void }): void {
    const key = sourceKey(rule);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      options?.guard?.();
      // A strict on-demand startup stages metadata without importing bodies.
      // Bind digest history in the same transaction, just as commitMetadata does.
      if (rule.requireAttestation && rule.onDemand) this.pinMetadata(key);
      const active = this.db.prepare("SELECT policy FROM retention WHERE source = ?").get(key);
      const current = !active || active.policy === retentionPolicy(rule);
      const existing = this.entries(key);
      // A stale policy may serve its verified download and remember its
      // digest, but must neither store bodies nor evict current entries.
      const keep = current ? retainedVersions(rule, [...new Set([...existing.keys(), ...verified.keys()])]) : new Set<string>();
      if (current && options?.revalidateBeforePruning && [...existing.keys()].some(version => !keep.has(version))) {
        // Startup validated these entries earlier. Recheck the retained bytes
        // before a request-time update discards any previously cached body.
        for (const [version, digest] of existing) {
          if (keep.has(version) && sha256(this.bytes(key, version)) !== digest) {
            throw new Error("Cached SHA-256 mismatch for " + rule.name + "@" + version);
          }
        }
      }
      for (const [version, digest] of verified) {
        const remembered = this.rememberedDigest(key, version);
        if (remembered && remembered !== digest) throw new Error("Conflicting GitHub release bytes for " + version);
        if (existing.has(version)) continue;
        if (!keep.has(version)) {
          // An older lock can be served directly without writing a large
          // transient body to the main database and its write-ahead log.
          if (!remembered) this.db.prepare("INSERT INTO archives VALUES (?, ?, ?, NULL)").run(key, version, digest);
          continue;
        }
        const added = this.db.prepare(`INSERT INTO archives SELECT ?, version, digest, bytes FROM pending WHERE version = ? AND digest = ?
          ON CONFLICT(source, version) DO UPDATE SET bytes = excluded.bytes`)
          .run(key, version, digest);
        if (!added.changes) throw new Error("Cached release changed during synchronization. Retry startup.");
        existing.set(version, digest);
      }
      // Another gate may have committed a version while this gate was verifying its archives.
      for (const version of keep) {
        if (!verified.has(version)) throw new Error("Cached release changed during synchronization. Retry startup.");
      }
      if (current) {
        const remove = this.db.prepare("UPDATE archives SET bytes = NULL WHERE source = ? AND version = ?");
        for (const version of existing.keys()) if (!keep.has(version)) remove.run(key, version);
      }
      this.db.prepare("INSERT OR REPLACE INTO metadata SELECT * FROM pending_metadata WHERE source = ?").run(key);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  // Revalidation must observe other processes' revocations even in startup-only mode.
  // Do not hold an open read transaction for the lifetime of the server.
  beginServing(rules: ReleasePolicy[]): void {
    this.db.exec("VACUUM temp");
    for (const rule of rules) {
      if (rule.onDemand) continue;
      if (!this.frozen.size) {
        this.db.exec("CREATE TEMP TABLE snapshot AS SELECT * FROM archives WHERE 0; CREATE UNIQUE INDEX temp.snapshot_key ON snapshot(source, version)");
      }
      const key = sourceKey(rule);
      this.db.prepare("INSERT INTO snapshot SELECT * FROM archives WHERE source = ? AND bytes IS NOT NULL").run(key);
      this.frozen.add(key);
    }
  }

  // A retired package may share its connection with other active sources.
  // Release its temporary startup snapshot without touching persisted history.
  dropSnapshot(rule: ReleasePolicy): void {
    const key = sourceKey(rule);
    if (this.frozen.delete(key)) this.db.prepare("DELETE FROM snapshot WHERE source = ?").run(key);
  }

  close(): void { this.db.close(); }
}
