import { lstat } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { advice, type CheckOutcome } from "./check-advice";
import type { LocalDelivery } from "./check-delivery";
import type { CheckStats } from "./check-stats";
import { GitHubAccessError, GitHubIntegrityError, GitHubRateLimitError, GitHubReleases, githubToken, type GitHubSession } from "./github-releases";
import {
  eligibleRelease, MissingReleaseArchive, releaseCandidates, retainedVersions, selectAsset,
  startupTags, type ReleasePolicy, type ReleaseTag
} from "./github-release-policy";
import { consistentListing, type InstallCache } from "./install-cache";
import { inspectArchive } from "./local-packages";
import { compatibleLockIntegrity, matchesLockIntegrity, type LockIntegrity } from "./lock-integrity";
import { offlineDeadline, savedProof } from "./release-access";
import { AttestationError } from "./release-attestation";
import { attestedRelease, cachedEvidence } from "./release-evidence";
import { releaseCacheFile, sha256, sourceKey } from "./release-cache";
import { compareMetadata, decodeMetadata, releaseFiles, type ReleaseFiles } from "./release-metadata";
import type { StartCommandOptions } from "./types";

type Status = "PASS" | "REMOTE" | "MISSING" | "BLOCK" | "ERROR";
type Result = CheckOutcome<Status> & { currentStatus?: Status };
class InvalidAssets extends Error {}
class InvalidCache extends Error {}
class ListingConflict extends GitHubIntegrityError {}
const remote: Result = { status: "REMOTE", reason: "GitHub archive listed, archive contents not verified" };
const notSelected: Result = { status: "MISSING", ...advice("GITHUB_NOT_SELECTED"), reason: "Version not selected for download on first startup" };
function ambiguousStartup(version: string): Result {
  return { status: "BLOCK", ...advice("GITHUB_RELEASE_AMBIGUOUS"), reason: "Ambiguous GitHub startup version " + version };
}
function temporaryOutage(error: unknown) {
  return error instanceof GitHubAccessError && error.kind === "offline" &&
    !(error instanceof GitHubRateLimitError) && !error.unresolvedProbe;
}
function mismatch(reason: string): Result {
  return { status: "BLOCK", ...advice("GITHUB_INTEGRITY_MISMATCH"), reason };
}

type ListedFiles = ReleaseFiles & { attested?: Awaited<ReturnType<typeof attestedRelease>> };
export async function listedFiles(db: DatabaseSync | undefined, rule: ReleasePolicy, tag: ReleaseTag, client: GitHubReleases, verify: boolean): Promise<ListedFiles> {
  const { version } = tag;
  const assets = await client.assets(rule.repository, tag);
  let files: ReleaseFiles;
  try {
    files = rule.requireAttestation || rule.onDemand || verify ? releaseFiles(rule, version, assets) : { archive: selectAsset(rule, version, assets) };
  } catch (error) {
    if (error instanceof MissingReleaseArchive) throw error;
    throw new InvalidAssets();
  }
  const key = sourceKey(rule);
  const cached = db?.prepare("SELECT digest FROM archives WHERE source = ? AND version = ?").get(key, version);
  if (cached && cached.digest !== files.archive.digest) throw new ListingConflict("Published GitHub archive differs from the recorded digest");
  if (files.metadata && db?.prepare(`SELECT 1 FROM metadata_mismatches
    WHERE source = ? AND version = ? AND archiveDigest = ? AND digest = ?`)
    .get(key, version, files.archive.digest, files.metadata.digest)) {
    throw new ListingConflict("GitHub release metadata previously failed archive verification");
  }
  const missing = db?.prepare("SELECT assetId FROM missing_archives WHERE source = ? AND version = ?").get(key, version);
  if (missing?.assetId === files.archive.id) await client.confirmArchive(rule.repository, files.archive);
  if (!rule.requireAttestation) return files;
  const attested = await attestedRelease(client, rule, tag, files, { previous: db && savedProof(db, key, version) });
  return { ...files, attested };
}

