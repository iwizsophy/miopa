import { GitHubAccessError, GitHubIntegrityError, type GitHubReleases } from "./github-releases";
import { MissingReleaseArchive, selectAsset, type ReleasePolicy, type ReleaseTag } from "./github-release-policy";
import { inspectArchive } from "./local-packages";
import { AttestationError, type ReleaseProof } from "./release-attestation";
import { attestedRelease, matchesProof } from "./release-evidence";
import { compareMetadata, releaseFiles } from "./release-metadata";
import { sha256, sourceKey, type ReleaseCache } from "./release-cache";

// One pass belongs to one live catalog lookup. Never promote a cached read,
// offline fallback, restart, or retention setting into a fresh authorization.
export class ReleaseValidation {
  private readonly key: string;
  private readonly checked = Date.now();
  private revision: number;
  private credential?: string;

  constructor(private readonly rule: ReleasePolicy, private readonly cache: ReleaseCache) {
    this.key = sourceKey(rule);
    this.revision = cache.access.revision(rule.repository);
  }

  assertCurrent = () => {
    if (this.revision !== this.cache.access.revision(this.rule.repository) ||
        this.credential !== this.cache.access.credential) {
      throw new Error("GitHub release access changed during verification.");
    }
  };

  confirm(version: string, proof?: ReleaseProof): void {
    this.assertCurrent();
    this.cache.access.confirm(this.rule, this.key, version, this.checked, this.revision, this.credential!, proof);
  }

  private restrict(remove: boolean, version?: string): void {
    this.assertCurrent();
    this.cache.access.restrict(this.rule.repository, remove, this.key, version);
    this.revision++;
  }

  private expire(versions: Iterable<string>) {
    this.assertCurrent();
    this.revision += this.cache.access.expire(this.rule, this.key, versions);
  }

  failure(error: unknown, version?: string): void {
    const { access } = this.cache;
    if (error instanceof GitHubAccessError && error.kind === "denied") {
      access.restrict(this.rule.repository, true);
      return;
    }
    if (error instanceof GitHubAccessError && error.kind === "uncertain" && (!version || error.unresolvedProbe)) {
      // A failed permission probe concerns the whole repository even when the
      // original request was for a new version. Invalidate this pass as well.
      access.restrict(this.rule.repository, false);
      access.expire(this.rule, this.key, this.cache.managed(this.key));
      return;
    }
    if (version && (error instanceof MissingReleaseArchive || error instanceof GitHubIntegrityError)) {
      this.restrict(true, version);
      if (error instanceof MissingReleaseArchive) this.cache.markMissing(this.key, version, error.assetId);
      return;
    }
    const managed = this.cache.managed(this.key);
    if (version && !managed.has(version)) return;
    if (!(error instanceof GitHubAccessError && error.kind === "offline")) {
      // Ambiguous denials must survive an offline restart. Require positive
      // verification even if the bytes are still within their deadline.
      this.restrict(false, version);
    }
    this.expire(version ? [version] : managed);
  }

  private async verifyManaged(client: GitHubReleases, tag: ReleaseTag, resident: boolean, refresh: boolean) {
    const { version } = tag;
    const files = releaseFiles(this.rule, version, await client.assets(this.rule.repository, tag));
    if (this.cache.rememberedDigest(this.key, version) !== files.archive.digest ||
        (files.metadata && this.cache.hasMismatch(this.key, version, files.archive.digest, files.metadata.digest))) {
      throw new GitHubIntegrityError("Attested release conflicts with archive history.");
    }
    if (this.cache.missingArchive(this.key, version)?.assetId === files.archive.id) {
      await client.confirmArchive(this.rule.repository, files.archive);
    }
    const evidence = await attestedRelease(client, this.rule, tag, files, { cache: this.cache, refresh });
    this.assertCurrent();
    if (resident && (evidence.update || !this.cache.access.proof(this.key, version))) {
      // An upgrade can encounter a resident body previously checked without
      // any published JSON. Do not grant access from the digest alone.
      const bytes = this.cache.bytes(this.key, version);
      if (bytes.length !== files.archive.size || sha256(bytes) !== files.archive.digest) {
        throw new Error("Cached GitHub archive differs from the attested digest.");
      }
      const archive = await inspectArchive("GitHub Releases", bytes, "release");
      this.assertCurrent();
      try { compareMetadata(evidence.archive, archive); }
      catch {
        this.cache.rememberMismatch(this.key, version, files.archive.digest, evidence.proof.metadata.digest);
        throw new GitHubIntegrityError("Attested metadata differs from the cached archive.");
      }
    }
    if (evidence.update && (!refresh || !this.rule.onDemand)) this.cache.saveMetadata(this.key, version, evidence.update, this.assertCurrent);
    this.confirm(version, evidence.proof);
  }

