# Shared policy and pinned archives

[Shared policies](./docs/shared-policy.md) · [Japanese](./docs/shared-policy.ja.md) · [OSV index](./OSV.md) · [Miopa](./README.md)

Use these sections to find the setup, review and recovery procedures in the task guides. Earlier releases and changelog entries link here.

## [Design decisions](./docs/shared-policy.md#share-registry-policy-through-github)

Miopa runs on a developer workstation or a CI runner. Its operator chooses a trusted configuration file and a GitHub repository. A single versioned JSON file can contain package source assignments, GitHub Releases mappings, public npm security rules and a registry allowlist. Fetching one file avoids applying a mix of revisions. No shared server, writable Git checkout, remote commands or credentials in the document are required.

1. Treat the shared policy as a floor. Local settings can restrict additional versions. Apply the shared allowlist even in record and through modes. Require both lists when a local allowlist is enforced. Reject conflicting route assignments, including a local package override of a shared scope.
2. Bind a registry archive to an approved SHA-512, SHA-384 or SHA-256 SRI digest on an exact pin. Broader rules must never hide a conflicting hash. Check metadata for contradictions and verify the compressed archive before sending bytes. The lockfile supplies candidates for review, never an automatic replacement for a previously approved digest.
3. Fetch on startup and periodically. Validate the entire document before switching policies. Each request uses a consistent snapshot. If GitHub is unreachable, allow only a recently verified snapshot within its expiry. Reject lost access, invalid documents, decreasing revisions and changed content at the same revision. Keep the revision history across restarts. An invalid or expired policy must never silently disable enforcement.
4. Keep registry credentials, GitHub credentials, filesystem paths, local archive imports and service settings under local control. Continue using the existing GitHub Releases verification and local archive checks. Keep public npm security rules scoped to public npm. Test online, offline and failure behavior, including direct archive requests, read-only diagnostics and upgrades.

The trust boundary is the configured Miopa instance. Anyone who can change its startup configuration, replace local state or bypass it can also bypass this policy. Protect the policy repository and the configuration on CI runners. Review the policy and the project lockfile separately.

### [Shared release sources and change review](./docs/shared-policy.md#share-github-releases-mappings)

A policy owner can map package names directly to GitHub Releases. A mapping reserves the exact name, even when the requested version is unavailable. A machine cannot override it with an import, a loose archive, a registry or a second release rule. Keep credentials, cache directories and the number of recent versions on each machine. For permanent name protection, reserve the package or scope as `local` in `packageSources` even after deleting a release mapping.

Validate a proposed file before merging it. Compare revisions against the base commit and optionally check how the two documents affect a project's locked dependencies. Review uses local files only and never installs a policy, updates a cache, runs package scripts or contacts a registry.

### [Diagnostic and review boundaries](./docs/verification.md#simulate-a-shared-policy-before-rollout)

- `miopa doctor --check-github` checks live access, published releases and asset listings without downloading package bodies. No lockfile or previous sync is required. It reads existing revision history to detect rollbacks. It never changes the accepted revision, offline deadlines or release caches. A missing or invalid asset does not stop checks for other selected versions. If a later check cannot finish, the command retains earlier findings and returns 2. A secondary rate limit reported in a GitHub error message also returns 2. The message alone cannot authorize offline use of a cached policy.
- `miopa check --policy-file <path>` evaluates a candidate in place of the cached shared document. It uses the same workstation settings, routing, local archives and registry checks as a normal check. The simulation stays offline by default. After reviewing the proposed sources, add `--check-github` to inspect release listings, `--check-npm` to look up public npm release dates, or both. Use `--fresh-github` to include live listings and check an empty GitHub archive cache. Use `policy diff` to check the revision against Git.
- `miopa policy diff --base <ref> --projects <path>` compares both policy revisions against each named lockfile independently. A project that cannot be read is an error even if other projects have no findings. Project labels appear in the report. Lockfile paths and registry credentials do not.

Use `miopa run --server-dir ../gate -- npm ci` or `miopa run --server-dir ../gate -- pnpm install --frozen-lockfile` to check an existing lockfile against the active policy immediately before installing. Configure the project's default registry and package routes to use the numeric loopback address first. The temporary listener runs normal startup synchronization. A failed or incomplete check prevents the install even with a populated client cache. The check does not verify bytes in the npm cache or pnpm store. See [the install guide](./docs/getting-started.md#check-and-install-with-a-temporary-registry) for credentials, logs and exit codes.

### [Temporary suspension of internal versions](./docs/shared-policy.md#suspend-one-internal-version)

1. Operators need to stop one exact version without removing the GitHub release or releasing the package name. Only a shared GitHub mapping or a shared `local` assignment may carry a suspension. Apply the rule before choosing the latest version, honoring retention, or serving a manual archive. Keep digest history. Require a new policy revision to resume delivery.
2. Operators need to locate affected locks and review possible replacements before rollout. Keep policy comparisons offline. Report locked versions as blocked even if a compatible replacement might exist. Never edit projects or install a substitute.
3. A downloaded policy can differ from the one a running process enforces. Report the running revision separately from a cached document and never claim that a cache refresh proves activation. Keep status local to the workstation and exclude credentials.

### [Retiring internal names](./docs/internal-packages.md#keep-retired-names-private)

## [Workstation onboarding](./docs/getting-started.md#set-up-an-existing-project)

- `miopa init` previews a loopback configuration in enforce mode, an empty local allowlist and a registry entry at the client workspace root. An explicit `--write` is for new setups only. Never merge existing files or copy credentials into the output. For npm, require a local project root that contains the selected project. Validate the real path before using npm's prefix to select files.
- `miopa doctor --plan` uses local inputs. It reports the effective registry setting and simulates proposed edits with the same routing checks. It leaves direct references, lockfiles and settings outside the proposed edits visible for manual review.
- `miopa doctor --setup` is an explicit online check. Check the current shared document in memory, including revision history and name reservations, then reuse it for routing and locked versions. Keep missing lockfiles and an unconfirmed running instance distinct from successful checks. Probe the running instance after inspecting release listings and locked versions so a policy change during those requests is visible. Diagnostics never activate a policy, fill the release cache or start a registry.

## [Set up a shared policy](./docs/shared-policy.md#example-with-a-shared-allowlist)

## [Sign and verify a shared policy](./docs/shared-policy.md#sign-and-verify-a-shared-policy)

### [Roll out verification](./docs/shared-policy.md#roll-out-verification)

## [Assign a GitHub release source](./docs/shared-policy.md#share-github-releases-mappings)

### [Generate a mapping](./docs/shared-policy.md#generate-a-github-releases-mapping)

## [Preview and recover from a suspension](./docs/shared-policy.md#preview-and-recover-from-a-suspension)

## [Inspect a running instance](./docs/shared-policy.md#confirm-the-running-policy)

## [Review a policy change](./docs/shared-policy.md#review-policy-changes-before-merging)

### [Compare projects](./docs/shared-policy.md#review-several-projects-together)

## [Check results](./docs/troubleshooting.md#check-results)

## [Review and publish pins](./docs/allowlist.md#review-and-publish-pins)

## [What the server enforces](./docs/shared-policy.md#what-the-server-enforces)

## [Updates and recovery](./docs/shared-policy.md#updates-and-recovery)
