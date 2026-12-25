# Shared policy and pinned archives

## Design decisions

Miopa runs on a developer workstation or a CI runner. Its operator chooses a trusted configuration file and a GitHub repository. A single versioned JSON file contains package source assignments, public npm security rules and an optional registry allowlist. Fetching one file avoids applying a mix of revisions. No shared server, writable Git checkout, remote commands or credentials in the document are required.

1. Treat the shared policy as a floor. Local settings can restrict additional versions. Apply the shared allowlist even in record and through modes. Require both lists when a local allowlist is enforced. Reject conflicting route assignments, including a local package override of a shared scope.
2. Bind a registry archive to an approved SHA-512, SHA-384 or SHA-256 SRI digest on an exact pin. Broader rules must never hide a conflicting hash. Check metadata for contradictions and verify the compressed archive before sending bytes. The lockfile supplies candidates for review, never an automatic replacement for a previously approved digest.
3. Fetch on startup and periodically. Validate the entire document before switching policies. Each request uses a consistent snapshot. If GitHub is unreachable, allow only a recently verified snapshot within its expiry. Reject lost access, invalid documents, decreasing revisions and changed content at the same revision. Keep the revision history across restarts. An invalid or expired policy must never silently disable enforcement.
4. Keep registry credentials, GitHub credentials, filesystem paths, local archive imports and service settings under local control. Continue using the existing GitHub Releases verification and local archive checks. Keep public npm security rules scoped to public npm. Test online, offline and failure behavior, including direct archive requests, read-only diagnostics and upgrades.

The trust boundary is the configured Miopa instance. Anyone who can change its startup configuration, replace local state or bypass it can also bypass this policy. Protect the policy repository and the configuration on CI runners. Review the policy and the project lockfile separately.

## Set up a shared policy

Start with a protected GitHub repository. Limit who can approve changes, particularly registry destinations and hashes. Save this example as `miopa.policy.json` at the root of its default branch. It reserves a local scope, rejects an example public release and permits a single registry version. Adapt all three controls to your project before use.

```json
{
  "schemaVersion": 1,
  "revision": 1,
  "packageSources": { "@company/*": "local" },
  "security": {
    "denylist": { "example-blocked": "1.0.0" },
    "releaseAge": { "minimumDays": 3 }
  },
  "allowlist": {
    "packages": {
      "@types/node": {
        "generated": [
          {
            "kind": "pin",
            "value": "24.12.2",
            "integrity": "sha512-A1sre26ke7HDIuY/M23nd9gfB+nrmhtYyMINbjI1zHJxYteKR6qSMX56FsmjMcDb3SMcjJg5BiRRgOCC/yBD0g=="
          }
        ]
      }
    }
  }
}
```

The allowlist in this example excludes every other registry version, including transitive dependencies. Omit the entire `allowlist` field if you only want to share routing and public npm security controls. A `local` assignment requires a local archive, import or GitHub Releases configuration on each machine. A missing local package never falls back to a public registry.

Use a trusted server directory separate from unreviewed project checkouts. Replace `company/npm-policy` below and save the file as `miopa.config.json` in that directory. This example uses `record` to illustrate enforcement with only the shared list. The default `enforce` mode also requires a local allowlist.

```json
{
  "mode": "record",
  "sharedPolicy": {
    "repository": "company/npm-policy",
    "path": "miopa.policy.json",
    "ref": "main",
    "refreshMinutes": 5,
    "maxAgeHours": 24
  }
}
```

Run the following commands from the server directory. Omit the first command if you only need to start the server. Startup always tries to fetch the policy.

```sh
miopa update-policy
miopa start
```

