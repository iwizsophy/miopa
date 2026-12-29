import path from "node:path";
import { readReviewFile } from "./diff-git";
import {
  eligibleRelease, matchesReleaseArchive, releaseCandidates, releasePolicies, selectReleases, validRepository,
  type ReleasePolicy, type ReleaseTag
} from "./github-release-policy";
import { GitHubReleases, githubToken } from "./github-releases";
import { inspectionArgs, inspectionError } from "./inspection";
import { isInstallablePackageName } from "./package-name";
import { parsePolicy, policyReadOptions, type PolicyDocument } from "./policy-document";
import { parsePolicyJson } from "./policy-json";
import { discoverMetadata, releaseFiles } from "./release-metadata";

export const policyAddUsage = "miopa policy add github <owner/repo> --version-range <range> " +
  "[--file <path>] [--asset-pattern <glob>] [--package <name>] [--keep-latest <count>] [--require-attestation]";

function inferPattern(file: string, version: string) {
  // Only generalize the version suffix of an ordinary npm pack filename.
  // Never convert punctuation from an asset name into glob syntax.
  if (!/^[a-z0-9_][a-z0-9._-]*\.tgz$/i.test(file)) throw new Error();
  if (file.endsWith("-" + version + ".tgz")) {
    const prefix = file.slice(0, -version.length - 4);
    if (/\d+\.\d+\.\d+/.test(prefix)) throw new Error();
    return prefix + "*.tgz";
  }
  if (/\d+\.\d+\.\d+/.test(file)) throw new Error();
  return file;
}

// A new on-demand mapping covers older releases too. A listing embedded in
// a tag may be partial, so use the paginated asset list only for shared tags.
async function checkSharedTags(client: GitHubReleases, tags: ReleaseTag[], generated: ReleasePolicy,
  existing: Iterable<ReleasePolicy>) {
  const peers = [...existing].filter(rule => rule.repository === generated.repository);
  if (!peers.length) return;
  for (const [version, tag] of releaseCandidates(generated, tags)) {
    const overlap = peers.filter(rule => eligibleRelease(rule, version));
    if (!overlap.length) continue;
    if (!tag) throw new Error();
    const assets = await client.assets(generated.repository, tag);
    const selected = new Set<number>();
    for (const rule of [generated, ...overlap]) {
      const matches = assets.filter(asset => asset.state === "uploaded" && matchesReleaseArchive(rule, asset.name));
      if (!matches.length) continue;
      if (matches.length > 1 || selected.has(matches[0].id)) throw new Error();
      selected.add(matches[0].id);
    }
  }
}

async function nextRevision(cwd: string, file?: string): Promise<PolicyDocument> {
  const text = await readReviewFile(path.resolve(cwd, file ?? "miopa.policy.json"), policyReadOptions);
  if (text === undefined && file === undefined) return { schemaVersion: 1, revision: 1 };
  if (!text) throw new Error();
  const current = await parsePolicy(text);
  if (current.revision === Number.MAX_SAFE_INTEGER || (current.expiresAt && Date.parse(current.expiresAt) <= Date.now())) {
    throw new Error();
  }
  // Preserve the reviewed fields verbatim, including allowlist extensions.
  const next = parsePolicyJson(text) as PolicyDocument;
  next.revision++;
  return next;
}

export async function addGitHubPackage(args: string[], cwd: string) {
  let error = policyAddUsage;
  try {
    const [source, repo, ...rest] = args;
    const flags = inspectionArgs(rest, {
      file: { type: "string" }, package: { type: "string" }, "asset-pattern": { type: "string" },
      "version-range": { type: "string" }, "keep-latest": { type: "string" }, "require-attestation": { type: "boolean" }
    });
    const expected = flags.package?.toLowerCase();
    const versionRange = flags["version-range"];
    const count = flags["keep-latest"];
    if (source !== "github" || !validRepository(repo) || !versionRange ||
        (expected !== undefined && !isInstallablePackageName(expected)) ||
        (count !== undefined && (!/^[1-9]\d*$/.test(count) || !Number.isSafeInteger(Number(count))))) throw new Error();
    const repository = repo.toLowerCase();
    const pattern = flags["asset-pattern"];
    // Selection is independent of the package name until the sidecar has been checked.
    const selector = expected ?? "candidate";
    const rule = releasePolicies({ [selector]: { repository, versionRange, assetPattern: pattern ?? "*.tgz" } }).get(selector)!;

    error = "Cannot read or advance the shared policy. Check the file, revision and expiration.";
    const next = await nextRevision(cwd, flags.file);
    const existing = releasePolicies(next.githubReleases);
    error = "Could not read a unique matching stable GitHub release. Check the repository, access and version range.";
    const client = new GitHubReleases(await githubToken());
    const tags = await client.tags(repository);
    const [tag] = selectReleases(rule, tags);
    const assets = await client.assets(repository, tag);
    error = "Expected one matching .tgz and its .tgz.metadata.json. Use --asset-pattern to select a single archive.";
    const { archive, metadata } = releaseFiles(rule, tag.version, assets);
    if (!metadata || /[\\/\x00-\x1f]/.test(archive.name)) throw new Error();
    if (flags["require-attestation"]) {
      error = "Could not verify the immutable GitHub release attestation. Check gh release verify and both assets.";
      await client.attest(repository, tag, { archive, metadata });
    }
    error = "Could not verify the release metadata. Check the package name, tag and asset hashes.";
    const bytes = await client.download(repository, metadata);
    const { name } = discoverMetadata(bytes, repository, tag.version, archive).manifest;
    if (expected && name !== expected) throw new Error();

    error = "Conflicting package source, release selector or name reservation. Review the shared policy.";
    if (existing.has(name)) throw new Error();
    error = "Cannot infer a unique filename pattern. Specify --asset-pattern explicitly.";
    const assetPattern = pattern ?? inferPattern(archive.name, tag.version);
    const mapping = { repository, assetPattern, versionRange, onDemand: true,
      ...(flags["require-attestation"] && { requireAttestation: true }) };
    const generated = releasePolicies({ [name]: mapping }).get(name)!;
    if (releaseFiles(generated, tag.version, assets).archive.id !== archive.id) throw new Error();

    error = "Cannot add the mapping. Check package sources, name reservations and the policy size limit.";
    next.githubReleases = { ...next.githubReleases, [name]: mapping };
    const candidate = JSON.stringify(next, null, 2);
    await parsePolicy(candidate + "\n");
    error = "Cannot verify unique release mappings. Check GitHub access, matching tags and asset patterns.";
    await checkSharedTags(client, tags, generated, existing.values());
    error = "The shared policy expired during GitHub access.";
    if (next.expiresAt && Date.parse(next.expiresAt) <= Date.now()) throw new Error();
    // Retention is a workstation choice for all shared mappings. Keep the
    // optional local configuration fragment separate from policy stdout.
    const workstation = count ? { sharedPolicy: { keepLatest: Number(count) } } : undefined;
    return { lines: [candidate], exitCode: 0, workstation };
  } catch {
    return inspectionError(args, error);
  }
}