// A client caches paginated tag and asset listings. Scope it to one invocation
// and one credential. Each project still checks its own cache, policy and locks.
export class CheckGitHubClients {
  private readonly clients = new Map<string, GitHubReleases>();
  readonly downloads?: Map<string, Result>;

  constructor(reuseVerified = false, readonly stats?: CheckStats) {
    // Reuse only completed byte comparisons, never the archive buffers.
    if (reuseVerified) this.downloads = new Map();
  }

  async resolve() {
    const client = new GitHubReleases(await githubToken(), undefined, undefined, this.stats?.github);
    const existing = this.clients.get(client.credential);
    if (existing) return existing;
    this.clients.set(client.credential, client);
    return client;
  }
}

// Never open the synchronization cache for writing, renew a grant or start a gate.
// Only an explicit archive check downloads bodies. Listing-only checks may report REMOTE.
export class GitHubCheck {
  private db?: DatabaseSync;
  private client?: Promise<GitHubReleases>;
  private readonly startupChecks = new Map<ReleasePolicy, Promise<Result | undefined>>();

  constructor(private readonly options: StartCommandOptions, private readonly online: boolean | InstallCache,
    private readonly verifyArchives = false, private readonly freshGithub = false,
    private readonly clients: Pick<CheckGitHubClients, "resolve" | "downloads" | "stats"> = new CheckGitHubClients(),
    private readonly delivery?: LocalDelivery) {}