For a private repository, give the account or token read access to repository contents. Use the [same GitHub credentials as for Releases](./README.md#authenticate-to-a-private-release-repository). Miopa requests one file through the [GitHub Contents API](https://docs.github.com/en/rest/repos/contents#get-repository-content). It does not follow redirects. It trusts the selected repository and GitHub's HTTPS response. It does not verify an independent policy signature.

| Setting | Meaning |
| --- | --- |
| `repository` | Required GitHub.com owner and repository, separated by a slash. |
| `path` | Repository-relative filename. Defaults to `miopa.policy.json`. |
| `ref` | Optional branch, tag or commit. Defaults to the repository's default branch. A fixed commit prevents automatic adoption of new revisions. |
| `refreshMinutes` | Whole minutes between checks, 1–60. Defaults to 5. |
| `maxAgeHours` | Maximum age since a successful online check, 1–72 whole hours. Defaults to 24. Offline use never resets this clock. |

Use letters, digits, dots, underscores, hyphens and slash-separated components in paths and refs. Avoid empty components, `.` and `..`. Use UTF-8 JSON without a BOM, at most 1 MiB. Use unique JSON keys. Set `schemaVersion` to 1 and `revision` to a positive safe integer. Increment the revision for **every** change, even whitespace changes and reversions. Supply at least one of `packageSources`, `security` or `allowlist`. To impose an absolute deadline, add a top-level `expiresAt` timestamp such as `2030-01-01T00:00:00Z`. Renew it in a higher revision before that date.

## Review and publish pins

From a trusted lockfile, prepare a candidate list and review its diff before committing it in the policy repository. Keep the previous list in the output file when regenerating it. Otherwise Miopa cannot compare the new hashes with the old ones.

```sh
miopa generate-allowlist --lockfile ./package-lock.json --out ./miopa.allowlist.json
```

Use `pnpm-lock.yaml` for pnpm. Copy the reviewed list, including its `packages` field, into the shared document's `allowlist`. The [allowlist schema](./miopa.allowlist.schema.json) applies to both lists. Pins cover the compressed registry archive. Use one canonical, padded SRI digest for each exact version. The generator selects SHA-512, SHA-384 or SHA-256 in that order. Legacy SHA-1 alone and audit logs alone supply version information only. Review digest-free pins separately. Miopa rejects duplicate JSON keys and inconsistent digests for the same name, version and hash algorithm across multiple lockfile entries, even if the strongest digest agrees. A digest identifies bytes and gives no assurance about the publisher or the safety of their code.

If the lockfile disagrees with an existing pin, investigate the original release before changing any approval. A different hash at the same version can indicate a replaced artifact. Prefer publishing a new package version. A shared policy increasing its revision can intentionally change a pin. A conflicting local pin in enforce mode still prevents activation.

## What the server enforces

- Shared and local assignments must agree, including overlaps between exact names and scopes. The shared document may select a registry URL, so only trust administrators authorized to choose upstreams. Keep tokens out of that document. Existing local and GitHub Releases archives retain their own validation and take no registry pins.
- For public npm, either denylist can reject a version. The longest applicable release wait wins. An exception only affects the list that grants it. If either OSV policy blocks malware, blocking wins. The shortest refresh interval and maximum age apply. Download history stays under local control. A shared policy cannot set `security.malware.historyDays`.
- In all modes, only registry versions allowed by the shared list can pass. In enforce mode, they must also match the local list. A manual pass or range never disables an exact pin. Metadata that advertises a contradictory digest is filtered. Direct requests for that version receive HTTP 403. For a pinned GET, Miopa verifies the full response against the approved hash and any supplied upstream integrity before sending bytes. A mismatch returns HTTP 502. HEAD verifies the version and metadata only.
- If any version of a package has an integrity pin, Miopa gives each version a stable download URL. The standard form is `/<name>/-/<basename>-<version>.tgz`. Assigned registries use `/<name>/-/miopa-registry/<encoded-version>.tgz`. An upstream alias such as `latest.tgz` can move, so a client must use the URL in Miopa's metadata. Regenerate locks containing opaque URLs through Miopa and review the resulting changes before installing.
- Keep using Miopa as the client registry. With a shared policy, Miopa refuses writes, audit submissions and unsupported read paths. Existing package-manager caches or direct URLs can avoid making a request. Run `miopa check` before installation and check client routing with `miopa doctor`. A matching lockfile digest is a preflight check. Actual archive verification happens on download.

## Updates and recovery

Each request uses the policy active when the request starts. An update replaces the shared controls together. The local allowlist, registry credentials and archive index remain as loaded at startup. Restart after changing local files. The server polls independently of `miopa update-policy`. This command validates the document against local settings and updates the cache for diagnostics. It does not signal running processes. For an immediate change, restart the server.

The on-disk SQLite cache is separate for each configuration path, repository, file and ref. Miopa uses the user cache directory under `miopa/policies`. Set `MIOPA_POLICY_CACHE_DIR` to an absolute directory to override it. Keep the directory private and persistent. The digest and highest accepted revision detect accidental corruption and rollback relative to that cache. The running server retains the revision and digest even if the cache disappears. A new process with an empty cache has no prior revision to compare against. If two updates overlap, Miopa discards a late response and retries once when another process has already changed the cache. Repeated concurrent changes stop the update.

| Situation | Result and recovery |
| --- | --- |
| Network outage, rate limit or GitHub server error | Startup and periodic checks may reuse a verified copy until the earlier of the two deadlines. An explicit update reports the failure. |
| Access denied, missing file, invalid response, expired policy or rollback | Startup fails or the running server suspends delivery with HTTP 503 and `MIOPA_POLICY_UNAVAILABLE`. A rejected response prevents subsequent offline reuse. Check access and publish corrected content with a higher revision if needed. |
| Conflicting sources or hashes | Resolve the conflict. A server with a local configuration change needs a restart. |
| No usable cache for diagnostics | Run `miopa update-policy` from the server directory using the same configuration. Read-only diagnostics never download a replacement policy. |

Avoid automating deletion of the cache to recover from an error. Restore the last approved policy under a new revision and let the server refresh. A fresh, valid response restores delivery automatically.
