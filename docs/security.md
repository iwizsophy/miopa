# Public npm security checks

[Miopa](../README.md) · [Japanese](./security.ja.md) · [CLI reference](./cli.md)

These controls apply to packages from `registry.npmjs.org`, including explicit routes to that host. For a private package, see [suspending an internal version](./shared-policy.md#suspend-one-internal-version).

- [Limit new releases and block known npm malware](#limit-new-releases-and-block-known-npm-malware)
- [Update the OSV database](#update-the-osv-database)
- [Emergency blocks](#emergency-blocks)
- [Explain a decision](#explain-a-decision)
- [Check for malware reported after a download](#check-for-malware-reported-after-a-download)
- [Example](#example)
- [Database and update schedule](#database-and-update-schedule)
- [Reading the result](#reading-the-result)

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

- **Waiting period.** `minimumDays` is a nonnegative integer. Each day is 24 hours from the publication time in the registry's `time` map. A positive value also blocks versions with missing or invalid publication times. For an urgent fix, add `"exclude": ["@example/core@1.2.3"]` inside `releaseAge`. Each exception waives only the age check for that exact version.
- **Malware.** Miopa checks active `MAL-` reports in the [OSV npm export](https://google.github.io/osv.dev/data/). The [OpenSSF reports](https://github.com/ossf/malicious-packages) cover known malware. An unreported version can still be unsafe and must still satisfy the configured waiting period. Miopa does not analyze package code or assess the severity of general vulnerabilities. Add `"action": "warn"` inside `malware` to log a warning when fetching a flagged archive and permit the download. The default is `"block"`.

These checks apply to the upstream host `registry.npmjs.org` in all modes including `through`. In `enforce`, the allowlist must also permit the version. Local archives, GitHub Releases, internal registries and mirrors on other hosts are outside the policy.

The server does not query OSV unless malware checking is enabled. Even with these checks off, Miopa rejects unsupported GET and HEAD paths that could expose a scoped name to a different default registry. Miopa filters versions and tags before resolution and checks the archive again before fetching it. If a lockfile pins a blocked version, the download fails. Miopa cannot control client cache hits or downloads that bypass the proxy. Use `miopa doctor` to check your routes.

## Update the OSV database

On first use, Miopa downloads the npm export (several hundred MB) and builds a per-user SQLite database. It checks for changes hourly and normally fetches only added or modified reports. Miopa sends no package names or registry credentials to OSV.

```bash
miopa update-osv
miopa update-osv --full
```

The first command checks for updates immediately. Use `--full` to rebuild from the entire export. To change the storage directory, set `MIOPA_OSV_CACHE_DIR` to the same absolute path for both the server and the update command.

The default `malware.refreshHours` is 1 and `malware.maxAgeHours` is 24. If an update fails, Miopa keeps using the last successful snapshot until it expires. With no usable snapshot, even `warn` returns HTTP `503` for public npm downloads. Check connectivity and run `miopa update-osv`. See [storage and recovery](#database-and-update-schedule) for details.

## Emergency blocks

Add `"denylist": { "example-package": "*", "@example/core": ">=2.0.0 <2.1.5" }` inside `security` and restart Miopa. Use exact package names and nonempty SemVer ranges. Ranges include prereleases. This example blocks every public version of `example-package` and the specified range of `@example/core`. Allowlist matches and waiting-period exceptions do not override a block.

An empty `denylist` adds no restrictions. The check includes scoped names, listings and direct archive requests. A blocked archive returns HTTP 403 (`MIOPA_DENYLIST_BLOCKED`) even in OSV warning mode. An internal source with the same name keeps its own rules.

## Explain a decision

```bash
miopa explain @example/core@2.0.0 --mode record
```

Use an exact version and the same options as the server. Miopa displays the source, policy checks, any remaining wait and the final decision. It reads the local OSV database and requests only public npm metadata if a publication time is needed. It indexes configured local archives but does not download anything to check availability. A local source can be allowed even if the requested version is missing. Use `miopa check` to test a locked version. Exit codes are 0 for allow, 1 for block and 2 for an incomplete check.

In `enforce` mode the allowlist must be readable and valid, even if the requested archive is local. Its rules apply only to upstream downloads. A package in `--local-dir` reserves its name for every version. Even when the requested version is missing, `explain` reports the local route. Use `miopa check` to check availability and `miopa doctor` to find lockfile URLs that bypass Miopa.

A skipped check grants no exception. An allowed version can still fail integrity checks. A warning counts as an allowed decision. Run `miopa update-osv` first if the snapshot is out of date.

## Check for malware reported after a download

In `record` and `enforce`, enabling OSV also retains a per-user history of successful public npm archive downloads for 30 days. Set `security.malware.historyDays` to a nonnegative whole number. Zero stops new entries. An entry expires after the number of days in effect at the latest download. Expired entries are excluded immediately and removed at the next successful database update. Existing entries keep their own expiry when you change the setting. History includes the name, version, expiry and matching report IDs. It contains no credentials, URLs or project paths. `through`, failed requests and HEAD requests never record a download.

After a successful scheduled or manual update, Miopa checks retained versions locally and warns on standard error about newly matching report IDs. A withdrawal clears the match. A later reinstatement can trigger a fresh warning. The history is shared by processes using the same OSV cache directory. Run `miopa scan --history` to list current matches again. A download does not establish that any code ran.

```bash
miopa scan --history
miopa scan --logs ./miopa.log.jsonl --lockfile ./package-lock.json
miopa scan --logs ./miopa.log.jsonl
miopa scan --lockfile ./package-lock.json
miopa scan --lockfile ./pnpm-lock.yaml --server-dir ../gate
miopa scan --history --logs ./miopa.log.jsonl --lockfile ./package-lock.json
```

Use at least one input. Miopa reports exact versions and every matching advisory ID once, with the input types that mentioned the version. A lockfile describes resolved dependencies and cannot establish whether they were downloaded. An old log without the selected registry origin is classified using its archive origin. Keep copies of old logs if necessary because `start` truncates its log file.

Run the scan in the server directory or pass `--server-dir` to use the server's `.npmrc` and configuration. Relative paths in `--logs` and `--lockfile` always start in the calling directory. A relative `--config` or `MIOPA_CONFIG` path starts in `--server-dir` if supplied, otherwise in the calling directory. Without `--server-dir`, a specified configuration file sets the server directory to its parent.

Supported lockfiles are npm `package-lock.json` and `npm-shrinkwrap.json` (v1–3) and `pnpm-lock.yaml` (v5, v6, v9). An explicit public registry URL is evidence of the original source. For an absent URL or a recognized Miopa URL, the scan uses current server routing. It skips local archive paths, workspace links and non-public registries. Review ambiguous results if registry settings have changed since the lockfile was written.

For [pnpm 12 lockfiles with two documents](./getting-started.md#check-the-pnpm-lockfile-format), `miopa scan` examines both the boot and project dependencies. It applies the same source filters to both and checks each public package name and version once.

An unknown log event or invalid download record stops the scan and reports the line number without printing log contents. Incomplete lockfiles can also stop the scan. Check the input and retry before treating the result as a clean scan.

The scan runs offline against the local OSV snapshot, independently of whether the server blocks or warns. Use the server's configuration to resolve missing registry information. Run `miopa update-osv` if the snapshot is missing or stale. Exit codes are 0 for no known matches, 1 for matches and 2 for invalid input or an incomplete check. Neither a block nor a match removes installed code or client caches.

## Example

In the server's `miopa.config.json`, include the checks you want to enable.

```json
{
  "security": {
    "denylist": { "@example/core": ">=2.0.0 <2.1.5" },
    "releaseAge": {
      "minimumDays": 3,
      "exclude": ["example-fix@1.2.3"]
    },
    "malware": {
      "enabled": true,
      "providers": ["osv"],
      "action": "block",
      "historyDays": 30,
      "refreshHours": 1,
      "maxAgeHours": 24
    }
  }
}
```

## Database and update schedule

The first startup with `malware.enabled` waits for the initial import. To prepare the database before starting the proxy, run `miopa update-osv` under the same operating system account. This command does not read the server configuration. It reports whether it loaded a snapshot or applied an incremental update, the number of records processed, and the storage directory. An unchanged index returns zero changes. `miopa update-osv --full` always downloads a fresh snapshot.

Miopa stores `npm-malware-v1.sqlite` under `miopa/osv` in the user's cache directory. On Windows the base directory is `%LOCALAPPDATA%`. On other platforms an absolute `XDG_CACHE_HOME` takes precedence over `~/.cache` (Linux) or `~/Library/Caches` (macOS). Set `MIOPA_OSV_CACHE_DIR` to override the entire directory with an absolute path. Keep it writable only by your account. If the database cannot be opened, startup fails.

Miopa reads the public npm export at `https://storage.googleapis.com/osv-vulnerabilities/npm/`. It never queries OSV for client package names or forwards credentials. Allow outbound HTTPS to this host. The first import requires room for the temporary ZIP, staging tables and SQLite journal in addition to the database. Plan for several hundred MB of traffic and temporary storage.

1. Compare each `MAL-` identifier and its modification timestamp in `modified_id.csv` with the local index. For up to 500 additions or changes, fetch just those JSON records by ID. Withdrawals remove their previous rules.
2. Download `all.zip` on first use, on an explicit full refresh, when more than 500 records change, or when a previous ID disappears. The full snapshot must agree with the index before a missing report can be removed.
3. Check revisions and records before committing the entire batch in one SQLite transaction. A failed or conflicting update leaves the last successful database and check time intact. The ZIP is temporary. Miopa keeps the report index and npm matching rules alongside the separate download history.

Miopa compares report and matching-rule counts with the saved snapshot when opening or updating the database. If a table or entries are missing, Miopa stops using the incomplete snapshot and rebuilds from the full export on update. Run `miopa update-osv --full` to replace damaged report data while retaining unexpired history. A database with an incompatible layout cannot be opened. Back it up before switching to an empty cache directory. The new directory has no history.

The running server checks for updates at startup if due and then every `refreshHours` (default 1). On failure it retries after five minutes. Both hour settings are positive integers and `maxAgeHours` (default 24) must be at least `refreshHours`. Age starts at the last successful check, including a check with zero changes. Manual updates are visible to a running server using the same database.

## Reading the result

- When public security checks are active, Miopa validates package names and version keys before relying on registry metadata. Inconsistent metadata produces HTTP 502 (`MIOPA_SOURCE_UNAVAILABLE`) unless Miopa can serve a local alternative. `explain` reports an error if it needs that metadata.
- A rejected version disappears from the version list, publication times and tags. When an upstream `latest` is blocked, Miopa uses the highest remaining stable version if available. A client asking for a missing exact version can report `ETARGET`.
- If all candidates are blocked and there is no local alternative, or if a client requests a blocked archive directly, Miopa returns HTTP 403 with `MIOPA_DENYLIST_BLOCKED`, `MIOPA_RELEASE_TOO_NEW`, `MIOPA_RELEASE_TIME_UNKNOWN` or `MIOPA_MALWARE_BLOCKED`. Malware denials include the report ID. A package excluded entirely by the allowlist still has an empty version list.
- Only `["osv"]` is supported for `providers`. With `action: "warn"`, Miopa prints a warning on an affected archive request. An unavailable or expired database returns HTTP 503 (`MIOPA_OSV_UNAVAILABLE`) even in warning mode. Local sources remain available. Check your connection and run `miopa update-osv`. If the index and export are out of sync, try again after the next export.
- With any security check active, Miopa refuses unrecognized public npm GET and HEAD routes such as `/<package>/<version>` with `MIOPA_SOURCE_RESTRICTED`. Use normal package metadata and archive routes. Without source assignments, the npm search and signing-key endpoints remain available.