  static forInstall(options: StartCommandOptions, session: GitHubSession, cached?: InstallCache) {
    // Start a fresh listing, but honor the temporary server's API backoff
    // and revalidate any shared ETags before using the response.
    return new GitHubCheck(options, cached ?? true, false, false, {
      resolve: async () => new GitHubReleases(await githubToken(), session)
    });
  }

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
    if (this.db && (typeof this.online === "boolean" || !this.online.owns(this.db))) this.db.close();
    this.db = undefined;
  }

  // Like startup's checkLocalHistory, compare even evicted versions. A manual
  // archive does not need a GitHub grant, but cannot replace previously verified bytes.
  async inspectLocalHistory(rule: ReleasePolicy, version: string, bytes: Buffer): Promise<Result | undefined> {
    try {
      const db = await this.database();
      const row = db?.prepare("SELECT digest FROM archives WHERE source = ? AND version = ?")
        .get(sourceKey(rule), version);
      if (row && row.digest !== sha256(bytes)) return mismatch("Local archive differs from the recorded GitHub digest");
    } catch {
      return { status: "ERROR", ...advice("GITHUB_CACHE_INVALID"), reason: "Could not verify GitHub archive history" };
    }
  }

  async inspect(rule: ReleasePolicy, version: string, integrity?: LockIntegrity, hash?: string): Promise<Result> {
    const result = await this.inspectVersion(rule, version, integrity, hash);
    return this.freshGithub ? { currentStatus: result.status, ...result } : result;
  }

  private resident(key: string) {
    return this.db?.prepare("SELECT version FROM archives WHERE source = ? AND bytes IS NOT NULL")
      .all(key).map(row => String(row.version)) ?? [];
  }

  private archive(key: string, version: string) {
    const row = this.db?.prepare("SELECT digest, bytes FROM archives WHERE source = ? AND version = ?").get(key, version);
    const saved = row?.bytes instanceof Uint8Array ? Buffer.from(row.bytes.buffer, row.bytes.byteOffset, row.bytes.byteLength) : undefined;
    return { digest: row?.digest, saved };
  }

  private async inspectCached(rule: ReleasePolicy, version: string, integrity?: LockIntegrity, hash?: string,
    install?: InstallCache, observed?: ReleaseTag): Promise<Result> {
    const db = this.db;
    const key = sourceKey(rule);
    if (!db || !retainedVersions(rule, this.resident(key)).has(version)) {
      return { status: "MISSING", ...advice("GITHUB_CACHE_MISS"), reason: "No retained GitHub archive in cache" };
    }
    const client = await (this.client ??= this.clients.resolve());
    if ((install || this.delivery) && db.prepare("SELECT 1 FROM missing_archives WHERE source=? AND version=?").get(key, version)) {
      return { status: "MISSING", ...advice("GITHUB_ARCHIVE_MISSING"), reason: "GitHub archive needs a live availability check" };
    }
    const deadline = offlineDeadline(db, rule, key, version, client.credential);
    if (!deadline) return { status: "ERROR", ...advice("GITHUB_RECHECK"), reason: "GitHub cache requires online verification" };
    const { digest, saved } = this.archive(key, version);
    if (!saved || typeof digest !== "string" || sha256(saved) !== digest) return mismatch("Cached archive differs from its recorded digest");
    if (observed && !consistentListing(db, rule, key, observed, digest, saved.length)) {
      return mismatch("GitHub release listing conflicts with the cached archive or proof");
    }
    const descriptor = rule.requireAttestation && cachedEvidence(db, rule, version, digest);
    if (rule.requireAttestation && !descriptor) {
      return { status: "BLOCK", ...advice("GITHUB_RECHECK"), reason: "No usable cached GitHub release attestation" };
    }
    this.delivery?.releases.set(rule.name + "@" + version, deadline);
    const reason = install ? "GitHub temporarily unavailable. Using verified cache until " +
      new Date(install.deadline(deadline)).toISOString() : "Cached archive verified locally";
    return verifyBytes(rule, version, saved, integrity, hash, reason, descriptor || undefined);
  }

  private async inspectVersion(rule: ReleasePolicy, version: string, integrity?: LockIntegrity, hash?: string): Promise<Result> {
    if (rule.suspended?.has(version)) return { status: "BLOCK", ...advice("VERSION_SUSPENDED"), reason: "Internal version suspended by shared policy" };
    if (!eligibleRelease(rule, version)) return { status: "BLOCK", ...advice("GITHUB_POLICY_BLOCK"), reason: "Version outside GitHub release policy" };
    let observed: ReleaseTag | undefined;
    try {
      const db = await this.database().catch(() => { throw new InvalidCache(); });
      const key = sourceKey(rule);
      if (!this.online && !this.freshGithub) return await this.inspectCached(rule, version, integrity, hash);
      const versions = this.resident(key);
      const client = await (this.client ??= this.clients.resolve());
      const tags = await client.tags(rule.repository);
      const candidates = releaseCandidates(rule, tags);
      const tag = candidates.get(version);
      if (tag === undefined) return { status: "MISSING", ...advice("GITHUB_RELEASE_MISSING"), reason: "No matching published GitHub release" };
      if (!tag) return { status: "BLOCK", ...advice("GITHUB_RELEASE_AMBIGUOUS"), reason: "Ambiguous GitHub release" };
      observed = tag;

      // Startup withdraws missing tags, then keeps the selected batch and any
      // remaining resident versions within the cap. A clean start has no residents.
      const resident = versions.filter(value => candidates.has(value));
      const retained = retainedVersions(rule, resident).has(version);
      const selected = rule.onDemand ? [] : startupTags(rule, tags);
      if (!this.freshGithub) {
        const ambiguous = selected.find(item => candidates.get(item.version) === null);
        if (ambiguous) return ambiguousStartup(ambiguous.version);
      }
      const available = new Set([...resident, ...selected.map(item => item.version)]);
      const onWorkstation = rule.onDemand || retainedVersions(rule, [...available]).has(version);
      const onFirstStart = rule.onDemand || selected.some(item => item.version === version);
      if (!this.freshGithub && !onWorkstation) {
        return { status: "MISSING", ...advice("GITHUB_NOT_RETAINED"), reason: "Version not selected or retained at startup" };
      }

      // Even a cache-only version may have been withdrawn or replaced. Check
      // its listing before identifying startup selection as the cause.
      const files = await listedFiles(this.db, rule, tag, client, this.verifyArchives);
      const asset = files.archive;
      const descriptor = files.attested?.archive;
      const expected = descriptor && Buffer.from(descriptor.integrity.slice(7), "base64").toString("base64url");
      if ((hash && expected && hash !== expected) ||
          (integrity !== undefined && !compatibleLockIntegrity(integrity, asset.digest, expected ?? hash))) {
        return mismatch("Lockfile integrity is invalid or conflicts with the GitHub digest or archive URL");
      }
      // Startup commits the selection atomically. If an update would evict a
      // resident version, its current availability also depends on that batch.
      const checkBatch = (this.freshGithub || rule.requireAttestation) && !rule.onDemand && (onFirstStart || (retained && !onWorkstation));
      const failure = checkBatch ? await this.startupFailure(rule, selected, client, version) : undefined;
      if (failure && (!retained || failure.status === "ERROR" || failure.reasonCode === "GITHUB_ACCESS_DENIED")) {
        // A failed permission check cannot establish current access.
        return failure;
      }
      if (!onWorkstation && !failure) return notSelected;
      const needsDownload = this.verifyArchives && !failure && (!this.freshGithub || onFirstStart);
      // Load retained bytes only after the listing succeeds. An outage
      // follows inspectCached and must not retain a second archive buffer.
      const { digest, saved } = retained ? this.archive(key, version) : { digest: undefined, saved: undefined };
      let current = remote;
      if (retained && !needsDownload) {
        if (!saved || sha256(saved) !== digest) return mismatch("Cached archive differs from its recorded digest");
        if (saved.length !== asset.size) return mismatch("Cached archive size differs from the GitHub listing");
        current = await verifyBytes(rule, version, saved, integrity, hash,
          "GitHub release and cached archive verified", descriptor);
        if (current.status !== "PASS") return current;
      }
      if (this.freshGithub && !onFirstStart) return { ...notSelected, currentStatus: current.status };
      if (failure) return { ...failure, currentStatus: current.status };
      if (!needsDownload) return this.freshGithub ? { ...remote, currentStatus: current.status } : current;

      // The stricter view always checks its own attestation and metadata
      // first. Only reuse an identical unretained download across the two
      // views or projects with the same credential and lock constraints.
      const downloads = !retained && this.clients.downloads;
      const id = downloads && JSON.stringify([client.credential, key, version, tag.id, tag.tagName, asset.id, asset.name, asset.size,
        asset.digest, files.metadata?.id, files.metadata?.name, files.metadata?.digest, files.metadata?.size, integrity, hash]);
      if (downloads && id) {
        const verified = downloads.get(id);
        if (verified) {
          if (this.clients.stats) this.clients.stats.reusedVerifications++;
          return verified;
        }
      }
      // Never let a valid download mask corrupt bytes retained by this workstation.
      const downloaded = await client.download(rule.repository, asset);
      if (retained && (!saved || !downloaded.equals(saved))) return mismatch("GitHub download differs from the retained archive");
      const metadata = !descriptor && files.metadata ? await (this.clients.downloads
        ? client.publishedMetadata(rule.repository, files.metadata) : client.download(rule.repository, files.metadata)) : undefined;
      let published = descriptor;
      if (metadata) {
        try { published = decodeMetadata(metadata, rule, version, files.archive, "published"); }
        catch { return mismatch("GitHub release metadata is invalid or disagrees with the archive"); }
      }
      const result = await verifyBytes(rule, version, downloaded, integrity, hash, "Downloaded GitHub archive verified", published, true);
      if (downloads && id && result.status === "PASS") downloads.set(id, result);
      return result;
    } catch (error) {
      if (typeof this.online !== "boolean" && temporaryOutage(error) && this.client) {
        const client = await this.client;
        if (client.interruptedListing(rule.repository)) {
          return { status: "ERROR", ...advice("GITHUB_UNCONFIRMED"), reason: "GitHub listing interrupted during pagination" };
        }
        if (this.db) this.online.observe(this.db, client.credential);
        return this.inspectCached(rule, version, integrity, hash, this.online, observed);
      }
      return failureResult(error);
    }
  }

  // A startup-only source commits all selected versions together. Inspect the
  // other listings once per rule, without downloading unlocked dependencies.
  private startupFailure(rule: ReleasePolicy, selected: ReleaseTag[], client: GitHubReleases, checked: string) {
    let batch = this.startupChecks.get(rule);
    if (!batch) {
      batch = this.inspectStartup(rule, selected, client, checked);
      this.startupChecks.set(rule, batch);
    }
    return batch;
  }

  private async inspectStartup(rule: ReleasePolicy, selected: ReleaseTag[], client: GitHubReleases, checked: string) {
    for (const [version, tag] of releaseCandidates(rule, selected)) {
      if (version === checked) continue;
      if (!tag) return ambiguousStartup(version);
      try {
        await listedFiles(this.db, rule, tag, client, false);
      } catch (error) {
        // Startup selects a batch. A transport failure for another member
        // still requires the locked version's own grant, proof and bytes.
        if (typeof this.online !== "boolean" && temporaryOutage(error)) throw error;
        const failure = failureResult(error);
        return { ...failure, reason: "GitHub startup requires " + version + ": " + failure.reason };
      }
    }
  }
}

