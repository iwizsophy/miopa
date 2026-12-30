// Codes are part of the check JSON contract. Choose them at the decision
// site, never by parsing messages or printing untrusted exceptions.
const suggestions = {
  INVALID_OPTIONS: ["Check the option combinations in the usage line. Supply each option once."],
  PROJECT_LIST_INVALID: ["Check project names and relative lockfile paths in the projects list."],
  LOCKFILE_INVALID: ["Check that the lockfile exists, is readable and uses a supported npm or pnpm format."],
  CLIENT_UNAVAILABLE: ["Check the project directory, client configuration and installed npm or pnpm version."],
  CONFIG_INVALID: ["Check the Miopa configuration, gate URL, shared policy and package source assignments."],
  POLICY_FILE_INVALID: ["Check the candidate file and run miopa policy validate --file <path>."],
  POLICY_EXPIRED: ["Obtain a current candidate from the policy owner before retrying."],
  POLICY_KEY_MISSING: ["Obtain a trusted Ed25519 public key independently and configure sharedPolicy.trustedKeys."],
  POLICY_SIGNATURE_MISSING: ["Publish the policy and its adjacent .sig in one commit, then verify Contents read access."],
  POLICY_SIGNATURE_INVALID: ["Check the approved keys, repository, remote path and exact policy bytes with the publisher."],
  POLICY_UNAVAILABLE: ["Check GitHub connectivity, rate limits and policy access before retrying."],
  POLICY_CONFLICT: ["Review the candidate against local sources, reservations, imports and integrity pins."],
  LOCAL_ARCHIVES_INVALID: ["Check the configured local archives and imports for read errors or conflicting versions."],
  REGISTRY_POLICY_INVALID: ["Check the allowlist and security policy for invalid or conflicting rules."],
  SOURCE_UNCONFIRMED: ["Check the package source and local files, then run miopa doctor for this project."],
  DIRECT_DEPENDENCY: ["Review the direct dependency and use an approved registry package where possible."],
  ALIAS_CONFLICT: ["Check that the alias and the actual package use the same approved source."],
  CLIENT_ROUTE_UNKNOWN: ["Review the pnpm dependency specifier and client registry settings."],
  CLIENT_REGISTRY_BYPASS: ["Check default and scoped registry settings with miopa doctor and route the package through Miopa."],
  LOCKED_ROUTE_BYPASS: ["Review the locked registry or archive URL and regenerate the lockfile through Miopa after correcting the route."],
  HOST_REPLACEMENT_UNKNOWN: ["Review npm replace-registry-host and confirm the effective registry with miopa doctor."],
  ARCHIVE_PATH_CONFLICT: ["Compare the locked archive path with the expected package, version and Miopa source."],
  LOCAL_ARCHIVE_MISSING: ["Provide the approved version on this machine using --local-dir or miopa import."],
  INTEGRITY_MISMATCH: ["Stop installation and compare the trusted archive, lockfile integrity and approved hashes with the publisher."],
  GITHUB_CACHE_INVALID: ["Check access to the Miopa release cache and its integrity history before retrying."],
  GITHUB_CACHE_MISS: ["Run miopa check --check-github to check remote availability.",
    "For offline use, review miopa cache prepare --projects <file> --plan online, then apply the reviewed plan ID."],
  GITHUB_RECHECK: ["Check GitHub credentials and start Miopa online to revalidate the cached release.",
    "For offline use, review miopa cache prepare --projects <file> --plan online, then apply the reviewed plan ID."],
  VERSION_SUSPENDED: ["Review the shared suspension. Update the dependency and lockfile to an approved version or wait for a reviewed resumption."],
  GITHUB_ATTESTATION_MISSING: ["Ask the publisher for an immutable GitHub release containing the .tgz and its .tgz.metadata.json."],
  GITHUB_ATTESTATION_INVALID: ["Stop installation. Verify the repository, tag, commit, asset names and digests with the publisher."],
  GITHUB_ATTESTATION_UNAVAILABLE: ["Check connectivity and authentication. Run gh release verify <tag> --repo <owner/repo> --format json with a current GitHub CLI."],
  GITHUB_ATTESTATION_LOCAL: ["Move the manual package out of localDir or the import store before requiring GitHub release attestations."],
  GITHUB_POLICY_BLOCK: ["Compare the locked version with the approved versionRange and keepVersions. Choose a permitted stable version."],
  GITHUB_NOT_RETAINED: ["Run miopa check --fresh-github to confirm the archive listing and review startup selection."],
  GITHUB_NOT_SELECTED: [
    "Review onDemand to fetch permitted versions when requested.",
    "For startup downloads, request approval to add this exact version to keepVersions. Increasing keepLatest alone will not fetch it."
  ],
  GITHUB_RELEASE_MISSING: ["Check the published stable release and tag with the owner or select an available approved version."],
  GITHUB_ARCHIVE_MISSING: ["Check assetPattern and the published .tgz with the owner or select an available approved version."],
  GITHUB_RELEASE_AMBIGUOUS: ["Ask the publisher to confirm a single stable release tag for this version."],
  GITHUB_ASSETS_INVALID: ["Check for duplicate or invalid release assets, sizes and SHA-256 digests with the publisher."],
  GITHUB_INTEGRITY_MISMATCH: ["Stop installation. Compare the archive, metadata, lockfile and recorded hashes with the publisher."],
  GITHUB_ACCESS_DENIED: ["Confirm the repository and GitHub identity, including Contents read access for private releases."],
  GITHUB_RATE_LIMIT: ["Wait for the GitHub API rate limit to reset before retrying."],
  GITHUB_UNAVAILABLE: ["Check network connectivity and GitHub service availability, then retry."],
  GITHUB_UNCONFIRMED: ["Check GitHub credentials, connectivity, release listings and cache access, then retry."],
  REGISTRY_REQUIRED: ["Arrange access to the upstream registry or provide the approved version through a local source. Miopa does not cache registry archives."],
  REGISTRY_MISSING: ["Check the configured registry for the locked version and archive, or select an available approved version."],
  REGISTRY_ACCESS_DENIED: ["Check the configured registry and its read credentials."],
  REGISTRY_UNAVAILABLE: ["Check connectivity and the registry response for this package, then retry."],
  ARCHIVE_IDENTITY_MISMATCH: ["Ask the publisher to verify the archive format, package name and version."],
  ARCHIVE_INTEGRITY_MISSING: ["Obtain trusted integrity evidence for this archive before installing."],
  ALLOWLIST_MISS: ["Check the allowlist with miopa explain and request a review of this exact version."],
  PIN_MISMATCH: ["Stop installation and investigate the conflict with the approved integrity pin."],
  PIN_UNCONFIRMED: ["Compare the archive with the approved pin using --verify-archives under the active policy."],
  DENYLIST_MATCH: ["Review security.denylist with the policy owner and select an approved replacement."],
  OSV_UNAVAILABLE: ["Refresh the local OSV database with miopa update-osv and retry."],
  OSV_MALWARE: ["Stop installation, review the OSV advisory and check affected projects with miopa scan."],
  RELEASE_AGE_OFFLINE: ["Retry online after confirming the package is intended for public npm."],
  RELEASE_AGE_UNCONFIRMED: ["Review candidate sources before opting in to a public npm lookup with --check-npm."],
  RELEASE_TIME_UNKNOWN: ["Check the publication timestamp in the registry metadata with the publisher."],
  RELEASE_TOO_NEW: ["Wait for the release waiting period to end or select an approved older version."]
};

export type CheckReasonCode = keyof typeof suggestions;
type Advice = { reasonCode: CheckReasonCode; suggestions: string[] };
type Success = "PASS" | "REMOTE" | "SKIP";

export type CheckOutcome<S extends string> = { reason: string } & (
  | { status: Extract<S, Success>; reasonCode?: never; suggestions?: never }
  | ({ status: Exclude<S, Success> } & Advice)
);

export function advice(reasonCode: CheckReasonCode): Advice {
  return { reasonCode, suggestions: suggestions[reasonCode] };
}

export function checkError(reasonCode: CheckReasonCode, error: string) {
  return { error, ...advice(reasonCode), exitCode: 2 as const };
}
