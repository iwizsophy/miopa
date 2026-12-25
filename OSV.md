# Release age and OSV malware policy

## Scope and decisions

Miopa runs on each developer's computer. The optional checks apply to packages resolved through the public npm registry, including routes assigned to that registry. Local archives, imports, GitHub Releases and other registries keep their own trust boundaries. Mirrors are separate registries.

An explicit security policy applies in all three modes. This lets you use the checks without maintaining an allowlist. In `enforce`, both the allowlist and the security policy must permit a version. In `through`, audit logging stays off. The server makes no OSV requests unless malware checking is enabled. Even with all checks disabled, Miopa rejects unsupported GET and HEAD paths that would bypass a scoped registry in `.npmrc` and forward the package name to a different default registry.

Miopa uses the [OSV npm export](https://google.github.io/osv.dev/data/) to check known [OpenSSF malicious package reports](https://github.com/ossf/malicious-packages). Only active `MAL-` records affecting the npm ecosystem count. A missing report does not prove that a package is safe or waive the waiting period. Miopa does not analyze package code or assign severity to ordinary vulnerabilities.

## Emergency blocks

Add `"denylist": { "example-package": "*", "@example/core": ">=2.0.0 <2.1.5" }` under `security`. Restart the server after a configuration change. Keys are exact package names, including a scope when present. Values are nonempty SemVer ranges. The check includes prereleases. Use `*` for every version. An empty object adds no restrictions.

These rules cover public npm in all modes. They apply to both version listings and direct archive reads, including lockfiles. An allowlist match, an age exception and OSV warning mode cannot override an emergency block. A blocked archive returns HTTP 403 (`MIOPA_DENYLIST_BLOCKED`). Miopa never applies public npm advisories or emergency blocks to a same-name internal source.

## Explain a decision

Run `miopa explain @example/core@2.0.0 --mode record` from the server directory with the same settings as `start`. Use an exact version. The command prints the route and the outcome of each check. A skipped check does not grant an exception. A policy decision cannot confirm that an archive exists, that it passes integrity checks or that a client routes through Miopa.

In `enforce` mode the allowlist must be readable and valid, even if the requested archive is local. Its rules apply only to upstream downloads. A package in `--local-dir` reserves its name for every version. Even when the requested version is missing, `explain` reports the local route. Use `miopa check` to check availability and `miopa doctor` to find lockfile URLs that bypass Miopa.

The only registry request is a metadata lookup when a public release date is required. No archive is downloaded. OSV uses the current local snapshot without refreshing it. Run `miopa update-osv` first if necessary. Exit codes are 0 for an allowed version (including warnings), 1 for a block and 2 for an error such as unavailable OSV data.

## Check earlier downloads

In `record` and `enforce`, enabling OSV also retains a per-user history of successful public npm archive downloads for 30 days. Set `security.malware.historyDays` to a nonnegative whole number. Zero stops new entries. An entry expires after the number of days in effect at the latest download. Expired entries are excluded immediately and removed at the next successful database update. Existing entries keep their own expiry when you change the setting. History includes the name, version, expiry and matching report IDs. It contains no credentials, URLs or project paths. `through`, failed requests and HEAD requests never record a download.

After a successful scheduled or manual update, Miopa checks retained versions locally and warns on standard error about newly matching report IDs. A withdrawal clears the match. A later reinstatement can trigger a fresh warning. The history is shared by processes using the same OSV cache directory. Run `miopa scan --history` to list current matches again. A download does not establish that any code ran.

```bash
miopa scan --logs ./miopa.log.jsonl
miopa scan --lockfile ./package-lock.json
miopa scan --lockfile ./pnpm-lock.yaml --server-dir ../gate
miopa scan --history --logs ./miopa.log.jsonl --lockfile ./package-lock.json
```

Use at least one input. Miopa reports exact versions and every matching advisory ID once, with the input types that mentioned the version. A lockfile describes resolved dependencies and cannot establish whether they were downloaded. An old log without the selected registry origin is classified using its archive origin. Keep copies of old logs if necessary because `start` truncates its log file.

Run the scan in the server directory or pass `--server-dir` to use the server's `.npmrc` and configuration. Relative paths in `--logs` and `--lockfile` always start in the calling directory. A relative `--config` or `MIOPA_CONFIG` path starts in `--server-dir` if supplied, otherwise in the calling directory. Without `--server-dir`, a specified configuration file sets the server directory to its parent.

Supported lockfiles are npm `package-lock.json` and `npm-shrinkwrap.json` (v1–3) and `pnpm-lock.yaml` (v5, v6, v9). An explicit public registry URL is evidence of the original source. For an absent URL or a recognized Miopa URL, the scan uses current server routing. It skips local archive paths, workspace links and non-public registries. Review ambiguous results if registry settings have changed since the lockfile was written.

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

A day is 24 hours from the publication time of each version in the registry's `time` map. Missing or invalid timestamps block the version when the waiting period is positive. Use an exact `name@version` exception for an urgent fix. Exceptions apply only to age. They cannot authorize a package that the allowlist or malware policy blocks.

Miopa filters the version list and tags before npm or pnpm picks a version. It repeats the check before fetching an archive, including a request from a lockfile. A cached client download or a URL going directly to another server is outside Miopa's control. Use `miopa doctor` to check routing. A lockfile that pins a blocked version requires a deliberate dependency update.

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
