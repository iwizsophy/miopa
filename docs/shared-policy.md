# Shared policies

[Miopa](../README.md) · [Japanese](./shared-policy.ja.md) · [CLI reference](./cli.md) · [Design decisions](../POLICY.md#design-decisions)

Keep one reviewed policy in GitHub and let each [configured Miopa instance](./configuration.md) apply it locally. Protect the repository and the server configuration on developer machines and CI. A user who can change either one or bypass the proxy can also bypass these rules.

- [Share registry policy through GitHub](#share-registry-policy-through-github)
- [Sign and verify a shared policy](#sign-and-verify-a-shared-policy)
- [Share GitHub Releases mappings](#share-github-releases-mappings)
- [Generate a GitHub Releases mapping](#generate-a-github-releases-mapping)
- [Check client compatibility before rollout](#check-client-compatibility-before-rollout)
- [Review policy changes before merging](#review-policy-changes-before-merging)
- [Suspend one internal version](#suspend-one-internal-version)
- [Confirm the running policy](#confirm-the-running-policy)
- [Updates and recovery](#updates-and-recovery)
- [Example with a shared allowlist](#example-with-a-shared-allowlist)

## Share registry policy through GitHub

To use the same rules on developer PCs and CI runners, put one reviewed JSON file in a trusted GitHub repository. For example, save this as `miopa.policy.json` on the default branch of `company/npm-policy`.

```json
{
  "schemaVersion": 1,
  "revision": 1,
  "packageSources": { "@company/*": "https://npm.company.example/" },
  "security": { "releaseAge": { "minimumDays": 3 } }
}
```

Increase the positive integer `revision` for every change, including whitespace edits and reversions. Choose at least one of `packageSources`, `githubReleases`, `security` and `allowlist`. An optional `allowlist` uses the same `packages` object as the local file. Use lowercase registry package names in the shared list. An empty `packages` object blocks all registry versions. Keep credentials, local paths and `security.malware.historyDays` on each machine.

Add `sharedPolicy` to the local `miopa.config.json`. Replace the repository name and configure [GitHub authentication](./github-releases.md#authenticate-to-a-private-release-repository) with read access to **Contents** for a private repository.

```json
{
  "sharedPolicy": {
    "repository": "company/npm-policy",
    "path": "miopa.policy.json",
    "refreshMinutes": 5,
    "maxAgeHours": 24
  }
}
```

Only `repository` is required. The example shows the defaults for the other fields. Set `ref` to choose a branch, tag or commit.

To authenticate the policy, [sign it and distribute the public key separately](#sign-and-verify-a-shared-policy). Add the key to `sharedPolicy.trustedKeys`, [preview the impact](./verification.md#preview-verification-requirements), then enable `sharedPolicy.requireSignature`. Both files must be at the same commit. Signing the policy and [verifying a release](./github-releases.md#verify-an-immutable-release) are independent, opt-in controls.

Run `miopa update-policy` from the server directory to refresh the local copy before diagnostics in CI. In the default `enforce` mode, prepare your local allowlist first. The running server checks the shared file at the next scheduled refresh. Restart Miopa to apply changes to local settings, `.npmrc`, the local allowlist or registered archives.

```sh
miopa update-policy --config ./miopa.config.json
miopa start --config ./miopa.config.json
```

### Workstation settings

For a private repository, give the account or token read access to repository contents. Use the [same GitHub credentials as for Releases](./github-releases.md#authenticate-to-a-private-release-repository). By default, Miopa trusts the selected repository over HTTPS and requests one file through the [GitHub Contents API](https://docs.github.com/en/rest/repos/contents#get-repository-content). It rejects redirects. To require an independent signature, distribute the trusted public keys separately and enable verification in each workstation or CI configuration.

| Setting | Meaning |
| --- | --- |
| `repository` | Required GitHub.com owner and repository, separated by a slash. |
| `path` | Repository-relative filename. Defaults to `miopa.policy.json`. |
| `ref` | Optional branch, tag or commit. Defaults to the repository's default branch. A fixed commit prevents automatic adoption of new revisions. |
| `refreshMinutes` | Whole minutes between checks, 1–60. Defaults to 5. |
| `maxAgeHours` | Maximum age since a successful online check, 1–72 whole hours. Defaults to 24. Offline use never resets this clock. |
| `keepLatest` | Positive integer on the workstation, default 3. Retain this many recent versions per shared GitHub Releases package, plus those in `keepVersions`. |
| `trustedKeys` | Optional nonempty array of distinct Ed25519 public keys encoded as canonical base64 of DER SubjectPublicKeyInfo (SPKI). Adding keys alone enables a preview without changing enforcement. |
| `requireSignature` | Set to `true` to require a signature from any one of the configured keys. Defaults to `false`. |
| `requireAttestation` | Set to `true` to require immutable release attestations for **all shared** GitHub mappings. Defaults to `false`. A per-package requirement still applies. Local mappings have their own settings. |

Use letters, digits, dots, underscores, hyphens and slash-separated components in paths and refs. Avoid empty components, `.` and `..`. Use UTF-8 JSON without a BOM, at most 1 MiB. Use unique JSON keys. Set `schemaVersion` to 1 and `revision` to a positive safe integer (at most `Number.MAX_SAFE_INTEGER` in JavaScript). Increment the revision for **every** change, even whitespace changes and reversions. Supply at least one of `packageSources`, `githubReleases`, `security` or `allowlist`. To impose an absolute deadline, add a top-level `expiresAt` timestamp such as `2030-01-01T00:00:00Z`. Renew it in a higher revision before that date.

### What the server enforces

- Shared and local assignments must agree, including overlaps between exact names and scopes. The shared document may select a registry URL, so only trust administrators authorized to choose upstreams. Keep tokens out of that document. Existing local and GitHub Releases archives retain their own validation and take no registry pins.
- For public npm, either denylist can reject a version. The longest applicable release wait wins. An exception only affects the list that grants it. If either OSV policy blocks malware, blocking wins. The shortest refresh interval and maximum age apply. Download history stays under local control. A shared policy cannot set `security.malware.historyDays`.
- In all modes, only registry versions allowed by the shared list can pass. In enforce mode, they must also match the local list. A manual pass or range never disables an exact pin. Metadata that advertises a contradictory digest is filtered. Direct requests for that version receive HTTP 403. For a pinned GET, Miopa verifies the full response against the approved hash and any supplied upstream integrity before sending bytes. A mismatch returns HTTP 502. HEAD verifies the version and metadata only.
- If any version of a package has an integrity pin, Miopa gives each version a stable download URL. The standard form is `/<name>/-/<basename>-<version>.tgz`. Assigned registries use `/<name>/-/miopa-registry/<encoded-version>.tgz`. An upstream alias such as `latest.tgz` can move, so a client must use the URL in Miopa's metadata. Regenerate locks containing opaque URLs through Miopa and review the resulting changes before installing.
- Keep using Miopa as the client registry. With a shared policy, Miopa refuses writes, `npm audit` submissions and unsupported read paths with HTTP 403 even without `packageSources`. Existing package-manager caches or direct URLs can avoid making a request. Run `miopa check` before installation and check client routing with `miopa doctor`. A matching lockfile digest is a preflight check. Actual archive verification happens on download.

When only the shared policy enables OSV, local download history stays off by default. Miopa checks the shared file at startup and then every `refreshMinutes`. Keep the cache across restarts to detect rollbacks.

`doctor`, `check`, `explain`, `scan`, `import` and `refresh` normally use the cached policy. `doctor --check-github` and `doctor --setup` read the live policy. `check --policy-file` uses a candidate. On `check`, `--check-github` alone queries only GitHub Releases. `check --preview-verification` also reads the shared policy from GitHub. `diff` compares local references and intervals without fetching policy content. See [updates and recovery](#updates-and-recovery) for failure cases.

## Sign and verify a shared policy

Keep the signing key on a trusted publisher machine. Developers and CI consumers need only a public key. Never put the private key in a repository, policy or command argument. To generate a key pair with Node.js, run this once in a private directory **outside the checkout** with access limited to the signer. On Windows restrict the directory ACL. The command creates `policy-private.pem` without overwriting an existing file and prints only the public key.

```sh
node -e "const {privateKey,publicKey}=require('node:crypto').generateKeyPairSync('ed25519');require('node:fs').writeFileSync('policy-private.pem',privateKey.export({type:'pkcs8',format:'pem'}),{flag:'wx',mode:0o600});console.log(publicKey.export({type:'spki',format:'der'}).toString('base64'))"
```

From the policy checkout, review and validate the exact bytes that will be published. Replace the repository, key path and public key below. Keep Git from converting line endings after signing. For example, set `miopa.policy.json -text` in `.gitattributes` before preparing the file.

```sh
miopa policy validate --file miopa.policy.json
miopa policy sign --repository company/npm-policy --key ../private/policy-private.pem
miopa policy verify --repository company/npm-policy --public-key "<public-key>"
```

`sign` creates `miopa.policy.json.sig` next to the JSON and refuses to overwrite an existing file. Move the old signature aside before signing a replacement. Publish both files in the same commit. For a candidate called `next.json` that will be published at `config/team.json`, pass `--file next.json --path config/team.json` to both commands and publish `next.json.sig` as `config/team.json.sig`. Both commands accept `--json` and check the document format and expiry. They do not update a running server, fetch the repository or check workstation revision history. `policy validate`, `policy diff` and `--policy-file` alone do not authenticate a candidate.

Miopa signs the UTF-8 bytes of `miopa-policy-v1`, the lowercase `owner/repo`, the case-sensitive repository path and the unmodified policy body, separated by one LF between fields. The signature file contains only the base64 Ed25519 signature, optionally followed by one LF or CRLF. Whitespace and line endings in the JSON matter. The Git commit is resolved at read time and is not part of the signed bytes.

### Roll out verification

1. Upgrade Miopa and distribute the public key independently of the policy repository. Set `sharedPolicy.trustedKeys` in `miopa.config.json` to an array containing that string. The remote document cannot set the trusted keys or turn off local requirements.
2. Publish the signed policy. Run [the preview](./verification.md#preview-verification-requirements) with the real project settings. Check the release evidence separately if you plan to require it.
3. Set `sharedPolicy.requireSignature` to `true`, restart Miopa and run `miopa update-policy` for clients that use the saved policy. A previously unsigned cache cannot satisfy this requirement.

For each signed update Miopa [resolves the configured ref](https://docs.github.com/en/rest/commits/commits#get-a-commit) and reads the JSON and its `.sig` at that same commit. It verifies the signature before using the document. A missing or rejected signature stops distribution under that policy. A temporary outage only allows a saved copy that still verifies with a currently trusted key, until the earlier of `maxAgeHours` and `expiresAt`. Offline checks never extend that deadline. A valid signature does not relax revision, reservation or expiry checks.

To rotate a key, first distribute the old and new public keys together. Restart consumers, sign with the new private key, publish the pair of files and refresh clients online. If the body is byte-for-byte identical you can retain its revision. Then remove the old key and restart. An offline copy signed only by the removed key is no longer usable.

## Share GitHub Releases mappings

Put `githubReleases` in the shared file to configure an internal package once. For example, the following policy serves `@team/widget` from GitHub and reserves the rest of the scope. When editing an existing policy, preserve the other rules and increment its revision.

```json
{
  "schemaVersion": 1,
  "revision": 2,
  "packageSources": { "@team/*": "local" },
  "githubReleases": {
    "@team/widget": {
      "repository": "company/widgets",
      "assetPattern": "widget-*.tgz",
      "versionRange": "1.x",
      "onDemand": true
    }
  }
}
```

Use the same release settings as in the [local guide](./github-releases.md#sync-npm-packages-from-github-releases-at-startup). `keepLatest` is the only release field reserved for the workstation. Set `sharedPolicy.keepLatest` in the local configuration and restart Miopa to change retention. Each shared rule needs a repository, asset pattern and version range. `keepVersions` also admits matching stable versions outside the main range. `onDemand` defaults to false. A shared policy grants no GitHub credentials. Give each runner or developer read access to both the policy repository and the release repositories.

Set `requireAttestation: true` in a shared mapping to require [post-publication verification](./github-releases.md#verify-an-immutable-release) for that package. The workstation can additionally require verification of every shared mapping. The stricter setting wins. For a local mapping set the flag directly under `githubReleases`. Neither flag requires a shared policy signature unless `sharedPolicy.requireSignature` is also enabled.

- Upgrade all clients before adding the field. Older clients reject unknown keys. Reserve the name or scope as `local` during migration, remove any matching local release rule or manual copy and restart after changing local settings.
- To migrate a manual import, stop Miopa and back up the directory named after the config file with `.imports` appended. Identify each matching entry by the name in `registration.json`. Move its entire directory outside the imports directory, including the archive. Keeping backups inside the imports directory can prevent startup.
- Names are case-insensitive. A shared mapping selects GitHub even if the workstation's npm scope points elsewhere. A conflicting registry assignment in `packageSources`, a local release rule for the same name, a loose archive or a manual import of any version prevents activation. New imports for that name are rejected.
- On policy refresh the server synchronizes only new or changed mappings, then switches the release catalog and rules together. Reordering or repeating `keepVersions` entries has no effect. An unchanged mapping with `onDemand` disabled picks up new versions on restart. GitHub retry deadlines survive changes to the mappings. Requests already in progress retain their original handles. If synchronization cannot reach GitHub, the existing release availability and offline limits still apply. No matching release means no fallback to a registry.
- [Retire the mapping](./internal-packages.md#keep-retired-names-private) with an exact `local` entry to protect both existing and new clients. Cached bytes alone never assign a package to GitHub.

## Generate a GitHub Releases mapping

```sh
miopa policy add github company/framework-core --version-range "2.x" --package @framework/core --keep-latest 5 > next.policy.json
miopa policy validate --file next.policy.json
```

To select one archive in a repository with multiple assets, specify the pattern and the existing policy file.

```sh
miopa policy add github company/framework-core --version-range "2.x" --package @framework/core --asset-pattern "core-*.tgz" --file miopa.policy.json > next.policy.json
miopa policy validate --file next.policy.json
```

Use a trusted repository with a published stable release. The command reads the latest matching tag and the asset list, then checks the metadata size and SHA-256 before reading its manifest. It compares the archive name, size, GitHub digest and version with the metadata. It does not download the archive. Use `release verify` to check the actual files. The package name comes from metadata. The optional `--package` asserts the expected name.

Add `--require-attestation` to verify the selected release with `gh release verify` and include `requireAttestation: true` in the generated rule. The command does not certify older tags. Use `miopa doctor --check-github --preview-verification` to inspect all eligible versions under the proposed rollout once configured.

One archive must match. Without `--asset-pattern`, a filename such as `core-2.1.0.tgz` becomes `core-*.tgz`. A simple fixed name such as `core.tgz` stays literal. If the release contains multiple packages or uses a different naming scheme, specify a pattern such as `--asset-pattern "core-*.tgz"`. The generated rule uses `onDemand: true`. Existing mappings, conflicting registry assignments and explicit releases of that name are rejected. Inspect the resulting policy before adopting it, especially the selected repository and pattern. Use `doctor --check-github` after rollout to check workstation-specific conflicts.

When another mapping uses the same repository, Miopa checks asset listings for the stable versions covered by both rules, including versions retained by `keepVersions`. Duplicate tags, multiple matches for one pattern or multiple mappings selecting the same archive stop generation. Older archives and metadata files are never downloaded during this check.

Omit `--file` to read `miopa.policy.json` or start revision 1 if it is missing. A file explicitly selected with `--file` must exist. An existing policy must be valid and remain unexpired through generation. The proposal increments its revision. Exit code 0 emits the complete candidate on standard output. Exit code 2 reports a failure on standard error and leaves standard output empty. Redirect to a different file. The command never edits or publishes the source policy. `--keep-latest 5` only prints a workstation hint on standard error. Merge the field into `sharedPolicy` on each workstation if the same retention count should apply to all shared mappings. Before replacing the working copy, review the proposed source. Run `miopa policy diff` with the candidate in your working tree.

## Check client compatibility before rollout

Run the following commands with the new CLI. Specify the oldest Miopa version in use on developer machines and CI runners. For example, Miopa 0.15.0 rejects `requireAttestation` even when it is `false`.

```sh
miopa --version
miopa policy validate --file ./miopa.policy.json --min-client 0.15.0 --json
miopa doctor --upgrade --from 0.15.0 --server-dir ../gate --policy-file ./miopa.policy.json --projects ./miopa.projects.json --json
```

- `--min-client` checks the candidate policy alone. Without that option, `policy validate` keeps its usual validation and output.
- `doctor --upgrade` checks one workstation configuration and its policy. It uses the current directory unless you specify `--server-dir` or `--config`. If the server directory does not exist, the result is `UNCONFIRMED`. An existing directory without a configuration file uses the defaults unless you name a file explicitly. If a shared policy is configured, it reads the valid local snapshot with its current trust requirements. `--policy-file` substitutes a local candidate for that snapshot. Miopa checks the candidate's format, expiration and source conflicts, including package names reserved by the workstation or shared policy in the past. The check leaves those reservations unchanged. Verify the candidate's signature separately with `policy verify`.
- Add one of `--project <dir>`, `--lockfile <path>` or [`--projects <path>`](#review-several-projects-together) to include lockfiles. Paths in the list are relative to the list file. The check runs offline without invoking older Miopa versions, npm or pnpm. It does not change files, test downloads or prove that an install will succeed.

| Detected feature | Requires Miopa |
| --- | --- |
| `sharedPolicy.trustedKeys`, `sharedPolicy.requireSignature` or `sharedPolicy.requireAttestation` on a workstation | 0.16.0 |
| `githubReleases.<name>.requireAttestation` in local settings or a policy, including `false` | 0.16.0 |
| Separate pnpm boot and project documents, `settings.integrityTarget: tar` or a package's `resolution.revision` (including zero) | 0.16.0 |

The comparison covers `0.15.0`, `0.16.0`, `0.17.0`, `0.18.0`, `0.19.0`, `0.20.0` and the running CLI. Specify an exact version without a `v` prefix or a range. `COMPATIBLE` (exit 0) means the specified client supports the features checked. For `INCOMPATIBLE` (1), update developers' machines and CI first, rerun the check and then distribute the change. `UNCONFIRMED` (2) takes precedence for unlisted versions or inputs that could not be inspected. Invalid arguments also return 2.

In JSON, compare `clientVersion` with `baseline`. Each item in `checks` identifies its source, any project or policy revision, and the detected `features` with their paths and reasons. Review `error` and `actions` before rollout. A null `requiredVersion` means that none of the changes in the table were detected. It does not certify earlier clients.

### Check the CLI options used in CI

```sh
miopa doctor --upgrade --from 0.17.0 --project . --require-command "check --offline --require-local" --require-command "cache prepare --plan --until" --json
```

Repeat `--require-command` once per command. Give the command and option **names** in one quoted string. The initial `miopa` is optional. Leave out values, filenames, positional arguments and everything from the installer separator `--` onward. For example, use `"run --allow-cached-github"`. Miopa compares capabilities offline. It never evaluates the text or validates argument values. Without this option the check still covers only formats and settings.

In this example both commands require 0.18.0. A 0.17.0 client can read the configuration and still fail this check. Look for `source: "command"` with the one-based `index` in `checks`. A recognized entry includes the normalized `command` and features with `CLI_COMMAND` or `CLI_OPTION` codes. The highest requirement across all inputs determines `requiredVersion`. Unrecognized commands, conflicting flags and unsupported syntax give `UNCONFIRMED` (2) without echoing the input.

Reviewed commands include `check`, `diff`, `run`, `doctor`, `doctor --upgrade`, `cache list/prepare/verify/prune/repair`, `release verify/impact`, `policy validate/diff/sign/verify`, `generate-metadata`, `generate-allowlist`, `status`, `miopa --version`. Slashes separate subcommands. Use one at a time. The earliest reviewed baseline is 0.15.0. Policy signing and verification require 0.16.0, `cache prepare` and `check --stats` require 0.17.0, and `release verify --published` and `doctor --upgrade --require-command` require 0.19.0.

## Review policy changes before merging

Run these commands from the policy checkout before publishing a revision.

```sh
miopa policy validate
miopa policy diff --base origin/main
miopa policy diff --base origin/main --lockfile ../app/package-lock.json --json
```

Use `--file <path>` to change the working file (default `./miopa.policy.json`). Each command accepts `--json`. The checks read local regular files. They do not fetch Git refs, read credentials, contact GitHub, consult OSV or change the server's caches. Validation alone needs no Git repository.

`policy diff` compares the working file with the same path at a local commit. In CI, check out the base commit's history and use a trusted Miopa installation. Keep the policy in the checkout and use consistent line endings, for example `miopa.policy.json text eol=lf` in `.gitattributes`. Even whitespace changes require a higher revision. A new file needs review. A missing candidate, an expired candidate or an invalid document is an error. An expired base can be renewed.

If the base uses mixed-case allowlist keys, `policy diff` rejects it. Review the migration in Git, normalize the keys, increase the revision and run `miopa policy validate` on the candidate before rollout.

The review flags source changes, changes to allowlist permissions, extended or removed expiry and weaker emergency blocks, waiting periods or OSV controls. It also reports a new digest requirement on an already allowed version, as well as changes to or removal of an existing digest. Use the Git diff to review the exact values. The command omits registry URLs and hashes from its output.

For `--lockfile`, supply a local npm or pnpm lockfile, even from a separate checkout. Both revisions are evaluated against the same locked versions. Only changed decisions for registry dependencies appear. `ALLOW` means the shared rules permit a version, `BLOCK` means they reject it and `REVIEW` marks a conditional result or a changed source, including changes to `onDemand` that can affect locked archive URLs. Public npm controls may depend on local routing, publication times or OSV data. The comparison excludes local allowlists, client settings, direct dependencies outside registry resolution, workspace links and bundled dependencies. It cannot establish that an archive exists.

For an eligible version, a shared rule with `requireAttestation: true` gives `REVIEW GitHub attestation` in place of `ALLOW GitHub`. Switching the requirement on or off marks affected projects as changed. It does not count them as newly blocked. Use [the online preview](./verification.md#preview-verification-requirements) on the target workstation to check the actual release evidence.

| Exit | Meaning |
| --- | --- |
| 0 | Valid file or comparison with no findings. |
| 1 | Review the changes or their lockfile impact before merging. |
| 2 | Invalid arguments, unreadable input, validation error or failed comparison. |

JSON includes `revision`, `expiresAt` and `exitCode`. Single-file comparisons add `baseRevision`, `reviews` (code, subject, reason) and `impact` (name, version, before, after). Errors include `error` and `exitCode`. Treat output containing internal package names as private.

### Review several projects together

Check out the projects first. From the policy repository, run `miopa policy diff --base origin/main --projects ./miopa.projects.json`. The list is a UTF-8 JSON file up to 1 MiB. Provide one nonempty `projects` array. Each object has exactly two fields.

- `name` is a display label. Use letters, combining marks, digits, internal spaces or `._@-`. Names must be unique after Unicode normalization and lowercasing.
- `lockfile` is a relative path to an npm or pnpm lockfile. Resolve it from the directory containing the list. Use a trusted list in CI because relative paths can reach sibling checkouts. Absolute paths, drive names, URLs and duplicate JSON keys are invalid.

```json
{
  "projects": [
    { "name": "Web", "lockfile": "../web/package-lock.json" },
    { "name": "Tools", "lockfile": "../tools/pnpm-lock.yaml" }
  ]
}
```

```sh
miopa policy diff --base origin/main --projects ./miopa.projects.json --json
```

The two revisions are the same for every project. Both are evaluated against each current lockfile in list order. This offline comparison covers shared constraints. To include workstation settings, use the same list with [`miopa check`](./verification.md#check-several-projects-together).

With `--projects`, JSON replaces the top-level `impact` with `projects` and `summary`. Each project has a name and one of three statuses. `CHANGED` includes the changed decisions in `impact`. `UNCHANGED` has an empty `impact`, even when both revisions block a version. `ERROR` carries an error message. The summary counts projects in `total`, `affected`, `newlyBlocked` and `errors`. A project counts once toward `newlyBlocked` if at least one decision changed from a non-blocking result to `BLOCK`.

One unreadable or invalid lockfile sets exit code 2 without suppressing the other reports. Otherwise a shared review finding or any changed decision sets exit code 1. A clean comparison returns 0. Keep reports private if project or dependency names are sensitive.

Use `--projects` in place of `--lockfile`. An unchanged decision does not imply that the project can install.

### Check before removing a release

```sh
miopa release impact @team/widget@1.4.2 --projects ./miopa.projects.json --json
```

Specify one exact stable version. Use the same project list to find exact name and version matches offline, including transitive packages and alias targets. `IMPACT` means potential use. A lockfile alone cannot establish the upstream behind a proxy. `OK` means no matching registry dependency in that lockfile. `UNKNOWN` means the check failed. Exit codes are 0 for no matches, 1 for any match and 2 for invalid input or any unknown project, even if other projects matched. The report covers only the supplied projects and never deletes anything.

## Suspend one internal version

Upgrade all clients first. Older clients reject unknown policy fields. Keep the GitHub release and the existing source assignment. Add `suspendedVersions` to the shared policy and increase `revision`. Keep all unrelated rules. This example pauses only `@team/widget@1.4.2`.

```json
{
  "schemaVersion": 1,
  "revision": 42,
  "githubReleases": {
    "@team/widget": {
      "repository": "team/widgets",
      "assetPattern": "widget-*.tgz",
      "versionRange": "1.x",
      "onDemand": true
    }
  },
  "suspendedVersions": {
    "@team/widget": { "1.4.2": { "reason": "Investigating a data loss report" } }
  }
}
```

Use lowercase package names assigned in this document to GitHub Releases or to `local` (including a local scope). Specify an exact normalized version and a nonblank one-line reason of up to 240 UTF-16 code units. Keep credentials out of reasons. Public npm still uses `security.denylist`.

```sh
miopa policy validate --file ./miopa.policy.json
miopa policy diff --base origin/main --projects ./miopa.projects.json
miopa release impact @team/widget@1.4.2 --projects ./miopa.projects.json --policy-file ./miopa.policy.json --json
```

### Preview and recover from a suspension

Review the policy source before running `release impact` with `--policy-file`. A suggestion cannot satisfy an existing lock for a different exact version. Update the dependency or its parent as necessary, regenerate the lock and run `miopa check --fresh-github`.

1. Confirm the [suspension](#suspend-one-internal-version) and increment the revision. Use an exact lower-case name assigned by this document to GitHub Releases or `local`. The inner object must have at least one canonical SemVer key without a build suffix, range or leading `v`. Each value has exactly one field, `reason`, a nonblank string of at most 240 UTF-16 code units without controls, formatting characters or line separators.
2. Run `miopa policy validate` and `miopa policy diff --base origin/main --projects ./miopa.projects.json` offline. Review `VERSION_SUSPENDED`, `VERSION_RESUMED` and `SUSPENSION_REASON_CHANGED`. A newly denied lock changes to `BLOCK suspended`. Reasons themselves stay out of the diff and HTTP responses.
3. Run `miopa release impact @team/widget@1.4.2 --projects ./miopa.projects.json --policy-file ./miopa.policy.json --json`. This adds a hypothetical suspension to the supplied policy in memory. Omit the policy flag for the original offline usage check. With a policy, only matched GitHub packages trigger listing requests. Shared `local` sources also support exact prerelease versions with `--policy-file`. Check the manual archive inventory for replacements. When the rule requires attestations, Miopa verifies the statement and downloads the published metadata before recommending a replacement. It skips that download for optional attestations. Neither case requires the archive body or a request to an npm registry.
4. Check each `IMPACT` project's `recovery` entries. Each includes a known dependency path and a suggestion. Paths show one shortest known route to a parent, with up to 64 package steps. Miopa follows `requires` in npm v1 locks, including hoisted copies, and distinguishes pnpm snapshots with different peer dependencies. Partial locks can show just the target. Miopa tries the highest permitted listed version satisfying each recorded range first. It checks the configured asset pattern, listing digest and startup selection, excluding all suspended versions. If only an incompatible candidate is available, `satisfiesRange` is false. An unknown requirement omits the field. A resolved pnpm snapshot by itself provides no range. A listed candidate might still fail archive, peer or transitive checks. Always re-resolve and verify the resulting lock before rollout.
5. The simulation reports `simulation: true` and `policyRevision`. Exit 0 means no matching registry use, 1 means potential use even with a compatible replacement, and 2 means invalid input or an incomplete check. A failed GitHub lookup preserves matches and adds `recoveryError`. A lock alone cannot prove the actual upstream.

Roll out the reviewed policy normally. Each new request after activation uses the new revision. The stop takes precedence over retention, on-demand lookup, cached bytes and manually registered archives. Startup selects the highest remaining eligible version. An empty index and unknown GitHub URLs return 404. Direct access to an indexed suspended manual archive returns 403 (`MIOPA_VERSION_SUSPENDED`). Shared GitHub names still reject manual overrides. A suspension does not release name reservations or modify GitHub. Previously downloaded copies can outlive a suspension.

Only remove the suspension in a higher revision after review. On suspension Miopa discards cached GitHub bodies, metadata and offline grants for that name and version across all previous source mappings in this configuration. It keeps the digest history for each mapping. A changed archive at that version remains unacceptable. Recheck permissions, availability, hashes and project locks. Editing only the reason does not resynchronize startup-only mappings.

Offline clients can still have the previous policy. Miopa never falls back to public npm, and it cannot recall installed copies or clear client caches. When resuming, remove the package key if no suspended versions remain. Publish changed content under a new version.

## Confirm the running policy

```sh
miopa status
miopa status --server-dir ./gate --port 4873 --json
miopa explain @team/widget@1.4.2
```

`miopa status [--server-dir <dir>] [--config <path>] [--port <port>] [--json]` checks the configured local listener and reads the cache without applying changes, extending deadlines or contacting GitHub. Use the server's environment and configuration. The port override supports a server started with `--port`. The HTTP probe uses numeric loopback only. It reports operational state, counts, revision, timestamps and opaque identifiers for comparing configuration and policy content. The CLI reads details from the local store. Keep the report private.

- `delivery` is `ACTIVE`, `REFRESH_DUE`, `SUSPENDED` (global policy failure) or `UNCONFIRMED`. Individual suspensions can coexist with active delivery.
- `policy.state` is `NONE` without a shared policy, `MATCH` for the same revision and document bytes, `DIFFERENT` when either differs, `CACHED_ONLY` without a matching running instance, or `UNAVAILABLE` without a usable policy cache. Compare `appliedRevision`, `cachedRevision` and `appliedSuspensions`. Only interpret `cachedSuspensions` as active when the state is `MATCH` and delivery is `ACTIVE`. If the revision matches but the content differs, check the policy source and cache location. Publish any correction under a higher revision. `checkedAt` and `validUntil` refer to the server. `cachedAt` and `cachedUntil` refer to the saved copy.
- `github` reports the configured mappings, compressed archive and metadata payload sizes in bytes, and per-archive check and grace times in UTC. Counts exclude digest-only history and unrelated cache files. These are storage statistics. Use `miopa check --check-github` to confirm access.
- Exit 0 means the live check succeeded, including when specific versions are intentionally blocked. Exit 1 flags a policy difference, an offline policy, a pending check or a global stop. Exit 2 takes precedence for invalid input, an unavailable cache or an unconfirmed server.

## Updates and recovery

Each request uses the policy active when the request starts. An update replaces the shared controls together. The local allowlist, registry credentials and manual archive index remain as loaded at startup. Restart after changing local files. The server polls independently of `miopa update-policy`. This command validates the document against local settings and updates the cache for diagnostics. It does not signal running processes. For an immediate change, restart the server.

The on-disk SQLite cache is separate for each configuration path, repository, file and ref. Miopa uses the user cache directory under `miopa/policies`. Set `MIOPA_POLICY_CACHE_DIR` to an absolute directory to override it. Keep the directory private and persistent. The digest and highest accepted revision detect accidental corruption and rollback relative to that cache. The running server retains the revision and digest even if the cache disappears. A new process with an empty cache has no prior revision to compare against. If two updates overlap, Miopa discards a late response and retries once when another process has already changed the cache. Repeated concurrent changes stop the update.

| Situation | Result and recovery |
| --- | --- |
| Network outage, rate limit or GitHub server error | Startup and periodic checks may reuse a verified copy until the earlier of the two deadlines. An explicit update reports the failure. |
| Access denied, missing file, invalid response, expired policy or rollback | Startup fails or the running server suspends delivery with HTTP 503 and `MIOPA_POLICY_UNAVAILABLE`. A rejected response prevents subsequent offline reuse. Check access and publish corrected content with a higher revision if needed. |
| Conflicting sources or hashes | Resolve the conflict. A server with a local configuration change needs a restart. |
| No usable cache for diagnostics | Run `miopa update-policy` from the server directory using the same configuration. Online previews can inspect a remote policy without updating the local copy. |

Avoid automating deletion of the cache to recover from an error. Restore the last approved policy under a new revision and let the server refresh. A fresh, valid response restores delivery automatically.

## Example with a shared allowlist

Start with a protected GitHub repository. Limit who can approve changes, particularly registry destinations and hashes. Save this example as `miopa.policy.json` at the root of its default branch. It reserves a local scope, rejects an example public release and permits a single registry version. Adapt all three controls to your project before use.

```json
{
  "schemaVersion": 1,
  "revision": 1,
  "packageSources": { "@company/*": "local" },
  "security": {
    "denylist": { "example-blocked": "1.0.0" },
    "releaseAge": { "minimumDays": 3 }
  },
  "allowlist": {
    "packages": {
      "@types/node": {
        "generated": [
          {
            "kind": "pin",
            "value": "24.12.2",
            "integrity": "sha512-A1sre26ke7HDIuY/M23nd9gfB+nrmhtYyMINbjI1zHJxYteKR6qSMX56FsmjMcDb3SMcjJg5BiRRgOCC/yBD0g=="
          }
        ]
      }
    }
  }
}
```

The allowlist in this example excludes every other registry version, including transitive dependencies. Omit the entire `allowlist` field if you only want to share routing and public npm security controls. A `local` assignment requires a local archive, an import or a GitHub Releases mapping in either the local or shared configuration. A missing local package never falls back to a public registry.

Use a trusted server directory separate from unreviewed project checkouts. Replace `company/npm-policy` below and save the file as `miopa.config.json` in that directory. This example uses `record` to illustrate enforcement with only the shared list. The default `enforce` mode also requires a local allowlist.

```json
{
  "mode": "record",
  "sharedPolicy": {
    "repository": "company/npm-policy",
    "path": "miopa.policy.json",
    "ref": "main",
    "refreshMinutes": 5,
    "maxAgeHours": 24
  }
}
```

Run the following commands from the server directory. Omit the first command if you only need to start the server. Startup always tries to fetch the policy.

```sh
miopa update-policy
miopa start
```

See [sharing approved hashes](./allowlist.md#review-and-publish-pins) to prepare this list from a reviewed lockfile.
