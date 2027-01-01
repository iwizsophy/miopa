# GitHub Releases

[Miopa](../README.md) · [Japanese](./github-releases.ja.md) · [CLI reference](./cli.md)

For a private repository, [set up authentication](#authenticate-to-a-private-release-repository) first. Consumers can use local settings or [shared mappings](./shared-policy.md#share-github-releases-mappings). Publishers can [check the release files](#publish-and-refresh-release-metadata) before uploading. See the [cache guide](./cache.md) for disk usage and recovery.

- [Sync npm packages from GitHub Releases at startup](#sync-npm-packages-from-github-releases-at-startup)
- [Fetch missing releases during installation](#fetch-missing-releases-during-installation)
- [Verify an immutable release](#verify-an-immutable-release)
- [Publish and refresh release metadata](#publish-and-refresh-release-metadata)
- [What happens if a release disappears?](#what-happens-if-a-release-disappears)
- [Authenticate to a private release repository](#authenticate-to-a-private-release-repository)

## Sync npm packages from GitHub Releases at startup

In Miopa's `miopa.config.json`, give each package its exact npm name and its release source on GitHub.com.

```json
{
  "githubReleases": {
    "@company/tool": {
      "repository": "company/tool",
      "assetPattern": "tool-*.tgz",
      "versionRange": "1.x",
      "keepLatest": 3,
      "keepVersions": ["0.9.7", "0.8.x"],
      "revalidateIntervalMinutes": 5,
      "offlineGraceHours": 72
    }
  }
}
```

At each `miopa start`, Miopa selects the **highest stable version** in `versionRange` and every stable release matching `keepVersions`. Tags such as `v1.4.2` and `1.4.2` are accepted. Drafts and prereleases are skipped. Each selected release must have exactly one uploaded `.tgz` whose filename matches the case-sensitive glob. Miopa checks GitHub's SHA-256 and the name and version inside the archive.

- `keepLatest` limits the number of previously downloaded, unprotected versions in the tracking range (default **3**, minimum **1**). On the first start Miopa fetches only the latest tracking version. With this example, if 1.4.0, 1.4.1 and 1.4.2 were already published, only 1.4.2 is fetched from the 1.x series.
- `keepVersions` takes exact versions or npm semver ranges (default `[]`). Miopa fetches **all** matching stable releases and keeps them in addition to the ordinary limit. Use an exact version here for builds that rely on an older lockfile. The npm `latest` tag points to the highest stable version available locally, including protected and manually registered versions. To install from the tracking range specifically, use `npm install @company/tool@1.x`.
- `requireAttestation` requires a [verified immutable release](#verify-an-immutable-release) with both assets (default `false`). With `onDemand: true`, startup verifies metadata for the selection and defers new archive downloads until clients request them.
- `revalidateIntervalMinutes` sets how long Miopa can reuse a successful check of a cached release. Use a whole number from 0 to 5 (default 5). Set it to `0` to check on every request.
- `offlineGraceHours` limits offline use to a whole number of hours from 0 to 72 (default 72), measured from the last successful check of each version. Set it to `0` to disable offline use.
- Miopa stores archives in the user's cache outside the project. Set `MIOPA_RELEASE_CACHE_DIR` to an absolute directory to choose the location. The config path, package name, repository and asset pattern identify the cache. Miopa prunes old archives after a successful update and keeps their checksums to detect replacements. [Changes to release availability](#what-happens-if-a-release-disappears) take precedence over retention settings.

For a private repository, set up read access before starting Miopa. [Authenticate to a private release repository](#authenticate-to-a-private-release-repository)

If the local configuration sends a scope to a registry, assign the exact name to `"local"` in `packageSources`. Miopa rejects assignments that conflict with the shared policy.

For the default `enforce` mode, create `miopa.allowlist.json` with `{"packages": {}}` for a local-only setup. Start Miopa, set `registry=http://127.0.0.1:4873/` in the consumer project's `.npmrc`, and run `npm install @company/tool`. Use `miopa doctor @company/tool` to check the route. Miopa reserves this name locally in every mode, even before the first download. If a sync fails, Miopa warns and continues checking other packages. By default, restart Miopa to pick up newly published versions.

## Fetch missing releases during installation

Set `onDemand` to `true` for each package that needs older versions or releases published while Miopa is running. The default is `false`. Startup selects the same versions with either setting. For example, two dependencies can require `@framework/core` 1.x and 2.x in the same installation.

```json
{
  "packageSources": { "@company/*": "local", "@framework/*": "local" },
  "githubReleases": {
    "@framework/core": {
      "repository": "company/framework-core",
      "assetPattern": "core-*.tgz",
      "versionRange": "1.x || 2.x",
      "keepLatest": 3,
      "onDemand": true
    }
  }
}
```

Register each internal dependency under its own exact name in `githubReleases` or import it locally. The scope rules above also keep unregistered names in those scopes off public npm. Point the consumer's `registry` at Miopa and run `npm install`, `npm ci` or `pnpm install --frozen-lockfile` as usual. No sync command is required.

- When a client asks for a version list, Miopa checks GitHub for stable releases matching `versionRange` or `keepVersions`. For versions without a local archive, it reads the [release metadata](#publish-and-refresh-release-metadata) if available. npm or pnpm chooses a version from the returned manifests. Even a frozen pnpm install can request this list.
- New Miopa URLs include the version and SHA-512. A direct request from `npm ci` can fetch just the locked version on a cache miss. Standard paths such as `/@framework/core/-/core-1.6.0.tgz` also work if routed to this proxy. Digest-only URLs under `/-/miopa-local/` may require scanning candidates. Use `miopa doctor --project ./app --server-dir ./gate` to check for lockfile URLs that bypass Miopa. Miopa does not rewrite lockfiles or follow arbitrary URLs.
- Before listing a version without a local archive, Miopa checks that GitHub still lists the matching asset with the expected size and SHA-256.
- Downloads use the startup verification rules. Before going offline, add older versions to `keepVersions`. If both `onDemand` and `requireAttestation` are enabled, also request each archive through Miopa while online. Only verified archives within the offline grace period are available during an outage. Miopa never falls back to the public registry for these packages.

## Verify an immutable release

Before publishing, check the final archive and its metadata with `miopa release verify`. Attach **both** files to the draft and publish an [immutable release](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases). Once published, its assets cannot be amended. If an immutable release lacks metadata, publish a corrected version.

For consumers, install a GitHub CLI that supports [`gh release verify`](https://cli.github.com/manual/gh_release_verify) on PATH and [authenticate to GitHub.com](#authenticate-to-a-private-release-repository), even for a public release. Check access in the actual repository first. To require verification for `@framework/core`, add `"requireAttestation": true` next to `"onDemand": true` in its mapping. Restart after local changes. To require verification for [all shared mappings](./shared-policy.md#share-github-releases-mappings), set `sharedPolicy.requireAttestation` to `true` on each machine.

Miopa matches GitHub's verified release statement against the repository, release ID, tag, tag commit and SHA-256 of both the `.tgz` and `.tgz.metadata.json`. It checks the metadata against the listed archive. This establishes which files belong to a release. It does not identify the build workflow or certify the safety of the code.

- With both options enabled, startup and version listings fetch evidence and metadata without downloading new archives. Miopa checks the actual bytes and manifest on a package request. To test downloads without installing or populating the cache, use `check --verify-archives`.
- The server can reuse a matching verified release and metadata. Offline use also requires a valid access grant and cached bytes. Existing access checks and emergency suspensions still apply. To fetch fresh evidence use `miopa refresh`.
- Missing or conflicting evidence prevents distribution, including from a warm cache. A loose or imported copy of **any** version of the same package conflicts with the requirement. Miopa never sends the reserved name to public npm. See [preview verification requirements](./verification.md#preview-verification-requirements) before enabling this option.

## Publish and refresh release metadata

Use `generate-metadata` and `refresh` to manage release metadata. Existing `onDemand` configurations use the new metadata automatically.

**Publishers** can attach one small JSON file per archive so that listing older versions does not download every `.tgz`. Generate it from the final archive after packing and naming it. If you use a shared policy, check the files before uploading them to GitHub.

For this example, pack `@framework/core@1.6.0`, rename the archive to `dist/core-1.6.0.tgz` and save the following shared policy as `miopa.policy.json`. Keep `keepLatest` in the workstation configuration. The upload step assumes a draft release for `v1.6.0` already exists.

```json
{
  "schemaVersion": 1,
  "revision": 1,
  "githubReleases": {
    "@framework/core": {
      "repository": "company/framework-core",
      "assetPattern": "core-*.tgz",
      "versionRange": "1.x"
    }
  }
}
```

```bash
miopa generate-metadata dist/core-1.6.0.tgz || exit 1
miopa release verify ./dist --tag v1.6.0 --repository company/framework-core --policy-file ./miopa.policy.json --json || exit 1
# After verification succeeds, attach both files to the draft release.
gh release upload v1.6.0 dist/core-1.6.0.tgz dist/core-1.6.0.tgz.metadata.json --repo company/framework-core
```

By default, `release verify` reads only local files. The manifest and sidecar must contain UTF-8 JSON with unique keys. It checks the stable tag (`v1.6.0` or `1.6.0`), package name, allowed versions, filename pattern, hashes and complete manifest including dependencies. A directory represents one release. Include a matching archive and JSON for every eligible package from that repository. Miopa checks direct children only and rejects ambiguous matches and orphaned JSON files. To check a single pair, pass the `.tgz` instead of the directory. Set `--repository` in CI to catch a wrong destination. Otherwise Miopa infers it from the mappings.

The command returns 0 on success, 1 for an invalid release and 2 for invalid arguments, policy or input path. With `--json`, inspect `packages` for per-file results or `error` for an input error. The local check alone does not confirm GitHub permissions or an actual upload.

### Compare the published files with the build

Keep the exact files you uploaded. After publishing the stable release, run this in the publisher's CI job with read access to the release.

```sh
miopa release verify ./dist --tag v1.6.0 --repository company/framework-core --policy-file ./miopa.policy.json --published --json
```

If any local check fails, Miopa marks the affected entries `FAIL` and the remaining entries `SKIPPED`. It exits with code 1 without contacting GitHub.

Once all local checks pass, Miopa looks up the exact tag, downloads the selected archive and its `.tgz.metadata.json` and compares both sizes and SHA-256 digests with the local pair. Even a change to JSON whitespace changes the digest. With `requireAttestation: true`, Miopa also checks the [release attestation](#verify-an-immutable-release). It never substitutes cached content or contacts an npm registry. No consumer lockfile is needed. Use a directory for all eligible packages or a single `.tgz` for one pair. Run `--check-dependencies` and `--projects` separately before publishing.

- **0** means all requested pairs matched for the current GitHub identity. Each successful `packages[].published` contains `tag`, `releaseId`, `archiveDigest`, `metadataDigest` and `attestationVerified`. A false attestation flag means the mapping did not require a proof. Test consumer access and installation separately.
- **1** means a known failure, such as a missing stable tag, conflicting tags (`v1.6.0` and `1.6.0`), ambiguous assets, mismatched bytes or invalid proof. Check `reasonCode` and `suggestions` before publishing a correction at a new version.
- **2** means an incomplete check, including access denial, rate limits or an unreachable API. Check the credentials and retry verification. A private-repository 404 alone does not prove that an asset is missing.

### Check internal dependencies before publishing

```sh
miopa release verify ./dist --tag v1.6.0 --repository company/framework-core --policy-file ./miopa.policy.json --check-dependencies --json
```

Miopa follows direct and transitive internal dependencies after the local files pass. For example, if the proposed UI needs `core` and the published `core` needs a missing `common`, the report shows the entire path.

```text
FAIL dependencies @team/ui@3.0.0 -> @team/core@2.1.0 -> @team/common@^1
  GITHUB_RELEASE_MISSING  No matching published release.
  - Check the published stable release and tag with the owner or select an available approved version.
```

Use a trusted shared policy and grant read access to the mapped GitHub repositories. For either online option, include all packages sharing this repository and tag in the release directory. Miopa checks published tags even for a dependency you plan to publish together. Two tags such as `1.6.0` and `v1.6.0` make that version ambiguous.

Miopa queries only repositories needed to check assigned dependencies or locked versions. If it sees the proposed tag in the target repository, the published archives and metadata must match the local files by name, size and SHA-256. A mismatch gives `RELEASE_TAG_CONFLICT` and invalidates the simulation. Publish changed files under a new version. An offline check or a check that never needs the target repository cannot detect a tag conflict.

- Miopa follows npm aliases and checks assigned `dependencies`, `optionalDependencies` and `peerDependencies`. It skips development dependencies and unassigned names. Use a boolean for `peerDependenciesMeta.<name>.optional`. The string `"false"` is invalid. A local or registry assignment without a GitHub mapping needs separate review.
- For each matching stable version available on a fresh workstation, Miopa reads the verified local manifest or downloads its `.tgz.metadata.json`. It checks the sidecar against GitHub's size and SHA-256, then checks the package identity and archive details. A missing sidecar gives `REVIEW` by default and `FAIL` when that dependency requires a release attestation. A corrupt sidecar gives `FAIL`. Check attestations for the proposed files after publication.
- Different outcomes across eligible versions require review. Miopa leaves version resolution to npm and pnpm. When a dependency path revisits the same name and version, it stops that path and marks `cycle`. It still checks other branches.

The JSON `dependencies` array includes `dependencyPath` from the proposed package to each result. Each step identifies the package by `name` and, when resolved, `version`. Dependency steps include `kind`, `optional`, and the requested `range` and `alias` when applicable. Problems include `reasonCode` and `suggestions`. Inspect the deepest failing path first. A required `FAIL` or `REVIEW` returns 1. Findings through optional dependencies give `WARN` and allow success. Access errors or incomplete checks take precedence and return 2. Miopa limits inspection to 64 dependency levels, 10,000 dependency results and 32 MiB of remote metadata per run.

### Check which projects could lose access after publication

```sh
miopa release verify ./dist --tag v1.6.0 --repository company/framework-core --policy-file ./miopa.policy.json --projects ./miopa.projects.json --json
```

Use the [same list of npm and pnpm lockfiles](./shared-policy.md#review-several-projects-together) as `release impact`. Each path is relative to the list. You can also add `--check-dependencies` to the same command.

Suppose a project locks `@framework/core@1.5.0`. With startup-only sync for `1.x`, publishing `1.6.0` can leave a fresh machine without `1.5.0` even when the old release remains on GitHub. Look for `LOST` with `GITHUB_NOT_SELECTED`. Check whether the policy should retain `1.5.0` in `keepVersions` or allow eligible downloads with `onDemand`. Increasing `keepLatest` alone does not fetch older versions.

Miopa compares the current listings with the proposed tag added, under the same policy and with an empty GitHub archive cache. Only registry entries for packages in this release count. In JSON, each entry in `projects[].packages` includes the locked version, `before.status`, `after.status` and `change`. Read `reasonCode`, `reason` and `suggestions` under each affected side. If an archive was missing before publication and later falls outside startup selection, adding it to `keepVersions` alone cannot restore it.

| Change | Meaning |
| --- | --- |
| `LOST` | A previously available version becomes unavailable. The project counts toward `summary.affected` and the command returns 1. |
| `GAINED` / `UNCHANGED` | The version becomes available or stays available. |
| `EXISTING` | The version was already unavailable. This alone does not fail the command. |
| `UNKNOWN` | GitHub could not be checked. This or an unreadable lockfile gives an error for that project. Other projects still run. Exit code 2 takes precedence. |

`AVAILABLE` means the release selection and asset listings allow the version. Miopa checks the strongest supported lockfile integrity against the local candidate, including when the published digest identifies the same archive. For other remote archives only the listed SHA-256 is available. This simulation does not inspect client routes or prove an installation will work. Neither option contacts npm, fetches remote tarballs, executes package scripts or writes the projects, policy or Miopa cache. After publication, use `miopa check --fresh-github --verify-archives` in a consuming project to verify the actual downloads.

### Add metadata to an existing release

The filename must match the archive name exactly, including `.tgz`, followed by `.metadata.json`. To add metadata to an existing **mutable** release, use its original archive and upload only the JSON. The generator refuses to overwrite a different file. The UTF-8 JSON (up to 1 MiB) contains `schemaVersion: 1`, the normalized package manifest including dependencies, and the archive's name, size, SHA-256 and SHA-512 integrity. Review the manifest before sharing it.

With `onDemand: true` and the default `requireAttestation: false`, startup still fetches the latest matching archive and those selected by `keepVersions`. For other versions, Miopa downloads only missing, changed or damaged metadata. The SQLite cache survives restarts and ordinary archive eviction. `keepLatest` limits retained archives. If a release has no JSON, Miopa inspects its archive and caches the result. The first lookup can still download every such archive. Requiring attestations disables this fallback.

Only use publishers you trust. Clients see the dependencies before the archive arrives. Miopa checks the JSON against GitHub's SHA-256 and the archive's identity. It verifies the actual manifest and SHA-512 before serving the archive. Invalid JSON excludes that candidate without falling back to the archive. Once a mismatch is known, Miopa rejects the same pair of files even after a restart.

To check availability immediately, run one of the following commands from Miopa's working directory with the same configuration, cache and GitHub credentials. The first checks all packages in `githubReleases`. The second checks just one. Miopa can be running or stopped.

```bash
miopa refresh
miopa refresh @framework/core --config ./miopa.config.json
```

With `onDemand: true`, `miopa refresh` fetches all eligible JSON files again, even if unchanged. Without an attestation requirement it can inspect a retained or downloaded archive when JSON is missing. With `onDemand: false`, it checks existing entries only. When evidence is required, both modes recheck the attestation and metadata. A failed refresh keeps previous metadata unless the rules below require removal. A failed verification can also suspend access until verification succeeds. The command continues with other packages and exits with an error if any failed.

## What happens if a release disappears?

Miopa checks GitHub at startup and periodically while running, even with `onDemand: false`. It also rechecks stale results before listing a version or serving its archive. This includes `GET` and `HEAD` requests to URLs in a lockfile.

- If a release or its `.tgz` disappears, Miopa removes that version from the list and stops serving its archive. Private repositories can return `404` when credentials lack access. Miopa checks the release list with the same credentials to distinguish a missing file from lost access.
- If GitHub denies access to the repository, Miopa removes all versions from that repository in the current configuration's release cache. If Miopa cannot confirm repository access, it suspends delivery of all packages from that repository, even when a `404` on a new release prompted the check. The suspension survives restarts until Miopa confirms access.
- During a network outage, GitHub server error or API rate limit, `miopa start` may serve a verified local copy within the grace period. Restarting Miopa, changing settings or using the cache cannot extend the deadline. [Temporary installs with `miopa run`](./getting-started.md#install-during-a-github-outage) stop on API rate limits even with `--allow-cached-github`.

When GitHub limits requests, the running Miopa process pauses new API calls with the affected credentials. A limit on anonymous requests pauses anonymous calls. Miopa follows `Retry-After`. If that header is absent and the remaining quota is zero, Miopa waits until `X-RateLimit-Reset`. Without a usable retry time, it waits one minute initially and doubles the delay on repeated limits up to one hour. The offline deadline still applies.

Miopa removes cached archives and metadata when a release is withdrawn, its archive's SHA-256 changes or its offline grace period expires. This applies even to `keepVersions`. Miopa keeps the original archive digest to detect replacements. A later download of the same version must match it.

With `offlineGraceHours: 0`, Miopa removes the affected cache entries as soon as an outage prevents revalidation. When upgrading from 0.2.0, start Miopa online. Older cache entries lack a recorded check time and cannot be used offline until verified.

Miopa stores a one-way hash of the GitHub token with each successful check in its local database. After changing credentials, start Miopa online so it can check each version with the new credentials before you use the cache offline.

These checks cover the GitHub Releases cache managed by Miopa. They do not remove manual imports, files in `--local-dir`, packages already installed in `node_modules`, or npm and pnpm caches. Withdrawals take effect when Miopa next checks GitHub. To recover a removed version after restoring access, restart Miopa or request it again with `onDemand: true`.

## Authenticate to a private release repository

Run these steps on the machine and under the account that starts Miopa. Replace `company/tool` with the `repository` from your configuration. Public releases support anonymous reads except when verifying attestations.

**With GitHub CLI.** Install the CLI, then sign in with a GitHub account that can read the repository. If you are already signed in, start with the second command. The last command lists release tags and checks read access to this particular repository. [GitHub CLI installation](https://cli.github.com/) · [CLI sign-in](https://cli.github.com/manual/gh_auth_login)

```sh
gh auth login --hostname github.com --web
gh auth status --hostname github.com --active
gh api --hostname github.com repos/company/tool/releases --jq '.[].tag_name'
```

**With a token.** In GitHub Settings, open **Developer settings → Personal access tokens → Fine-grained tokens** and generate a token. Select the repository's owner under **Resource owner**, choose the repository under **Only select repositories**, and grant **Contents** read-only access. If the organization requires approval, wait for approval before using the token. [Create a fine-grained token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens#creating-a-fine-grained-personal-access-token) · [Release asset permissions](https://docs.github.com/en/rest/releases/assets#get-a-release-asset)

Enter the token at the hidden prompt in the shell that will start Miopa. The following commands set `GH_TOKEN` for that session and check that GitHub returns HTTP 200. For unattended startup, supply the variable through the launcher's secret store.

In PowerShell, run

```powershell
$env:GH_TOKEN = [Net.NetworkCredential]::new('', (Read-Host 'GitHub token' -AsSecureString)).Password
$headers = @{ Authorization = "Bearer $env:GH_TOKEN" }
(Invoke-WebRequest -UseBasicParsing -Headers $headers -Uri 'https://api.github.com/repos/company/tool/releases?per_page=1').StatusCode
```

In Bash, run

```bash
read -rsp 'GitHub token: ' GH_TOKEN
printf '\n'
export GH_TOKEN
printf 'Authorization: Bearer %s\n' "$GH_TOKEN" |
  curl --header @- --silent --show-error --fail --output /dev/null --write-out '%{http_code}\n' \
    'https://api.github.com/repos/company/tool/releases?per_page=1'
```

Then run `miopa start` in that environment. Miopa uses the first available credential from `GH_TOKEN`, `GITHUB_TOKEN` and finally the GitHub CLI login for github.com. If a token has expired, update or unset it before retrying, as it takes precedence over the CLI login. Keep the token out of project files and the consumer's `.npmrc`. A 401 calls for checking the token. For a 403 or 404, check the repository name, the account's access, token permissions, and any pending organization approval. Run `miopa doctor --check-github` to test the configured sources with the same credentials as Miopa. [GitHub REST API troubleshooting](https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api)
