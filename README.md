# Miopa

[Japanese](./README.ja.md) · [Changelog](./CHANGELOG.md) · [CLI reference](./docs/cli.md)

Miopa is a local registry proxy for npm and pnpm. Use it to install private packages and public dependencies in the same project while controlling where each package comes from and which versions can be installed.

If your team ships `@team/widget@1.0.0` in the folder selected by `--local-dir`, Miopa reserves the name `@team/widget` on startup. A request for `@team/widget@2.0.0` fails locally, even if a public registry has that version.

## What Miopa does

- Route names and scopes to an internal registry or local archives. Map individual packages to GitHub Releases.
- Record downloads, build an allowlist from logs or lockfiles and pin archive hashes.
- Check locked dependencies and review changes across projects before installation.
- Apply a shared policy, suspend an internal version or require signed policies and verified GitHub releases.
- Delay new public npm versions and check for malware reported to OSV.

## How it works

Run one Miopa instance on each developer machine or CI runner.
Configure the client to use Miopa as its registry. Miopa selects the source by name before it checks available versions.

```text
npm / pnpm / npx / npm exec
             |
             v
    Miopa (127.0.0.1:4873)
             |
             +-- Local .tgz archives
             +-- GitHub Releases and verified local cache
             +-- Assigned internal npm registry
             +-- Default or scoped upstream registry
```

Each package uses one source. Miopa streams upstream registry downloads without storing them on disk. It manages a separate cache for GitHub Releases.

## Installation

Use Node.js 24 or later. Check that the [npm package](https://www.npmjs.com/package/miopa) points to [iwizsophy/miopa](https://github.com/iwizsophy/miopa).

```sh
npm install --global miopa
miopa --help
```

For a project-local install, omit `--global` and use `npx miopa` in the project.
See [getting started](./docs/getting-started.md) to build from source or install a downloaded archive.

### Try a prerelease

Download the development archive from [GitHub Releases](https://github.com/iwizsophy/miopa/releases).
[Verify its SHA-256 and install it locally](./docs/getting-started.md#try-a-prerelease) to keep your global CLI unchanged.

## Quick start

Use a new, empty directory with port 4873 free. This example creates a lockfile for a single public dependency, approves that version and installs it through Miopa.
For a project with existing configuration, follow the [workspace setup instructions](./docs/getting-started.md#set-up-an-existing-project).

### 1. Create a sample lockfile

This step contacts your current npm registry before Miopa is configured. Review the package, version and integrity in `package-lock.json`.

```sh
npm init -y
npm install --package-lock-only --ignore-scripts --no-audit --no-fund is-number@7.0.0
```

### 2. Point npm at Miopa

Preview the new files, then create them.

```sh
miopa init
miopa init --write
```

Miopa creates three files in this example.

| File | Purpose |
| --- | --- |
| `.npmrc` | Send npm requests to `http://127.0.0.1:4873/`. |
| `miopa.config.json` | Start in `enforce` mode. |
| `miopa.allowlist.json` | Begin with an empty local allowlist. |

### 3. Approve the locked version

```sh
miopa generate-allowlist --lockfile ./package-lock.json
miopa doctor is-number
miopa check
```

The first command writes the list immediately. When updating a shared list, [preview the changes](./docs/allowlist.md#review-an-allowlist-before-saving) first.
Check that the route shows `OK` and `is-number@7.0.0` shows `PASS`.

### 4. Install through a temporary registry

```sh
miopa run -- npm ci --ignore-scripts
npm ls is-number
```

Miopa starts a listener, checks the lockfile, runs npm and stops the listener.
The last command should show `is-number@7.0.0`. To see why another version is blocked, run `miopa explain is-number@6.0.0`. Expect `BLOCK` and exit code 1.

For pnpm, [check the format of `pnpm-lock.yaml`](./docs/getting-started.md#check-the-pnpm-lockfile-format) and review the allowlist before running `miopa run -- pnpm install --frozen-lockfile`.
For repeated installs, use `miopa start` and leave it running in a separate terminal.
[Compare the two workflows](./docs/getting-started.md#check-and-install-with-a-temporary-registry).

## Guides

| Guide | Tasks |
| --- | --- |
| [Getting started](./docs/getting-started.md) | Install from npm or an archive, set up an existing workspace, record downloads and run one frozen install. |
| [Configuration](./docs/configuration.md) | Choose a mode, configure upstream registries and authentication, and read the audit log. |
| [CLI reference](./docs/cli.md) | Find a command by task, its options and the guide that explains its output. |
| [Allowlists and archive hashes](./docs/allowlist.md) | Review changes, combine lockfiles and pin approved archive hashes. |
| [Internal packages](./docs/internal-packages.md) | Import a local archive, reserve a name or scope and assign one source. |
| [GitHub Releases](./docs/github-releases.md) | Authenticate, sync versions, publish metadata and verify a release before and after publication. |
| [Public npm security checks](./docs/security.md) | Set a waiting period, block versions and check past downloads against OSV malware reports. |
| [Shared policies](./docs/shared-policy.md) | Check client compatibility, sign and distribute rules, review changes and suspend or restore a version. |
| [Pre-install checks](./docs/verification.md) | Verify archives, compare dependencies, preview stricter rules and measure batch checks. |
| [GitHub Releases cache](./docs/cache.md) | Prepare for offline use, measure disk usage, preview cleanup and repair damaged entries. |
| [Troubleshooting](./docs/troubleshooting.md) | Trace unexpected routes, diagnose GitHub access and look up reason codes. |

## Security and limits

- Miopa controls requests that reach it. A client cache, a direct URL or a scoped registry override can bypass the proxy. Run `miopa doctor` in the consuming project.
- Review lockfiles and package sources before generating rules. A pin verifies the bytes you approved. It cannot establish that the code is safe.
- `record` and `through` skip the local allowlist. Explicit security checks and the shared policy still apply. The waiting period and OSV checks are opt-in and cover the public npm host.
- Keep Miopa on loopback. Keep credentials outside untrusted projects. Package scripts can read files accessible to your user.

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

The manual **Publish Miopa** workflow defaults to `verify`. From `develop`, choose `development` to create a GitHub prerelease. On `main`, use `publish` for stable updates and `bootstrap` for the first publication. Both create a stable GitHub release first. Only after approval does the workflow fetch the same verified archive for npm. See the [release guide](https://github.com/iwizsophy/miopa/blob/main/RELEASING.md) for setup, first publication and recovery.

## Contributing

To report a bug or propose a change, see the [contribution guide](./CONTRIBUTING.md). Follow the [security policy](./SECURITY.md) to report a vulnerability privately. The [code of conduct](./CODE_OF_CONDUCT.md) explains how to report concerns about someone's behavior. For changes in each version, see [GitHub Releases](https://github.com/iwizsophy/miopa/releases).

## License

The [MIT License](./LICENSE) covers Miopa's own code and documentation. Its dependencies and the packages it serves retain their own licenses. See [third-party notices](./THIRD-PARTY-NOTICES.md) for the direct runtime dependencies. Release archives include `LICENSE`.
