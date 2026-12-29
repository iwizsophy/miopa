# Shared policy and pinned archives

## Design decisions

Miopa runs on a developer workstation or a CI runner. Its operator chooses a trusted configuration file and a GitHub repository. A single versioned JSON file can contain package source assignments, GitHub Releases mappings, public npm security rules and a registry allowlist. Fetching one file avoids applying a mix of revisions. No shared server, writable Git checkout, remote commands or credentials in the document are required.

1. Treat the shared policy as a floor. Local settings can restrict additional versions. Apply the shared allowlist even in record and through modes. Require both lists when a local allowlist is enforced. Reject conflicting route assignments, including a local package override of a shared scope.
2. Bind a registry archive to an approved SHA-512, SHA-384 or SHA-256 SRI digest on an exact pin. Broader rules must never hide a conflicting hash. Check metadata for contradictions and verify the compressed archive before sending bytes. The lockfile supplies candidates for review, never an automatic replacement for a previously approved digest.
3. Fetch on startup and periodically. Validate the entire document before switching policies. Each request uses a consistent snapshot. If GitHub is unreachable, allow only a recently verified snapshot within its expiry. Reject lost access, invalid documents, decreasing revisions and changed content at the same revision. Keep the revision history across restarts. An invalid or expired policy must never silently disable enforcement.
4. Keep registry credentials, GitHub credentials, filesystem paths, local archive imports and service settings under local control. Continue using the existing GitHub Releases verification and local archive checks. Keep public npm security rules scoped to public npm. Test online, offline and failure behavior, including direct archive requests, read-only diagnostics and upgrades.

The trust boundary is the configured Miopa instance. Anyone who can change its startup configuration, replace local state or bypass it can also bypass this policy. Protect the policy repository and the configuration on CI runners. Review the policy and the project lockfile separately.

### Shared release sources and change review

A policy owner can now map package names directly to GitHub Releases. A mapping reserves the exact name, even when the requested version is unavailable. A machine cannot override it with an import, a loose archive, a registry or a second release rule. Keep credentials, cache directories and the number of recent versions on each machine. For permanent name protection, reserve the package or scope as `local` in `packageSources` even after deleting a release mapping.

Validate a proposed file before merging it. Compare revisions against the base commit and optionally check how the two documents affect a project's locked dependencies. Review uses local files only and never installs a policy, updates a cache, runs package scripts or contacts a registry.

### Diagnostic and review boundaries

- `miopa doctor --check-github` checks live access, published releases and asset listings without downloading package bodies. No lockfile or previous sync is required. It reads existing revision history to detect rollbacks. It never changes the accepted revision, offline deadlines or release caches. A missing or invalid asset does not stop checks for other selected versions. If a later check cannot finish, the command retains earlier findings and returns 2. A secondary rate limit reported in a GitHub error message also returns 2. The message alone cannot authorize offline use of a cached policy.
- `miopa check --policy-file <path>` evaluates a candidate in place of the cached shared document. It uses the same workstation settings, routing, local archives and registry checks as a normal check. The simulation stays offline by default. After reviewing the proposed sources, add `--check-github` to inspect release listings, `--check-npm` to look up public npm release dates, or both. Use `--fresh-github` to include live listings and check an empty GitHub archive cache. Use `policy diff` to check the revision against Git.
- `miopa policy diff --base <ref> --projects <path>` compares both policy revisions against each named lockfile independently. A project that cannot be read is an error even if other projects have no findings. Project labels appear in the report. Lockfile paths and registry credentials do not.

Use `miopa run --server-dir ../gate -- npm ci` or `miopa run --server-dir ../gate -- pnpm install --frozen-lockfile` to check an existing lockfile against the active policy immediately before installing. Configure the project's default registry and package routes to use the numeric loopback address first. The temporary listener runs normal startup synchronization. A failed or incomplete check prevents the install even with a populated client cache. The check does not verify bytes in the npm cache or pnpm store. See [the install guide](./README.md#check-and-install-with-a-temporary-registry) for credentials, logs and exit codes.

### Temporary suspension of internal versions

The delivery contract covers three related problems.

