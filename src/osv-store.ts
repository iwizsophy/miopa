import { randomUUID } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { readOsvChanges } from "./osv-feed";
import { historyWriter, initializeHistory, readHistory, reconcileHistory } from "./osv-history";
import { matchesOsvRule, validateOsvRules } from "./osv-record";
import type { MalwarePolicy } from "./security-policy";
import { validTimestamp } from "./timestamp";

const hour = 3_600_000;

export function osvDirectory(): string {
  const configured = process.env.MIOPA_OSV_CACHE_DIR;
  if (configured !== undefined) {
    if (!path.isAbsolute(configured)) throw new Error("MIOPA_OSV_CACHE_DIR must be an absolute path.");
    return configured;
  }
  const base = process.platform === "win32" ? process.env.LOCALAPPDATA : process.env.XDG_CACHE_HOME;
  const fallback = process.platform === "win32" ? "AppData/Local" : process.platform === "darwin" ? "Library/Caches" : ".cache";
  return path.join(base && path.isAbsolute(base) ? base : path.join(os.homedir(), fallback), "miopa", "osv");
}

// Count the actual tables on open and around updates, never per package lookup.
// An older snapshot has no counts. Adopt its baseline only if its data exists.
function snapshot(db: DatabaseSync) {
  return db.prepare("SELECT * FROM snapshot WHERE singleton=1").get();
}

function countsMatch(db: DatabaseSync, state: NonNullable<ReturnType<typeof snapshot>>): boolean {
  const sizes = db.prepare("SELECT (SELECT COUNT(*) FROM records) AS reports, (SELECT COUNT(*) FROM affected) AS rules").get()!;
  if (!Object.hasOwn(state, "reports")) return sizes.reports !== 0 && sizes.rules !== 0;
  return sizes.reports !== 0 && state.reports === sizes.reports && state.rules === sizes.rules;
}

function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = work();
    db.exec("COMMIT");
    return value;
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

function initializeSchema(db: DatabaseSync) {
  const expected = new Map([
    ["snapshot", "singleton,token,checked,reports,rules"], ["records", "id,modified"],
    ["affected", "id,name,rule"], ["downloads", "name,version,expires,alerts"]
  ]);
  let legacy = false;
  const existing = new Set<string>();
  for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
    const columns = db.prepare("SELECT name FROM pragma_table_info(?)").all(name).map(row => row.name).join(",");
    if (name === "snapshot" && columns === "singleton,token,checked") legacy = true;
    else if (expected.get(String(name)) !== columns) throw new Error("Unrecognized OSV database schema.");
    existing.add(String(name));
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS snapshot (singleton INTEGER PRIMARY KEY CHECK(singleton=1), token TEXT NOT NULL, checked INTEGER NOT NULL, reports INTEGER NOT NULL, rules INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, modified TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS affected (id TEXT NOT NULL, name TEXT NOT NULL, rule TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS package ON affected(name);
    CREATE INDEX IF NOT EXISTS advisory ON affected(id);
  `);
  initializeHistory(db);
  const state = snapshot(db);
  if (state && (!existing.has("records") || !existing.has("affected") || !countsMatch(db, state))) {
    db.exec("DELETE FROM snapshot");
  }
  if (legacy) db.exec(`
    ALTER TABLE snapshot ADD COLUMN reports INTEGER;
    ALTER TABLE snapshot ADD COLUMN rules INTEGER;
    UPDATE snapshot SET reports=(SELECT COUNT(*) FROM records), rules=(SELECT COUNT(*) FROM affected);
  `);
}

async function openDatabase() {
  const dir = osvDirectory();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "npm-malware-v1.sqlite");
  try {
    if (!(await lstat(file)).isFile()) throw new Error("Expected a regular OSV database file.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA temp_store=FILE;
      CREATE TEMP TABLE changes (id TEXT PRIMARY KEY, modified TEXT NOT NULL) WITHOUT ROWID;
      CREATE TEMP TABLE rules (id TEXT NOT NULL, name TEXT NOT NULL, rule TEXT NOT NULL);
    `);
    transaction(db, () => initializeSchema(db));
    return db;
  } catch (error) { db.close(); throw error; }
}

