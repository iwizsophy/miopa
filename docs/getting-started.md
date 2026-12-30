# Getting started

[Miopa](../README.md) · [Japanese](./getting-started.ja.md) · [CLI reference](./cli.md)

For a short example with a new project, use the [quick start](../README.md#quick-start). In an existing workspace, review the proposed files before you write anything.

- [Installation](#installation)
- [Set up an existing project](#set-up-an-existing-project)
- [Check the pnpm lockfile format](#check-the-pnpm-lockfile-format)
- [Record traffic and apply an allowlist](#record-traffic-and-apply-an-allowlist)
- [Check and install with a temporary registry](#check-and-install-with-a-temporary-registry)

## Installation

Use Node.js 24 or later. The npm package and the CLI are both named `miopa`. Check that the [package](https://www.npmjs.com/package/miopa) links to [iwizsophy/miopa](https://github.com/iwizsophy/miopa).

```sh
npm install --global miopa
miopa --help
```

To build the archive yourself, run these commands in the repository root.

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
```

`init` uses the installed npm or pnpm client to find the workspace root. Use `--project <dir>`, `--manager npm` or `--manager pnpm` to select the project or client. The server directory defaults to the root. If npm selects a global installation or an unrelated directory, Miopa stops. Check `npm_config_global` and `npm_config_location` and retry from the workspace root. To keep server credentials and upstream registries separate, use an existing directory such as `--server-dir ../gate` for `init` and `doctor`, then start Miopa there.

| File | Initial setting |
| --- | --- |
| Server `miopa.config.json` | `enforce` mode and the optional shared repository |
| Server `miopa.allowlist.json` | Empty local list. Review grants for registry dependencies, including grants from a shared policy. |
| Client root `.npmrc` | `registry=http://127.0.0.1:4873/` |

Review the preview before creating the files. If you omitted `--policy` in the preview, omit it here as well.

```sh
miopa init --policy company/npm-policy --write
```

Only `--write` creates files. If any target already exists, review the proposed fields and merge them manually. Miopa also refuses creation when `MIOPA_CONFIG`, `MIOPA_MODE`, `MIOPA_HOST`, `MIOPA_PORT` or `MIOPA_ALLOWLIST` is set. Exit code 1 means creation was refused. On an I/O error (2), check the list of files already created. If the client connects to the wrong registry, [request a plan](./troubleshooting.md#find-a-registry-override).

### Check a new workstation or CI runner

Run either command from the consumer project. The second prints JSON.

```sh
miopa doctor --setup
miopa doctor --setup --json
```

If you use a shared policy, `--setup` reads it from GitHub without saving it. Before the first `generate-allowlist --plan` or regular `miopa check`, run `miopa update-policy` from the server directory to [save a verified copy](./shared-policy.md#share-registry-policy-through-github).

A first check can return `BLOCK` with `ALLOWLIST_MISS` and exit code 1. In `enforce` mode the empty local list blocks locked registry versions even if a shared allowlist permits them. [Review and approve the required versions](./allowlist.md#review-an-allowlist-before-saving), then repeat `miopa doctor --setup`.

`--setup` checks Node.js and the selected client, credentials and live GitHub listings where configured, the routing plan, and locked versions with an empty GitHub archive cache in mind. It uses the same verified policy and listings throughout. `REMOTE` means listed on GitHub. Use [`miopa check --verify-archives`](./verification.md#check-locked-versions-before-installing) to verify the files. This check can run before you start the server. With a public release waiting period, review source assignments before adding `--check-npm` to allow publication date lookups. A required date that cannot be checked produces an error.

If no lockfile exists, `lockStatus` is `SKIPPED`. Run the check again after generating the lockfile. When only some per-project pnpm lockfiles are missing, `missingLockDirs` lists the affected directories and the check exits with code 2. The local status probe can report `UNCONFIRMED` before startup. Run `miopa start` in the server directory and repeat with `--require-running` to make that result an error. For a running instance, Miopa checks delivery and compares the applied shared revision and content with GitHub.

After reviewing the routes, use this command to require a running instance and allow public npm lookups when a publication date is needed.

```sh
miopa doctor --setup --check-npm --require-running
```

Use one of `--plan`, `--setup` or `--check-github` at a time. `--setup` covers the entire project. The setup and plan checks leave files and caches unchanged. Exit codes reflect current conditions, even when proposed edits would resolve every finding. Code 0 means no blocking findings in the checks performed, 1 means action is needed, and 2 means a required check could not finish. Use `--json` with `init`, `doctor --plan` or `doctor --setup` for automation.

## Check the pnpm lockfile format

Use `pnpm-lock.yaml` as pnpm generated it. Miopa reads single YAML documents (lockfile versions 5, 6 and 9) and the [two-document format in pnpm 12](https://pnpm.io/lockfile). The same rules apply to a shared lockfile and to separate lockfiles for individual workspace projects.

For example, when you pin `"packageManager": "pnpm@12.23.0"` in `package.json` or declare `configDependencies` in `pnpm-workspace.yaml`, you may see two documents separated by `---`. Both use the same v9 `lockfileVersion`.

- The first document (boot) records configuration packages under `configDependencies` and the resolved pnpm version under `packageManagerDependencies`. Either group can be absent.
- The second document records the project and its workspace dependencies. Miopa resolves references within each document and checks both sets of packages.

Run `miopa generate-allowlist --lockfile ./pnpm-lock.yaml --plan` to [review the proposed rules](./allowlist.md#review-an-allowlist-before-saving). The plan may include pnpm binaries for other operating systems and CPUs. Miopa checks every recorded version, even if your machine only installs one of the binaries. After applying the reviewed plan, run `miopa check` before installing.

Keep both documents together. If either is invalid, the versions disagree or there is an extra document, Miopa rejects the file. Regenerate it with the project's pnpm version and review the changes.

## Record traffic and apply an allowlist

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

   These two commands write immediately. For an existing list, [review the changes first](./allowlist.md#review-an-allowlist-before-saving). If several projects share it, [combine their lockfiles](./allowlist.md#combine-projects-in-one-allowlist).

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

## Check and install with a temporary registry

Install the requested package manager on `PATH` first. Run one of these commands in a trusted project with an existing lockfile. The examples use a separate server directory.

```sh
miopa run --server-dir ../gate -- npm ci
miopa run --server-dir ../gate -- pnpm install --frozen-lockfile
```

Omit `--server-dir` when the server files are in the current directory. Use `--project <dir>` to select the client directory and `--config <file>` to select a server configuration. As with `check`, a relative configuration path uses the server directory when specified. Without a server directory, an explicit configuration selects its parent as the server directory.

Point the client's default registry and the routes for locked packages at the exact numeric loopback URL (for example `registry=http://127.0.0.1:4873/`). The host must be `127.0.0.1` or `::1`. Stop any existing listener first. The command leaves `.npmrc` and lockfiles alone. Only the two frozen commands above are supported. Append `--ignore-scripts` to either command to request that the client skip lifecycle scripts.

Miopa disables Corepack downloads and automatic pinning for the child. For pnpm it also requests that the client skip `.pnpmfile` hooks and automatic toolchain downloads. Use a [supported `pnpm-lock.yaml`](#check-the-pnpm-lockfile-format). Branch-specific lockfiles and disabled lockfiles are unsupported.

Miopa starts its own listener using normal startup policy, archive sync and logging settings. As with `start`, a configured audit log is overwritten on startup in `enforce` and `record`. Use a separate log or save the previous copy first. It checks the selected workspace locks against the active rules and checks GitHub listings for GitHub dependencies. A `REMOTE` result confirms a listing. It does not verify the archive bytes. A warning or a listed archive can proceed. Exit 1 stops an install for a block, missing version or bypass. Exit 2 indicates incomplete checks, changed inputs, startup or execution errors. On success, Miopa runs the client, closes the listener and returns the client's exit code. Miopa also stops the child and closes the listener when it handles `SIGINT` (130) or `SIGTERM` (143).

This preflight runs even with a warm npm cache or pnpm store. It does not inspect the contents of those caches. Running a client directly skips this preflight. Miopa removes its environment settings, GitHub token variables, `NPM_TOKEN`, `NODE_AUTH_TOKEN` and upstream auth variables referenced by its npm configuration from the client's environment. Package scripts still run as your user and may read your files. Use trusted projects and protect credentials separately.

### Install during a GitHub outage

[Prepare the GitHub archives](./cache.md#prepare-for-offline-use) online. To permit their use during a temporary outage, add `--allow-cached-github` **before** the separator. Omit it to require a live GitHub check.

```sh
miopa run --server-dir ../gate --allow-cached-github -- npm ci --ignore-scripts
miopa run --server-dir ../gate --allow-cached-github -- pnpm install --frozen-lockfile --ignore-scripts
```

Miopa tries GitHub first for each release. If a connection fails temporarily or GitHub returns a server error, Miopa can use a retained archive verified for the same credentials. It verifies the package, version, archive and lockfile hashes and any required release evidence. The report shows the package, version and effective deadline in UTC. Cached use never renews access. If the cache changes, credentials change or a deadline passes during preflight, retry after reviewing the cause.

Miopa stops on access denial, uncertain permissions, API rate limits, certificate errors, withdrawn or suspended versions, and integrity or proof failures. If a paginated release or asset listing stops partway through, Miopa cannot rely on the cache for that repository during this run (`GITHUB_UNCONFIRMED`). Retry once GitHub can return the full list.

A new withdrawal cannot be detected while disconnected. Reconnect and run Miopa online to confirm the current distribution status.

Keep npm or pnpm connected to the local listener. Other registry requests still need their upstream. [Check which archives Miopa can serve locally](./verification.md#check-what-miopa-can-serve-locally) before disconnecting.