1. Operators need to stop one exact version without removing the GitHub release or releasing the package name. Only a shared GitHub mapping or a shared `local` assignment may carry a suspension. Apply the rule before choosing the latest version, honoring retention, or serving a manual archive. Keep digest history. Require a new policy revision to resume delivery.
2. Operators need to locate affected locks and review possible replacements before rollout. Keep policy comparisons offline. Report locked versions as blocked even if a compatible replacement might exist. Never edit projects or install a substitute.
3. A downloaded policy can differ from the one a running process enforces. Report the running revision separately from a cached document and never claim that a cache refresh proves activation. Keep status local to the workstation and exclude credentials.

### Retiring internal names

GitHub release mappings and `local` package sources reserve names. Keep a portable record of retired names in the policy so that a new workstation also knows about them. The workstation keeps its previous reservations when a later document omits them. Only an explicit `unreserve` entry may release a reservation. A scope and an exact name are separate reservations. An unavailable GitHub source never authorizes a registry fallback. A successful startup also reserves exact names from `--local-dir` on that workstation. Removing the directory setting does not clear them. Remove the files before using `unreserve` locally. A shared policy cannot release a workstation reservation.

Run `miopa policy retire @team/widget --file miopa.policy.json > next.policy.json` to prepare the next revision. The default input is `miopa.policy.json`. Use a different output file and write UTF-8 without a BOM. The command requires an existing mapping, increments the revision and adds an exact `local` reservation. It does not update GitHub, modify the input or remove manual copies. Validate the output, review the diff and merge the change through your usual process.

- Workstation reservations are recorded when starting Miopa. Their key is the absolute configuration path. Shared reservations are recorded on policy updates and also depend on the repository, policy path and ref. Miopa uses the policy cache directory for both histories. Existing caches can supply the last accepted policy. A new key or deleted cache has no history.
- An omitted reservation behaves like a `local` assignment. A direct switch to a registry is rejected unless the owner releases the reservation. Miopa checks the replacement configuration before committing a release. If activation fails, the old reservation remains in force and a later revision cannot silently drop it. Simulations read the relevant history without changing it.
- To release a reservation deliberately, remove the mapping and corresponding `local` entry and add `"unreserve": ["@team/widget"]` to the same document. Use a nonempty list of unique lower-case package names or scopes such as `@team/*`. Upgrade clients before using this field. Leave it in the policy so machines that skip revisions see it.
- To make a registry exception under a retained local scope, also set an exact registry URL. A workstation-local scope requires the same exact exception locally. Neither owner can release the other's reservation. A scope release leaves independently reserved names protected.
- `miopa diff` and `miopa policy diff` report `NAME_RESERVATION_LOST` when fresh clients could lose protection and `NAME_UNRESERVED` for a new explicit release, even without a lockfile in the policy review. Review these changes before contacting a registry.

## Workstation onboarding

- `miopa init` previews a loopback configuration in enforce mode, an empty local allowlist and a registry entry at the client workspace root. An explicit `--write` is for new setups only. Never merge existing files or copy credentials into the output. For npm, require a local project root that contains the selected project. Validate the real path before using npm's prefix to select files.
- `miopa doctor --plan` uses local inputs. It reports the effective registry setting and simulates proposed edits with the same routing checks. It leaves direct references, lockfiles and settings outside the proposed edits visible for manual review.
- `miopa doctor --setup` is an explicit online check. Check the current shared document in memory, including revision history and name reservations, then reuse it for routing and locked versions. Keep missing lockfiles and an unconfirmed running instance distinct from successful checks. Probe the running instance after inspecting release listings and locked versions so a policy change during those requests is visible. Diagnostics never activate a policy, fill the release cache or start a registry.

## Set up a shared policy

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

