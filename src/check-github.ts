import { lstat } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { GitHubAccessError, GitHubIntegrityError, GitHubReleases, githubToken } from "./github-releases";
import {
  eligibleRelease, MissingReleaseArchive, releaseCandidates, retainedVersions, selectAsset, selectReleases,
  type CheckedAsset, type ReleasePolicy
} from "./github-release-policy";
import { inspectArchive } from "./local-packages";
import { compatibleLockIntegrity, matchesLockIntegrity } from "./lock-integrity";
import { releaseCacheFile, sha256, sourceKey } from "./release-cache";
import { compareMetadata, decodeMetadata, releaseFiles, type ReleaseFiles } from "./release-metadata";
import type { StartCommandOptions } from "./types";

type Result = { status: "PASS" | "REMOTE" | "MISSING" | "BLOCK" | "ERROR"; reason: string };
const mismatch: Result = { status: "BLOCK", reason: "GitHub archive integrity or identity mismatch" };

// Never open the synchronization cache for writing, renew a grant or start a gate.
// Only an explicit archive check downloads bodies. Listing-only checks may report REMOTE.
export class GitHubCheck {
  private db?: DatabaseSync;
  private client?: Promise<GitHubReleases>;

  constructor(private readonly options: StartCommandOptions, private readonly online: boolean,
    private readonly verifyArchives = false) {}

