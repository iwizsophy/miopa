import type { DatabaseSync } from "node:sqlite";
import { checkDatabase, readBody } from "./cache-maintenance";
import type { PreparationInputs, Target } from "./cache-prepare-inputs";
import { policyDigest } from "./policy-store";
import { offlineDeadline, savedProof } from "./release-access";
import type { ReleaseProof } from "./release-attestation";
import { openReleaseDatabase, retentionPolicy, sha256, sourceKey, type CachedMetadata } from "./release-cache";

// Compare the affected sources on the planning snapshot and again inside
// the write transaction. Include evicted pins and repository revocations.
// An absent database has the same state as a newly initialized empty one.
export function preparationState(db: DatabaseSync | undefined, targets: Target[]) {
  const sources = new Set<string>();
  const state: unknown[] = [];
  for (const { rule, version } of targets) {
    const key = sourceKey(rule);
    if (!sources.has(key)) {
      sources.add(key);
      state.push([key, db?.prepare("SELECT policy FROM retention WHERE source=?").get(key),
        db?.prepare("SELECT revision FROM release_revisions WHERE repository=?").get(rule.repository),
        db?.prepare("SELECT version FROM archives WHERE source=? AND bytes IS NOT NULL ORDER BY version").all(key) ?? []]);
    }
    const body = db && readBody(db, rule, version);
    const metadata = db?.prepare("SELECT * FROM metadata WHERE source=? AND version=?").get(key, version);
    state.push([key, version, body?.digest, body?.bytes && sha256(body.bytes),
      metadata && [metadata.archiveDigest, metadata.digest, metadata.derived,
        metadata.bytes instanceof Uint8Array && sha256(Buffer.from(metadata.bytes))],
      db?.prepare("SELECT * FROM release_checks WHERE source=? AND version=?").get(key, version),
      db && savedProof(db, key, version),
      db?.prepare("SELECT assetId FROM missing_archives WHERE source=? AND version=?").get(key, version),
      db?.prepare("SELECT archiveDigest, digest FROM metadata_mismatches WHERE source=? AND version=? ORDER BY 1,2")
        .all(key, version) ?? []]);
  }
  return policyDigest(JSON.stringify(state));
}

// An anonymous SQLite database keeps uncommitted bodies off the JS heap.
// A failed download, stale plan or failed grant never publishes a subset.
export async function prepareStaging() {
  const { DatabaseSync } = await import("node:sqlite");
  const staged = new DatabaseSync("");
  staged.exec("PRAGMA temp_store=FILE; CREATE TEMP TABLE pending(source, version, bytes, pin, derived, digest, metadata, PRIMARY KEY(source, version))");
  const add = staged.prepare("INSERT INTO pending VALUES(?,?,?,?,?,?,?)");
  const pending = new Map<Target, ReleaseProof | undefined>();
  return {
    add(target: Target, bytes: Buffer | undefined, metadata: CachedMetadata, proof?: ReleaseProof) {
      add.run(sourceKey(target.rule), target.version, bytes ?? null, metadata.archiveDigest, Number(metadata.derived),
        metadata.digest, metadata.bytes);
      pending.set(target, proof);
    },
    async commit(input: PreparationInputs, state: string, checked: number, credential: string) {
      if (!pending.size) return;
      const { db, access } = await openReleaseDatabase(input.options);
      try {
        db.exec("PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE");
        checkDatabase(db);
        if (preparationState(db, input.targets) !== state) throw new Error("Cache changed during preparation.");
        const get = staged.prepare("SELECT * FROM pending WHERE source=? AND version=?");
        for (const [{ rule, version }, proof] of pending) {
          const key = sourceKey(rule);
          const row = get.get(key, version)!;
          if (row.bytes !== null) {
            const result = db.prepare(`INSERT INTO archives VALUES (?, ?, ?, ?)
              ON CONFLICT(source, version) DO UPDATE SET bytes=excluded.bytes
              WHERE digest=excluded.digest AND bytes IS NULL`).run(key, version, row.pin, row.bytes);
            if (!result.changes) throw new Error("Release pin changed.");
          }
          db.prepare("INSERT OR REPLACE INTO retention VALUES (?, ?)").run(key, retentionPolicy(rule));
          db.prepare("INSERT OR REPLACE INTO metadata VALUES (?, ?, ?, ?, ?, ?)")
            .run(key, version, row.pin, row.derived, row.digest, row.metadata);
          db.prepare("DELETE FROM missing_archives WHERE source=? AND version=?").run(key, version);
          access.confirmInTransaction(rule, key, version, checked, access.revision(rule.repository), credential, proof);
        }
        // A previously READY version can expire while another one is being
        // saved. Validate the actual grants for the whole batch before commit.
        const now = Date.now();
        const through = input.until ?? now;
        if (input.until !== undefined && now >= input.until) return { elapsedAt: now };
        if (now < checked || (input.deadline !== undefined && through >= input.deadline) ||
            input.targets.some(({ rule, version }) =>
              (offlineDeadline(db, rule, sourceKey(rule), version, credential) ?? 0) <= through)) {
          throw new Error("Expired grant.");
        }
        db.exec("COMMIT");
      } finally {
        if (db.isTransaction) db.exec("ROLLBACK");
        db.close();
      }
    },
    close() { staged.close(); }
  };
}

export type PrepareStaging = Awaited<ReturnType<typeof prepareStaging>>;
