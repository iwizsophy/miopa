# Troubleshooting

[Miopa](../README.md) · [Japanese](./troubleshooting.ja.md) · [CLI reference](./cli.md)

First check whether the client contacts Miopa. Then inspect the selected source with `miopa explain name@version` and run `miopa check` against the lockfile.

- [Check the download route before installing](#check-the-download-route-before-installing)
- [Find a registry override](#find-a-registry-override)
- [Diagnose GitHub access on a new machine](#diagnose-github-access-on-a-new-machine)
- [Check results](#check-results)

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

Doctor follows npm aliases to the target package and checks root `overrides` before a lockfile exists. For a mixed-case scope, doctor uses the original spelling for the client's registry lookup and the lowercase name for Miopa's source assignment. With pnpm it also reads catalogs, registry prefixes, `packageExtensions` and member-specific lockfiles. A conditional rule that points outside Miopa produces `REVIEW`. The same finding identifies a protected name aliased to a package with a different source assignment. After changing a source, check existing lockfile archive URLs before regenerating the lockfile.

Doctor reads local declarations. Lifecycle scripts, pnpm hook code, existing client caches and upstream behavior are outside its inspection. When a reverse proxy exposes a path prefix, verify that clients can fetch the archive URLs advertised by that proxy.

## Find a registry override

```sh
miopa doctor --plan
miopa doctor @team/core --plan --json
```

For example, a user-level `@team:registry` can override a project default. The plan shows the effective setting and proposes an entry for that scope at the workspace root. An environment or command-line override requires a change there. For pnpm, check `registries` in `pnpm-workspace.yaml` as well. When the client only exposes the effective setting, Miopa leaves the source unspecified. Preserve any private upstream mapping in the server configuration before changing a shared `.npmrc`.

If npm rewrites an archive URL with `replace-registry-host`, the default `registry` applies to that URL even when the package has its own scope mapping. Check the suggested registry before regenerating the lockfile. For a wildcard listener, use the loopback address in the plan or supply a reachable `--gate-url`.

`findings` describes current routes. `changes` lists proposed edits. `remaining` shows what still needs attention if those settings take effect, such as direct Git dependencies or fixed archive URLs. Review the source before regenerating a lockfile. Re-run the diagnostic after editing. The plan is local and requires a valid cached copy if a shared policy is configured. Use `--setup` before the first sync.

## Diagnose GitHub access on a new machine

```sh
miopa doctor --check-github
miopa doctor @team/widget --server-dir ../gate --check-github
```

By default, `doctor` checks local routes. Add `--check-github` to see the credential source without the token, check the live shared policy and inspect the release repositories. This works before the first sync, even without a lockfile. In `enforce` mode provide the local allowlist. A package name limits release checks to that name and its alias targets.

Miopa checks the latest matching stable release and versions covered by `keepVersions`. With `onDemand`, it checks all eligible versions. It reads asset listings, including sizes and SHA-256 declarations. For required attestations it also verifies the statement and downloads the metadata JSON. It never downloads archives or updates caches during diagnosis. A private repository may look missing when access is denied. Check the repository name and read permissions. A GitHub finding (`FAIL`) returns 1. An incomplete diagnosis (`ERROR`), including a temporary outage or invalid configuration, returns 2 and takes precedence.

[Check GitHub credentials](./github-releases.md#authenticate-to-a-private-release-repository) for the account that runs Miopa. For an initial setup, use [`doctor --setup`](./getting-started.md#check-a-new-workstation-or-ci-runner). If a version disappeared, check [release availability](./github-releases.md#what-happens-if-a-release-disappears) and [the running policy](./shared-policy.md#confirm-the-running-policy).

## Check results

Use `reasonCode` in automation. Read `reason` (or `error`) and `suggestions` for context. Common codes include the following.

| Code | Next step |
| --- | --- |
| `VERSION_SUSPENDED` | Run `miopa explain name@version`. Update the lock to a verified replacement or wait for a reviewed resumption. |
| `INVALID_OPTIONS`, `PROJECT_LIST_INVALID` | Review the command options, URLs and project list before rerunning the check. |
| `POLICY_EXPIRED` | Obtain a current candidate and rerun the check. A project in progress loses its partial results and subsequent projects get the same error. |
| `GITHUB_NOT_RETAINED` | Run `--fresh-github` to check the asset listing before considering changes. |
| `GITHUB_NOT_SELECTED` | Compare `currentStatus` with `status`. Review on-demand access or an exact startup selection. |
| `REGISTRY_REQUIRED` | [Local delivery](./verification.md#check-what-miopa-can-serve-locally) needs an archive Miopa can serve. Restore registry access or arrange an approved local source. A pin alone supplies no bytes. |
| `GITHUB_CACHE_MISS`, `GITHUB_RECHECK` | A local miss says nothing about publication. While online, [plan and apply cache preparation](./cache.md#prepare-for-offline-use), then repeat `check --offline`. |
| `GITHUB_RELEASE_MISSING`, `GITHUB_ARCHIVE_MISSING` | Confirm the published stable tag or matching archive with the publisher. |
| `GITHUB_ACCESS_DENIED`, `GITHUB_UNCONFIRMED` | Verify repository access and credentials. A private repository can return 404 on an access failure. If `run` reports an interrupted listing, retry when all pages are available. |
| `GITHUB_RELEASE_AMBIGUOUS`, `GITHUB_ASSETS_INVALID` | Ask the publisher to check for duplicate tags, duplicate assets and invalid sizes or digests. |
| `GITHUB_RATE_LIMIT` | Wait for the API limit to reset. If GitHub returned 404 or 410 first, Miopa still needs to confirm repository access. |
| `GITHUB_UNAVAILABLE` | Check connectivity and GitHub availability. If you prepared the locked versions, [allow cached GitHub archives during installation](./getting-started.md#install-during-a-github-outage). |
| `GITHUB_POLICY_BLOCK`, `ALLOWLIST_MISS`, `DENYLIST_MATCH` | Review the applicable release, allowlist or denylist rule. |
| `GITHUB_INTEGRITY_MISMATCH`, `PIN_MISMATCH`, `INTEGRITY_MISMATCH` | Stop installation and compare trusted bytes, metadata, lockfile and approved hashes. |
| `CLIENT_REGISTRY_BYPASS`, `LOCKED_ROUTE_BYPASS` | Check the effective client settings and locked URLs with `miopa doctor` and `miopa check`. |
| `LOCKFILE_INVALID` | Check the path and format of the reported lockfile. For pnpm, check the [pnpm lockfile format](./getting-started.md#check-the-pnpm-lockfile-format). Keep both documents in a pnpm 12 lockfile. If either is broken, regenerate the file with the project's pnpm version. |
| `CLIENT_UNAVAILABLE` | Check the installed client and workspace settings. If `pnpm config list --json` warns that settings from a configuration package are missing, restore the package from an approved source before retrying. Keep the output private. |

On Windows, when a project declares `configDependencies`, Miopa passes the workspace patterns to pnpm to discover members without installing configuration packages. If a pattern contains characters that Miopa cannot safely pass to `pnpm.cmd`, put the directory containing `pnpm.exe` first on `PATH` and retry. Keep the original patterns, including exclusions.

If a later block follows an earlier warning, the block supplies the reason code. The warning and its suggested response remain visible. Miopa prints suggestions without applying them. Use the exit code and status for new or unrecognized codes.

See [pre-install checks](./verification.md) for project results, [logging](./configuration.md#logging) for request IDs and [public npm errors](./security.md#reading-the-result) for HTTP status codes.
