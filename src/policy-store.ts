import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import os from "node:os";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { releasePolicies } from "./github-release-policy";
import { declared, protectNames, readReservations, validateUnreserve, writeReservations } from "./name-reservations";
import { loadPackageSources, matchPackageSource } from "./package-sources";
import { parsePolicyJson } from "./policy-json";
import { applyPolicy, parsePolicy, type EffectiveOptions, type PolicyDocument } from "./policy-document";
import { PolicySignatureError, verifyPolicySignature, type SignedPolicy } from "./policy-signature";
import { downloadPolicy, policySource, PolicyOffline } from "./policy-source";
import type { StartCommandOptions } from "./types";

type Snapshot = { document: PolicyDocument; digest: string; checked: number; deadline: number; offline: boolean };

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export { hash as policyDigest };

function cachePath(options: StartCommandOptions, local = false) {
  const root = process.env.MIOPA_POLICY_CACHE_DIR;
  if (root !== undefined && !path.isAbsolute(root)) throw new Error("MIOPA_POLICY_CACHE_DIR must be an absolute path.");
  const base = process.platform === "win32" ? process.env.LOCALAPPDATA : process.env.XDG_CACHE_HOME;
  const home = process.platform === "win32" ? "AppData/Local" : process.platform === "darwin" ? "Library/Caches" : ".cache";
  const cache = root ?? path.join(base && path.isAbsolute(base) ? base : path.join(os.homedir(), home), "miopa", "policies");
  const config = path.resolve(options.cwd, options.configPath || "miopa.config.json");
  if (local) return path.join(cache, "names-" + hash(process.platform === "win32" ? config.toLowerCase() : config) + ".sqlite");
  const { repository, path: file, ref } = policySource(options.sharedPolicy!);
  const key = JSON.stringify([process.platform === "win32" ? config.toLowerCase() : config, repository, file, ref]);
  return path.join(cache, hash(key) + ".sqlite");
}

export function policyFile(options: StartCommandOptions) {
  return cachePath(options);
}

class MissingPolicyCache extends Error {}

async function database(options: StartCommandOptions, readOnly: boolean, local = false, create = !readOnly) {
  const file = cachePath(options, local);
  if (create) await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const info = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info && !info.isFile()) throw new Error("Expected a regular shared policy cache file.");
  if (!create && !info) throw new MissingPolicyCache("No cached shared policy. Run miopa update-policy.");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF;");
    if (!readOnly && !local) db.exec(`CREATE TABLE IF NOT EXISTS policy(
      id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, digest TEXT NOT NULL,
      body TEXT, checked INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS policy_signature(
        id INTEGER PRIMARY KEY CHECK(id=1), commit_sha TEXT NOT NULL, signature TEXT NOT NULL, checked INTEGER NOT NULL)`);
    return db;
  } catch (error) { db.close(); throw error; }
}

// Seed pre-0.8 caches before replacing or invalidating their only copy of
// the accepted policy. Never use past grants to authorize delivery.
function history(db: DatabaseSync) {
  const state = readReservations(db);
  if (state) return state;
  const row = db.prepare("SELECT body, digest FROM policy WHERE id=1").get();
  if (typeof row?.body !== "string") return new Map<string, boolean>();
  if (hash(row.body) !== row.digest) throw new Error("Invalid reservation history.");
  return declared(parsePolicyJson(row.body) as PolicyDocument);
}

async function optionalHistory(options: StartCommandOptions, local = false, save = false, create = false) {
  try { return await database(options, !save, local, create); }
  catch (error) { if (!(error instanceof MissingPolicyCache)) throw error; }
}

// Read only the reservation history, without merging other active controls.
export async function previewReservations(options: StartCommandOptions, doc: PolicyDocument) {
  if (!options.sharedPolicy) return doc;
  const db = await optionalHistory(options);
  if (!db) return doc;
  try { return protectNames(doc, history(db)); }
  finally { db.close(); }
}

