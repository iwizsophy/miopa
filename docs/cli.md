# CLI reference

[Miopa](../README.md) · [Japanese](./cli.ja.md)

Run `miopa --help` to see the commands in your installation. If you are reading the development branch, check the [changelog](../CHANGELOG.md) for unreleased commands. Brackets `[ ]` mark optional arguments, angle brackets `< >` mark placeholders and `|` separates alternatives.

- [Set up and install](#set-up-and-install)
- [Check dependencies and manage permissions](#check-dependencies-and-manage-permissions)
- [Serve internal packages](#serve-internal-packages)
- [Review and update a shared policy](#review-and-update-a-shared-policy)
- [Investigate a public package](#investigate-a-public-package)
- [Maintain the release cache](#maintain-the-release-cache)
- [Reading results](#reading-results)

## Set up and install

[Initialize a workspace](./getting-started.md), [configure the server](./configuration.md) and [diagnose routing](./troubleshooting.md). Use `start` for a long-running local listener or `run` for one locked install. [Check the live state](./shared-policy.md#confirm-the-running-policy) with `status`.

Run `miopa --version` to identify the CLI. Use `doctor --upgrade` or `policy validate --min-client` to [check client compatibility](./shared-policy.md#check-client-compatibility-before-rollout) before distributing changes.

```text
miopa --version
miopa init [--policy <owner/repo>] [--project <dir>] [--server-dir <dir>] [--manager npm|pnpm] [--write] [--json]
miopa doctor [package] [--project <dir>] [--server-dir <dir>] [--config <path>] [--gate-url <url>] [--manager npm|pnpm] [--registry <url>] [--check-github [--preview-verification [--json]] | --plan [--json] | --setup [--check-npm] [--require-running] [--json]]
miopa doctor --upgrade --from <version> [--server-dir <dir>] [--config <path>] [--policy-file <path>] [--projects <path> | --project <dir> | --lockfile <path>] [--require-command <names>]... [--json]
miopa start [--config <path>] [--mode <record|enforce|through>] [--host <host>] [--port <port>] [--local-dir <folder>] [--allowlist <path>] [--log-file <path>] [--upstream-registry <url>] [--expose-request-id-header]
miopa run [--project <dir>] [--server-dir <dir>] [--config <path>] [--allow-cached-github] -- (npm ci | pnpm install --frozen-lockfile) [--ignore-scripts]
miopa status [--server-dir <dir>] [--config <path>] [--port <port>] [--json]
```

## Check dependencies and manage permissions

[Check locked versions and compare dependencies](./verification.md) before [updating the allowlist](./allowlist.md#review-an-allowlist-before-saving).

With `generate-allowlist`, use `--plan` to preview changes and `--apply <planId>` to save the reviewed plan. Replace `<planId>` with the full ID from the preview. The options `--projects`, `--server-dir`, `--config`, `--policy-file` and `--json` each require one of these two modes. A plain `--lockfile` or `--logs` command writes immediately.

```text
miopa check [--projects <path> | [--lockfile <path>] [--project <dir>] [--manager npm|pnpm]] [--server-dir <dir>] [--config <path>] [--gate-url <url>] [--registry <url>] [--policy-file <path> [--check-npm]] [--check-github] [--fresh-github] [--preview-verification] [--verify-archives] [--offline [--require-local]] [--stats] [--json]
miopa diff [--base <ref>] [--project <dir>] [--lockfile <path>] [--manager npm|pnpm] [--server-dir <dir>] [--config <path>] [--json]
miopa generate-allowlist [[--logs <path>] [--lockfile <path>] | --projects <path>] [--out <path>] [--plan | --apply <planId>] [--server-dir <dir>] [--config <path>] [--policy-file <path>] [--json]
```

## Serve internal packages

[Import an archive](./internal-packages.md) or [prepare and verify GitHub Releases assets](./github-releases.md). Check [which projects use a version](./shared-policy.md#check-before-removing-a-release) before withdrawing it. `refresh` checks release availability and metadata.

```text
miopa import <file.tgz> [--config <path>] [--local-dir <folder>]
miopa generate-metadata <file.tgz>
miopa release verify <directory|file.tgz> --tag <version> --policy-file <path> [--repository <owner/repo>] [--published | [--check-dependencies] [--projects <path>]] [--json]
miopa release impact <package@version> --projects <path> [--policy-file <path>] [--json]
miopa refresh [package] [--config <path>]
```

## Review and update a shared policy

[Validate, sign and review a policy](./shared-policy.md). `policy add github` and `policy retire` print a candidate. Save it separately for review. [Retiring a mapping](./internal-packages.md#keep-retired-names-private) keeps the name reserved. `update-policy` refreshes the local copy.

```text
miopa policy validate [--file <path>] [--min-client <version>] [--json]
miopa policy sign --repository <owner/repo> --key <private-key.pem> [--path <remote-path>] [--file <local-path>] [--json]
miopa policy verify --repository <owner/repo> --public-key <base64> [--path <remote-path>] [--file <local-path>] [--json]
miopa policy add github <owner/repo> --version-range <range> [--file <path>] [--asset-pattern <glob>] [--package <name>] [--keep-latest <count>] [--require-attestation]
miopa policy retire <package> [--file <path>]
miopa policy diff --base <ref> [--file <path>] [--lockfile <path> | --projects <path>] [--json]
miopa update-policy [--config <path>]
```

## Investigate a public package

[Explain a decision, update the OSV database or scan past downloads](./security.md). The scan reads the local snapshot. Use one or more of `--history`, `--logs` and `--lockfile`.

```text
miopa explain <name@version> [start options]
miopa update-osv [--full]
miopa scan [--history] [--logs <path>] [--lockfile <path>] [--server-dir <dir>] [--config <path>]
```

## Maintain the release cache

[Manage the GitHub Releases cache](./cache.md). `list` and `verify` work locally. For offline use, review `prepare --plan` online and pass the returned ID to `prepare --apply <planId>`. `prune` and `repair` check GitHub and preview changes unless you specify `--apply`. For cleanup, list every project to protect.

```text
miopa cache list [--server-dir <dir>] [--config <path>] [--json]
miopa cache verify [--server-dir <dir>] [--config <path>] [--json]
miopa cache prepare --projects <file> (--plan | --apply <planId>) [--until <timestamp>] [--server-dir <dir>] [--config <path>] [--json]
miopa cache prune --projects <file> [--keep-latest <count>] [--apply] [--server-dir <dir>] [--config <path>] [--json]
miopa cache repair [--apply] [--server-dir <dir>] [--config <path>] [--json]
```

## Reading results

For `doctor --upgrade`, `cache prepare` and `check`, point `--server-dir` at the existing directory where you run Miopa. A missing directory or a file in its place gives exit code 2, including in `through` mode.

A successful diagnostic can still include warnings or unverified entries. Review each command's output and [reason codes](./troubleshooting.md#check-results). If `run` starts the client, it normally returns the client's exit code.