// Stage on disk without holding a writer lock over network I/O. Readers see
// either the last successful generation or the entire new one, never a mix.
async function update(db: DatabaseSync, full: boolean, signal: AbortSignal) {
  const baseline = transaction(db, () => {
    const state = snapshot(db);
    if (!state || countsMatch(db, state)) return state;
    db.exec("DELETE FROM snapshot");
    return undefined;
  });
  const previous = new Map<string, string>();
  // Even a partial database can contain valid anti-rollback information.
  // A broken timestamp cannot be compared and must not prevent a full repair.
  let rebuild = full || !baseline;
  for (const { id, modified } of db.prepare("SELECT id, modified FROM records").iterate()) {
    if (validTimestamp(modified) && /\.\d{9}Z$/.test(modified)) previous.set(String(id), modified);
    else rebuild = true;
  }
  const add = db.prepare("INSERT INTO changes VALUES (?,?)");
  const addRule = db.prepare("INSERT INTO rules VALUES (?,?,?)");
  db.exec("DELETE FROM changes; DELETE FROM rules");
  const result = await readOsvChanges(previous, (id, stamp, rules) => {
    add.run(id, stamp);
    for (const rule of rules) addRule.run(id, rule.name, JSON.stringify([rule]));
  }, signal, rebuild);
  signal.throwIfAborted();
  const warnings = transaction(db, () => {
    if (baseline?.token !== snapshot(db)?.token) throw new Error("A newer OSV database is already available.");
    if (!result.full && baseline && !countsMatch(db, baseline)) {
      db.exec("DELETE FROM snapshot");
      return undefined;
    }
    if (result.full) db.exec("DELETE FROM affected; DELETE FROM records");
    else db.exec("DELETE FROM affected WHERE id IN (SELECT id FROM changes)");
    db.exec(`
      INSERT OR REPLACE INTO records SELECT * FROM changes;
      INSERT INTO affected SELECT * FROM rules;
      DELETE FROM changes;
      DELETE FROM rules;
    `);
    db.prepare(`INSERT OR REPLACE INTO snapshot VALUES (1,?,?,(SELECT COUNT(*) FROM records),
      (SELECT COUNT(*) FROM affected))`).run(randomUUID(), Date.now());
    return reconcileHistory(db, createLookup(db, Infinity).findAll);
  });
  if (!warnings) throw new Error("Incomplete OSV snapshot during update.");
  for (const warning of warnings) console.warn(warning);
  return result;
}

export async function updateOsv(full: boolean) {
  const db = await openDatabase();
  try { return await update(db, full, new AbortController().signal); }
  finally { db.close(); }
}

export type OsvStore = {
  find(name: string, version: string): string | undefined;
  observe?(name: string, version: string, warnedId?: string): void;
  close(): void | Promise<void>;
};

function createLookup(db: DatabaseSync, maxAgeHours: number) {
  const state = db.prepare("SELECT checked FROM snapshot WHERE singleton=1");
  const byName = db.prepare("SELECT id,rule FROM affected WHERE name=?");

  function lastCheck() {
    const checked = Number(state.get()?.checked);
    return Number.isSafeInteger(checked) && checked <= Date.now() ? checked : -Infinity;
  }

  function requireCurrent() {
    if (Date.now() - lastCheck() >= maxAgeHours * hour) throw new Error("OSV database is missing or expired.");
  }

  function findAll(name: string, version: string) {
    requireCurrent();
    const ids = new Set<string>();
    for (const row of byName.iterate(name)) {
      const rules: unknown = JSON.parse(String(row.rule));
      validateOsvRules(rules);
      if (rules.length !== 1 || rules[0].name !== name || !/^MAL-\d{4}-\d+$/.test(String(row.id))) {
        throw new Error("Invalid OSV cache entry.");
      }
      if (matchesOsvRule(rules[0], version)) ids.add(String(row.id));
    }
    return [...ids].sort();
  }

  return { lastCheck, requireCurrent, findAll, find: (name: string, version: string) => findAll(name, version)[0] };
}

// Diagnostic commands use a single read-only snapshot. Never create, refresh
// or replace the user's database as a side effect of inspecting a package.
export async function openOsvReader(maxAgeHours: number) {
  const file = path.join(osvDirectory(), "npm-malware-v1.sqlite");
  if (!(await lstat(file)).isFile()) throw new Error("Expected a regular OSV database file.");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("BEGIN");
    const state = snapshot(db);
    if (!state || !countsMatch(db, state)) throw new Error("Incomplete OSV snapshot.");
    const lookup = createLookup(db, maxAgeHours);
    lookup.requireCurrent();
    return { ...lookup, history: () => readHistory(db), close: () => db.close() };
  } catch (error) { db.close(); throw error; }
}

export async function openOsvStore(policy: MalwarePolicy): Promise<OsvStore> {
  const db = await openDatabase();
  try { return await startStore(db, policy); }
  catch (error) { db.close(); throw error; }
}

async function startStore(db: DatabaseSync, policy: MalwarePolicy): Promise<OsvStore> {
  const abort = new AbortController();
  const refreshMs = policy.refreshHours * hour;
  const expiryMs = policy.maxAgeHours * hour;
  let timer: NodeJS.Timeout | undefined;
  let pending: Promise<void> | undefined;
  const { lastCheck, find } = createLookup(db, policy.maxAgeHours);
  const observe = historyWriter(db, policy.historyDays ?? 30);
  async function refresh() {
    let delay = refreshMs;
    let checked = -Infinity;
    try {
      checked = lastCheck();
      const elapsed = Date.now() - checked;
      if (elapsed < refreshMs) delay -= elapsed;
      else await update(db, false, abort.signal);
    } catch (error) {
      if (abort.signal.aborted) return;
      delay = Math.min(300_000, refreshMs);
      // The database read itself can fail. Do not query it again on the error path.
      const status = Date.now() - checked < expiryMs ? "Using the last OSV snapshot." : "Public npm downloads are unavailable.";
      console.warn("OSV update failed.", status, error instanceof Error ? error.message : "");
    }
    if (!abort.signal.aborted) {
      timer = setTimeout(() => { pending = refresh(); }, Math.min(delay, 2_147_483_647)).unref();
    }
  }
  await refresh();
  return {
    find,
    observe,
    async close() {
      clearTimeout(timer);
      abort.abort();
      try { await pending; } finally { db.close(); }
    }
  };
}
