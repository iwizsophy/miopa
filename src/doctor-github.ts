import { GitHubAccessError, GitHubReleases, githubAuthentication } from "./github-releases";
import { MissingReleaseArchive, releaseCandidates, selectAsset, startupTags, type ReleasePolicy } from "./github-release-policy";
import { loadRegistryRouting } from "./package-sources";
import { applyPolicy, parsePolicy, type EffectiveOptions, type PolicyDocument } from "./policy-document";
import { fetchPolicy, policySource, PolicyOffline, PolicyResponseError } from "./policy-source";
import { checkPolicyHistory, policyDigest, previewReservations, workstationNames } from "./policy-store";
import { registryRules } from "./registry-rules";
import { releaseFiles } from "./release-metadata";
import type { StartCommandOptions } from "./types";

export type Setup = {
  client: GitHubReleases;
  options: EffectiveOptions;
  routing: Awaited<ReturnType<typeof loadRegistryRouting>>;
  rules: Awaited<ReturnType<typeof registryRules>>;
  document?: PolicyDocument;
  digest?: string;
};
export type GitHubDiagnosis = { authSource: string; lines: string[]; exitCode: number; setup?: Setup };

const access = "Check the repository name and Contents read access. A private repository can appear missing.";
const unavailable = "GitHub unavailable or rate limited. Check connectivity and retry later.";

async function inspectRelease(client: GitHubReleases, rule: ReleasePolicy) {
  const label = rule.name + " (" + rule.repository + ")";
  const lines: string[] = [];
  let exitCode = 0;
  function finding(code: 1 | 2, message: string) {
    exitCode = Math.max(exitCode, code);
    lines.push((code === 1 ? "FAIL " : "ERROR ") + label + " " + message);
  }
  let current = "";
  try {
    const tags = await client.tags(rule.repository);
    const selected = releaseCandidates(rule, rule.onDemand ? tags : startupTags(rule, tags));
    if (!selected.size) finding(1, "No matching stable release. Check versionRange and keepVersions.");

    // A bad or missing asset affects one version. Continue checking the
    // others, but stop probing this repository if access itself fails.
    for (const [version, tag] of selected) {
      current = version + ": ";
      if (!tag) {
        finding(1, current + "Multiple tags identify the same version.");
        continue;
      }
      let assets;
      try {
        assets = await client.assets(rule.repository, tag);
      } catch (cause) {
        if (!(cause instanceof MissingReleaseArchive)) throw cause;
        finding(1, current + "Release disappeared. Check the published tags.");
        continue;
      }
      try {
        if (rule.onDemand) releaseFiles(rule, version, assets);
        else selectAsset(rule, version, assets);
      } catch (cause) {
        finding(1, current + (cause instanceof MissingReleaseArchive ? "No matching .tgz. Check assetPattern."
          : "Ambiguous or invalid assets. Check the .tgz, size, SHA-256 and any on-demand metadata."));
      }
    }
    if (!exitCode) lines.push("PASS " + label + " Release listings checked: " + selected.size);
  } catch (cause) {
    if (cause instanceof GitHubAccessError) {
      if (cause.kind === "denied") finding(1, current + access);
      else if (cause.kind === "offline") finding(2, current + unavailable);
      else finding(2, current + "Could not confirm repository access or read a complete listing.");
    } else finding(2, current + "Could not verify the release listing. Check the release and its assets.");
  }
  return { lines, exitCode };
}

export async function prepareGitHubDiagnosis(base: StartCommandOptions, localOnly = false): Promise<GitHubDiagnosis> {
  const auth = localOnly ? { source: "not required", token: undefined } : await githubAuthentication();
  let document: PolicyDocument | undefined;
  let digest: string | undefined;
  const lines = ["GitHub authentication source: " + auth.source];
  const stop = (message: string, code = 2) => ({
    authSource: auth.source, lines: [...lines, (code === 1 ? "FAIL " : "ERROR ") + message], exitCode: code
  });
  if (auth.token && /[^\x21-\x7e]/.test(auth.token)) return stop("Invalid GitHub credential. Check the selected source.");

  let options: EffectiveOptions = base;
  let failure = "Check local name reservations and package sources.";
  try {
    options = await workstationNames(base);
    if (base.sharedPolicy) {
      failure = "Invalid shared policy. Check sharedPolicy and the remote document.";
      const source = policySource(base.sharedPolicy);
      const text = await fetchPolicy(source, auth);
      const doc = await parsePolicy(text);
      if (doc.expiresAt && Date.parse(doc.expiresAt) <= Date.now()) return stop("Shared policy has expired.");
      failure = "Check policy revision history. Changed content needs a higher revision.";
      await checkPolicyHistory(base, doc.revision, text);
      lines.push("PASS Shared policy " + source.repository + " revision " + doc.revision +
        (doc.expiresAt ? ", expires " + doc.expiresAt : ", no explicit expiry"));
      failure = "Shared policy conflicts with local package sources, release rules or security settings.";
      document = await previewReservations(base, doc);
      digest = policyDigest(text);
      options = applyPolicy(options, document);
    }
    failure = "Check package sources and conflicting local archives or imports.";
    const routing = await loadRegistryRouting(options);
    failure = "Check the local allowlist and conflicting shared archive pins. Enforce mode requires a readable allowlist.";
    const rules = await registryRules(options);
    return { authSource: auth.source, lines, exitCode: 0, setup: { options, routing, rules, document, digest, client: new GitHubReleases(auth.token) } };
  } catch (cause) {
    if (cause instanceof PolicyOffline || (cause instanceof PolicyResponseError && cause.rateLimited)) {
      return stop("Shared policy: " + unavailable);
    }
    if (cause instanceof PolicyResponseError && [401, 403, 404, 410].includes(cause.status)) {
      return stop("Shared policy: check the file path and ref. " + access, 1);
    }
    return stop(failure);
  }
}

// Delay the release checks until the routing pass has identified alias targets.
// All packages share one client for paginated lists and rate limits.
export async function diagnoseReleases(setup: Setup, selection?: ReadonlySet<string>) {
  const lines: string[] = [];
  let exitCode = 0;
  const packages = [];
  for (const rule of setup.routing.releases.values()) {
    if (selection && !selection.has(rule.name)) continue;
    const result = await inspectRelease(setup.client, rule);
    lines.push(...result.lines);
    exitCode = Math.max(exitCode, result.exitCode);
    packages.push({ name: rule.name, ...result });
  }
  const count = packages.length;
  lines.push(count ? "GitHub package checks: " + count + " (listings only, archive contents not verified)" :
    "INFO No GitHub Releases mapping for this selection.");
  return { lines, exitCode, packages };
}
