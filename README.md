# Miopa

Miopa is a local proxy for npm and pnpm. It records which packages clients fetch and can restrict access to specific versions. The same rules apply to packages fetched by `npx` and `npm exec`. The proxy can serve local npm archives and fetch upstream packages without caching them on disk.

[Japanese](./README.ja.md) · [Changelog](./CHANGELOG.md)

The package and CLI are both named `miopa`. Use Node.js 24 or later.

## Installation

Once the first stable Miopa release is available on npm, check that the package links to [iwizsophy/miopa](https://github.com/iwizsophy/miopa). Then install it with `npm install --global miopa` and run `miopa --help`.

Before the first release, build an archive in the repository root.

```bash
npm ci
npm pack
```

Install the file printed by `npm pack`, or download the matching `.tgz` from [GitHub Releases](https://github.com/iwizsophy/miopa/releases). For a download, compare the file's SHA-256 with the release notes before installing. Replace `X.Y.Z` with the version in the filename.

```bash
npm install --global ./miopa-X.Y.Z.tgz
miopa --help
```

For a project installation, omit `--global` and run `npx miopa` in that project after installation. To run from source, use `npm run build` and pass the absolute path to `dist/cli.js` to Node.js.

### Try a prerelease

In [GitHub Releases](https://github.com/iwizsophy/miopa/releases), choose a release marked **Pre-release**. Download the `.tgz` in the browser or use GitHub CLI. Replace `X.Y.Z-dev.RUN_ID` with the version shown in the release. Run these commands in a new directory and compare the printed SHA-256 with the release notes before installing.

```bash
gh release download vX.Y.Z-dev.RUN_ID --repo iwizsophy/miopa --pattern "miopa-X.Y.Z-dev.RUN_ID.tgz"
node -e "console.log(require('node:crypto').hash('sha256',require('node:fs').readFileSync(process.argv[1])))" miopa-X.Y.Z-dev.RUN_ID.tgz
npm install ./miopa-X.Y.Z-dev.RUN_ID.tgz
./node_modules/.bin/miopa --help
```

A local install keeps your global CLI intact. The browser download needs no npm credentials or registry changes. The metadata file is for registry clients. Miopa's automatic GitHub Releases sync skips prereleases.

## Set up an existing project

From the consumer project, preview the files first. Replace `company/npm-policy` with your trusted GitHub repository, or omit `--policy` for local settings only. For a private repository, sign in with `gh auth login` or supply `GH_TOKEN` with read access to Contents. Keep credentials out of the files below.

```sh
miopa init --policy company/npm-policy
miopa init --policy company/npm-policy --write
miopa doctor --setup
```

`init` uses the installed npm or pnpm client to find the workspace root. Use `--project <dir>` or `--manager npm|pnpm` to select the project or client. The server directory defaults to the root. If npm selects a global installation or an unrelated directory, Miopa stops. Check `npm_config_global` and `npm_config_location` and retry from the workspace root. To keep server credentials and upstream registries separate, use an existing directory such as `--server-dir ../gate` for both commands and start Miopa there.

| File | Initial setting |
| --- | --- |
| Server `miopa.config.json` | `enforce` mode and the optional shared repository |
| Server `miopa.allowlist.json` | Empty local list. Review grants for registry dependencies, including grants from a shared policy. |
| Client root `.npmrc` | `registry=http://127.0.0.1:4873/` |

Only `--write` creates files. If any target already exists, review the proposed fields and merge them manually. Miopa also refuses creation when `MIOPA_CONFIG`, `MIOPA_MODE`, `MIOPA_HOST`, `MIOPA_PORT` or `MIOPA_ALLOWLIST` is set. Exit code 1 means creation was refused. On an I/O error (2), check the list of files already created. For approved public versions, see the allowlist instructions in Quick Start.

### Find a registry override

```sh
miopa doctor --plan
miopa doctor @team/core --plan --json
```

For example, a user-level `@team:registry` can override a project default. The plan shows the effective setting and proposes an entry for that scope at the workspace root. An environment or command-line override requires a change there. For pnpm, check `registries` in `pnpm-workspace.yaml` as well. When the client only exposes the effective setting, Miopa leaves the source unspecified. Preserve any private upstream mapping in the server configuration before changing a shared `.npmrc`.

If npm rewrites an archive URL with `replace-registry-host`, the default `registry` applies to that URL even when the package has its own scope mapping. Check the suggested registry before regenerating the lockfile. For a wildcard listener, use the loopback address in the plan or supply a reachable `--gate-url`.

`findings` describes current routes. `changes` lists proposed edits. `remaining` shows what still needs attention if those settings take effect, such as direct Git dependencies or fixed archive URLs. Review the source before regenerating a lockfile. Re-run the diagnostic after editing. The plan is local and requires a valid cached copy if a shared policy is configured. Use `--setup` before the first sync.

### Check a new workstation or CI runner

```sh
miopa doctor --setup --json
miopa doctor --setup --check-npm --require-running
```

`--setup` checks Node.js and the selected client, credentials and live GitHub listings where configured, the routing plan, and locked versions with an empty GitHub archive cache in mind. It uses the same verified policy and listings throughout. `REMOTE` means listed on GitHub. Archive contents still require `miopa check --verify-archives`. With a public release waiting period, review source assignments before adding `--check-npm` to allow publication date lookups. A required date that cannot be checked produces an error.

If no lockfile exists, `lockStatus` is `SKIPPED`. Run the check again after generating the lockfile. When only some per-project pnpm lockfiles are missing, `missingLockDirs` lists the affected directories and the check exits with code 2. The local status probe can report `UNCONFIRMED` before startup. Run `miopa start` in the server directory and repeat with `--require-running` to make that result an error. For a running instance, Miopa checks delivery and compares the applied shared revision and content with GitHub.

Use one of `--plan`, `--setup` or `--check-github` at a time. `--setup` covers the entire project. Both new diagnostics leave files and caches unchanged. Exit codes reflect current conditions, even when proposed edits would resolve every finding. Code 0 means no blocking findings in the checks performed, 1 means action is needed, and 2 means a required check could not finish. Use `--json` with `init`, `doctor --plan` or `doctor --setup` for automation.

## Quick Start

1. **Record a package install.** Start the server in the directory where you want to keep the log and allowlist.

   ```bash
   miopa start --mode record --log-file ./miopa.log.jsonl
   ```

   In another terminal, use a new, empty directory and a fresh npm cache for this example. If npm reuses an installed or cached package, Miopa may never see the archive request. For an existing project with a lockfile, you can skip to step 2. Stop the server with Ctrl+C after the install.

   ```bash
   npm init -y
   npm install is-number@7.0.0 --registry http://127.0.0.1:4873/ --cache ./.npm-cache
   ```

2. **Generate an allowlist.** In the server's directory, run this command.

   ```bash
   miopa generate-allowlist --logs ./miopa.log.jsonl --out ./miopa.allowlist.json
   ```

   If you already have a `package-lock.json`, `npm-shrinkwrap.json`, or `pnpm-lock.yaml`, you can generate the allowlist before recording any traffic. This example looks for the npm lockfile in the server's working directory. If it's in the client project, pass its path to `--lockfile`.

   ```bash
   miopa generate-allowlist --lockfile ./package-lock.json --out ./miopa.allowlist.json
   ```

   These two commands write immediately. For an existing list, [review the changes first](#review-an-allowlist-before-saving). If several projects share it, [combine their lockfiles](#combine-projects-in-one-allowlist).

   To route installs through Miopa while creating a lockfile, start it with `miopa start --mode through` and point npm at it as in step 1. This mode skips the local allowlist and audit logs. Any shared policy still applies. Stop the server before continuing to step 3.

3. **Apply the allowlist.** Review the `generated` versions and hashes and add any `manual` rules you need. Run the following in the server's directory. Clients continue using the same registry URL.

   ```bash
   miopa start
   ```

For a single frozen install, skip the separate `miopa start` in step 3 and [run Miopa for that install](#check-and-install-with-a-temporary-registry).

The default mode is `enforce`. It reads `./miopa.allowlist.json` from the current directory. Use `--allowlist <path>` to select another file. For `start`, command-line options take precedence over `MIOPA_*` environment variables, followed by `./miopa.config.json` and the built-in defaults.

In `enforce` mode, the allowlist also covers upstream downloads of Miopa itself through `npx` and `npm exec`. To fetch Miopa from an internal registry, assign the name `miopa` to that registry in `packageSources` and pin the version in the allowlist. Miopa stops at startup if it finds unknown keys in `miopa.config.json` or invalid command options.

Before installing internal packages, configure their sources in Miopa and run `miopa doctor` in the consuming project to check the routing.

The server listens on `127.0.0.1:4873` by default. Use `--host`, `--port`, and `--expose-request-id-header` when you need to change the bind address or expose `x-miopa-request-id` for debugging.

## Limit new releases and block known npm malware

Add the following to the server's `miopa.config.json` and restart Miopa. This example waits 72 hours after each version is published. Even after that, Miopa blocks versions listed as malicious in the OSV npm export.

```json
{
  "security": {
    "releaseAge": { "minimumDays": 3 },
    "malware": { "enabled": true }
  }
}
```

To try this without a local allowlist, run `miopa start --mode record`. All security checks are off by default. Include only the checks you want to enable.

- **Waiting period.** `minimumDays` is a nonnegative integer. Each day is 24 hours. A positive value also blocks versions with missing or invalid publication times. For an urgent fix, add `"exclude": ["@example/core@1.2.3"]` inside `releaseAge`. Each exception waives only the age check for that exact version.
- **Malware.** Miopa checks active `MAL-` reports in the [OSV npm export](https://google.github.io/osv.dev/data/). This check covers known malware. It cannot rule out new threats or detect general vulnerabilities. Add `"action": "warn"` inside `malware` to log a warning when fetching a flagged archive and permit the download. The default is `"block"`.

These checks apply to the upstream host `registry.npmjs.org` in all modes including `through`. In `enforce`, the allowlist must also permit the version. Local archives, GitHub Releases, internal registries and mirrors on other hosts are outside the policy.

Miopa filters versions before resolution and checks the archive again before fetching it. If a lockfile pins a blocked version, the download fails. Miopa cannot control client cache hits or downloads that bypass the proxy. Use `miopa doctor` to check your routes.

### Update the OSV database

On first use, Miopa downloads the npm export (several hundred MB) and builds a per-user SQLite database. It checks for changes hourly and normally fetches only added or modified reports. Miopa sends no package names or registry credentials to OSV.

```bash
miopa update-osv
miopa update-osv --full
```

The first command checks for updates immediately. Use `--full` to rebuild from the entire export. To change the storage directory, set `MIOPA_OSV_CACHE_DIR` to the same absolute path for both the server and the update command.

The default `malware.refreshHours` is 1 and `malware.maxAgeHours` is 24. If an update fails, Miopa keeps using the last successful snapshot until it expires. With no usable snapshot, even `warn` returns HTTP `503` for public npm downloads. Check connectivity and run `miopa update-osv`. See the [policy and recovery guide](./OSV.md) for details.

### Emergency blocks and decision reports

Add `"denylist": { "example-package": "*", "@example/core": ">=2.0.0 <2.1.5" }` inside `security` and restart Miopa. Use exact package names and nonempty SemVer ranges. Ranges include prereleases. This example blocks every public version of `example-package` and the specified range of `@example/core`. Allowlist matches and waiting-period exceptions do not override a block.

```bash
miopa explain @example/core@2.0.0 --mode record
```

Use an exact version and the same options as the server. Miopa displays the source, policy checks, any remaining wait and the final decision. It reads the local OSV database and requests only public npm metadata if a publication time is needed. It indexes configured local archives but does not download anything to check availability. A local source can be allowed even if the requested version is missing. Use `miopa check` to test a locked version. Exit codes are 0 for allow, 1 for block and 2 for an incomplete check.

### Check for malware reported after a download

When OSV is enabled locally, `record` and `enforce` retain public npm downloads for 30 days. Set `security.malware.historyDays` to 0 to stop recording new entries. `through` does not save downloads. Each successful OSV update checks retained versions and warns on standard error about newly matching reports. The local history stores names, versions, expiry and report IDs. Projects sharing the same OSV cache also share this history.

```bash
miopa scan --history
miopa scan --logs ./miopa.log.jsonl --lockfile ./package-lock.json
miopa scan --lockfile ./pnpm-lock.yaml --server-dir ../gate
```

Supply one or more inputs. The scan uses the local OSV snapshot without network access and shows which inputs contained each affected version. For a lockfile with no explicit registry or with a Miopa URL, use the same routing as the server. In the example, `--server-dir ../gate` reads the server configuration and `.npmrc` from `../gate`, while input paths remain relative to the current directory. Without this option, Miopa uses the directory containing an explicit `--config` or `MIOPA_CONFIG` file, or the current directory if neither is set.

A match does not establish that the code ran. Exit codes are 0 for no known matches, 1 for matches and 2 for an incomplete check. Run `miopa update-osv` first if the database is missing or expired.

## Register an internal package from a local archive

In the directory where you run Miopa, register an archive made with `npm pack`. If Miopa is already running, restart it after the import to apply the new rule.

```sh
miopa import ./axios-helpers-1.26.0.tgz
miopa start
```

The default `enforce` mode requires an allowlist. For local-only use, put `{"packages": {}}` in `miopa.allowlist.json` before starting. Set `registry=http://127.0.0.1:4873/` in the consumer project's `.npmrc`. You can then run `npm install axios-helpers` or `npm install axios-helpers@1.26.0`. Miopa reads the name and version from `package/package.json` inside the archive. Every version of that name resolves exclusively to local archives in all three modes. If the requested version is unavailable locally, the install fails without querying a registry.

Miopa rejects names npm cannot install, such as `node_modules`. If an archive uses a legacy mixed-case name, Miopa advertises its lowercase name and serves the original archive bytes.

Miopa saves the archive and its SHA-512 together in `miopa.config.json.imports/`. If you use `--config` or `MIOPA_CONFIG`, use the same configuration for `import` and `start`. The store sits beside that file with `.imports` appended to its name. Copy or back up the entire store with the configuration to preserve both the packages and their source assignments. A running proxy picks up registrations on restart.

Repeating an import with identical bytes succeeds. Different bytes for the same name and registry version are rejected. If you start with `--local-dir`, pass the same option when importing. Miopa checks that directory against the incoming archive and previously registered versions before saving anything. If the name or its scope already selects a registry through `packageSources` or a server-side `@scope:registry`, import reports the conflicting rule. For an exception consistent with any shared policy, set its exact name to `"local"` in `packageSources` before importing.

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

### Fetch missing releases during installation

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

### Verify an immutable release

Before publishing, check the final archive and its metadata with `miopa release verify`. Attach **both** files to the draft and publish an [immutable release](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases). Once published, its assets cannot be amended. If an immutable release lacks metadata, publish a corrected version.

For consumers, install a GitHub CLI that supports [`gh release verify`](https://cli.github.com/manual/gh_release_verify) on PATH and [authenticate to GitHub.com](#authenticate-to-a-private-release-repository), even for a public release. Check access in the actual repository first. To require verification for `@framework/core`, add `"requireAttestation": true` next to `"onDemand": true` in its mapping. Restart after local changes. For shared mappings you can also set `sharedPolicy.requireAttestation` on each machine.

Miopa matches GitHub's verified release statement against the repository, release ID, tag, tag commit and SHA-256 of both the `.tgz` and `.tgz.metadata.json`. It checks the metadata against the listed archive. This establishes which files belong to a release. It does not identify the build workflow or certify the safety of the code.

- With both options enabled, startup and version listings fetch evidence and metadata without downloading new archives. Miopa checks the actual bytes and manifest on a package request. To test downloads without installing or populating the cache, use `check --verify-archives`.
- The server can reuse a matching verified release and metadata. Offline use also requires a valid access grant and cached bytes. Existing access checks and emergency suspensions still apply. To fetch fresh evidence use `miopa refresh`.
- Missing or conflicting evidence prevents distribution, including from a warm cache. A loose or imported copy of **any** version of the same package conflicts with the requirement. Miopa never sends the reserved name to public npm. See [preview verification requirements](#preview-verification-requirements) before enabling this option.


### Publish and refresh release metadata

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

The command returns 0 on success, 1 for an invalid release and 2 for invalid arguments, policy or input path. With `--json`, inspect `packages` for per-file results or `error` for an input error. A pass does not confirm GitHub permissions or an actual upload.

#### Check internal dependencies before publishing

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

- Miopa follows npm aliases and checks assigned runtime, optional and peer dependencies. It skips development dependencies and unassigned names. Use a boolean for `peerDependenciesMeta.<name>.optional`. The string `"false"` is invalid. A local or registry assignment without a GitHub mapping needs separate review.
- For each matching stable version available on a fresh workstation, Miopa reads the verified local manifest or downloads its `.tgz.metadata.json`. It checks the sidecar against GitHub's size and SHA-256, then checks the package identity and archive details. A missing sidecar gives `REVIEW` by default and `FAIL` when that dependency requires a release attestation. A corrupt sidecar gives `FAIL`. Check attestations for the proposed files after publication.
- Different outcomes across eligible versions require review. Miopa leaves version resolution to npm and pnpm. When a dependency path revisits the same name and version, it stops that path and marks `cycle`. It still checks other branches.

The JSON `dependencies` array includes `dependencyPath` from the proposed package to each result. Each step identifies the package by `name` and, when resolved, `version`. Dependency steps include `kind`, `optional`, and the requested `range` and `alias` when applicable. Problems include `reasonCode` and `suggestions`. Inspect the deepest failing path first. A required `FAIL` or `REVIEW` returns 1. Findings through optional dependencies give `WARN` and allow success. Access errors or incomplete checks take precedence and return 2. Miopa limits inspection to 64 dependency levels, 10,000 dependency results and 32 MiB of remote metadata per run.

#### Check which projects could lose access after publication

```sh
miopa release verify ./dist --tag v1.6.0 --repository company/framework-core --policy-file ./miopa.policy.json --projects ./miopa.projects.json --json
```

Use the [same list of npm and pnpm lockfiles](#review-several-projects-together) as `release impact`. Each path is relative to the list. You can also add `--check-dependencies` to the same command.

Suppose a project locks `@framework/core@1.5.0`. With startup-only sync for `1.x`, publishing `1.6.0` can leave a fresh machine without `1.5.0` even when the old release remains on GitHub. Look for `LOST` with `GITHUB_NOT_SELECTED`. Check whether the policy should retain `1.5.0` in `keepVersions` or allow eligible downloads with `onDemand`. Increasing `keepLatest` alone does not fetch older versions.

Miopa compares the current listings with the proposed tag added, under the same policy and with an empty GitHub archive cache. Only registry entries for packages in this release count. In JSON, each entry in `projects[].packages` includes the locked version, `before.status`, `after.status` and `change`. Read `reasonCode`, `reason` and `suggestions` under each affected side. If an archive was missing before publication and later falls outside startup selection, adding it to `keepVersions` alone cannot restore it.

| Change | Meaning |
| --- | --- |
| `LOST` | A previously available version becomes unavailable. The project counts toward `summary.affected` and the command returns 1. |
| `GAINED` / `UNCHANGED` | The version becomes available or stays available. |
| `EXISTING` | The version was already unavailable. This alone does not fail the command. |
| `UNKNOWN` | GitHub could not be checked. This or an unreadable lockfile gives an error for that project. Other projects still run. Exit code 2 takes precedence. |

`AVAILABLE` means the release selection and asset listings allow the version. Miopa checks the strongest supported lockfile integrity against the local candidate, including when the published digest identifies the same archive. For other remote archives only the listed SHA-256 is available. This simulation does not inspect client routes or prove an installation will work. Neither option contacts npm, fetches remote tarballs, executes package scripts or writes the projects, policy or Miopa cache. After publication, use `miopa check --fresh-github --verify-archives` in a consuming project to verify the actual downloads.

#### Add metadata to an existing release

The filename must match the archive name exactly, including `.tgz`, followed by `.metadata.json`. To add metadata to an existing **mutable** release, use its original archive and upload only the JSON. The generator refuses to overwrite a different file. The UTF-8 JSON (up to 1 MiB) contains `schemaVersion: 1`, the normalized package manifest including dependencies, and the archive's name, size, SHA-256 and SHA-512 integrity. Review the manifest before sharing it.

With `onDemand: true` and the default `requireAttestation: false`, startup still fetches the latest matching archive and those selected by `keepVersions`. For other versions, Miopa downloads only missing, changed or damaged metadata. The SQLite cache survives restarts and ordinary archive eviction. `keepLatest` limits retained archives. If a release has no JSON, Miopa inspects its archive and caches the result. The first lookup can still download every such archive. Requiring attestations disables this fallback.

Only use publishers you trust. Clients see the dependencies before the archive arrives. Miopa checks the JSON against GitHub's SHA-256 and the archive's identity. It verifies the actual manifest and SHA-512 before serving the archive. Invalid JSON excludes that candidate without falling back to the archive. Once a mismatch is known, Miopa rejects the same pair of files even after a restart.

To check availability immediately, run one of the following commands from Miopa's working directory with the same configuration, cache and GitHub credentials. The first checks all packages in `githubReleases`. The second checks just one. Miopa can be running or stopped.

```bash
miopa refresh
miopa refresh @framework/core --config ./miopa.config.json
```

With `onDemand: true`, `miopa refresh` fetches all eligible JSON files again, even if unchanged. Without an attestation requirement it can inspect a retained or downloaded archive when JSON is missing. With `onDemand: false`, it checks existing entries only. When evidence is required, both modes recheck the attestation and metadata. A failed refresh keeps previous metadata unless the rules below require removal. A failed verification can also suspend access until verification succeeds. The command continues with other packages and exits with an error if any failed.

### What happens if a release disappears?

Miopa checks GitHub at startup and periodically while running, even with `onDemand: false`. It also rechecks stale results before listing a version or serving its archive. This includes `GET` and `HEAD` requests to URLs in a lockfile.

- If a release or its `.tgz` disappears, Miopa removes that version from the list and stops serving its archive. Private repositories can return `404` when credentials lack access. Miopa checks the release list with the same credentials to distinguish a missing file from lost access.
- If GitHub denies access to the repository, Miopa removes all versions from that repository in the current configuration's release cache. If Miopa cannot confirm repository access, it suspends delivery of all packages from that repository, even when a `404` on a new release prompted the check. The suspension survives restarts until Miopa confirms access.
- During a network outage, GitHub server error or API rate limit, Miopa may serve a verified local copy within the grace period. Restarting Miopa, changing settings or using the cache cannot extend the deadline.

When GitHub limits requests, the running Miopa process pauses new API calls with the affected credentials. A limit on anonymous requests pauses anonymous calls. Miopa follows `Retry-After`. If that header is absent and the remaining quota is zero, Miopa waits until `X-RateLimit-Reset`. Without a usable retry time, it waits one minute initially and doubles the delay on repeated limits up to one hour. The offline deadline still applies.

Miopa removes cached archives and metadata when a release is withdrawn, its archive's SHA-256 changes or its offline grace period expires. This applies even to `keepVersions`. Miopa keeps the original archive digest to detect replacements. A later download of the same version must match it.

With `offlineGraceHours: 0`, Miopa removes the affected cache entries as soon as an outage prevents revalidation. When upgrading from 0.2.0, start Miopa online. Older cache entries lack a recorded check time and cannot be used offline until verified.

Miopa stores a one-way hash of the GitHub token with each successful check in its local database. After changing credentials, start Miopa online so it can check each version with the new credentials before you use the cache offline.

These checks cover the GitHub Releases cache managed by Miopa. They do not remove manual imports, files in `--local-dir`, packages already installed in `node_modules`, or npm and pnpm caches. Withdrawals take effect when Miopa next checks GitHub. To recover a removed version after restoring access, restart Miopa or request it again with `onDemand: true`.

### Authenticate to a private release repository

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

## Serve local packages with the public registry

Place archives produced by `npm pack` in a folder such as `./vendor/npm`. Choose how Miopa handles **other package names** from the public registry.

The table assumes no `security` or `sharedPolicy` settings. Both add restrictions in every mode.

| Public packages to offer | Server command |
| --- | --- |
| Versions allowed by `./miopa.allowlist.json` | `miopa start --local-dir ./vendor/npm --mode enforce` |
| All versions, with audit logging and integrity checks when the upstream provides `dist.integrity` | `miopa start --local-dir ./vendor/npm --mode record` |
| All versions, without audit logging or upstream integrity checks | `miopa start --local-dir ./vendor/npm --mode through` |

For example, this allowlist permits `is-number@7.0.0` from the upstream registry. In `enforce`, add rules for any upstream transitive dependencies you need. Placing an archive in the folder permits that local copy in all three modes. For a project that only needs local archives, use `{"packages": {}}` as the required allowlist in `enforce`.

```json
{ "packages": { "is-number": { "manual": [{ "kind": "pin", "value": "7.0.0" }], "generated": [] } } }
```

Point npm at the running server. Starting the server and installing from it require no consumer lockfile.

```sh
npm install @team/sample@1.0.0 --registry http://127.0.0.1:4873/
npm install @team/sample --registry http://127.0.0.1:4873/
```

**Change from 0.8.0.** At startup Miopa reserves every exact package name found in `package/package.json` inside the folder's archives, including subdirectories. The reservation covers all versions in every mode. If only `@team/sample@1.0.0` is available locally, a request for `@team/sample@99.0.0` fails without querying a registry, even if a rule permits that version. `latest` selects the highest available stable version, or the highest prerelease if all are prereleases.

Remove conflicting registry assignments before starting. For a server-side registry scope, explicitly set the package name to `local` in `packageSources` where the shared policy permits it. Keep unrelated archives outside the directory. For a previously mixed package, choose one source and check existing lockfile URLs with `miopa doctor`.

After a successful startup, deleting the files or dropping `--local-dir` keeps the reservation in the workstation's policy cache for that configuration path. To release it, remove the archives, explicitly [unreserve the name](./POLICY.md#retiring-internal-names) in the local configuration and restart. New machines and clean CI runs need their own archives or a shared `local` entry. A port conflict during startup leaves previous reservations in place.

Miopa uses npm's registry version for local archives. For example, install a package packed as `v1.0.1+build.2` with `@1.0.1`. Prerelease identifiers such as `-rc.1` are preserved.

Restart after adding, changing or removing archives. Each `package/package.json` must be valid UTF-8 JSON with unique keys in each object. Miopa rejects conflicting local archives for the same name and registry version at startup. In every mode, including `through`, it checks each local download against the SHA-512 digest recorded at startup. You can also configure the folder with `MIOPA_LOCAL_DIR` or `localDir` in `miopa.config.json`. Relative paths are resolved from the directory where you start the server.

## Assign a package to one source

In each consumer project, set the default registry in `.npmrc`. Remove any client scope overrides that point elsewhere. This example runs Miopa on the same machine as npm.

```ini
registry=http://127.0.0.1:4873/
```

On the server, put the following settings in `miopa.config.json`. Replace the example URL with the internal repository that hosts your packages. Use an internal repository that serves its own packages without proxying missing requests to a public registry.

```json
{
  "mode": "record",
  "localDir": "./vendor/npm",
  "upstreamRegistry": "https://registry.npmjs.org/",
  "packageSources": {
    "@company/*": "https://npm.company.example/internal/",
    "legacy-widget": "https://npm.company.example/internal/",
    "@company/offline-tool": "local"
  }
}
```

Create the local archive directory, then start Miopa with `miopa start --config ./miopa.config.json`. A missing explicit config file stops startup. In the client project, run `npm install` or `pnpm install` as usual.

- Exact names take precedence over `@scope/*`. In this example, `@company/offline-tool` comes only from local archives. Other `@company` packages and the unscoped `legacy-widget` come only from the internal registry. Names without any assignment or reservation use the server's scope settings or default registry.
- The same choice applies to transitive dependencies, all versions and all three modes. Missing packages, unavailable versions and registry failures end the lookup at the assigned source. In `enforce`, registry versions still require an allowlist rule.
- Store registry credentials in the server's `.npmrc`. For assigned registries, archive downloads and redirects must stay inside the configured origin and repository path. An off-site storage URL therefore cannot serve an assigned package.
- With source assignments, Miopa accepts metadata and archive reads for assigned packages. It rejects registry-wide requests such as `npm audit` and `npm search` locally to keep dependency names private. An audit through this proxy cannot produce a vulnerability report.
- The rules apply to requests that reach Miopa. When migrating an existing project, check lockfile `resolved` URLs, direct URL dependencies and client registry overrides for requests sent elsewhere.

## Check the download route before installing

Run `miopa doctor` in the consumer project. The command reads the installed npm or pnpm client's effective settings, workspace dependencies and lockfile. It also shows which source Miopa would select for a package that reaches it.

```sh
miopa doctor
miopa doctor @company/offline-tool
miopa doctor @company/tool --project ./app --server-dir ./gate
```

For a normal npm workspace install, place `.npmrc` alongside the root `package.json` that declares `workspaces`. Its `registry` overrides the user's default, even when the install starts inside a member. npm ignores the member's own `.npmrc` in this case. A separate `@company:registry` in the user's configuration still applies to that scope. To send those packages through Miopa, set `@company:registry=http://127.0.0.1:4873/` in the root file or remove the user override. [npm configuration files](https://docs.npmjs.com/cli/v11/configuring-npm/npmrc/#per-project-config-file)

Use `--server-dir` when Miopa starts in a different directory. It defaults to the client workspace root, or to the directory containing an explicit `--config` file. Use `--gate-url` if the client sees a different address or base path. To check a one-off `npm install --registry URL`, pass the same `--registry URL` to doctor. Use `--manager npm` or `--manager pnpm` to select the client explicitly.

The exit status is **0** if the inspected routes pass, **1** for a bypass (`BYPASS`) or a route requiring review (`REVIEW`), and **2** if the command cannot complete the inspection. Filesystem and workspace references appear as `LOCAL`. The check takes npm's lockfile host replacement into account and makes no registry requests. Use an install to verify package availability.

Doctor follows npm aliases to the target package and checks root `overrides` before a lockfile exists. For a mixed-case scope, doctor uses the original spelling for the client's registry lookup and the lowercase name for Miopa's source assignment. With pnpm it also reads catalogs, registry prefixes, package extensions and member-specific lockfiles. A conditional rule that points outside Miopa produces `REVIEW`. The same finding identifies a protected name aliased to a package with a different source assignment. After changing a source, check existing lockfile archive URLs before regenerating the lockfile.

Doctor reads local declarations. Lifecycle scripts, pnpm hook code, existing client caches and upstream behavior are outside its inspection. When a reverse proxy exposes a path prefix, verify that clients can fetch the archive URLs advertised by that proxy.

### Diagnose GitHub access on a new machine

```sh
miopa doctor --check-github
miopa doctor @team/widget --server-dir ../gate --check-github
```

By default, `doctor` checks local routes. Add `--check-github` to see the credential source without the token, check the live shared policy and inspect the release repositories. This works before the first sync, even without a lockfile. In `enforce` mode provide the local allowlist. A package name limits release checks to that name and its alias targets.

Miopa checks the latest matching stable release and versions covered by `keepVersions`. With `onDemand`, it checks all eligible versions. It reads asset listings, including sizes and SHA-256 declarations. For required attestations it also verifies the statement and downloads the metadata JSON. It never downloads archives or updates caches during diagnosis. A private repository may look missing when access is denied. Check the repository name and read permissions. A GitHub finding (`FAIL`) returns 1. An incomplete diagnosis (`ERROR`), including a temporary outage or invalid configuration, returns 2 and takes precedence.

## Check and install with a temporary registry

Install the requested package manager on `PATH` first. Run one of these commands in a trusted project with an existing lockfile. The examples use a separate server directory.

```sh
miopa run --server-dir ../gate -- npm ci
miopa run --server-dir ../gate -- pnpm install --frozen-lockfile
```

Omit `--server-dir` when the server files are in the current directory. Use `--project <dir>` to select the client directory and `--config <file>` to select a server configuration. As with `check`, a relative configuration path uses the server directory when specified. Without a server directory, an explicit configuration selects its parent as the server directory.

Point the client's default registry and the routes for locked packages at the exact numeric loopback URL (for example `registry=http://127.0.0.1:4873/`). The host must be `127.0.0.1` or `::1`. Stop any existing listener first. The command leaves `.npmrc` and lockfiles alone. Only the two frozen commands above are supported. Append `--ignore-scripts` to either command to request that the client skip lifecycle scripts.

Miopa disables Corepack downloads and automatic pinning for the child. For pnpm it also requests that the client skip `.pnpmfile` hooks and automatic toolchain downloads. Use a normal `pnpm-lock.yaml` (including one per workspace member if configured). Branch-specific lockfiles and disabled lockfiles are unsupported.

Miopa starts its own listener using normal startup policy, archive sync and logging settings. As with `start`, a configured audit log is overwritten on startup in `enforce` and `record`. Use a separate log or save the previous copy first. It checks the selected workspace locks against the active rules and checks GitHub listings for GitHub dependencies. A `REMOTE` result confirms a listing. It does not verify the archive bytes. A warning or a listed archive can proceed. Exit 1 stops an install for a block, missing version or bypass. Exit 2 indicates incomplete checks, changed inputs, startup or execution errors. On success, Miopa runs the client, closes the listener and returns the client's exit code. Miopa also stops the child and closes the listener when it handles `SIGINT` (130) or `SIGTERM` (143).

This preflight runs even with a warm npm cache or pnpm store. It does not inspect the contents of those caches. Running a client directly skips this preflight. Miopa removes its environment settings, GitHub token variables, `NPM_TOKEN`, `NODE_AUTH_TOKEN` and upstream auth variables referenced by its npm configuration from the client's environment. Package scripts still run as your user and may read your files. Use trusted projects and protect credentials separately.

## Check locked versions before installing

Run `miopa check` in the consuming project before `npm ci` or `pnpm install --frozen-lockfile`. Miopa reads the installed client's settings and checks the route and download policy for each locked version, including transitive dependencies. You can run it with the server stopped.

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

This option costs bandwidth. Miopa does not install packages, run package scripts, populate the release cache or extend offline access. It cannot be combined with `--offline` or `--policy-file`. By default, Miopa skips downloads and registry version lookups. The checks cannot guarantee a successful install.

Use `--json` for per-package results in `packages`, counts in `summary` and the `exitCode`. With a shared policy, `policyRevision` identifies the revision used. Warnings and failures include a stable `reasonCode` and a `suggestions` array. Use the code for CI decisions. If a check cannot start, look for `error`, `reasonCode`, `suggestions` and `exitCode`.

| Exit | Result |
| --- | --- |
| 0 | `PASS`, `WARN`, `SKIP` (workspace links or bundled dependencies) or `REMOTE` (GitHub lists an archive whose contents are unverified locally) |
| 1 | `BLOCK` (policy, route or integrity failure), `BYPASS` (a route outside Miopa or an unresolved pnpm registry name) or `MISSING` (a required archive is unavailable) |
| 2 | `ERROR` (incomplete check) or invalid input. This takes precedence over exit 1. |

If npm's `replace-registry-host` is a full URL matching the locked archive's host and path prefix, Miopa reports `ERROR`. Check that setting for your installed npm version because rewrite behavior varies by version.

### Preview verification requirements

After registering [trusted policy keys](./POLICY.md#sign-and-verify-a-shared-policy), compare the current settings with mandatory signatures for any shared policy and mandatory attestations for every configured GitHub package.

```sh
miopa doctor --server-dir ../gate --check-github --preview-verification --json
miopa check --projects ./miopa.projects.json --server-dir ../gate --preview-verification --json
```

`doctor` checks live sources, including eligible releases outside the locks. Its JSON separates `current` and `required`. See `routes` for routing problems, the affected settings and suggested fixes. `check` evaluates the actual project locks with the registry and numeric loopback address that `miopa run` requires. It tries GitHub online and can use a still-valid saved policy during an outage. Neither command applies a revision, changes settings, renews cache deadlines or starts an installation.

In `check` JSON compare `currentStatus` with `status` on each package. The latter drives the project result. See `reasonCode`, `suggestions` and `verification.currentExitCode`. `verification.signature` distinguishes `VERIFIED`, `OFFLINE`, `REJECTED`, `UNCONFIRMED` and `NOT_CONFIGURED` (no shared policy). Even for empty locks, `verification.currentFailure` explains what prevents startup today. `verification.failure` gives the reason and suggested actions under enforcement. For example, a package can change from `REMOTE` to `BLOCK` with `GITHUB_ATTESTATION_MISSING`. Publish both assets on an immutable release before switching it on. `ERROR` means the check could not finish. Resolve access or CLI problems and retry.

`REMOTE` still leaves the archive contents unchecked. Add `--verify-archives` to `check` for a download test. The preview implies `--check-github`. Do not combine it on `check` with `--offline`, `--fresh-github`, `--policy-file`, `--check-npm`, `--registry` or `--gate-url`. Recheck after changing the policy, release or client settings. `miopa run` performs its own checks even when the client cache is full.


### Can a new machine fetch a locked GitHub release?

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

### Check several projects together

Use a trusted [project list](#review-several-projects-together) in the same format as `policy diff` and `release impact`. Check out the projects and install their package managers first.

```sh
miopa check --projects ./miopa.projects.json --server-dir ../gate --fresh-github --json
```

Each lockfile path is relative to the list. Miopa reads npm or pnpm settings from each lockfile's directory. By default each project uses its own Miopa configuration. Use `--server-dir` for a common gate. Do not combine `--projects` with `--project`, `--lockfile` or `--manager`.

Miopa validates the project list and the HTTP(S) URLs supplied with `--gate-url` and `--registry` before starting any client. The report keeps list order and continues after a project fails. In JSON, `projects` contains each project's `OK`, `FAIL` or `ERROR` result. `summary` counts projects and `summary.packages` counts package rows across projects. `issues` groups matching warnings and failures by package, version, source and cause, with the affected project names and suggested actions. A lockfile or client error appears on its project. Exit code 2 takes precedence across the whole list. See [diagnostic codes](./POLICY.md#check-results) for troubleshooting.

### Simulate a shared policy before rollout

```sh
miopa check --policy-file ../policies/miopa.policy.json --server-dir ../gate --json
```

The candidate replaces the cached shared policy for this check only. It works without a configured policy source or an initial sync. Miopa still applies the workstation's routing, local archives, security settings and any enforced local allowlist. Relative policy paths start at the command's working directory. Look for `simulation: true` and `policyRevision` in a JSON report. The server and caches stay unchanged. Use `policy diff` separately to check the revision against Git.

If the candidate expires during a project check, Miopa stops scheduling new package checks and discards that project's partial results. It reports `POLICY_EXPIRED` for that project and the remaining projects. Completed projects keep their results.

By default the simulation makes no registry or GitHub requests. If a release date is required, the result is `ERROR`. Review source assignments before using `--check-npm` to look up publication dates, since clients without prior reservations could send an omitted name to public npm. Use `--check-github` for live release listings or `--fresh-github` to simulate an empty release cache. Either can accompany `--check-npm` with a trusted candidate. Online checks cannot be used with `--offline`.

## Review dependency changes against Git

Run `miopa diff` to compare the working tree, including unstaged edits, with a local Git commit. The default is `HEAD`. In CI, use `--base origin/main` if the runner already has that reference. Miopa does not fetch, check out files or install packages.

```sh
miopa diff
miopa diff --base origin/main --project ./app --server-dir ./gate --json
```

By default, Miopa compares one lockfile in the project directory and the dependency declarations in its `package.json`. Use `--manager npm` or `--manager pnpm` when both formats are present, or select a file with `--lockfile`. npm shrinkwrap takes priority over `package-lock.json`. The project defaults to the working directory or the parent of an explicit lockfile.

Only regular files in the same Git repository are eligible. Miopa looks for its configuration and allowlist in the project by default. Use `--server-dir` or `--config` to select another location. Miopa also compares registry routes in `.npmrc` and `pnpm-workspace.yaml`. It ignores environment variables, home directory settings and credential-only changes.

`ADDED`, `UPDATED` and `REMOVED` describe changes, including transitive versions and aliases. Miopa detects swaps between installation paths even if the set of versions stays the same. `REVIEW` highlights changes such as a different source, a changed or removed checksum for the same version, an indicator of a new install script or a less restrictive policy. A lockfile flag cannot tell you what a dependency's script does.

With `--json`, `changes` lists locked versions, `declarations` lists dependency declarations and `reviews` lists each finding's `code`, `subject` and `reason`. The report includes `summary` and `exitCode` and omits raw dependency specifications, URLs and credentials. Ordinary changes return exit code 0. A `REVIEW` returns 1. An incomplete comparison returns 2 with JSON fields `error` and `exitCode`. For example, exit 2 applies if neither side contains a lockfile or if an explicitly requested configuration is missing on both sides.

## Registry Resolution

For names without an imported or configured source assignment, Miopa resolves upstream registries from the server's `.npmrc`.

- `registry=...` is the default upstream registry
- `@scope:registry=...` selects the upstream for a scope. Miopa matches scope names case-insensitively in its server-side configuration.
- auth is still resolved per registry after the upstream is selected

When a home or project `.npmrc` points `registry` or `@scope:registry` back to Miopa itself, Miopa ignores those self-targeted entries for upstream resolution to avoid proxy loops. In that case it falls back to the remaining non-self `.npmrc` entries or the default `https://registry.npmjs.org/`.

On the proxy, registry and authentication values can reference environment variables, for example `//npm.company.example/internal/:_authToken=${COMPANY_NPM_TOKEN}`. A missing required variable stops startup. Use HTTP(S) registry base URLs and put credentials in per-registry auth entries.

`--upstream-registry <url>` and `MIOPA_UPSTREAM_REGISTRY` are only an explicit override for the default upstream registry. They are useful for CI, temporary environments, or cases where you want to pin the default upstream without relying on a home-level `.npmrc`. They do not replace scoped registry configuration.

## Allowlist Files

- Schema: `./miopa.allowlist.schema.json`
- Example: `./miopa.allowlist.example.json`
- Default runtime file: `./miopa.allowlist.json`

The npm package exports the schema and example as `miopa/miopa.allowlist.schema.json` and `miopa/miopa.allowlist.example.json`.

Each package has:

- `generated`: required, managed by `generate-allowlist`
- `manual`: optional, managed by humans

Rule kinds:

- `pin`: exact version with an optional archive hash
- `range`: npm semver range syntax
- `pass`: all versions in this list, subject to pinned hashes

Extra properties are allowed. Miopa reserves `integrity` for `pin` rules. Use unique JSON keys in configuration files, allowlists and npm lockfiles.

`generate-allowlist` combines the versions from `--logs` and `--lockfile` when you specify both. It skips local downloads when reading audit logs. It reads the lockfile independently, so a package served by the local registry can still contribute a pin through the lockfile. Supported inputs are `package-lock.json`, `npm-shrinkwrap.json`, and `pnpm-lock.yaml`. The command preserves `manual` rules and extra properties on package entries. It does not read `package.json`.

Miopa-generated `400`, `403`, `404`, `502`, and `503` responses use a stable JSON body with `statusCode`, `error`, `code`, and `message`. Upstream errors are passed through for packages served exclusively by the upstream registry.

### Review an allowlist before saving

Regeneration rebuilds the generated pins from the selected inputs. A single project's lockfile can remove versions needed by another project. Keep the existing allowlist in the output location so Miopa can compare the approved hashes.

```sh
miopa generate-allowlist --lockfile ./package-lock.json --plan
miopa generate-allowlist --logs ./miopa.log.jsonl --plan --json
```

The offline preview writes no files. It shows `ADD`, `REMOVE`, `UPDATE` (digest change) and `KEEP` for generated pins. A removal can still be allowed by a manual rule. If a manual rule continues to allow an omitted version, Miopa retains its generated hash. `before` and `after` show local grants, integrity and effective decisions. `ALLOW` and `BLOCK` describe the reviewed rules for the selected mode. In `record` and `through`, the local list is inactive. A shared allowlist still applies. `LOCAL` uses separate local or GitHub controls. `REVIEW` needs a time or malware check. Run `miopa check` to confirm real client routes and delivery conditions.

The preview uses the current directory's server settings and any required saved policy. Select another context with `--server-dir` or `--config`. Use `--policy-file` to simulate a trusted policy file. These flags do not select an output. Set `--out` explicitly for a custom list. Without `--plan` or `--apply`, the existing single-lock and log commands still write immediately.

### Combine projects in one allowlist

Use the [project list](#review-several-projects-together) accepted by `miopa check`. List every consumer. Paths are relative to the list. Miopa does not discover unlisted users.

```sh
miopa generate-allowlist --projects ./miopa.projects.json --plan --json
miopa generate-allowlist --projects ./miopa.projects.json --apply <planId>
```

Review the plan, then replace `<planId>` with the complete `sha256:…` value from the preview. Repeat the same input, output and configuration arguments. The ID binds the review to this machine's inputs and destination. It is not a signature. Save only after independently checking new pins. A project list requires `--plan` or `--apply <planId>`. Do not combine it with log or single-lock inputs, including `MIOPA_LOGS` and `MIOPA_LOCKFILE`.

The report lists the projects that need each version. For example, if Web uses 2.0.0 and Tools uses 1.0.0, both pins remain. Repeated references produce one pin. Missing files, conflicting source evidence or hashes, and changed plans stop the whole update. The command checks explicit lockfile evidence offline and does not run clients. It edits only the selected local allowlist. Restart a running Miopa to load the change. Workspace links, bundled packages and direct URL dependencies do not generate registry pins. `--projects` cannot check unrecorded client routing. Use `miopa check --projects ./miopa.projects.json` for that step.

With `--plan` or `--apply`, `--json` returns a single report. Exit 0 means preview or save succeeded, 1 means a conflict or changed plan, and 2 means invalid input or an incomplete operation. Check `applied` to tell a preview from a save. If `PLAN_CHANGED` appears, run `--plan` again. Do not reuse an old ID. If a write was interrupted, make sure no writer is running before removing a leftover `<output>.miopa-pending` file.

### Pin the archive for one version

Use a reviewed lockfile to generate a candidate allowlist. Before starting Miopa, compare the proposed hashes with values from a trusted source. Substitute a version from your lockfile for `@types/node@24.12.2`. A hash from an untrusted lockfile cannot establish who published a package or whether it is safe.

```sh
miopa generate-allowlist --lockfile ./package-lock.json --out ./miopa.allowlist.json
miopa explain @types/node@24.12.2
```

The [example allowlist](./miopa.allowlist.example.json) shows a pin for `@types/node`. A `pin` in `manual` or `generated` can have one `integrity` value in Subresource Integrity (SRI) format. Use the algorithm name, a hyphen and the Base64 digest of the compressed `.tgz`. For registry entries, the generator prefers SHA-512, then SHA-384, then SHA-256. Logs and SHA-1 alone supply only versions. Regeneration preserves hashes for versions that remain allowed. It stops if digests conflict, even across multiple copies of the same package version. Verify the archive independently before changing an approved value.

- A matching `pass` or `range` cannot override a pin. If the registry publishes a conflicting digest for the same algorithm, Miopa hides the version and rejects direct `GET` and `HEAD` requests with HTTP 403.
- If any version has a pinned hash, Miopa uses a versioned path such as `/@team/widget/-/widget-1.0.0.tgz` for every registry version of that package. Registries assigned by `packageSources` keep the `/-/miopa-registry/` path. If an old lockfile uses an opaque URL such as `/@team/widget/-/latest.tgz`, refresh it through Miopa and review the changes before installing.
- `HEAD` checks metadata only. On `GET`, Miopa verifies the entire archive against the pin and any upstream `dist.integrity` before sending bytes. A mismatch returns HTTP 502. A missing upstream digest never disables the pin.
- `miopa explain` shows the pin. `miopa check` reports `BLOCK` on a conflicting lockfile digest or `WARN` if no digest is comparable. With `--verify-archives`, Miopa can check a pin directly against the downloaded file. `miopa diff` flags changes to the approved hash or its removal while the version remains allowed.

Pins cover registry downloads through Miopa. Local archives and GitHub Releases keep their own checks. Direct downloads and packages reused from a client cache are outside Miopa's control.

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

Add `sharedPolicy` to the local `miopa.config.json`. Replace the repository name and configure [GitHub authentication](#authenticate-to-a-private-release-repository) with read access to **Contents** for a private repository.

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

To authenticate the policy, [sign it and distribute the public key separately](./POLICY.md#sign-and-verify-a-shared-policy). Add the key to `sharedPolicy.trustedKeys`, [preview the impact](#preview-verification-requirements), then enable `sharedPolicy.requireSignature`. Both files must be at the same commit. Signing the policy and [verifying a release](#verify-an-immutable-release) are independent, opt-in controls.

Run `miopa update-policy` from the server directory to refresh the local copy before diagnostics in CI. In the default `enforce` mode, prepare your local allowlist first. The running server checks the shared file at the next scheduled refresh. Restart Miopa to apply changes to local settings, `.npmrc`, the local allowlist or registered archives.

```sh
miopa update-policy --config ./miopa.config.json
miopa start --config ./miopa.config.json
```

- All modes, including `through` and `record`, apply the shared allowlist when present. In `enforce` the local allowlist is also required and both must permit the version. Miopa rejects conflicting sources or hashes.
- With `sharedPolicy`, Miopa rejects writes, `npm audit` submissions and unsupported reads with HTTP 403, even without `packageSources`.
- For public npm, either denylist can block a version. The longest applicable wait and stricter OSV settings apply. Enabling OSV only in the shared policy does not start recording local download history by default. An exception waives only the wait in its own policy.
- Miopa checks GitHub at startup and every `refreshMinutes` (1–60 minutes). During temporary outages it can reuse a verified copy for up to `maxAgeHours` (1–72 hours) after the last successful check or until the optional UTC `expiresAt`, whichever comes first.
- If access is revoked, the policy expires, content is invalid or a revision is rolled back or edited in place, Miopa refuses to start or suspends delivery on the running server (HTTP 503). Restore access or publish a corrected higher revision and run `miopa update-policy`.
- A running server remembers the last accepted revision and file hash even if the cache disappears. Keep the policy cache across restarts so Miopa can still detect rollbacks.

`doctor`, `check`, `explain`, `scan`, `import` and `refresh` normally use the cached policy. `doctor --check-github` and `doctor --setup` read the live policy. `check --policy-file` uses a candidate. On `check`, `--check-github` alone queries only GitHub Releases. `check --preview-verification` also reads the shared policy from GitHub. `diff` compares local references and intervals without fetching policy content. See [shared policy details](./POLICY.md).

### Share GitHub Releases mappings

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

Upgrade all clients first. Older clients reject the new field. Give each developer and CI runner read access to both repositories. Reserve the name or scope as `local` before removing matching local release rules, imports and loose archives. See the [migration instructions](./POLICY.md#assign-a-github-release-source). Miopa rejects conflicts, even for a different version of the same name. Keep `@team/*` set to `local` when retiring this mapping so the name stays private.

Use the usual release settings except `keepLatest`. Set `sharedPolicy.keepLatest` in the local config to keep a different number of recent versions per shared package (default 3). Shared `keepVersions` still applies. Restart after changing local settings. On each policy refresh, Miopa synchronizes only new or changed mappings. Unchanged packages with `onDemand` disabled keep their startup versions until restart, subject to availability checks.

### Generate a GitHub Releases mapping

```sh
miopa policy add github company/framework-core --version-range "2.x" --package @framework/core --keep-latest 5 > next.policy.json
miopa policy validate --file next.policy.json
```

Miopa proposes a new revision of `miopa.policy.json` on standard output. If the default file is absent, it starts at revision 1. An explicit `--file` must exist. Always redirect to a different file. Review the proposed source and run `miopa policy diff` after placing the candidate in your working tree.

Add `--require-attestation` to verify the selected release and propose a rule with `requireAttestation: true`. Check the remaining eligible versions with `miopa doctor --check-github --preview-verification`.

Miopa selects the highest stable version in range and validates the matching metadata against GitHub's file information. It downloads only the metadata and enables `onDemand` in the proposal. Use `--package` to require the expected name. For multiple packages or a nonstandard filename, specify `--asset-pattern "core-*.tgz"`. When ranges overlap in the same repository, Miopa also checks older releases for ambiguous tags or asset matches. Failures leave standard output empty and report errors on standard error. The optional `--keep-latest` prints a separate configuration hint on standard error. Merge it into the workstation's existing `sharedPolicy` to change retention for **all** shared packages. See the [policy guide](./POLICY.md#generate-a-mapping).

### Keep retired names private

Miopa remembers names from `--local-dir`, `githubReleases` names and `packageSources` entries set to `local` (including scopes). If a later configuration omits one, the same workstation keeps the name local. To protect fresh machines and CI runners, keep the reservation in the file as well.

```sh
miopa policy retire @team/widget --file miopa.policy.json > next.policy.json
miopa policy validate --file next.policy.json
```

Review the output before replacing the shared policy. The command increments the revision, removes the mapping and leaves an exact `local` entry. A failed configuration update keeps previous reservations in force. Use a different output path so shell redirection cannot truncate the original file. To deliberately release a name, remove its reservation and add `"unreserve": ["@team/widget"]` in the same document. If a scope such as `@team/*` still protects it, also assign an exact registry URL for that name. See [reservation history and exceptions](./POLICY.md#retiring-internal-names).

### Review policy changes before merging

Run these commands in the policy repository. The default file is `miopa.policy.json`. Use `--file <path>` for another path. The base commit must be available locally.

```sh
miopa policy validate
miopa policy diff --base origin/main
miopa policy diff --base origin/main --lockfile ../app/package-lock.json --json
```

`validate` checks the candidate alone. `diff` checks the revision against Git and flags routing, allowlist and security changes that need review. An optional npm or pnpm lockfile shows changes in decisions for locked registry versions. Neither command uses the server cache or the network. Exit codes are 0 for no findings, 1 for changes requiring review and 2 for invalid input or a failed comparison. For example, requiring a release attestation changes eligible versions from `ALLOW GitHub` to `REVIEW GitHub attestation`. See the [review guide](./POLICY.md#review-a-policy-change) for limitations and CI output.

#### Review several projects together

Save a list such as `miopa.projects.json` in the policy repository. Each lockfile path is relative to the list. Check out the applications first.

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

Use `--projects` in place of `--lockfile`. The report lists each project with changed decisions, counts projects with new blocks and preserves the other results if a lockfile fails. An unchanged result means no decision changed. It does not establish that the project can install. See [project reports and exit codes](./POLICY.md#compare-projects).

#### Check before removing a release

```sh
miopa release impact @team/widget@1.4.2 --projects ./miopa.projects.json --json
```

Specify one exact stable version. Use the same project list to find exact name and version matches offline, including transitive packages and alias targets. `IMPACT` means potential use. A lockfile alone cannot establish the upstream behind a proxy. `OK` means no matching registry dependency in that lockfile. `UNKNOWN` means the check failed. Exit codes are 0 for no matches, 1 for any match and 2 for invalid input or any unknown project, even if other projects matched. The report covers only the supplied projects and never deletes anything.

### Suspend one internal version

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

Review the policy source before passing `--policy-file` to `release impact`. Miopa simulates stopping that version even if the policy does not yet list it as suspended. For a shared `local` assignment you can also simulate an exact prerelease version. For a matching GitHub package it reads release and asset listings. If attestations are required, only replacements with a verified statement and matching published metadata qualify. Miopa leaves the lock unchanged and downloads no archive bodies. A candidate is a suggestion. If the lock pins 1.4.2, a frozen install still needs that exact version. Update the dependency or its parent as needed, regenerate the lock and run `miopa check --fresh-github`. See the [recovery guide](./POLICY.md#preview-and-recover-from-a-suspension).

Once each Miopa instance accepts the revision, it omits 1.4.2 from metadata and `latest` and refuses old URLs, cached copies and manual archives. The rule overrides `keepVersions` and on-demand downloads. Other approved versions remain eligible. Miopa never falls back to the public registry. Offline clients may still be on the prior policy. Miopa cannot recall installed copies or clear npm and pnpm caches.

To resume, remove that version, remove the package key if no suspensions remain, and increase `revision` again. For GitHub sources, Miopa must confirm availability again before serving the release, even if the source changed during suspension. Publish fixes under a new version.

### Confirm the running policy

```sh
miopa status
miopa status --server-dir ./gate --port 4873 --json
miopa explain @team/widget@1.4.2
```

Run `status` on the same machine with the server's configuration. It compares the revision and contents of the live and saved policies and shows suspension reasons, check times, deadlines and cached archive and metadata sizes. `DIFFERENT` means the revision or contents differ. If the numbers match, check the policy source and cache location. Publish corrections under a higher revision. `update-policy` refreshes the saved copy. The server applies changes on its next poll or restart. `CACHED_ONLY` cannot confirm live enforcement. Treat names and reasons in terminal output as internal information. See [status fields and exit codes](./POLICY.md#inspect-a-running-instance).

## Inspect and maintain the GitHub Releases cache

Use the same configuration as the server. Each command accepts `--server-dir <dir>`, `--config <path>` and `--json`. Shared policies require a valid local snapshot. Run `miopa update-policy` first if needed. Review output privately as it can include package, repository and project names.

```sh
miopa cache list
miopa cache verify --json
```

Both commands work locally without a running server. `list` ranks packages by payload size and breaks it down by source and version. It includes former repositories and patterns in this configuration's database. It shows retention, last check, offline deadline and restrictions. When attestations are required, `[restricted]` also covers missing verification records and records that do not match the archive and metadata digests. Start Miopa online to recheck versions from a previous configuration. Archive and metadata bytes are separate from the total file sizes of SQLite, its write-ahead log and shared memory. Digest-only history is excluded from payloads.

`verify` runs SQLite's integrity check and checks stored archive hashes, package names, versions, metadata and policy suspensions. With both files present, it compares the manifests, size and integrity. Metadata alone cannot establish that the original body is still available.

### Preview cleanup

List **all** consumer lockfiles in `miopa.projects.json` using the same format as `miopa check --projects`. Paths are relative to the list. Miopa cannot protect references omitted from these files.

```json
{"projects":[{"name":"app","lockfile":"../app/package-lock.json"},{"name":"tools","lockfile":"../tools/pnpm-lock.yaml"}]}
```

```sh
miopa cache prune --projects ./miopa.projects.json --keep-latest 2
miopa cache prune --projects ./miopa.projects.json --keep-latest 2 --apply
```

Prune protects referenced versions across sources, including aliases and direct requests for standard npm or Miopa hash URLs. It also keeps `keepVersions` and the newest N other eligible cached bodies per source. Restricted and suspended versions do not count toward N. **The one-time minimum defaults to 1.** It can remove older bodies within the configured `keepLatest` count without changing that setting. Only unreferenced bodies with an on-demand route and a matching GitHub listing are candidates. Startup-only, inactive, restricted and suspended entries stay out of cleanup. Miopa checks GitHub listings and any required release statements and published metadata without downloading archive bodies. `ON_DEMAND` describes the current listing and cannot guarantee a future download or offline access.

An unreadable or ambiguous lockfile, an inconclusive GitHub check or an integrity conflict blocks the entire cleanup. This includes a mismatch between a cached manifest and the archive. Check `unknownProjects` for unresolved references and `projects`, `availability` and `reason` for each decision. `reclaimableBytes` counts selected archive payloads. File sizes may shrink by a different amount. Metadata, digest history, name reservations and access records remain intact.

### Restore damaged entries

```sh
miopa cache repair
miopa cache repair --apply
miopa cache verify
```

Repair checks GitHub listings only for eligible damaged entries. A preview does not download archives. With `--apply`, Miopa downloads each candidate, verifies the recorded SHA-256, identity and available metadata, and restores only previously stored components. When attestations are required, both preview and apply verify the release statement and download the published metadata. Only sources with optional attestations can use metadata derived from a legacy archive. An interrupted lookup or download, including a file disappearing after listing, holds back all writes. If downloaded contents fail validation, Miopa skips that version and can restore other verified entries. Review the `reason` on each `SKIP` entry.

Miopa never resets the digest history, renews access, or automatically rebuilds a damaged database. Keep the original files if SQLite or a digest record cannot be verified.

Stop Miopa before applying changes and restart it afterwards so that in-memory copies reflect the result. Each apply recalculates its plan. Miopa compares any shared policy with GitHub before the first release lookup and again before writing. If the policy has changed, run `miopa update-policy` and review a fresh plan. Before writing, Miopa rechecks the configuration and routing and cancels on a concurrent database change. Prune rechecks project references. Repair rechecks for conflicts with manually registered archives. Neither operation changes manual imports, `--local-dir`, installed packages or the npm and pnpm stores. Normal suspension and access revocation rules still apply.

Exit code 0 means the operation completed with no unresolved issues. A cleanup preview can include removal candidates. Code 1 means an integrity conflict or outstanding findings, including a repair preview with damaged entries. Code 2 means the check or write could not complete. Review the result and retry after addressing the cause.

## Logging

- JSON Lines
- stdout output is mandatory in `record` and `enforce`
- file output is optional via `--log-file` in `record` and `enforce`
- a new run overwrites the specified log file, and logs do not rotate
- `through` emits no audit logs and ignores `--log-file`

Archive `HEAD` requests use the same version policy as `GET` and produce a separate `tarball_head` event on success. In `record` and `enforce`, and for pinned downloads in `through`, Miopa requests the entire upstream archive even when a client asks for a byte range. Only completed upstream downloads contribute pins from the log. Miopa sends rewritten metadata with `Cache-Control: no-store`.

`requestId` is for internal correlation and is not exposed in response headers by default.
`requestedSpec` records the selector only when Miopa can actually observe it. In v1, metadata and passthrough events usually log `null`, while tarball events log the resolved concrete version.
Tarball URL rewriting derives the external origin per request with `Forwarded` first, then `X-Forwarded-*`, then `Host`.

## Current Implementation

- Fastify proxy for metadata, tarball, and passthrough requests
- allowlist validation via `Ajv` and version evaluation via `semver`
- `.npmrc` resolution for default registry, scoped registries, and per-registry auth
- `generate-allowlist` merging that preserves `manual` rules and unknown properties

## Development

On Node.js 24 or later, `npm ci` installs the pinned pnpm CLI used by the integration tests. You can run the tests without installing Corepack or pnpm globally.

On Windows, pnpm uses its install scripts to set up the command launchers. For npm 12, `allowScripts` in `package.json` permits these scripts only for the pinned pnpm version. When updating pnpm, review its install scripts and update the version in `allowScripts` along with the dependency and lockfile.

```bash
npm ci
npm run check
npm test
npm run build
```

Run `npm run test:coverage` to run the same suite and measure branch and line coverage. The report is written to `coverage/`. The suite also packs the CLI and runs it as a separate Node.js process.

### Testing and publishing Miopa

[CI](https://github.com/iwizsophy/miopa/blob/main/.github/workflows/ci.yml) runs type checks, tests with coverage and builds on Ubuntu and Windows with Node.js 24 and 26. It tests installation by exact version and by name (or `miopa@dev` for development builds) using fresh caches and a temporary Verdaccio registry. CI keeps the archive and metadata for seven days. A push or tag alone never publishes a release.

The manual **Publish Miopa** workflow defaults to `verify`. From `develop`, choose `development` to create a GitHub prerelease. From `main`, `bootstrap` and `publish` create a stable GitHub release first. Only after approval does the workflow fetch the same verified archive for npm. See the [release guide](https://github.com/iwizsophy/miopa/blob/main/RELEASING.md) for setup, first publication and recovery.

## Contributing

To report a bug or propose a change, see the [contribution guide](./CONTRIBUTING.md). Follow the [security policy](./SECURITY.md) to report a vulnerability privately. The [code of conduct](./CODE_OF_CONDUCT.md) explains how to report concerns about someone's behavior. For changes in each version, see [GitHub Releases](https://github.com/iwizsophy/miopa/releases).

## License

The [MIT License](./LICENSE) covers Miopa's own code and documentation. Its dependencies and the packages it serves retain their own licenses. See [third-party notices](./THIRD-PARTY-NOTICES.md) for the direct runtime dependencies. Release archives include `LICENSE`.