// Workstation and shared reservations have independent owners. Removing a
// shared constraint cannot clear a reservation in the server configuration.
export async function workstationNames(options: StartCommandOptions, save = false, prepared?: StartCommandOptions,
  directoryNames?: ReadonlySet<string>) {
  validateUnreserve(options);
  // Invalid names cannot be removed with unreserve. Validate every release
  // and its assignment before changing the workstation's durable history.
  if (save && options.githubReleases !== undefined) {
    const sources = loadPackageSources(options.packageSources, []);
    for (const name of releasePolicies(options.githubReleases).keys()) {
      if (matchPackageSource(sources, name) instanceof URL) {
        throw new Error("Local GitHub release conflicts with a configured package source.");
      }
    }
  }
  const create = save && (!!directoryNames?.size || Object.keys(options.githubReleases ?? {}).length > 0 ||
    Object.values(options.packageSources ?? {}).includes("local"));
  const db = await optionalHistory(options, true, save, create);
  try {
    if (save) db?.exec("BEGIN IMMEDIATE");
    const effective = db ? protectNames(options, readReservations(db) ?? new Map()) : options;
    if (prepared && !isDeepStrictEqual(effective.packageSources, prepared.packageSources)) {
      throw new Error("Workstation reservations changed during startup. Retry the operation.");
    }
    if (save && db) {
      const state = new Map(declared(effective));
      for (const name of directoryNames ?? []) state.set(name, true);
      writeReservations(db, state);
      db.exec("COMMIT");
    }
    return effective;
  } finally { db?.close(); }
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
  const db = await optionalHistory(options);
  if (!db) return;
  try {
    const row = db.prepare("SELECT revision, digest FROM policy WHERE id=1").get();
    if (row && (!Number.isSafeInteger(row.revision) || revision < Number(row.revision) ||
        (revision === row.revision && hash(body) !== row.digest))) {
      throw new Error("Shared policy revision decreased or changed without a revision increase.");
    }
  } finally { db.close(); }
}

export async function readSnapshot(options: StartCommandOptions): Promise<Snapshot> {
  const db = await database(options, true);
  try {
    db.exec("BEGIN");
    const row = db.prepare("SELECT * FROM policy WHERE id=1").get();
    if (typeof row?.body !== "string" || hash(row.body) !== row.digest) throw new Error();
    const source = policySource(options.sharedPolicy!);
    if (source.requireSignature) {
      // An older writer can update the policy table without knowing about
      // signatures. Never borrow its check time to renew an earlier proof.
      const proof = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='policy_signature'").get()
        ? db.prepare("SELECT commit_sha, signature FROM policy_signature WHERE id=1 AND checked=?").get(row.checked) : undefined;
      if (typeof proof?.commit_sha !== "string" || !/^[a-f0-9]{40}$/.test(proof.commit_sha)) {
        throw new PolicySignatureError("POLICY_SIGNATURE_MISSING");
      }
      verifyPolicySignature(source, row.body, proof.signature);
    }
    const doc = await parsePolicy(row.body);
    if (doc.revision !== row.revision) throw new Error();
    return snapshot(options, protectNames(doc, history(db)), row.digest, Number(row.checked), true);
  } catch (error) {
    if (error instanceof PolicySignatureError) throw error;
    throw new Error("No usable cached shared policy. Run miopa update-policy.");
  } finally { db.close(); }
}

// Keep the policy deadline and digest from the very snapshot whose
// rules were applied. A second read might observe a newer revision.
export async function cachedWorkstation(options: StartCommandOptions) {
  const base = await workstationNames(options);
  const snapshot = base.sharedPolicy ? await readSnapshot(base) : undefined;
  const effective: EffectiveOptions = snapshot ? applyPolicy(base, snapshot.document) : base;
  return { options: effective, snapshot };
}

export async function cachedOptions(options: StartCommandOptions): Promise<EffectiveOptions> {
  return (await cachedWorkstation(options)).options;
}

// A running server remembers more than an evicted or restored cache. Restore
// its revision floor without granting offline use or changing a newer row.
function retainRevision(db: DatabaseSync, active: Snapshot) {
  db.exec("BEGIN IMMEDIATE");
  const result = db.prepare(`INSERT INTO policy VALUES(1, ?, ?, NULL, ?)
    ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, digest=excluded.digest,
      body=NULL, checked=excluded.checked
    WHERE policy.revision < excluded.revision OR
      (policy.revision = excluded.revision AND policy.digest <> excluded.digest)`)
    .run(active.document.revision, active.digest, active.checked);
  if (result.changes) {
    db.exec("DELETE FROM policy_signature");
    writeReservations(db, declared(active.document));
  }
  db.exec("COMMIT");
}

