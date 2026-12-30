import type { DatabaseSync } from "node:sqlite";
import { githubToken, GitHubReleases } from "./github-releases";
import type { ReleasePolicy, ReleaseTag } from "./github-release-policy";
import { savedProof } from "./release-access";
import { matchesProof } from "./release-evidence";
import { releaseFiles } from "./release-metadata";

// The online listing may already contradict a cached grant when a later
// request fails. Never let that failure hide a changed asset or release.
export function consistentListing(db: DatabaseSync, rule: ReleasePolicy, key: string, tag: ReleaseTag,
  digest: string, size: number): boolean {
  const proof = rule.requireAttestation && savedProof(db, key, tag.version);
  if (rule.requireAttestation && (!proof || !tag.immutable || proof.releaseId !== tag.id || proof.tag !== tag.tagName)) return false;
  if (!tag.assets) return true;
  try {
    const files = releaseFiles(rule, tag.version, tag.assets);
    return files.archive.digest === digest && files.archive.size === size &&
      (!proof || !!matchesProof(proof, tag, files));
  } catch { return false; }
}

// Keep the read-only preflight connection until the last client and lock
// inspection. data_version changes on any other connection's commit, even
// if a grant was withdrawn and then restored with the same timestamps.
export class InstallCache {
  private db?: DatabaseSync;
  private generation?: unknown;
  private credential?: string;
  private through: number;
  private readonly started = Date.now();

  constructor(private readonly policyDeadline: number | null) {
    this.through = policyDeadline ?? Infinity;
  }

  private version() {
    return this.db!.prepare("PRAGMA data_version").get()!.data_version;
  }

  observe(db: DatabaseSync, credential: string) {
    if (!this.db) {
      this.db = db;
      this.generation = this.version();
      this.credential = credential;
    }
    if (db !== this.db || credential !== this.credential) throw new Error("Release cache changed.");
  }

  deadline(expires: number) {
    const until = Math.min(expires, this.policyDeadline ?? Infinity);
    this.through = Math.min(this.through, until);
    return until;
  }

  async current() {
    if (!this.db) return true;
    const { credential } = new GitHubReleases(await githubToken());
    const now = Date.now();
    return this.credential === credential && now >= this.started && now < this.through && this.version() === this.generation;
  }

  owns(db: DatabaseSync) { return db === this.db; }
  [Symbol.dispose]() {
    this.db?.close();
    this.db = undefined;
  }
}
