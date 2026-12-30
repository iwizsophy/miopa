# GitHub Releases cache

[Miopa](../README.md) · [Japanese](./cache.ja.md) · [CLI reference](./cli.md)

These commands operate on the [GitHub Releases cache](./github-releases.md). They leave the npm cache, pnpm store, local archives, OSV database and policy cache alone.

- [Check usage and integrity](#check-usage-and-integrity)
- [Prepare for offline use](#prepare-for-offline-use)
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

## Prepare for offline use

While online, use a trusted [project list](./shared-policy.md#review-several-projects-together) and one server configuration for all projects. Each project with a GitHub Releases version to prepare needs its npm or pnpm client. Miopa checks its routes using the client settings and lockfile. If the server uses a shared policy, its valid local copy must match the published policy. In `enforce` mode, supply the usual allowlist.

```sh
miopa cache prepare --server-dir ../gate --projects ./miopa.projects.json --plan --json
miopa cache prepare --server-dir ../gate --projects ./miopa.projects.json --apply <planId> --json
miopa check --server-dir ../gate --projects ./miopa.projects.json --offline --json
```

1. Review `entries`, the affected `projects` and the `reason` for each version. The plan checks the live release, applicable metadata and required attestations. It does not fetch any `.tgz`, modify the cache or renew access.
2. Replace `<planId>` with the full 64-character lowercase hexadecimal ID from the approved plan. Use the same arguments and GitHub credentials. Miopa checks the plan again, downloads only missing archives and verifies all applicable digests, package identities, metadata and lockfile constraints. If the inputs, release assets, credentials or relevant cache state change, review a new plan. Miopa checks the access deadline for every target just before saving, including versions marked `READY`. If one has expired, Miopa cancels the entire write. Preparation never evicts another version or overwrites a damaged archive.
3. Check `entries[].offline` for `PASS`. Miopa reopens the cache and checks each target offline, even when no write was needed. If `committed` is `true`, the changes are already in the cache even if the final check failed. Use `check --offline` with the same credentials for a separate project-wide check.

| Plan status | Next step |
| --- | --- |
| `READY` | Check `offlineUntil`. Miopa leaves an existing valid deadline unchanged. |
| `DOWNLOAD` | Apply the plan to fetch a missing archive. |
| `RECHECK` | Apply the plan to confirm access or record a required attestation for an existing archive. |
| `BLOCKED` | Check the release, suspension, route, hash, offline and retention rules. |
| `UNCONFIRMED` | Check connectivity, policy and permissions. Review `failures` for project input errors. |

`offlineUntil` is the earlier of the access and shared policy deadlines, or `null` without confirmed access. `offlineGraceHours: 0` disables offline use. For `RETENTION_LIMIT` review `keepLatest` and `keepVersions`. For `GITHUB_NOT_SELECTED`, an absent version falls outside startup selection. Review `keepVersions` or enable `onDemand` if appropriate. Use `cache verify` and `cache repair` for damage.

Exit 0 means a valid plan (possibly with pending work) or a successful offline recheck after application. Exit 1 indicates a block. Exit 2 takes precedence for incomplete checks, invalid inputs or a stale plan. A blocked or incomplete plan has no usable ID.

Preparation covers exact registry versions mapped to GitHub Releases, including transitive dependencies. Miopa skips workspace links, public or other registries and manually supplied versions (`skippedLocal`). It does not populate npm's cache or pnpm's store and cannot ensure that install scripts will work offline. A read-only plan does not revoke prior access. Use the regular online server checks or `miopa refresh` to update distribution status.

### Prepare through a specific time

Use `--until` on both commands to cover a planned work session. Replace the example with a future ISO 8601 timestamp including seconds and either `Z` or a UTC offset. Both commands must specify the same instant. Changing or omitting it requires a new plan.

```sh
miopa cache prepare --server-dir ../gate --projects ./miopa.projects.json --until 2030-01-15T17:00:00+09:00 --plan --json
miopa cache prepare --server-dir ../gate --projects ./miopa.projects.json --until 2030-01-15T17:00:00+09:00 --apply <planId> --json
miopa check --server-dir ../gate --projects ./miopa.projects.json --offline --require-local --json
```

An archive must remain available **past** the requested instant. A grant expiring at or before that instant needs a `RECHECK` (`GITHUB_GRANT_TOO_SHORT`). The plan shows its current `offlineUntil`. Applying the plan revalidates the release online and reuses verified bytes. It leaves sufficient grants alone. Without `--until`, preparation checks current availability.

Read `until` and `earliestDeadline.at` in UTC. The earliest deadline identifies the limiting `packages` and affected `projects`. If `policy` is true, the shared policy sets the limit for all listed projects. Miopa shows the current deadline for a locally verified version even when the requested interval is too long. For a version without a usable grant, Miopa estimates a deadline from the check time and `offlineGraceHours`. If such a version sets the limit, `estimated` is true. Check the actual deadlines after applying. With no applicable deadline, `earliestDeadline` is `null`.

- `RECHECK` with `GITHUB_RECHECK` also applies when Miopa previously recorded a missing archive. Confirm availability online and apply the plan to clear the record. A preview leaves it in place.
- `OFFLINE_GRACE_TOO_SHORT` means the configured grace period cannot cover the interval. Prepare closer to the start of work or choose an earlier end.
- `POLICY_DEADLINE` in `windowReason` means the saved policy expires too early. Check its expiry and run `miopa update-policy` online. Preparation cannot extend policy validity.
- `UNTIL_ELAPSED` means the end time passed during the check. Review a new plan with a future end time.

If the interval cannot be covered, Miopa stops before committing any of the batch. The final [local delivery check](./verification.md#check-what-miopa-can-serve-locally) also finds dependencies outside the scope of preparation.

### Use the prepared packages

During a GitHub outage, run `miopa start` from the same server directory you used for preparation. If you specified a configuration file, use that file again. Once Miopa is running, open the project directory in another terminal and run `npm ci` or `pnpm install --frozen-lockfile`. Keep the client registry pointed at Miopa.

For a single command, use [`miopa run --allow-cached-github`](./getting-started.md#install-during-a-github-outage). Miopa still tries GitHub first. Without this option, an incomplete GitHub check stops the install. An expired grant or denied access prevents offline use.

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
