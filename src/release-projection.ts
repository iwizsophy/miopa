import { GitHubReleases, githubToken } from "./github-releases";
import {
  MissingReleaseArchive, releaseCandidates, selectAsset, startupTags,
  type ReleaseAsset, type ReleasePolicy, type ReleaseTag
} from "./github-release-policy";
import type { LocalArchive } from "./local-packages";
import type { LockIntegrity } from "./lock-integrity";
import { githubProblem, problem, type ReleaseProblem } from "./release-findings";
import { decodeMetadata, releaseFiles, type ReleaseFiles } from "./release-metadata";

export type Manifest = LocalArchive["manifest"];
export type ProposedPackage = {
  manifest: Manifest; file: string; size: number; digest: string; metadataDigest: string; metadataSize: number;
  matchesIntegrity?: (lock: LockIntegrity) => boolean;
};
export type PublishedEvidence = {
  tag: string; releaseId: number; archiveDigest: string; metadataDigest: string; attestationVerified: boolean;
};

function matchesProposal(local: ProposedPackage, { archive, metadata }: ReleaseFiles) {
  return archive.name === local.file && archive.size === local.size && archive.digest === local.digest &&
    metadata?.digest === local.metadataDigest && metadata.size === local.metadataSize;
}

type Selection = {
  tags: ReleaseTag[];
  candidates: Map<string, ReleaseTag | null>;
  failure?: ReleaseProblem;
};
type Published = Pick<LocalArchive, "manifest" | "integrity">;
type Listing = { files: ReleaseFiles; verified?: Published } | { proposed: ProposedPackage } | ReleaseProblem;
type ReadManifest = { manifest: Manifest } | ReleaseProblem;

const maxMetadataBytes = 32 * 1024 * 1024;
const ambiguous: ReleaseProblem = problem("FAIL", "GITHUB_RELEASE_AMBIGUOUS", "Multiple release tags identify this version.");

// A single invocation compares two views of the same GitHub snapshot. Future
// assets come only from locally verified files. It never opens the gate cache.
export class ReleaseProjection {
  private client?: Promise<GitHubReleases>;
  // The live client evicts failed requests to permit retries. A comparison
  // must instead see the same evidence (including absence) on every path.
  private readonly tags = new Map<string, Promise<ReleaseTag[]>>();
  private readonly assets = new Map<string, Promise<ReleaseAsset[]>>();
  private readonly existing = new Map<string, ReleaseTag>();
  private readonly selections = new Map<string, Promise<Selection>>();
  private readonly metadata = new Map<string, Promise<Published | ReleaseProblem>>();
  private metadataBytes = 0;

  constructor(readonly proposed: ReadonlyMap<string, ProposedPackage>, private readonly tagName: string,
    readonly assertCurrent: () => void) {}

  private connect() {
    return this.client ??= githubToken().then(token => new GitHubReleases(token, undefined, this.assertCurrent));
  }

  private tagList(repository: string) {
    let response = this.tags.get(repository);
    if (!response) {
      response = this.connect().then(client => client.tags(repository)).then(tags => {
        const tag = tags.find(item => item.tagName === this.tagName);
        if (tag) this.existing.set(repository, tag);
        return tags;
      });
      this.tags.set(repository, response);
    }
    return response;
  }

  private assetList(repository: string, tag: ReleaseTag) {
    const key = repository + ":" + tag.id;
    let response = this.assets.get(key);
    if (!response) {
      response = this.connect().then(client => client.assets(repository, tag));
      this.assets.set(key, response);
    }
    return response;
  }

  // Only repositories needed by a dependency or lockfile are queried.
  // Repeating an observed tag is safe only for identical published files.
  async checkExisting(rule: ReleasePolicy): Promise<ReleaseProblem | undefined> {
    const tag = this.existing.get(rule.repository);
    if (!tag) return;
    const local = this.proposed.get(rule.name)!;
    const entry = await this.listed(rule, tag, true);
    if ("status" in entry && entry.status === "ERROR") return entry;
    if ("files" in entry && matchesProposal(local, entry.files)) return;
    return problem("FAIL", "RELEASE_TAG_CONFLICT", "The published tag does not contain this exact archive and metadata pair.");
  }

  // Always inspect the live tag, including versions outside startup retention.
  // The ordinary projection may substitute an unpublished candidate or reuse
  // the listing alone. Neither establishes that the bytes are downloadable.
  async checkPublished(rule: ReleasePolicy): Promise<PublishedEvidence | ReleaseProblem> {
    const local = this.proposed.get(rule.name)!;
    try {
      const tags = (await this.tagList(rule.repository)).filter(tag => tag.version === local.manifest.version);
      if (tags.length > 1) return ambiguous;
      const tag = tags[0];
      if (!tag || tag.tagName !== this.tagName) {
        return problem("FAIL", "GITHUB_RELEASE_MISSING", "No published stable release with the exact requested tag.");
      }
      const files = await this.selectFiles(rule, tag, true);
      if ("status" in files) return files;
      const { archive, metadata } = files;
      if (!metadata) return problem("FAIL", "GITHUB_METADATA_MISSING", "Published .tgz.metadata.json missing.");
      if (!matchesProposal(local, files)) {
        return problem("FAIL", "RELEASE_TAG_CONFLICT", "Published files differ from the local archive or metadata.");
      }
      const client = await this.connect();
      if (rule.requireAttestation) await client.attest(rule.repository, tag, files);
      // Both downloads verify size and SHA-256. The matching local metadata
      // was already parsed and compared with the local archive manifest.
      await client.publishedMetadata(rule.repository, metadata);
      await client.download(rule.repository, archive);
      return { tag: tag.tagName, releaseId: tag.id, archiveDigest: archive.digest,
        metadataDigest: metadata.digest, attestationVerified: rule.requireAttestation };
    } catch (error) {
      return githubProblem(error);
    }
  }

