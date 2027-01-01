import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import semver from "semver";
import { readReviewFile } from "./diff-git";
import { eligibleRelease, matchesReleaseArchive, releasePolicies, validRepository, type ReleasePolicy } from "./github-release-policy";
import { checkReleaseDependencies, describeDependency } from "./release-dependencies";
import { readProjects } from "./policy-projects";
import { releaseProjectLines, releaseProjects } from "./release-projects";
import { ReleaseProjection, type ProposedPackage, type PublishedEvidence } from "./release-projection";
import { describe, diagnostic, type Diagnostic } from "./release-findings";
import { inspectionArgs } from "./inspection";
import { inspectArchive, readRegularFile } from "./local-packages";
import { proposalIntegrity } from "./lock-integrity";
import { parsePolicy, policyReadOptions } from "./policy-document";
import { sha256 } from "./release-cache";
import { compareMetadata, decodeMetadata, metadataLimit, metadataSuffix } from "./release-metadata";

export const releaseVerifyUsage = "miopa release verify <directory|file.tgz> --tag <version> --policy-file <path> [--repository <owner/repo>] [--published | [--check-dependencies] [--projects <path>]] [--json]";

type Result = Partial<Diagnostic> & {
  published?: PublishedEvidence;
  file: string; name?: string; version?: string; repository?: string; status: "PASS" | "FAIL" | "ERROR" | "SKIPPED";
};

async function inputs(input: string) {
  const stat = await lstat(input);
  if (stat.isFile() && /\.tgz$/i.test(input)) {
    const dir = await realpath(path.dirname(input));
    const entries = new Set(await readdir(dir));
    const file = path.basename(input);
    if (!entries.has(file)) throw new Error();
    return { dir, files: [file], entries, orphans: [], single: true };
  }
  if (!stat.isDirectory()) throw new Error();
  const dir = await realpath(input);
  const entries = (await readdir(dir)).sort();
  const files = entries.filter(file => /\.tgz$/i.test(file));
  const orphans = entries.filter(file => /\.tgz\.metadata\.json$/i.test(file) &&
    !files.some(name => name + metadataSuffix === file));
  if (!files.length && !orphans.length) throw new Error();
  return { dir, files, entries: new Set(entries), orphans, single: false };
}

async function inspectFile(input: Awaited<ReturnType<typeof inputs>>, file: string, tag: string,
  rules: Map<string, ReleasePolicy>, manifests: Map<string, ProposedPackage>, compareLocks: boolean): Promise<Result> {
  const result: Result = { file, status: "FAIL" };
  const fullPath = path.join(input.dir, file);
  let issue = diagnostic("RELEASE_ARCHIVE_INVALID", "Invalid or unreadable npm archive.");
  try {
    const bytes = await readRegularFile(fullPath);
    const archive = await inspectArchive(fullPath, bytes, "release");
    const { name, version } = archive.manifest;
    result.name = name;
    result.version = version;
    const rule = rules.get(name);
    if (!rule) return { ...result, ...diagnostic("RELEASE_MAPPING_MISSING", "No GitHub Releases mapping for this package.") };
    result.repository = rule.repository;
    if (tag !== version) return { ...result, ...diagnostic("RELEASE_TAG_MISMATCH", "Package version differs from the release tag.") };
    if (rule.suspended?.has(version)) return { ...result, ...diagnostic("VERSION_SUSPENDED", "Internal version suspended by shared policy.") };
    if (!eligibleRelease(rule, version)) return { ...result, ...diagnostic("GITHUB_POLICY_BLOCK", "Version outside configured ranges.") };
    const matches = input.files.filter(item => matchesReleaseArchive(rule, item));
    if (matches.length !== 1 || matches[0] !== file) {
      return { ...result, ...diagnostic("RELEASE_PATTERN_MISMATCH", "The asset pattern must select only this archive.") };
    }
    issue = diagnostic("RELEASE_METADATA_MISSING", "Missing, oversized or unreadable .tgz.metadata.json.");
    const sidecar = fullPath + metadataSuffix;
    if (!input.entries.has(file + metadataSuffix) || (await lstat(sidecar)).size > metadataLimit) return { ...result, ...issue };
    const metadata = await readRegularFile(sidecar);
    issue = diagnostic("RELEASE_METADATA_INVALID", "Invalid metadata or mismatch in filename, size, hashes or package manifest.");
    const asset = { name: file, size: bytes.length, digest: sha256(bytes) };
    compareMetadata(decodeMetadata(metadata, rule, version, asset, "published"), archive);
    manifests.set(name, { manifest: archive.manifest, file, size: asset.size, digest: asset.digest,
      metadataDigest: sha256(metadata), metadataSize: metadata.length,
      matchesIntegrity: compareLocks ? await proposalIntegrity(bytes, asset.digest, archive.integrity) : undefined });
    return { ...result, status: "PASS" };
  } catch {
    return { ...result, ...issue };
  }
}

