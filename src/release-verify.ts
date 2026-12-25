import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import semver from "semver";
import { readReviewFile } from "./diff-git";
import { eligibleRelease, matchesReleaseArchive, releasePolicies, validRepository, type ReleasePolicy } from "./github-release-policy";
import { checkReleaseDependencies } from "./release-dependencies";
import { inspectionArgs, inspectionError } from "./inspection";
import { inspectArchive, readRegularFile, type LocalArchive } from "./local-packages";
import { parsePolicy, policyReadOptions } from "./policy-document";
import { sha256 } from "./release-cache";
import { compareMetadata, decodeMetadata, metadataLimit, metadataSuffix } from "./release-metadata";

export const releaseVerifyUsage = "miopa release verify <directory|file.tgz> --tag <version> --policy-file <path> [--repository <owner/repo>] [--check-dependencies] [--json]";

type Result = {
  file: string; name?: string; version?: string; repository?: string; status: "PASS" | "FAIL"; reason?: string;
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
  rules: Map<string, ReleasePolicy>, manifests: Map<string, LocalArchive["manifest"]>): Promise<Result> {
  const result: Result = { file, status: "FAIL" };
  const fullPath = path.join(input.dir, file);
  let reason = "Invalid or unreadable npm archive.";
  try {
    const bytes = await readRegularFile(fullPath);
    const archive = await inspectArchive(fullPath, bytes, "release");
    const { name, version } = archive.manifest;
    result.name = name;
    result.version = version;
    const rule = rules.get(name);
    if (!rule) return { ...result, reason: "No GitHub Releases mapping for this package." };
    result.repository = rule.repository;
    if (tag !== version) return { ...result, reason: "Package version differs from the release tag." };
    if (!eligibleRelease(rule, version)) return { ...result, reason: "Version outside configured ranges." };
    const matches = input.files.filter(item => matchesReleaseArchive(rule, item));
    if (matches.length !== 1 || matches[0] !== file) {
      return { ...result, reason: "The asset pattern must select only this archive." };
    }
    reason = "Missing, oversized or unreadable .tgz.metadata.json.";
    const sidecar = fullPath + metadataSuffix;
    if (!input.entries.has(file + metadataSuffix) || (await lstat(sidecar)).size > metadataLimit) return { ...result, reason };
    const metadata = await readRegularFile(sidecar);
    reason = "Invalid metadata or mismatch in filename, size, hashes or package manifest.";
    const asset = { name: file, size: bytes.length, digest: sha256(bytes) };
    compareMetadata(decodeMetadata(metadata, rule, version, asset, "published"), archive);
    manifests.set(name, archive.manifest);
    return { ...result, status: "PASS" };
  } catch {
    return { ...result, reason };
  }
}

export async function runReleaseVerify(args: string[], cwd: string) {
  let message = releaseVerifyUsage;
  try {
    const [command, input, ...rest] = args;
    if (command !== "verify" || !input || input.startsWith("-")) throw new Error();
    const flags = inspectionArgs(rest, {
      "check-dependencies": { type: "boolean" }, tag: { type: "string" }, "policy-file": { type: "string" }, repository: { type: "string" }, json: { type: "boolean" }
    });
    const version = flags.tag?.replace(/^v/, "");
    const repository = flags.repository?.toLowerCase();
    if (!flags["policy-file"] || !version || semver.valid(version) !== version || semver.prerelease(version) ||
        (repository !== undefined && !validRepository(repository))) throw new Error();

    message = "Expected a readable, unexpired shared policy containing GitHub Releases mappings.";
    const text = await readReviewFile(path.resolve(cwd, flags["policy-file"]), policyReadOptions);
    if (!text) throw new Error();
    const doc = await parsePolicy(text);
    const rules = releasePolicies(doc.githubReleases);
    if (!rules.size || (doc.expiresAt && Date.parse(doc.expiresAt) <= Date.now())) throw new Error();
    message = "Expected a readable .tgz or a directory containing release files.";
    const assets = await inputs(path.resolve(cwd, input));
    const packages: Result[] = [];
    const manifests = new Map<string, LocalArchive["manifest"]>();
    let target = repository;
    for (const file of assets.files) {
      const result = await inspectFile(assets, file, version, rules, manifests);
      target ??= result.repository;
      if (result.repository && target !== result.repository) {
        result.status = "FAIL";
        result.reason = "All files must belong to the target GitHub repository.";
      }
      packages.push(result);
    }
    for (const file of assets.orphans) packages.push({ file, status: "FAIL", reason: "Metadata without an archive." });
    // A release tag is visible to every eligible mapping for this repository.
    // A single file suffices for an offline pair check, but a partial release
    // cannot predict which sibling versions a fresh workstation will receive.
    if (!assets.single || flags["check-dependencies"]) for (const rule of rules.values()) {
      if (rule.repository === target && eligibleRelease(rule, version) && !packages.some(pkg => pkg.name === rule.name)) {
        packages.push({ file: rule.assetPattern, name: rule.name, version, repository: target,
          status: "FAIL", reason: assets.single ? "Check dependencies using the complete release directory." :
            "No archive for an eligible package in this repository." });
      }
    }
    const failed = packages.some(item => item.status === "FAIL");
    const dependencies = flags["check-dependencies"] && !failed
      ? await checkReleaseDependencies(manifests, rules, doc, flags.tag!) : undefined;
    const exitCode = dependencies?.some(item => item.status === "ERROR") ? 2 :
      failed || dependencies?.some(item => item.status === "FAIL" || item.status === "REVIEW") ? 1 : 0;
    const lines = flags.json ? [JSON.stringify({ packages, dependencies, exitCode })] : [
      ...packages.map(item =>
        [item.status, JSON.stringify(item.file), item.name && item.name + "@" + item.version, item.reason].filter(Boolean).join(" ")),
      ...(dependencies ?? []).map(item => [item.status, item.parent, item.kind, "->", item.name,
        item.range && JSON.stringify(item.range), item.version, item.reason].filter(Boolean).join(" "))
    ];
    return { lines, exitCode };
  } catch {
    return inspectionError(args, message);
  }
}
