# GitHub Releases cache

[Miopa](../README.md) · [Japanese](./cache.ja.md) · [CLI reference](./cli.md)

These commands operate on the [GitHub Releases cache](./github-releases.md). They leave the npm cache, pnpm store, local archives, OSV database and policy cache alone.

- [Check usage and integrity](#check-usage-and-integrity)
- [Preview cleanup](#preview-cleanup)
- [Restore damaged entries](#restore-damaged-entries)

## Check usage and integrity

Use the same configuration as the server. Each command accepts `--server-dir <dir>`, `--config <path>` and `--json`. Shared policies require a valid local snapshot. Run `miopa update-policy` first if needed. Review the output privately because it can include package, repository and project names.

```sh
miopa cache list
miopa cache verify --json
```

Both commands work locally without a running server. `list` ranks packages by payload size and breaks it down by source and version. It includes former repositories and patterns in this configuration's database. It shows retention, last check, offline deadline and restrictions. When attestations are required, `[restricted]` also covers missing verification records and records that do not match the archive and metadata digests. Start Miopa online to recheck versions from a previous configuration. Archive and metadata bytes are separate from the total file sizes of SQLite, its write-ahead log and shared memory. Digest-only history is excluded from payloads.

`verify` runs SQLite's integrity check and checks stored archive hashes, package names, versions, metadata and policy suspensions. With both files present, it compares the manifests, size and integrity. Metadata alone cannot establish that the original body is still available.

## Preview cleanup

List **all** consumer lockfiles in `miopa.projects.json` using the same format as [`miopa check --projects`](./shared-policy.md#review-several-projects-together). Paths are relative to the list. Miopa cannot protect references omitted from these files.

```json
{"projects":[{"name":"app","lockfile":"../app/package-lock.json"},{"name":"tools","lockfile":"../tools/pnpm-lock.yaml"}]}
```

```sh
miopa cache prune --projects ./miopa.projects.json --keep-latest 2
miopa cache prune --projects ./miopa.projects.json --keep-latest 2 --apply
```

Prune protects referenced versions across sources, including aliases and direct requests for standard npm or Miopa hash URLs. It also keeps `keepVersions` and the newest N other eligible cached bodies per source. Restricted and suspended versions do not count toward N. **The one-time minimum defaults to 1.** It can remove older bodies within the configured `keepLatest` count without changing that setting. Only unreferenced bodies with an on-demand route and a matching GitHub listing are candidates. Startup-only, inactive, restricted and suspended entries stay out of cleanup. Miopa checks GitHub listings and any required release statements and published metadata without downloading archive bodies. `ON_DEMAND` describes the current listing and cannot guarantee a future download or offline access.

An unreadable or ambiguous lockfile, an inconclusive GitHub check or an integrity conflict blocks the entire cleanup. This includes a mismatch between a cached manifest and the archive. Check `unknownProjects` for unresolved references and `projects`, `availability` and `reason` for each decision. `reclaimableBytes` counts selected archive payloads. File sizes may shrink by a different amount. Metadata, digest history, name reservations and access records remain intact.

## Restore damaged entries

```sh
miopa cache repair
miopa cache repair --apply
miopa cache verify
```

Repair checks GitHub listings only for eligible damaged entries. A preview does not download archives. With `--apply`, Miopa downloads each candidate, verifies the recorded SHA-256, identity and available metadata, and restores only previously stored components. When attestations are required, both preview and apply verify the release statement and download the published metadata. Only sources with optional attestations can use metadata derived from a legacy archive. An interrupted lookup or download, including a file disappearing after listing, holds back all writes. If downloaded contents fail validation, Miopa skips that version and can restore other verified entries. Review the `reason` on each `SKIP` entry.

Miopa never resets the digest history, renews access, or automatically rebuilds a damaged database. Keep the original files if SQLite or a digest record cannot be verified.

Stop Miopa before applying changes and restart it afterwards so that in-memory copies reflect the result. Each apply recalculates its plan. Miopa compares any shared policy with GitHub before the first release lookup and again before writing. If the policy has changed, run `miopa update-policy` and review a fresh plan. Before writing, Miopa rechecks the configuration and routing and cancels on a concurrent database change. Prune rechecks project references. Repair rechecks for conflicts with manually registered archives. Neither operation changes manual imports, `--local-dir`, installed packages or the npm and pnpm stores. Normal suspension and access revocation rules still apply.

Exit code 0 means the operation completed with no unresolved issues. A cleanup preview can include removal candidates. Code 1 means an integrity conflict or outstanding findings, including a repair preview with damaged entries. Code 2 means the check or write could not complete. Review the result and retry after addressing the cause.