export async function runReleaseVerify(args: string[], cwd: string) {
  let issue = diagnostic("INVALID_OPTIONS", releaseVerifyUsage);
  let expires = Infinity;
  try {
    const [command, input, ...rest] = args;
    if (command !== "verify" || !input || input.startsWith("-")) throw new Error();
    const flags = inspectionArgs(rest, {
      published: { type: "boolean" }, "check-dependencies": { type: "boolean" }, projects: { type: "string" }, tag: { type: "string" },
      "policy-file": { type: "string" }, repository: { type: "string" }, json: { type: "boolean" }
    });
    if (flags.published && (flags["check-dependencies"] || flags.projects)) throw new Error();
    const version = flags.tag?.replace(/^v/, "");
    const repository = flags.repository?.toLowerCase();
    if (!flags["policy-file"] || !version || semver.valid(version) !== version || semver.prerelease(version) ||
        (repository !== undefined && !validRepository(repository))) throw new Error();

    issue = diagnostic("POLICY_FILE_INVALID", "Expected a readable, unexpired shared policy containing GitHub Releases mappings.");
    const text = await readReviewFile(path.resolve(cwd, flags["policy-file"]), policyReadOptions);
    if (!text) throw new Error();
    const doc = await parsePolicy(text);
    const rules = releasePolicies(doc.githubReleases, doc.suspendedVersions);
    if (!rules.size) throw new Error();
    if (doc.expiresAt) expires = Date.parse(doc.expiresAt);
    const assertCurrent = () => {
      if (Date.now() >= expires) throw new Error("Shared release policy expired.");
    };
    assertCurrent();
    issue = diagnostic("RELEASE_INPUT_INVALID", "Expected a readable .tgz or a directory containing release files.");
    const assets = await inputs(path.resolve(cwd, input));
    const packages: Result[] = [];
    const manifests = new Map<string, ProposedPackage>();
    let target = repository;
    for (const file of assets.files) {
      const result = await inspectFile(assets, file, version, rules, manifests, !!flags.projects);
      target ??= result.repository;
      if (result.repository && target !== result.repository) {
        result.status = "FAIL";
        Object.assign(result, diagnostic("RELEASE_REPOSITORY_MISMATCH", "All files must belong to the target GitHub repository."));
      }
      packages.push(result);
    }
    for (const file of assets.orphans) packages.push({ file, status: "FAIL", ...diagnostic("RELEASE_INCOMPLETE", "Metadata without an archive.") });
    // A release tag is visible to every eligible mapping for this repository.
    // A single file suffices for an offline pair check, but a partial release
    // cannot predict which sibling versions a fresh workstation will receive.
    if (!assets.single || flags["check-dependencies"] || flags.projects) for (const rule of rules.values()) {
      if (rule.repository === target && eligibleRelease(rule, version) && !packages.some(pkg => pkg.name === rule.name)) {
        packages.push({ file: rule.assetPattern, name: rule.name, version, repository: target,
          status: "FAIL", ...diagnostic("RELEASE_INCOMPLETE", assets.single ? "Supply the complete release directory for online checks." :
            "No archive for an eligible package in this repository.") });
      }
    }
    const failed = packages.some(item => item.status === "FAIL");
    if (flags.published && failed) for (const item of packages) {
      if (item.status !== "PASS") continue;
      item.status = "SKIPPED";
      Object.assign(item, diagnostic("RELEASE_PUBLISHED_SKIPPED", "A local check failed. No published files were checked."));
    }
    issue = diagnostic("PROJECT_LIST_INVALID", "Expected a valid list of project names and relative lockfile paths.");
    const projectFile = flags.projects && path.resolve(cwd, flags.projects);
    const list = projectFile && !failed ? await readProjects(projectFile) : undefined;
    issue = diagnostic("GITHUB_UNCONFIRMED", "Could not complete release verification.");
    assertCurrent();
    const projection = new ReleaseProjection(manifests, flags.tag!, assertCurrent);
    let dependencies = flags["check-dependencies"] && !failed
      ? await checkReleaseDependencies(projection, rules, doc) : undefined;
    let impact = list ? await releaseProjects(projection, rules, list, path.dirname(projectFile!)) : undefined;
    // Do not report a hypothetical replacement as a valid publication.
    const incomplete = !!impact?.summary.errors || dependencies?.some(item => item.status === "ERROR");
    if (!failed && !incomplete) for (const item of packages) {
      const rule = rules.get(item.name!)!;
      if (flags.published) {
        const evidence = await projection.checkPublished(rule);
        if ("status" in evidence) Object.assign(item, evidence, { status: evidence.status === "ERROR" ? "ERROR" : "FAIL" });
        else item.published = evidence;
        continue;
      }
      const conflict = await projection.checkExisting(rule);
      if (conflict) {
        Object.assign(item, conflict);
        dependencies = undefined;
        impact = undefined;
      }
    }
    assertCurrent();
    const exitCode = incomplete || packages.some(item => item.status === "ERROR") ? 2 :
      packages.some(item => item.status === "FAIL") || impact?.summary.affected || dependencies?.some(item => item.status === "FAIL" || item.status === "REVIEW") ? 1 : 0;
    const lines = flags.json ? [JSON.stringify({ packages, dependencies, ...impact, exitCode })] : [
      ...packages.flatMap(item => [
        [item.status, JSON.stringify(item.file), item.name && item.name + "@" + item.version].filter(Boolean).join(" "),
        ...(item.published ? ["  Verified both published files at " + item.repository + "@" + item.published.tag +
          (item.published.attestationVerified ? " with release attestation." : ".")] : []),
        ...describe(item)
      ]),
      ...(dependencies ?? []).flatMap(item => [
        [item.status, item.kind, describeDependency(item.dependencyPath),
          item.cycle && "(cycle)"].filter(Boolean).join(" "),
        ...describe(item)
      ]),
      ...(impact ? releaseProjectLines(impact) : [])
    ];
    return { lines, exitCode };
  } catch {
    if (Date.now() >= expires) issue = diagnostic("POLICY_EXPIRED", "The shared release policy has expired.");
    const { reason: error, reasonCode, suggestions } = issue;
    const exitCode = 2;
    const lines = args.includes("--json") ? [JSON.stringify({ error, reasonCode, suggestions, exitCode })]
      : ["ERROR", ...describe(issue)];
    return { lines, exitCode };
  }
}
