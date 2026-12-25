import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { applyPolicy, parsePolicy, type EffectiveOptions, type PolicyDocument } from "./policy-document";
import { fetchPolicy, policySource, PolicyOffline } from "./policy-source";
import type { StartCommandOptions } from "./types";

type Snapshot = { document: PolicyDocument; digest: string; checked: number; deadline: number; offline: boolean };

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

export function policyFile(options: StartCommandOptions) {
  const root = process.env.MIOPA_POLICY_CACHE_DIR;
  if (root !== undefined && !path.isAbsolute(root)) throw new Error("MIOPA_POLICY_CACHE_DIR must be an absolute path.");
  const base = process.platform === "win32" ? process.env.LOCALAPPDATA : process.env.XDG_CACHE_HOME;
  const home = process.platform === "win32" ? "AppData/Local" : process.platform === "darwin" ? "Library/Caches" : ".cache";
  const cache = root ?? path.join(base && path.isAbsolute(base) ? base : path.join(os.homedir(), home), "miopa", "policies");
  const config = path.resolve(options.cwd, options.configPath || "miopa.config.json");
  const { repository, path: file, ref } = policySource(options.sharedPolicy!);
  const key = JSON.stringify([process.platform === "win32" ? config.toLowerCase() : config, repository, file, ref]);
  return path.join(cache, hash(key) + ".sqlite");
}

class MissingPolicyCache extends Error {}

async function database(options: StartCommandOptions, readOnly: boolean) {
  const file = policyFile(options);
  if (!readOnly) await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const info = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info && !info.isFile()) throw new Error("Expected a regular shared policy cache file.");
  if (readOnly && !info) throw new MissingPolicyCache("No cached shared policy. Run miopa update-policy.");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF;");
    if (!readOnly) db.exec(`CREATE TABLE IF NOT EXISTS policy(
      id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, digest TEXT NOT NULL,
      body TEXT, checked INTEGER NOT NULL)`);
    return db;
  } catch (error) { db.close(); throw error; }
}

function snapshot(options: StartCommandOptions, document: PolicyDocument, digest: string, checked: number, offline: boolean): Snapshot {
  const { maxAgeHours } = policySource(options.sharedPolicy!);
  const deadline = Math.min(checked + maxAgeHours * 3_600_000, document.expiresAt ? Date.parse(document.expiresAt) : Infinity);
  const now = Date.now();
  if (!Number.isSafeInteger(checked) || checked > now || now >= deadline) throw new Error("Shared policy expired. Run miopa update-policy.");
  return { document, digest, checked, deadline, offline };
}

// A live diagnosis must respect the revision floor, including a row with
// revoked offline access. Do not initialize a database on a new workstation.
export async function checkPolicyHistory(options: StartCommandOptions, revision: number, body: string) {
  const db = await database(options, true).catch(error => {
    if (!(error instanceof MissingPolicyCache)) throw error;
  });
  if (!db) return;
  try {
    const row = db.prepare("SELECT revision, digest FROM policy WHERE id=1").get();
    if (row && (!Number.isSafeInteger(row.revision) || revision < Number(row.revision) ||
        (revision === row.revision && hash(body) !== row.digest))) {
      throw new Error("Shared policy revision decreased or changed without a revision increase.");
    }
  } finally { db.close(); }
}

async function readSnapshot(options: StartCommandOptions): Promise<Snapshot> {
  const db = await database(options, true);
  try {
    const row = db.prepare("SELECT * FROM policy WHERE id=1").get();
    if (typeof row?.body !== "string" || hash(row.body) !== row.digest) throw new Error();
    const doc = await parsePolicy(row.body);
    if (doc.revision !== row.revision) throw new Error();
    return snapshot(options, doc, row.digest, Number(row.checked), true);
  } catch {
    throw new Error("No usable cached shared policy. Run miopa update-policy.");
  } finally { db.close(); }
}

export async function cachedOptions(options: StartCommandOptions): Promise<EffectiveOptions> {
  if (!options.sharedPolicy) return options;
  return applyPolicy(options, (await readSnapshot(options)).document);
}

// A running server remembers more than an evicted or restored cache. Restore
// its revision floor without granting offline use or changing a newer row.
function retainRevision(db: DatabaseSync, active: Snapshot) {
  db.prepare(`INSERT INTO policy VALUES(1, ?, ?, NULL, ?)
    ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, digest=excluded.digest,
      body=NULL, checked=excluded.checked
    WHERE policy.revision < excluded.revision OR
      (policy.revision = excluded.revision AND policy.digest <> excluded.digest)`)
    .run(active.document.revision, active.digest, active.checked);
}

function dataVersion(db: DatabaseSync) {
  return db.prepare("PRAGMA data_version").get()!.data_version;
}

// Compare the same connection's data_version before and after the download.
// A late response must neither erase a newer revision nor revive revoked
// access. Hold a write lock only during the comparison and local write.
function persist(db: DatabaseSync, before: ReturnType<typeof dataVersion>, candidate?: { state: Snapshot; body: string }) {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (before !== dataVersion(db)) return "retry";
    if (candidate) {
      const { state, body } = candidate;
      const result = db.prepare(`INSERT INTO policy VALUES(1, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, digest=excluded.digest,
          body=excluded.body, checked=excluded.checked
        WHERE excluded.revision > policy.revision OR
          (excluded.revision = policy.revision AND excluded.digest = policy.digest)`)
        .run(state.document.revision, state.digest, body, state.checked);
      if (result.changes) {
        db.exec("COMMIT");
        return "accepted";
      }
    }
    // Keep the highest revision and its digest even when offline use stops.
    db.prepare("INSERT INTO policy VALUES(1, 0, '', NULL, 0) ON CONFLICT(id) DO UPDATE SET body=NULL").run();
    db.exec("COMMIT");
    return "rejected";
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}

export async function updatePolicy(options: StartCommandOptions, allowOffline = false, active?: Snapshot): Promise<Snapshot> {
  if (!options.sharedPolicy) throw new Error("Configure sharedPolicy before updating.");
  const source = policySource(options.sharedPolicy);
  const db = await database(options, false);
  try {
    if (active) retainRevision(db, active);
    // Retry one overlapping CLI/server update. Persistent contention must
    // fail closed instead of keeping the next request waiting indefinitely.
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = dataVersion(db);
      let body: string;
      let state: Snapshot;
      try {
        body = await fetchPolicy(source);
        const doc = await parsePolicy(body);
        state = snapshot(options, doc, hash(body), Date.now(), false);
      } catch (error) {
        if (error instanceof PolicyOffline) {
          if (allowOffline) return await readSnapshot(options);
        } else if (persist(db, before) === "retry") continue;
        throw error;
      }
      const outcome = persist(db, before, { state, body });
      if (outcome === "accepted") return state;
      if (outcome === "rejected") throw new Error("Shared policy revision decreased or changed without a revision increase.");
    }
    throw new Error("Shared policy changed during multiple updates. Retry the operation.");
  } finally { db.close(); }
}
