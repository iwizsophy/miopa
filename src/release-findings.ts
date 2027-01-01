import { advice, type CheckReasonCode } from "./check-advice";
import { GitHubAccessError, GitHubIntegrityError, GitHubRateLimitError } from "./github-releases";
import { AttestationError } from "./release-attestation";
import { MissingReleaseArchive } from "./github-release-policy";

const releaseAdvice = {
  RELEASE_TAG_CONFLICT: "Use a new version and tag. Do not replace the files of a published version.",
  ALIAS_CONFLICT: "Reference the assigned package directly or choose an unassigned alias for the intended target.",
  GITHUB_POLICY_BLOCK: "Compare the version with versionRange and keepVersions. Choose an approved stable version.",
  RELEASE_INPUT_INVALID: "Supply a readable release directory or a single .tgz with its metadata.",
  RELEASE_ARCHIVE_INVALID: "Check the archive and package/package.json, then pack the package again.",
  RELEASE_MAPPING_MISSING: "Confirm the exact package name and its approved githubReleases mapping.",
  RELEASE_TAG_MISMATCH: "Match the stable tag to the packaged version before publishing.",
  RELEASE_REPOSITORY_MISMATCH: "Check the target repository and keep one repository per release directory.",
  RELEASE_PATTERN_MISMATCH: "Use an assetPattern that matches exactly one .tgz for this package.",
  RELEASE_INCOMPLETE: "Provide the complete directory with all eligible packages and their metadata for this tag.",
  RELEASE_PUBLISHED_SKIPPED: "Resolve local release failures and rerun verification with --published.",
  RELEASE_METADATA_MISSING: "Run miopa generate-metadata on the final archive and include the resulting .tgz.metadata.json.",
  RELEASE_METADATA_INVALID: "Compare the metadata with the trusted archive and regenerate the pair from the intended build.",
  GITHUB_METADATA_MISSING: "Ask the dependency publisher to supply matching .tgz.metadata.json, or review the dependency separately.",
  GITHUB_METADATA_INVALID: "Check the published metadata against the expected package, version and archive with the publisher.",
  DEPENDENCY_NAME_INVALID: "Use a valid npm package name in the dependency declaration.",
  DEPENDENCY_ALIAS_INVALID: "Use a valid npm alias pointing to the approved package.",
  DEPENDENCY_SPEC_INVALID: "Use a SemVer range or an npm alias with a SemVer range for an internal dependency.",
  DEPENDENCY_SOURCE_REVIEW: "Verify this dependency at its assigned local or registry source.",
  DEPENDENCY_FAILED: "Follow the dependency path below to resolve the underlying finding.",
  DEPENDENCY_CANDIDATES_DIFFER: "Review the candidate versions and verify the actual locked choice with miopa check.",
  DEPENDENCY_LIMIT: "Check the depth, number of paths and metadata size. Narrow the dependency ranges where appropriate."
};

export type ReleaseCode = CheckReasonCode | keyof typeof releaseAdvice;
export type Diagnostic = { reason: string; reasonCode: ReleaseCode; suggestions: string[] };
export type ReleaseProblem = Diagnostic & { status: "REVIEW" | "FAIL" | "ERROR" };

export function diagnostic(reasonCode: ReleaseCode, reason: string): Diagnostic {
  if (reasonCode === "GITHUB_NOT_SELECTED") return { reason, reasonCode, suggestions: [
    "Review onDemand to fetch permitted versions when requested.",
    "For startup downloads, request a matching version in keepVersions. Increasing keepLatest alone will not fetch it."
  ] };
  if (reasonCode in releaseAdvice) {
    return { reason, reasonCode, suggestions: [releaseAdvice[reasonCode as keyof typeof releaseAdvice]] };
  }
  return { reason, ...advice(reasonCode as CheckReasonCode) };
}

export function problem(status: ReleaseProblem["status"], code: ReleaseCode, reason: string): ReleaseProblem {
  return { status, ...diagnostic(code, reason) };
}

export function describe(item: Partial<Diagnostic>) {
  if (!item.reasonCode) return [];
  return ["  " + item.reasonCode + "  " + item.reason, ...(item.suggestions ?? []).map(s => "  - " + s)];
}

// Only controlled messages leave the process. Errors can contain auth headers,
// redirected asset URLs or arbitrary response bodies.
export function githubProblem(error: unknown): ReleaseProblem {
  if (error instanceof AttestationError) return problem(error.incomplete ? "ERROR" : "FAIL", error.code, error.message);
  if (error instanceof MissingReleaseArchive) return problem("FAIL", "GITHUB_ARCHIVE_MISSING", "GitHub release archive missing.");
  if (error instanceof GitHubIntegrityError) {
    return problem("FAIL", "GITHUB_INTEGRITY_MISMATCH", "GitHub asset differs from its advertised size or digest.");
  }
  if (error instanceof GitHubRateLimitError) return problem("ERROR", "GITHUB_RATE_LIMIT", "GitHub API rate limit reached.");
  if (error instanceof GitHubAccessError && error.kind === "denied") {
    return problem("ERROR", "GITHUB_ACCESS_DENIED", "GitHub repository access denied.");
  }
  if (error instanceof GitHubAccessError && error.kind === "offline") {
    return problem("ERROR", "GITHUB_UNAVAILABLE", "GitHub is temporarily unreachable.");
  }
  return problem("ERROR", "GITHUB_UNCONFIRMED", "Could not inspect GitHub releases.");
}