export function failureResult(error: unknown): Result {
  if (error instanceof AttestationError) {
    return { status: error.incomplete ? "ERROR" : "BLOCK", ...advice(error.code), reason: error.message };
  }
  if (error instanceof MissingReleaseArchive) return { status: "MISSING", ...advice("GITHUB_ARCHIVE_MISSING"), reason: "GitHub release archive missing" };
  if (error instanceof InvalidAssets) {
    return { status: "BLOCK", ...advice("GITHUB_ASSETS_INVALID"), reason: "Invalid or ambiguous GitHub release assets" };
  }
  if (error instanceof InvalidCache || (error as NodeJS.ErrnoException | undefined)?.code === "ERR_SQLITE_ERROR") {
    return { status: "ERROR", ...advice("GITHUB_CACHE_INVALID"), reason: "Could not read GitHub archive history" };
  }
  if (error instanceof ListingConflict) return mismatch(error.message);
  if (error instanceof GitHubIntegrityError) return mismatch("GitHub asset differs from its advertised size, digest or listing");
  if (error instanceof GitHubRateLimitError) {
    return { status: "ERROR", ...advice("GITHUB_RATE_LIMIT"), reason: "GitHub API rate limit reached" };
  }
  if (error instanceof GitHubAccessError && error.kind === "offline") {
    return { status: "ERROR", ...advice("GITHUB_UNAVAILABLE"), reason: "GitHub is temporarily unreachable" };
  }
  if (error instanceof GitHubAccessError && error.kind === "denied") {
    return { status: "BLOCK", ...advice("GITHUB_ACCESS_DENIED"), reason: "GitHub repository access denied" };
  }
  return { status: "ERROR", ...advice("GITHUB_UNCONFIRMED"), reason: "Could not verify GitHub release or cache" };
}

async function verifyBytes(rule: ReleasePolicy, version: string, bytes: Buffer, integrity: LockIntegrity | undefined,
  hash: string | undefined, reason: string, published?: ReturnType<typeof decodeMetadata>, downloaded = false): Promise<Result> {
  if (integrity !== undefined && !await matchesLockIntegrity(bytes, integrity)) {
    return mismatch("GitHub archive does not match lockfile integrity");
  }
  const archive = await inspectArchive("GitHub Releases", bytes, downloaded ? "release" : "local").catch(() => undefined);
  if (!archive || archive.manifest.name !== rule.name || archive.manifest.version !== version) {
    return mismatch("Invalid GitHub archive or unexpected package name or version");
  }
  if (hash !== undefined && !archive.pathname.endsWith("/" + hash + ".tgz")) {
    return mismatch("GitHub archive does not match the hash in the locked URL");
  }
  if (published) {
    try { compareMetadata(published, archive); }
    catch { return mismatch("GitHub release metadata is invalid or disagrees with the archive"); }
  }
  return { status: "PASS", reason };
}