  async list(client: GitHubReleases, mode: "start" | "request" | "refresh"): Promise<ReleaseTag[]> {
    this.cache.access.credential = this.credential = client.credential;
    let tags: ReleaseTag[];
    try { tags = await client.tags(this.rule.repository, this.revision); }
    catch (error) { this.failure(error); throw error; }

    // Apply known withdrawals before any further network request. An outage
    // checking one asset must not mask another version's removal from the list.
    const byVersion = new Map<string, ReleaseTag | null>();
    for (const tag of tags) byVersion.set(tag.version, byVersion.has(tag.version) ? null : tag);
    const pending = new Set<ReleaseTag>();
    const resident = this.cache.entries(this.key);
    let problem: unknown;
    const managed = this.cache.managed(this.key);
    // Include first downloads in withdrawal checks, without fetching asset
    // lists for old versions which have only a digest left.
    for (const version of new Set([...managed, ...this.cache.access.tracked(this.key)])) {
      const tag = byVersion.get(version);
      if (tag === undefined) {
        this.restrict(true, version);
        continue;
      }
      if (!managed.has(version)) continue;
      if (!tag) {
        problem = new Error("Ambiguous release " + version);
        this.failure(problem, version);
        continue;
      }
      const previous = this.cache.rememberedDigest(this.key, version);
      const matches = tag.assets?.filter(a => a.state === "uploaded" && a.name.toLowerCase().endsWith(".tgz") &&
        this.rule.matchesAsset(a.name));
      const same = matches?.length === 1 && matches[0].digest === previous;
      // An embedded list can omit assets. A positive contradiction, however,
      // must block offline use while the authoritative list is unavailable.
      if (matches?.some(asset => asset.digest && asset.digest !== previous)) this.restrict(false, version);
      if (this.rule.requireAttestation) {
        const previousProof = this.cache.access.proof(this.key, version);
        if (!tag.immutable || (previousProof && (tag.id !== previousProof.releaseId || tag.tagName !== previousProof.tag))) {
          problem = new AttestationError(tag.immutable ? "GITHUB_ATTESTATION_INVALID" : "GITHUB_ATTESTATION_MISSING");
          this.failure(problem, version);
          continue;
        }
        // A partial summary cannot renew a grant. Suspend a contradictory
        // listing before any later network failure could allow offline use.
        let complete = false;
        if (previousProof && tag.assets) {
          try { complete = !!matchesProof(previousProof, tag, releaseFiles(this.rule, version, tag.assets)); }
          catch { /* Confirm partial or ambiguous summaries with the full list. */ }
          if (!complete) this.restrict(false, version);
        }
        if (mode !== "request" || !complete || this.cache.access.due(this.rule, this.key, version)) pending.add(tag);
        continue;
      }
      if (mode === "request" && !this.cache.access.due(this.rule, this.key, version) && (!tag.assets || same)) continue;

      // A package can have hundreds of metadata-only versions. A fresh,
      // matching summary is sufficient for them. Validate resident archives
      // against the complete asset list and resolve partial summaries there.
      if (mode !== "refresh" && !resident.has(version) && same && !this.cache.missingArchive(this.key, version)) {
        this.confirm(version);
      } else pending.add(tag);
    }

    for (const tag of pending) {
      const { version } = tag;
      try {
        if (this.rule.requireAttestation) {
          await this.verifyManaged(client, tag, resident.has(version), mode === "refresh");
          pending.delete(tag);
          continue;
        }
        const asset = selectAsset(this.rule, version, await client.assets(this.rule.repository, tag));
        if (this.cache.rememberedDigest(this.key, version) !== asset.digest) {
          throw new GitHubIntegrityError("Published bytes changed for version " + version);
        }
        if (this.cache.missingArchive(this.key, version)?.assetId === asset.id) {
          await client.confirmArchive(this.rule.repository, asset);
        }
        this.confirm(version);
      } catch (error) {
        if (error instanceof GitHubAccessError) {
          // Stop on a rate limit, outage or ambiguous access failure. Apply
          // deadlines even to versions we have not reached in this pass.
          if (error.kind === "offline") this.expire([...pending].map(item => item.version));
          else this.failure(error);
          throw error;
        }
        this.failure(error, version);
        problem = error;
        if (!(error instanceof MissingReleaseArchive)) {
          console.warn("Cannot revalidate GitHub release %s@%s: %s", this.rule.name, version,
            error instanceof Error ? error.message : "unknown error");
        }
      }
      pending.delete(tag);
    }
    this.assertCurrent();
    if (mode === "refresh" && problem) throw problem;
    return tags;
  }
}
