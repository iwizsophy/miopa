import type { DatabaseSync } from "node:sqlite";
import semver from "semver";
import { isRegistryPackageName } from "./package-name";

export function initializeHistory(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS downloads (
    name TEXT NOT NULL, version TEXT NOT NULL, expires INTEGER NOT NULL,
    alerts TEXT NOT NULL DEFAULT '[]', PRIMARY KEY(name, version)
  ) WITHOUT ROWID`);
}

export function historyWriter(db: DatabaseSync, days: number) {
  const save = db.prepare(`INSERT INTO downloads(name,version,expires,alerts) VALUES (?,?,?,?)
    ON CONFLICT(name,version) DO UPDATE SET expires=excluded.expires,
    alerts=CASE WHEN expires <= ? THEN excluded.alerts ELSE alerts END`);
  return (name: string, version: string, warnedId?: string) => {
    if (!days) return;
    if (!isRegistryPackageName(name) || !semver.valid(version)) throw new Error("Invalid public npm release.");
    const now = Date.now();
    // The request already reported this ID in warn mode. A different ID
    // published during the download still needs a retrospective alert.
    save.run(name, version, now + days * 86_400_000, JSON.stringify(warnedId ? [warnedId] : []), now);
  };
}

export function readHistory(db: DatabaseSync) {
  return db.prepare("SELECT name,version FROM downloads WHERE expires > ? ORDER BY name,version")
    .all(Date.now()).map(row => ({ name: String(row.name), version: String(row.version) }));
}

// Run in the report update's transaction. Only emit warnings once the commit
// succeeds. Recheck previous matches too, so withdrawals clear their alerts.
export function reconcileHistory(db: DatabaseSync, findAll: (name: string, version: string) => string[]): string[] {
  db.prepare("DELETE FROM downloads WHERE expires <= ?").run(Date.now());
  const candidates = db.prepare(`SELECT name,version,alerts FROM downloads AS d
    WHERE alerts != '[]' OR EXISTS (SELECT 1 FROM affected WHERE name=d.name)`).all();
  const update = db.prepare("UPDATE downloads SET alerts=? WHERE name=? AND version=?");
  const warnings: string[] = [];
  for (const entry of candidates) {
    const name = String(entry.name);
    const version = String(entry.version);
    const previous: unknown = JSON.parse(String(entry.alerts));
    if (!Array.isArray(previous) || !isRegistryPackageName(name) || !semver.valid(version)) {
      throw new Error("Invalid OSV download history.");
    }
    const current = findAll(name, version);
    for (const id of current) {
      if (!previous.includes(id)) warnings.push(`OSV: previously downloaded ${name}@${version} matches ${id}.`);
    }
    const encoded = JSON.stringify(current);
    if (encoded !== entry.alerts) update.run(encoded, name, version);
  }
  return warnings;
}