For a private repository, give the account or token read access to repository contents. Use the [same GitHub credentials as for Releases](./README.md#authenticate-to-a-private-release-repository). By default, Miopa trusts the selected repository over HTTPS and requests one file through the [GitHub Contents API](https://docs.github.com/en/rest/repos/contents#get-repository-content). It rejects redirects. To require an independent signature, distribute the trusted public keys separately and enable verification in each workstation or CI configuration.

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

Use letters, digits, dots, underscores, hyphens and slash-separated components in paths and refs. Avoid empty components, `.` and `..`. Use UTF-8 JSON without a BOM, at most 1 MiB. Use unique JSON keys. Set `schemaVersion` to 1 and `revision` to a positive safe integer. Increment the revision for **every** change, even whitespace changes and reversions. Supply at least one of `packageSources`, `githubReleases`, `security` or `allowlist`. To impose an absolute deadline, add a top-level `expiresAt` timestamp such as `2030-01-01T00:00:00Z`. Renew it in a higher revision before that date.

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
2. Publish the signed policy. Run [the preview](./README.md#preview-verification-requirements) with the real project settings. Check the release evidence separately if you plan to require it.
3. Set `sharedPolicy.requireSignature` to `true`, restart Miopa and run `miopa update-policy` for clients that use the saved policy. A previously unsigned cache cannot satisfy this requirement.

For each signed update Miopa [resolves the configured ref](https://docs.github.com/en/rest/commits/commits#get-a-commit) and reads the JSON and its `.sig` at that same commit. It verifies the signature before using the document. A missing or rejected signature stops distribution under that policy. A temporary outage only allows a saved copy that still verifies with a currently trusted key, until the earlier of `maxAgeHours` and `expiresAt`. Offline checks never extend that deadline. A valid signature does not relax revision, reservation or expiry checks.

To rotate a key, first distribute the old and new public keys together. Restart consumers, sign with the new private key, publish the pair of files and refresh clients online. If the body is byte-for-byte identical you can retain its revision. Then remove the old key and restart. An offline copy signed only by the removed key is no longer usable.


## Assign a GitHub release source

Use the following example in the shared document. Keep other controls from your existing policy and choose a higher revision.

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

Use the same release settings as in the [local guide](./README.md#sync-npm-packages-from-github-releases-at-startup). `keepLatest` is the only release field reserved for the workstation. Set it under `sharedPolicy` in the local configuration. Each shared rule needs a repository, asset pattern and version range. `keepVersions` also admits matching stable versions outside the main range. `onDemand` defaults to false. A shared policy grants no GitHub credentials. Give each runner or developer read access to both the policy repository and the release repositories.

Set `requireAttestation: true` in a shared mapping to require [post-publication verification](./README.md#verify-an-immutable-release) for that package. The workstation can additionally require verification of every shared mapping. The stricter setting wins. For a local mapping set the flag directly under `githubReleases`. Neither flag requires a shared policy signature unless `sharedPolicy.requireSignature` is also enabled.

- Upgrade all clients before adding the field. Older clients reject unknown keys. Reserve the name or scope as `local` during migration, remove any matching local release rule or manual copy and restart after changing local settings.
- To migrate a manual import, stop Miopa and back up the directory named after the config file with `.imports` appended. Identify each matching entry by the name in `registration.json`. Move its entire directory outside the imports directory, including the archive. Keeping backups inside the imports directory can prevent startup.
- Names are case-insensitive. A shared mapping selects GitHub even if the workstation's npm scope points elsewhere. A conflicting registry assignment in `packageSources`, a local release rule for the same name, a loose archive or a manual import of any version prevents activation. New imports for that name are rejected.
- On policy refresh the server synchronizes only new or changed mappings, then switches the release catalog and rules together. Reordering or repeating `keepVersions` entries has no effect. An unchanged mapping with `onDemand` disabled picks up new versions on restart. GitHub retry deadlines survive changes to the mappings. Requests already in progress retain their original handles. If synchronization cannot reach GitHub, the existing release availability and offline limits still apply. No matching release means no fallback to a registry.
- [Retire the mapping](#retiring-internal-names) with an exact `local` entry to protect both existing and new clients. Cached bytes alone never assign a package to GitHub.

### Generate a mapping

```sh
miopa policy add github company/framework-core --version-range "2.x" --package @framework/core --asset-pattern "core-*.tgz" --file miopa.policy.json > next.policy.json
miopa policy validate --file next.policy.json
```

Use a trusted repository with a published stable release. The command reads the latest matching tag and the asset list, then checks the metadata size and SHA-256 before reading its manifest. It compares the archive name, size, GitHub digest and version with the metadata. It does not download the archive. Use `release verify` to check the actual files. The package name comes from metadata. The optional `--package` asserts the expected name.

Add `--require-attestation` to verify the selected release with `gh release verify` and include `requireAttestation: true` in the generated rule. The command does not certify older tags. Use `doctor --check-github --preview-verification` to inspect all eligible versions under the proposed rollout once configured.

One archive must match. Without `--asset-pattern`, a filename such as `core-2.1.0.tgz` becomes `core-*.tgz`. A simple fixed name such as `core.tgz` stays literal. For other filenames provide an explicit pattern. The generated rule uses `onDemand: true`. Existing mappings, conflicting registry assignments and explicit releases of that name are rejected. Inspect the resulting policy before adopting it, especially the selected repository and pattern. Use `doctor --check-github` after rollout to check workstation-specific conflicts.

When another mapping uses the same repository, Miopa checks asset listings for the stable versions covered by both rules, including versions retained by `keepVersions`. Duplicate tags, multiple matches for one pattern or multiple mappings selecting the same archive stop generation. Older archives and metadata files are never downloaded during this check.

Omit `--file` to read `miopa.policy.json` or start revision 1 if it is missing. An existing policy must be valid and remain unexpired through generation. The proposal increments its revision. Exit code 0 emits the complete candidate on standard output. Exit code 2 reports a failure on standard error and leaves standard output empty. Redirect to a different file. The command never edits or publishes the source policy. `--keep-latest 5` only prints a workstation hint on standard error. Merge the field into `sharedPolicy` on each workstation if the same retention count should apply to all shared mappings.

## Preview and recover from a suspension

1. Upgrade every workstation and CI runner to a version supporting `suspendedVersions`. Add the [shared policy entry](./README.md#suspend-one-internal-version) and increment the revision. Use an exact lower-case name assigned by this document to GitHub Releases or `local`. The inner object must have at least one canonical SemVer key without a build suffix, range or leading `v`. Each value has exactly one field, `reason`, a nonblank string of at most 240 UTF-16 code units without controls, formatting characters or line separators.
2. Run `policy validate` and `policy diff --base origin/main --projects ./miopa.projects.json` offline. Review `VERSION_SUSPENDED`, `VERSION_RESUMED` and `SUSPENSION_REASON_CHANGED`. A newly denied lock changes to `BLOCK suspended`. Reasons themselves stay out of the diff and HTTP responses.
3. Run `miopa release impact @team/widget@1.4.2 --projects ./miopa.projects.json --policy-file ./miopa.policy.json --json`. This adds a hypothetical suspension to the supplied policy in memory. Omit the policy flag for the original offline usage check. With a policy, only matched GitHub packages trigger listing requests. Shared `local` sources also support exact prerelease versions with `--policy-file`. Check the manual archive inventory for replacements. When the rule requires attestations, Miopa verifies the statement and downloads the published metadata before recommending a replacement. It skips that download for optional attestations. Neither case requires the archive body or a request to an npm registry.
4. Check each `IMPACT` project's `recovery` entries. Each includes a known dependency path and a suggestion. Paths show one shortest known route to a parent, with up to 64 package steps. Miopa follows `requires` in npm v1 locks, including hoisted copies, and distinguishes pnpm snapshots with different peer dependencies. Partial locks can show just the target. Miopa tries the highest permitted listed version satisfying each recorded range first. It checks the configured asset pattern, listing digest and startup selection, excluding all suspended versions. If only an incompatible candidate is available, `satisfiesRange` is false. An unknown requirement omits the field. A resolved pnpm snapshot by itself provides no range. A listed candidate might still fail archive, peer or transitive checks. Always re-resolve and verify the resulting lock before rollout.
5. The simulation reports `simulation: true` and `policyRevision`. Exit 0 means no matching registry use, 1 means potential use even with a compatible replacement, and 2 means invalid input or an incomplete check. A failed GitHub lookup preserves matches and adds `recoveryError`. A lock alone cannot prove the actual upstream.

Roll out the reviewed policy normally. Each new request after activation uses the new revision. The stop takes precedence over retention, on-demand lookup, cached bytes and manually registered archives. Startup selects the highest remaining eligible version. An empty index and unknown GitHub URLs return 404. Direct access to an indexed suspended manual archive returns 403 (`MIOPA_VERSION_SUSPENDED`). Shared GitHub names still reject manual overrides. A suspension does not release name reservations or modify GitHub. Previously downloaded copies can outlive a suspension.

Only remove the suspension in a higher revision after review. On suspension Miopa discards cached GitHub bodies, metadata and offline grants for that name and version across all previous source mappings in this configuration. It keeps the digest history for each mapping. A changed archive at that version remains unacceptable. Recheck permissions, availability, hashes and project locks. Editing only the reason does not resynchronize startup-only mappings.

## Inspect a running instance

`miopa status [--server-dir <dir>] [--config <path>] [--port <port>] [--json]` checks the configured local listener and reads the cache without applying changes, extending deadlines or contacting GitHub. Use the server's environment and configuration. The port override supports a server started with `--port`. The HTTP probe uses numeric loopback only. It reports operational state, counts, revision, timestamps and opaque identifiers for comparing configuration and policy content. The CLI reads details from the local store. Keep the report private.

- `delivery` is `ACTIVE`, `REFRESH_DUE`, `SUSPENDED` (global policy failure) or `UNCONFIRMED`. Individual suspensions can coexist with active delivery.
- `policy.state` is `NONE` without a shared policy, `MATCH` for the same revision and document bytes, `DIFFERENT` when either differs, `CACHED_ONLY` without a matching running instance, or `UNAVAILABLE` without a usable policy cache. Compare `appliedRevision`, `cachedRevision` and `appliedSuspensions`. Only interpret `cachedSuspensions` as active when the state is `MATCH` and delivery is `ACTIVE`. If a restored cache has different content at the same revision, check the source and use a higher revision to correct it. `checkedAt` and `validUntil` refer to the server. `cachedAt` and `cachedUntil` refer to the saved copy.
- `github` reports the configured mappings, compressed archive and metadata payload sizes in bytes, and per-archive check and grace times in UTC. Counts exclude digest-only history and unrelated cache files. These are storage statistics. Use `miopa check --check-github` to confirm access.
- Exit 0 means the live check succeeded, including when specific versions are intentionally blocked. Exit 1 flags a policy difference, an offline policy, a pending check or a global stop. Exit 2 takes precedence for invalid input, an unavailable cache or an unconfirmed server.

## Review a policy change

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

For an eligible version, a shared rule with `requireAttestation: true` gives `REVIEW GitHub attestation` in place of `ALLOW GitHub`. Switching the requirement on or off marks affected projects as changed. It does not count them as newly blocked. Use [the online preview](./README.md#preview-verification-requirements) on the target workstation to check the actual release evidence.

| Exit | Meaning |
| --- | --- |
| 0 | Valid file or comparison with no findings. |
| 1 | Review the changes or their lockfile impact before merging. |
| 2 | Invalid arguments, unreadable input, validation error or failed comparison. |

JSON includes `revision`, `expiresAt` and `exitCode`. Single-file comparisons add `baseRevision`, `reviews` (code, subject, reason) and `impact` (name, version, before, after). Errors include `error` and `exitCode`. Treat output containing internal package names as private.

### Compare projects

Use `miopa policy diff --base origin/main --projects ./miopa.projects.json` for a set of local checkouts. The list is a UTF-8 JSON file up to 1 MiB. Provide one nonempty `projects` array. Each object has exactly two fields.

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

The two revisions are the same for every project. Both are evaluated against each current lockfile in list order. This offline comparison covers shared constraints. To include workstation settings, use the same list with [`miopa check`](#check-results).

With `--projects`, JSON replaces the top-level `impact` with `projects` and `summary`. Each project has a name and one of three statuses. `CHANGED` includes the changed decisions in `impact`. `UNCHANGED` has an empty `impact`, even when both revisions block a version. `ERROR` carries an error message. The summary counts projects in `total`, `affected`, `newlyBlocked` and `errors`. A project counts once toward `newlyBlocked` if at least one decision changed from a non-blocking result to `BLOCK`.

One unreadable or invalid lockfile sets exit code 2 without suppressing the other reports. Otherwise a shared review finding or any changed decision sets exit code 1. A clean comparison returns 0. Keep reports private if project or dependency names are sensitive.

## Check results

Use a trusted list and trusted checkouts. Miopa runs the installed npm or pnpm client to read settings in each project. Lockfile paths start at the list's directory. Paths to the list, candidate policy and server directory start at the command's working directory.

```sh
miopa check --projects ./miopa.projects.json --server-dir ../gate --policy-file ./miopa.policy.json --fresh-github --json
```

This checks one candidate against each client's actual routes, including local reservations and archives. The candidate stays inactive. The command can contact the GitHub repositories specified by the candidate. Review the sources before enabling GitHub checks or adding `--check-npm` for public npm publication dates. Omit both online checks for a local simulation. To verify package bodies, run `--verify-archives` under the active policy without `--policy-file`.

Miopa reuses successful GitHub listings for the same repository and credentials during one run. If a request fails, a later project can retry it. A GitHub API rate limit applies to all projects using that credential. It checks locks, permissions, source rules and hash evidence separately for each project. `--fresh-github` treats GitHub archive storage as empty while preserving integrity history and withdrawal checks. It does not reset client caches or simulate the absence of local files. A `keepVersions` entry can authorize versions outside `versionRange`. Review it before changing the policy.

For each project, `OK` means exit 0, `FAIL` means 1 and `ERROR` means 2. The highest code wins. `OK` can include warnings and unverified `REMOTE` entries. In JSON, `summary.total`, `summary.ok`, `summary.failed` and `summary.errors` count projects. `summary.packages` counts all completed package rows. `issues[].projects` lists each affected project once per matching finding. Individual rows preserve aliases and separate checks for different routes or hashes. A project that could not start has its own `error` and no package rows. Keep the report private if the names are sensitive.

Use `reasonCode` in automation. Read `reason` (or `error`) and `suggestions` for context. Common codes include the following.

| Code | Next step |
| --- | --- |
| `VERSION_SUSPENDED` | Run `miopa explain name@version`. Update the lock to a verified replacement or wait for a reviewed resumption. |
| `INVALID_OPTIONS`, `PROJECT_LIST_INVALID` | Review the command options, URLs and project list before rerunning the check. |
| `POLICY_EXPIRED` | Obtain a current candidate and rerun the check. A project in progress loses its partial results and subsequent projects get the same error. |
| `GITHUB_NOT_RETAINED` | Run `--fresh-github` to check the asset listing before considering changes. |
| `GITHUB_NOT_SELECTED` | Compare `currentStatus` with `status`. Review on-demand access or an exact startup selection. |
| `GITHUB_CACHE_MISS`, `GITHUB_RECHECK` | Check live availability and revalidate online. A local miss says nothing about publication. |
| `GITHUB_RELEASE_MISSING`, `GITHUB_ARCHIVE_MISSING` | Confirm the published stable tag or matching archive with the publisher. |
| `GITHUB_ACCESS_DENIED`, `GITHUB_UNCONFIRMED` | Verify repository access and credentials. A private repository can return 404 on an access failure. |
| `GITHUB_RELEASE_AMBIGUOUS`, `GITHUB_ASSETS_INVALID` | Ask the publisher to check for duplicate tags, duplicate assets and invalid sizes or digests. |
| `GITHUB_RATE_LIMIT` | Wait for the API limit to reset. If GitHub returned 404 or 410 first, Miopa still needs to confirm repository access. |
| `GITHUB_UNAVAILABLE` | Check connectivity and GitHub availability, then retry. |
| `GITHUB_POLICY_BLOCK`, `ALLOWLIST_MISS`, `DENYLIST_MATCH` | Review the applicable release, allowlist or denylist rule. |
| `GITHUB_INTEGRITY_MISMATCH`, `PIN_MISMATCH`, `INTEGRITY_MISMATCH` | Stop installation and compare trusted bytes, metadata, lockfile and approved hashes. |
| `CLIENT_REGISTRY_BYPASS`, `LOCKED_ROUTE_BYPASS` | Check the effective client settings and locked URLs with `miopa doctor` and `miopa check`. |
| `LOCKFILE_INVALID`, `CLIENT_UNAVAILABLE` | Fix the listed lockfile or client before relying on the project report. |

If a later block follows an earlier warning, the block supplies the reason code. The warning and its suggested response remain visible. Miopa prints suggestions without applying them. Use the exit code and status for new or unrecognized codes.

## Review and publish pins

From a trusted lockfile, prepare a candidate list and review its diff before committing it in the policy repository. Keep the previous list in the output file when regenerating it. Otherwise Miopa cannot compare the new hashes with the old ones.

```sh
miopa generate-allowlist --lockfile ./package-lock.json --out ./miopa.allowlist.json --plan
miopa generate-allowlist --lockfile ./package-lock.json --out ./miopa.allowlist.json --apply <planId>
```

For multiple consumers, replace `--lockfile ./package-lock.json` in both commands with `--projects ./miopa.projects.json` using the [same project list](#compare-projects). A new input set replaces the generated pins. An omitted project can lose its grants. The report lists project references and distinguishes removing a generated pin from losing effective access. Review manual rules, active shared constraints and conditional results as well as version and digest changes. Miopa refuses contradictory sources or digests for the same package version across the listed locks.

The preview runs offline with the selected server settings and any required saved shared policy. Add `--policy-file` to evaluate a trusted candidate. This never activates a shared revision. The plan ID binds the inputs, existing output and review context. Substitute the full ID for `<planId>` after review. If anything relevant changes, preview again. The save step replaces only the specified local list. Check the actual clients with `miopa check --projects ./miopa.projects.json` before relying on these grants.

Use `pnpm-lock.yaml` for pnpm. Copy the reviewed list, including its `packages` field, into the shared document's `allowlist`. The [allowlist schema](./miopa.allowlist.schema.json) applies to both lists. Use lowercase registry package names in the shared list. Invalid names and mixed-case keys fail validation. Pins cover the compressed registry archive. Use one canonical, padded SRI digest for each exact version. The generator selects SHA-512, SHA-384 or SHA-256 in that order. Legacy SHA-1 alone and audit logs alone supply version information only. Review digest-free pins separately. Miopa rejects duplicate JSON keys and inconsistent digests for the same name, version and hash algorithm across multiple lockfile entries, even if the strongest digest agrees. A digest identifies bytes and gives no assurance about the publisher or the safety of their code.

If the lockfile disagrees with an existing pin, investigate the original release before changing any approval. A different hash at the same version can indicate a replaced artifact. Prefer publishing a new package version. A shared policy increasing its revision can intentionally change a pin. A conflicting local pin in enforce mode still prevents activation.

## What the server enforces

- Shared and local assignments must agree, including overlaps between exact names and scopes. The shared document may select a registry URL, so only trust administrators authorized to choose upstreams. Keep tokens out of that document. Existing local and GitHub Releases archives retain their own validation and take no registry pins.
- For public npm, either denylist can reject a version. The longest applicable release wait wins. An exception only affects the list that grants it. If either OSV policy blocks malware, blocking wins. The shortest refresh interval and maximum age apply. Download history stays under local control. A shared policy cannot set `security.malware.historyDays`.
- In all modes, only registry versions allowed by the shared list can pass. In enforce mode, they must also match the local list. A manual pass or range never disables an exact pin. Metadata that advertises a contradictory digest is filtered. Direct requests for that version receive HTTP 403. For a pinned GET, Miopa verifies the full response against the approved hash and any supplied upstream integrity before sending bytes. A mismatch returns HTTP 502. HEAD verifies the version and metadata only.
- If any version of a package has an integrity pin, Miopa gives each version a stable download URL. The standard form is `/<name>/-/<basename>-<version>.tgz`. Assigned registries use `/<name>/-/miopa-registry/<encoded-version>.tgz`. An upstream alias such as `latest.tgz` can move, so a client must use the URL in Miopa's metadata. Regenerate locks containing opaque URLs through Miopa and review the resulting changes before installing.
- Keep using Miopa as the client registry. With a shared policy, Miopa refuses writes, audit submissions and unsupported read paths. Existing package-manager caches or direct URLs can avoid making a request. Run `miopa check` before installation and check client routing with `miopa doctor`. A matching lockfile digest is a preflight check. Actual archive verification happens on download.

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
