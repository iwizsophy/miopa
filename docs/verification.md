# Pre-install checks

[Miopa](../README.md) · [Japanese](./verification.ja.md) · [CLI reference](./cli.md)

Use `check` to inspect the locked versions in one or more projects. Use `diff` to compare a project with a Git revision. To run the check immediately before installation, use [`miopa run`](./getting-started.md#check-and-install-with-a-temporary-registry).

- [Check locked versions before installing](#check-locked-versions-before-installing)
- [Preview verification requirements](#preview-verification-requirements)
- [Can a new machine fetch a locked GitHub release?](#can-a-new-machine-fetch-a-locked-github-release)
- [Check several projects together](#check-several-projects-together)
- [Simulate a shared policy before rollout](#simulate-a-shared-policy-before-rollout)
- [Review dependency changes against Git](#review-dependency-changes-against-git)

## Check locked versions before installing

Run `miopa check` in the consuming project before `npm ci` or `pnpm install --frozen-lockfile`. Miopa reads the installed client's settings and checks the route and download policy for each locked version, including transitive dependencies. You can run it with the server stopped. For pnpm, [check the lockfile format](./getting-started.md#check-the-pnpm-lockfile-format) first.

If you use a shared policy, a regular check needs the valid copy saved on this machine. `--check-github` checks release availability and leaves that policy unchanged. To check against a new revision, run `miopa update-policy` in the server directory (`../gate` here) first. Do this on a new machine too. [The setup check](./getting-started.md#check-a-new-workstation-or-ci-runner) reads the policy without saving it.

If the npm cache or pnpm store still contains a suspended version, the client may reinstall it without contacting Miopa. To check for suspensions before installation, use `miopa run --server-dir ../gate -- npm ci` or `miopa run --server-dir ../gate -- pnpm install --frozen-lockfile`.

`miopa run` checks the shared policy at startup. If the result differs from `check`, compare the reported revisions. When the active policy suspends a locked version, `run` reports `VERSION_SUSPENDED` and exits with code 1 before starting npm or pnpm. Files already installed stay on disk.

If the temporary server cannot start, for example because its port is busy, `run` exits with code 2. Check the diagnostic before retrying.

```sh
miopa check --server-dir ../gate
miopa check --lockfile ./pnpm-lock.yaml --server-dir ../gate --check-github --json
miopa check --offline --server-dir ../gate
miopa check --server-dir ../gate --verify-archives --json
```

Use the same `--project`, `--server-dir`, `--config`, `--manager`, `--gate-url` and `--registry` options as for `doctor`. With an explicit `--lockfile`, the project defaults to its directory. The default `enforce` mode requires a valid allowlist.

- By default, Miopa checks registry policy. It uses local OSV data and fetches public npm metadata only when it needs a publication date. Use `--offline` to prevent registry requests. If Miopa needs a publication date in that mode, it reports `ERROR`.
- Miopa checks manual archives locally. If the hash differs from the one recorded for the same GitHub release, Miopa reports `BLOCK` even after the cached archive has been evicted.
- By default, Miopa checks the GitHub Releases cache without contacting GitHub. If the cache needs online verification, retry with `--check-github` to check release and asset listings. When attestations are mandatory, offline checks require recorded proof and matching metadata. Online checks verify the statement and published metadata again. This option cannot be combined with `--offline` and does not update the cache or extend the offline deadline.

Add `--verify-archives` for an online check of the actual files. Miopa downloads eligible registry archives and GitHub release assets, even for a cached release. It checks the package name and version, lockfile integrity, registry pins and distribution hashes where available. It verifies GitHub's size and SHA-256 and compares any published metadata with the archive. Registry version checks include build identifiers such as `+cpu.1`. For a registry archive, Miopa requires at least one of a lockfile integrity value, an approved pin or a registry integrity value. Registry downloads and redirects must stay within the configured origin and base path.

For a pnpm document with `settings.integrityTarget: tar`, Miopa verifies the lockfile hash against the uncompressed tar. This also applies to entries with `resolution.revision`, including revision zero. Miopa still verifies any [allowlist pin](./allowlist.md) against the compressed `.tgz`.

When the two documents hash different forms of the same package version, Miopa reports two results. Without `--verify-archives`, a tar hash alone cannot confirm a registry pin and the check reports `PIN_UNCONFIRMED`.

This option costs bandwidth. Miopa does not install packages, run package scripts, populate the release cache or extend offline access. It cannot be combined with `--offline` or `--policy-file`. By default, Miopa skips downloads and registry version lookups. The checks cannot guarantee a successful install.

Use `--json` for per-package results in `packages`, counts in `summary` and the `exitCode`. With a shared policy, `policyRevision` identifies the revision used. Warnings and failures include a stable `reasonCode` and a `suggestions` array. Use the code for CI decisions. If a check cannot start, look for `error`, `reasonCode`, `suggestions` and `exitCode`.

| Exit | Result |
| --- | --- |
| 0 | `PASS`, `WARN`, `SKIP` (workspace links or bundled dependencies) or `REMOTE` (GitHub lists an archive whose contents are unverified locally) |
| 1 | `BLOCK` (policy, route or integrity failure), `BYPASS` (a route outside Miopa or an unresolved pnpm registry name) or `MISSING` (a required archive is unavailable) |
| 2 | `ERROR` (incomplete check) or invalid input. This takes precedence over exit 1. |

If npm's `replace-registry-host` is a full URL matching the locked archive's host and path prefix, Miopa reports `ERROR`. Check that setting for your installed npm version because rewrite behavior varies by version.

## Check what Miopa can serve locally

`--offline` prevents registry lookups. A version allowed by registry policy can still pass when its archive is only available upstream. Add `--require-local` to check whether Miopa can supply every locked archive assuming an empty npm cache or pnpm store. Use both flags together.

```sh
miopa check --offline --require-local --server-dir ../gate
miopa check --offline --require-local --projects ./miopa.projects.json --server-dir ../gate --json
```

The JSON report sets `requireLocal` to `true`. Check `packages[].delivery` in each project.

| Delivery | Meaning |
| --- | --- |
| `LOCAL` | Miopa verified a local archive or a retained GitHub archive with valid offline access. |
| `NEEDS_REGISTRY` | An allowed registry version still needs its upstream, even with an integrity pin. The result is `MISSING` with `REGISTRY_REQUIRED`. |
| `MISSING` | The required manual or GitHub archive is missing. [Prepare GitHub releases](./cache.md#prepare-for-offline-use) while online. |
| `BLOCKED`, `BYPASS`, `UNKNOWN` | The check blocked the package, found a route outside Miopa or could not complete. Review its original reason. |
| `SKIP` | A workspace link or bundled dependency needs no separate archive. |

For `NEEDS_REGISTRY`, `source` distinguishes `registry` and `assigned`. The original `PASS` or `WARN` is in `currentStatus`, with `currentReason` and any `currentReasonCode`. Warnings and suggestions remain visible. In a batch, see `issues[].projects` for the affected projects.

Miopa checks deadlines for the whole list at reporting time. If a GitHub grant has expired, the affected version is `UNKNOWN` with `GITHUB_RECHECK`. An expired shared policy prevents a result for the affected project. An incomplete check takes precedence (exit 2). This check does not inspect client caches, execute install scripts or predict a complete offline build.

## Preview verification requirements

After registering [trusted policy keys](./shared-policy.md#sign-and-verify-a-shared-policy), compare the current settings with mandatory signatures for any shared policy and mandatory attestations for every configured GitHub package.

```sh
miopa doctor --server-dir ../gate --check-github --preview-verification --json
miopa check --projects ./miopa.projects.json --server-dir ../gate --preview-verification --json
```

`doctor` checks live sources, including eligible releases outside the locks. Its JSON separates `current` and `required`. See `routes` for routing problems, the affected settings and suggested fixes. `check` evaluates the actual project locks with the registry and numeric loopback address that `miopa run` requires. It tries GitHub online and can use a still-valid saved policy during an outage. Neither command applies a revision, changes settings, renews cache deadlines or starts an installation.

In `check` JSON compare `currentStatus` with `status` on each package. The latter drives the project result. See `reasonCode`, `suggestions` and `verification.currentExitCode`. `verification.signature` distinguishes `VERIFIED`, `OFFLINE`, `REJECTED`, `UNCONFIRMED` and `NOT_CONFIGURED` (no shared policy). Even for empty locks, `verification.currentFailure` explains what prevents startup today. `verification.failure` gives the reason and suggested actions under enforcement. For example, a package can change from `REMOTE` to `BLOCK` with `GITHUB_ATTESTATION_MISSING`. Publish both assets on an immutable release before switching it on. `ERROR` means the check could not finish. Resolve access or CLI problems and retry.

`REMOTE` still leaves the archive contents unchecked. Add `--verify-archives` to `check` for a download test. The preview implies `--check-github`. Do not combine it on `check` with `--offline`, `--fresh-github`, `--policy-file`, `--check-npm`, `--registry` or `--gate-url`. Recheck after changing the policy, release or client settings. `miopa run` performs its own checks even when the client cache is full.

## Can a new machine fetch a locked GitHub release?

```sh
miopa check --server-dir ../gate --fresh-github
miopa check --server-dir ../gate --fresh-github --verify-archives --json
```

`--fresh-github` reads live GitHub release and asset listings. It compares the current machine with a first start that has no downloaded GitHub archives. You can leave the cache in place. The command keeps name reservations, permissions, policy checks and recorded hashes in effect. It needs network access, so omit `--offline`. You can omit `--check-github` too.

Suppose a lockfile needs `@team/core@1.0.0`, the latest stable release in range is `1.1.0` and the machine still holds both. With startup-only downloads, `keepLatest: 3` can retain the old version. A new machine only downloads the latest matching version and releases selected by `keepVersions`.

| Current machine | Empty cache | What to check |
| --- | --- | --- |
| `PASS` | `MISSING` with `GITHUB_NOT_SELECTED` | Review `onDemand: true` for permitted versions on request, or approve the exact version in `keepVersions` for startup. Increasing `keepLatest` alone will not fetch it. |
| `PASS` | `REMOTE` | The release is eligible and listed. Add `--verify-archives` to check the actual file. |
| `MISSING` | `MISSING` with `GITHUB_ARCHIVE_MISSING` | Check the uploaded archive and `assetPattern` with the publisher. |
| `BLOCK` | `BLOCK` with `GITHUB_POLICY_BLOCK` | Check whether the locked version falls within `versionRange` or `keepVersions`. Miopa can reject it without contacting GitHub. |

In JSON, `freshGithub: true` marks this comparison. GitHub rows show `currentStatus` for this machine and `status` for the empty cache. Counts and the exit code use `status`. When startup requires several releases, Miopa checks the other required listings as well. A missing file can prevent the whole update. The current machine may still serve a verified copy while a machine with an empty cache cannot.

Even with `--verify-archives`, Miopa only downloads eligible files required by the lockfile. An unverified file elsewhere in the batch could still prevent startup synchronization.

Local files from `--local-dir` and `miopa import` remain machine-specific (`source: "local"`). Provide them separately on the target machine. Miopa does not clear npm or pnpm caches or rewrite settings and lockfiles.

## Check several projects together

Use a trusted [project list](./shared-policy.md#review-several-projects-together) in the same format as `policy diff` and `release impact`. Check out the projects and install their package managers first.

```sh
miopa check --projects ./miopa.projects.json --server-dir ../gate --fresh-github --json
miopa check --projects ./miopa.projects.json --server-dir ../gate --fresh-github --verify-archives --stats --json
```

Each lockfile path is relative to the list. Miopa reads npm or pnpm settings from each lockfile's directory. By default each project uses its own Miopa configuration. Use `--server-dir` for a common gate. Do not combine `--projects` with `--project`, `--lockfile` or `--manager`.

Miopa validates the project list and the HTTP(S) URLs supplied with `--gate-url` and `--registry` before starting any client. The report keeps list order and continues after a project fails. In JSON, `projects` contains each project's `OK`, `FAIL` or `ERROR` result. `summary` counts projects and `summary.packages` counts package rows across projects. `issues` groups matching warnings and failures by package, version, source and cause, with the affected project names and suggested actions. A lockfile or client error appears on its project. Exit code 2 takes precedence across the whole list. See [diagnostic codes](./troubleshooting.md#check-results) for troubleshooting.

### Measure a check

Use `--stats` for one project or a list. Miopa appends counters to the text report or adds `stats` to JSON. Without the flag it omits the statistics. The flag does not enable downloads.

- `github.requests` counts HTTP attempts by the release client, including redirects and probes. `releasePages`, `assetPages`, `archives` and `metadata` count attempts by operation. `archiveBytes` and `metadataBytes` count payload bytes read, including partial transfers. These totals exclude listing bytes, GitHub CLI traffic and other registries.
- `reusedVerifications` counts successful archive checks used again during this run. `reusedLockfiles` counts repeated uses of the last successful parse when the file text and extension match. Miopa still opens and checks each path separately. For pnpm, Miopa checks each YAML mapping before converting the documents to objects. Keys must resolve to scalars. Miopa rejects keys that would overwrite the same property, such as `1` and `"1"` in the same mapping.
- `timingsMs` reports elapsed milliseconds for `setup`, `lockfiles`, `clients`, `policy`, `verification` and `total`. Overlapping work counts once. Process startup and printing the report are outside the measurement.

With `--projects <file> --verify-archives`, Miopa can reuse a successful check of an archive downloaded during this run when the project has no retained copy. Credentials, source, version, release, archive and metadata identities, and lockfile constraints must match. Each project retains its own checks for routing, policy, suspensions, required attestations and existing local data. Failures are not reused. If a release attestation is temporarily unavailable, the next project can retry it, subject to GitHub's rate limits. For example, five projects can share one download, but a conflicting hash still blocks the affected project.

`check` does not populate the cache or extend offline access. To save the required archives, [prepare for offline use](./cache.md#prepare-for-offline-use).

## Simulate a shared policy before rollout

```sh
miopa check --policy-file ../policies/miopa.policy.json --server-dir ../gate --json
```

The candidate replaces the cached shared policy for this check only. It works without a configured policy source or an initial sync. Miopa still applies the workstation's routing, local archives, security settings and any enforced local allowlist. Relative policy paths start at the command's working directory. Look for `simulation: true` and `policyRevision` in a JSON report. The server and caches stay unchanged. Use `policy diff` separately to check the revision against Git.

If the candidate expires during a project check, Miopa stops scheduling new package checks and discards that project's partial results. It reports `POLICY_EXPIRED` for that project and the remaining projects. Completed projects keep their results.

By default the simulation makes no registry or GitHub requests. If a release date is required, the result is `ERROR`. Review source assignments before using `--check-npm` to look up publication dates, since clients without prior reservations could send an omitted name to public npm. Use `--check-github` for live release listings or `--fresh-github` to simulate an empty release cache. Either can accompany `--check-npm` with a trusted candidate. Online checks cannot be used with `--offline`.

### Read a multi-project simulation

Use a trusted list and trusted checkouts. Miopa runs the installed npm or pnpm client to read settings in each project. Lockfile paths start at the list's directory. Paths to the list, candidate policy and server directory start at the command's working directory.

```sh
miopa check --projects ./miopa.projects.json --server-dir ../gate --policy-file ./miopa.policy.json --fresh-github --json
```

This checks one candidate against each client's actual routes, including local reservations and archives. The candidate stays inactive. The command can contact the GitHub repositories specified by the candidate. Review the sources before enabling GitHub checks or adding `--check-npm` for public npm publication dates. Omit both online checks for a local simulation. To verify package bodies, run `--verify-archives` under the active policy without `--policy-file`.

Miopa reuses successful GitHub listings for the same repository and credentials during one run. If a request fails, a later project can retry it. A GitHub API rate limit applies to all projects using that credential. It checks locks, permissions, source rules and hash evidence separately for each project. `--fresh-github` treats GitHub archive storage as empty while preserving integrity history and withdrawal checks. It does not reset client caches or simulate the absence of local files. A `keepVersions` entry can authorize versions outside `versionRange`. Review it before changing the policy.

For each project, `OK` means exit 0, `FAIL` means 1 and `ERROR` means 2. The highest code wins. `OK` can include warnings and unverified `REMOTE` entries. In JSON, `summary.total`, `summary.ok`, `summary.failed` and `summary.errors` count projects. `summary.packages` counts all completed package rows. `issues[].projects` lists each affected project once per matching finding. Individual rows preserve aliases and separate checks for different routes or hashes. A project that could not start has its own `error` and no package rows. Keep the report private if the names are sensitive.

## Review dependency changes against Git

Run `miopa diff` to compare the working tree, including unstaged edits, with a local Git commit. The default is `HEAD`. In CI, use `--base origin/main` if the runner already has that reference. Miopa does not fetch, check out files or install packages.

```sh
miopa diff
miopa diff --base origin/main --project ./app --server-dir ./gate --json
```

By default, Miopa compares one lockfile in the project directory and the dependency declarations in its `package.json`. Use `--manager npm` or `--manager pnpm` when both formats are present, or select a file with `--lockfile`. npm shrinkwrap takes priority over `package-lock.json`. The project defaults to the working directory or the parent of an explicit lockfile.

Only regular files in the same Git repository are eligible. Miopa looks for its configuration and allowlist in the project by default. Use `--server-dir` or `--config` to select another location. Miopa also compares registry routes in `.npmrc` and `pnpm-workspace.yaml`. It ignores environment variables, home directory settings and credential-only changes.

`ADDED`, `UPDATED` and `REMOVED` describe changes, including transitive versions and aliases. Miopa detects swaps between installation paths even if the set of versions stays the same. `REVIEW` highlights changes such as a different source, a changed or removed checksum for the same version, an indicator of a new install script or a less restrictive policy. A lockfile flag cannot tell you what a dependency's script does.

In a [two-document pnpm 12 lockfile](./getting-started.md#check-the-pnpm-lockfile-format), `pnpm boot` identifies packages from the first document. In JSON, these entries carry `"pnpmBoot": true` in `before` or `after`. For example, adding a configuration package produces a change even if the project already uses that exact version.

With `--json`, `changes` lists locked versions, `declarations` lists dependency declarations and `reviews` lists each finding's `code`, `subject` and `reason`. The report includes `summary` and `exitCode` and omits raw dependency specifications, URLs and credentials. Ordinary changes return exit code 0. A `REVIEW` returns 1. An incomplete comparison returns 2 with JSON fields `error` and `exitCode`. For example, exit 2 applies if neither side contains a lockfile or if an explicitly requested configuration is missing on both sides.