  select(rule: ReleasePolicy, after: boolean) {
    const key = rule.name + ":" + after;
    let selected = this.selections.get(key);
    if (!selected) {
      selected = this.selection(rule, after);
      this.selections.set(key, selected);
    }
    return selected;
  }

  private async selection(rule: ReleasePolicy, after: boolean): Promise<Selection> {
    let tags = await this.tagList(rule.repository);
    const local = after && this.proposed.get(rule.name);
    if (local) {
      // Rechecking the same tag is idempotent. An alternate spelling still
      // creates an ambiguous version. GitHub IDs are strictly positive.
      tags = [...tags.filter(tag => tag.tagName !== this.tagName),
        { id: 0, version: local.manifest.version, tagName: this.tagName }];
    }
    const candidates = releaseCandidates(rule, rule.onDemand ? tags : startupTags(rule, tags));
    if (!rule.onDemand) {
      // A cold startup commits all selected versions or none. Required
      // attestations cover even versions outside the dependency graph.
      for (const [version, tag] of candidates) {
        const result = await this.listed(rule, tag);
        if ("status" in result) {
          return { tags, candidates, failure: { ...result, reason: "Startup requires " + version + ". " + result.reason } };
        }
      }
    }
    return { tags, candidates };
  }

  private async selectFiles(rule: ReleasePolicy, tag: ReleaseTag, needsMetadata: boolean): Promise<ReleaseFiles | ReleaseProblem> {
    const assets = await this.assetList(rule.repository, tag);
    try {
      return rule.requireAttestation || rule.onDemand || needsMetadata ? releaseFiles(rule, tag.version, assets)
        : { archive: selectAsset(rule, tag.version, assets) };
    } catch (error) {
      if (error instanceof MissingReleaseArchive) return githubProblem(error);
      return problem("FAIL", "GITHUB_ASSETS_INVALID", "Invalid or ambiguous GitHub release assets.");
    }
  }

  async listed(rule: ReleasePolicy, tag: ReleaseTag | null, needsMetadata = false): Promise<Listing> {
    if (!tag) return ambiguous;
    if (tag.id === 0) return { proposed: this.proposed.get(rule.name)! };
    try {
      const files = await this.selectFiles(rule, tag, needsMetadata);
      if ("status" in files) return files;
      if (!rule.requireAttestation) return { files };
      await (await this.connect()).attest(rule.repository, tag, files);
      const verified = await this.published(rule, tag, files);
      return "status" in verified ? verified : { files, verified };
    } catch (error) {
      return githubProblem(error);
    }
  }

  async manifest(rule: ReleasePolicy, tag: ReleaseTag | null): Promise<ReadManifest> {
    const entry = await this.listed(rule, tag, true);
    if ("status" in entry) return entry;
    if ("proposed" in entry) return entry.proposed;
    return entry.verified ?? this.published(rule, tag!, entry.files);
  }

  private published(rule: ReleasePolicy, tag: ReleaseTag, files: ReleaseFiles) {
    // Cache evidence, never a traversal result: two paths can have different
    // ancestors, optionality or alternative versions.
    const key = rule.name + "@" + tag.id;
    let result = this.metadata.get(key);
    if (!result) {
      result = this.readPublished(rule, tag, files);
      this.metadata.set(key, result);
    }
    return result;
  }

  private async readPublished(rule: ReleasePolicy, tag: ReleaseTag, { archive, metadata }: ReleaseFiles):
    Promise<Published | ReleaseProblem> {
    const missing = problem(rule.requireAttestation ? "FAIL" : "REVIEW", "GITHUB_METADATA_MISSING",
      "No published .tgz.metadata.json to inspect dependencies.");
    if (!metadata) return missing;
    this.metadataBytes += metadata.size;
    if (this.metadataBytes > maxMetadataBytes) return problem("ERROR", "DEPENDENCY_LIMIT", "Dependency metadata exceeds the inspection limit.");
    const vanished = new Error("GitHub release metadata disappeared.");
    let bytes: Buffer;
    try {
      bytes = await (await this.connect()).download(rule.repository, metadata, vanished);
    } catch (error) {
      return error === vanished ? missing : githubProblem(error);
    }
    try {
      const { manifest, integrity } = decodeMetadata(bytes, rule, tag.version, archive, "published");
      return { manifest, integrity };
    } catch {
      return problem("FAIL", "GITHUB_METADATA_INVALID", "Invalid or mismatched GitHub release metadata.");
    }
  }
}
