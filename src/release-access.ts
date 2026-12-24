import type { DatabaseSync } from "node:sqlite";
import type { ReleasePolicy } from "./github-release-policy";

// Keep authorization separate from both retention (keepLatest/keepVersions)
// and the immutable digest history. A digest alone never grants offline use.
export class ReleaseAccess {
  // A gate must not borrow a different credential's last successful check.
  credential?: string;

  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS release_checks (
      source TEXT, version TEXT, checked INTEGER NOT NULL, expires INTEGER NOT NULL, suspended INTEGER NOT NULL, credential TEXT NOT NULL,
      PRIMARY KEY(source, version)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS release_revisions (
      repository TEXT PRIMARY KEY, revision INTEGER NOT NULL
    ) WITHOUT ROWID`);
  }

  revision(repository: string): number {
    return Number(this.db.prepare("SELECT revision FROM release_revisions WHERE repository = ?")
      .get(repository)?.revision ?? 0);
  }

  // Reads outside a transaction must see changes made by another gate or refresh.
  private check(key: string, version: string) {
    return this.db.prepare("SELECT checked, expires, suspended, credential FROM release_checks WHERE source = ? AND version = ?")
      .get(key, version);
  }

  // Register a first lookup before awaiting the asset list. A concurrent refresh
  // can then invalidate it even if no body or metadata has been committed yet.
  track(key: string, version: string): void {
    this.db.prepare("INSERT OR IGNORE INTO release_checks VALUES (?, ?, 0, 0, 1, '')").run(key, version);
  }

  tracked(key: string): string[] {
    return this.db.prepare("SELECT version FROM release_checks WHERE source = ?").all(key).map(row => String(row.version));
  }

  available(key: string, version: string): boolean {
    const row = this.check(key, version);
    if (!row || row.suspended || row.credential !== this.credential) return false;
    const now = Date.now();
    // Zero grace still allows a live result until the next required check.
    return now >= Number(row.checked) && (row.expires === row.checked || now < Number(row.expires));
  }

  due(rule: ReleasePolicy, key: string, version: string, now = Date.now()): boolean {
    const row = this.check(key, version);
    if (!row || row.suspended || row.credential !== this.credential) return true;
    const age = now - Number(row.checked);
    return age < 0 || age >= rule.revalidateIntervalMinutes * 60_000 ||
      (row.expires !== row.checked && now >= Number(row.expires));
  }

  confirm(rule: ReleasePolicy, key: string, version: string, checked: number, revision: number, credential: string): void {
    // Reject an in-flight response that predates a revocation in another process.
    const result = this.db.prepare(`INSERT INTO release_checks SELECT ?, ?, ?, ?, 0, ?
      WHERE COALESCE((SELECT revision FROM release_revisions WHERE repository = ?), 0) = ?
      ON CONFLICT(source, version) DO UPDATE SET checked = excluded.checked,
        expires = excluded.expires, suspended = 0, credential = excluded.credential`)
      .run(key, version, checked, checked + rule.offlineGraceHours * 3_600_000, credential, rule.repository, revision);
    if (!result.changes) throw new Error("GitHub release access changed during verification.");
  }

  // Suspension is sticky across offline retries and restarts. Remove only
  // GitHub-managed data. Leave digest pins and manual imports untouched.
  restrict(repository: string, remove: boolean, key?: string, version?: string): void {
    const where = key === undefined ? "json_extract(source, '$[1]') = ?" :
      version === undefined ? "source = ?" : "source = ? AND version = ?";
    const args = version === undefined ? [key ?? repository] : [key!, version];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`INSERT INTO release_revisions VALUES (?, 1)
        ON CONFLICT(repository) DO UPDATE SET revision = revision + 1`).run(repository);
      if (remove) {
        this.db.prepare("UPDATE archives SET bytes = NULL WHERE bytes IS NOT NULL AND " + where).run(...args);
        this.db.prepare("DELETE FROM metadata WHERE " + where).run(...args);
        this.db.prepare("DELETE FROM release_checks WHERE " + where).run(...args);
        if (this.db.prepare("SELECT 1 FROM sqlite_temp_master WHERE name = 'snapshot'").get()) {
          this.db.prepare("DELETE FROM snapshot WHERE " + where).run(...args);
        }
      } else {
        this.db.prepare("UPDATE release_checks SET suspended = 1 WHERE " + where).run(...args);
      }
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  // A shorter policy may narrow an existing grant, never renew or extend it.
  // Missing timestamps (including caches created by v0.2) require a live check.
  expire(rule: ReleasePolicy, key: string, versions: Iterable<string>): number {
    let removed = 0;
    const now = Date.now();
    const grace = rule.offlineGraceHours * 3_600_000;
    const shorten = this.db.prepare(`UPDATE release_checks SET expires = checked + ?
      WHERE source = ? AND expires > checked + ?`);
    shorten.run(grace, key, grace);
    for (const version of versions) {
      const row = this.check(key, version);
      if (!row || now < Number(row.checked) || now >= Number(row.expires)) {
        this.restrict(rule.repository, true, key, version);
        removed++;
      }
    }
    return removed;
  }
}