function dataVersion(db: DatabaseSync) {
  return db.prepare("PRAGMA data_version").get()!.data_version;
}

// Compare the same connection's data_version before and after the download.
// A late response must neither erase a newer revision nor revive revoked
// access. Hold a write lock only during the comparison and local write.
function persist(db: DatabaseSync, before: ReturnType<typeof dataVersion>, candidate?: { state: Snapshot; body: string | null; proof?: SignedPolicy }) {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (before !== dataVersion(db)) return "retry";
    // Unsigned updates, rejected changes and staged unreserve operations
    // must never inherit a previous commit's signature or offline grant.
    db.exec("DELETE FROM policy_signature");
    if (candidate) {
      const { state, body, proof } = candidate;
      const pending = body === null ? history(db) : undefined;
      const result = db.prepare(`INSERT INTO policy VALUES(1, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, digest=excluded.digest,
          body=excluded.body, checked=excluded.checked
        WHERE excluded.revision > policy.revision OR
          (excluded.revision = policy.revision AND excluded.digest = policy.digest)`)
        .run(state.document.revision, state.digest, body, state.checked);
      if (result.changes) {
        if (body && proof) db.prepare("INSERT INTO policy_signature VALUES(1, ?, ?, ?)").run(proof.commit, proof.signature, state.checked);
        writeReservations(db, pending ?? declared(state.document));
        db.exec("COMMIT");
        return "accepted";
      }
    }
    if (!readReservations(db)) writeReservations(db, history(db));
    // A rejected update must change data_version even if another process
    // already set body=NULL while preparing a release of reserved names.
    // Otherwise SQLite can optimize away the write and the pending update
    // could restore offline access after revocation.
    db.exec(`CREATE TABLE IF NOT EXISTS policy_revocations(
      id INTEGER PRIMARY KEY CHECK(id=1), generation INTEGER NOT NULL);
      INSERT INTO policy_revocations VALUES(1, 1)
      ON CONFLICT(id) DO UPDATE SET generation=generation+1`);
    // Keep the highest revision and its digest even when offline use stops.
    db.prepare("INSERT INTO policy VALUES(1, 0, '', NULL, 0) ON CONFLICT(id) DO UPDATE SET body=NULL").run();
    db.exec("COMMIT");
    return "rejected";
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}

export async function updatePolicy(options: StartCommandOptions, allowOffline = false, active?: Snapshot,
  prepare?: (state: Snapshot) => Promise<void>): Promise<Snapshot> {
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
      let proof: SignedPolicy | undefined;
      let state: Snapshot;
      let releasing = false;
      try {
        ({ body, proof } = await downloadPolicy(source));
        const doc = await parsePolicy(body);
        const prior = history(db);
        state = snapshot(options, protectNames(doc, prior), hash(body), Date.now(), false);
        releasing = !!(prepare && doc.unreserve && !isDeepStrictEqual(prior, declared(state.document)));
      } catch (error) {
        if (error instanceof PolicyOffline) {
          if (allowOffline) {
            const cached = await readSnapshot(options);
            await prepare?.(cached);
            return cached;
          }
        } else if (persist(db, before) === "retry") continue;
        throw error;
      }
      // Keep the revision floor, but withhold offline use and preserve the
      // old reservations until the new routing table has been prepared.
      const outcome = persist(db, before, { state, body: releasing ? null : body, proof });
      if (outcome === "accepted") {
        await prepare?.(state);
        if (releasing && persist(db, before, { state, body, proof }) !== "accepted") {
          throw new Error("Shared policy changed during activation. Retry the operation.");
        }
        return state;
      }
      if (outcome === "rejected") throw new Error("Shared policy revision decreased or changed without a revision increase.");
    }
    throw new Error("Shared policy changed during multiple updates. Retry the operation.");
  } finally { db.close(); }
}