  private async database() {
    if (this.db) return this.db;
    const file = releaseCacheFile(this.options);
    try {
      if (!(await lstat(file)).isFile()) throw new Error();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const { DatabaseSync } = await import("node:sqlite");
    return this.db ??= new DatabaseSync(file, { readOnly: true });
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
  }

  // Like startup's checkLocalHistory, compare even evicted versions. A manual
  // archive does not need a GitHub grant, but cannot replace previously verified bytes.
  async inspectLocalHistory(rule: ReleasePolicy, version: string, bytes: Buffer): Promise<Result | undefined> {
    try {
      const db = await this.database();
      const row = db?.prepare("SELECT digest FROM archives WHERE source = ? AND version = ?")
        .get(sourceKey(rule), version);
      if (row && row.digest !== sha256(bytes)) return mismatch;
    } catch {
      return { status: "ERROR", reason: "Could not verify GitHub archive history" };
    }
  }

  async inspect(rule: ReleasePolicy, version: string, integrity?: string, hash?: string): Promise<Result> {
    if (!eligibleRelease(rule, version)) return { status: "BLOCK", reason: "Version outside GitHub release policy" };
    try {
      const db = await this.database();
      const key = sourceKey(rule);
      const cached = db?.prepare("SELECT digest, bytes FROM archives WHERE source = ? AND version = ?").get(key, version);
      const versions = db?.prepare("SELECT version FROM archives WHERE source = ? AND bytes IS NOT NULL")
        .all(key).map(row => String(row.version)) ?? [];
      if (!this.online && !retainedVersions(rule, versions).has(version)) {
        return { status: "MISSING", reason: "No retained GitHub archive in cache" };
      }
      const client = await (this.client ??= githubToken().then(token => new GitHubReleases(token)));
      let asset: CheckedAsset | undefined;
      let downloaded: Buffer | undefined;
      let metadata: Buffer | undefined;

      if (this.online) {
        const tags = await client.tags(rule.repository);
        const candidates = releaseCandidates(rule, tags);
        const tag = candidates.get(version);
        if (tag === undefined) return { status: "MISSING", reason: "No matching published GitHub release" };
        if (!tag) return { status: "BLOCK", reason: "Ambiguous GitHub release" };
        // ReleaseValidation withdraws disappeared tags before startup applies
        // retention. They cannot displace an older release from the latest set.
        const resident = versions.filter(value => candidates.has(value));
        const retained = retainedVersions(rule, resident).has(version);
        if (!rule.onDemand) {
          // Startup fetches the newest matching release and explicit pins only.
          // Simulate retention including those versions, not all published tags.
          const selected = selectReleases(rule, tags).map(item => item.version);
          const available = [...new Set([...resident, ...selected])];
          if (!retainedVersions(rule, available).has(version)) {
            return { status: "MISSING", reason: "Version not selected or retained at startup" };
          }
        }
        const assets = await client.assets(rule.repository, tag);
        let files: ReleaseFiles;
        try {
          files = rule.onDemand || this.verifyArchives
            ? releaseFiles(rule, version, assets) : { archive: selectAsset(rule, version, assets) };
        } catch (error) {
          if (error instanceof MissingReleaseArchive || !this.verifyArchives) throw error;
          return mismatch;
        }
        asset = files.archive;
        if (cached && cached.digest !== asset.digest) return mismatch;
        if (files.metadata && db?.prepare(`SELECT 1 FROM metadata_mismatches
          WHERE source = ? AND version = ? AND archiveDigest = ? AND digest = ?`)
          .get(key, version, asset.digest, files.metadata.digest)) return mismatch;
        const missing = db?.prepare("SELECT assetId FROM missing_archives WHERE source = ? AND version = ?").get(key, version);
        if (missing?.assetId === asset.id) await client.confirmArchive(rule.repository, asset);
        if (!retained || this.verifyArchives) {
          if (integrity !== undefined && !compatibleLockIntegrity(integrity, asset.digest, hash)) return mismatch;
          if (!this.verifyArchives) return { status: "REMOTE", reason: "GitHub archive listed, archive contents not verified" };
          // Verify the current GET even if the cache holds a valid copy. A
          // working release must not hide corrupt bytes in the retained copy.
          downloaded = await client.download(rule.repository, asset);
          if (retained && (!(cached?.bytes instanceof Uint8Array) || !downloaded.equals(cached.bytes))) return mismatch;
          if (files.metadata) metadata = await client.download(rule.repository, files.metadata);
        }
      } else {
        const check = db?.prepare(`SELECT checked, expires, suspended, credential FROM release_checks
          WHERE source = ? AND version = ?`).get(key, version);
        const now = Date.now();
        if (!check || check.suspended !== 0 || check.credential !== client.credential ||
            !(now >= Number(check.checked) && now < Number(check.expires) &&
              now - Number(check.checked) < rule.offlineGraceHours * 3_600_000)) {
          return { status: "ERROR", reason: "GitHub cache requires online verification" };
        }
      }

      let bytes = downloaded;
      if (!bytes) {
        if (!(cached?.bytes instanceof Uint8Array)) return mismatch;
        bytes = Buffer.from(cached.bytes);
        if (sha256(bytes) !== cached.digest || (asset && bytes.length !== asset.size)) return mismatch;
      }
      if (integrity !== undefined && !matchesLockIntegrity(bytes, integrity)) return mismatch;
      try {
        const archive = await inspectArchive("GitHub Releases", bytes, this.verifyArchives ? "release" : "local");
        if (archive.manifest.name !== rule.name || archive.manifest.version !== version ||
            (hash !== undefined && !archive.pathname.endsWith("/" + hash + ".tgz"))) return mismatch;
        if (metadata && asset) compareMetadata(decodeMetadata(metadata, rule, version, asset, "published"), archive);
      } catch { return mismatch; }
      if (downloaded) return { status: "PASS", reason: "Downloaded GitHub archive verified" };
      return { status: "PASS", reason: asset ? "GitHub release and cached archive verified" : "Cached archive verified locally" };
    } catch (error) {
      if (error instanceof MissingReleaseArchive) return { status: "MISSING", reason: "GitHub release archive missing" };
      if (error instanceof GitHubIntegrityError) return mismatch;
      if (error instanceof GitHubAccessError && error.kind === "denied") {
        return { status: "BLOCK", reason: "GitHub repository access denied" };
      }
      return { status: "ERROR", reason: "Could not verify GitHub release or cache" };
    }
  }
}
