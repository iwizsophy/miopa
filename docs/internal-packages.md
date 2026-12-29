# Internal packages

[Miopa](../README.md) · [Japanese](./internal-packages.ja.md) · [CLI reference](./cli.md)

A missing version of an internal package must stay at its assigned source. For [GitHub Releases](./github-releases.md), configure the exact package name. For a temporary stop, [suspend a version](./shared-policy.md#suspend-one-internal-version) and keep the mapping.

- [Register an internal package from a local archive](#register-an-internal-package-from-a-local-archive)
- [Serve local packages with the public registry](#serve-local-packages-with-the-public-registry)
- [Assign a package to one source](#assign-a-package-to-one-source)
- [Keep retired names private](#keep-retired-names-private)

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

**Since 0.9.0.** At startup Miopa reserves every exact package name found in `package/package.json` inside the folder's archives, including subdirectories. The reservation covers all versions in every mode. If only `@team/sample@1.0.0` is available locally, a request for `@team/sample@99.0.0` fails without querying a registry, even if a rule permits that version. `latest` selects the highest available stable version, or the highest prerelease if all are prereleases.

Remove conflicting registry assignments before starting. For a server-side registry scope, explicitly set the package name to `local` in `packageSources` where the shared policy permits it. Keep unrelated archives outside the directory. For a previously mixed package, choose one source and check existing lockfile URLs with `miopa doctor`.

After a successful startup, deleting the files or dropping `--local-dir` keeps the reservation in the workstation's policy cache for that configuration path. To release it, remove the archives, explicitly [unreserve the name](#retiring-internal-names) in the local configuration and restart. New machines and clean CI runs need their own archives or a shared `local` entry. A port conflict during startup leaves previous reservations in place.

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

## Keep retired names private

Miopa remembers names from `--local-dir`, `githubReleases` names and `packageSources` entries set to `local` (including scopes). If a later configuration omits one, the same workstation keeps the name local. To protect fresh machines and CI runners, keep the reservation in the file as well.

```sh
miopa policy retire @team/widget --file miopa.policy.json > next.policy.json
miopa policy validate --file next.policy.json
```

By default the command reads `miopa.policy.json` and requires an existing mapping. Write UTF-8 without a BOM. The command does not modify the input, update GitHub or delete manual copies. Review the output before replacing the shared policy. The command increments the revision, removes the mapping and leaves an exact `local` entry. A failed configuration update keeps previous reservations in force. Use a different output path so shell redirection cannot truncate the original file. To deliberately release a name, remove its reservation and add `"unreserve": ["@team/widget"]` in the same document. If a scope such as `@team/*` still protects it, also assign an exact registry URL for that name. [Review the policy diff](./shared-policy.md#review-policy-changes-before-merging) before merging.

### Retiring internal names

- Workstation reservations are recorded when starting Miopa. Their key is the absolute configuration path. Shared reservations are recorded on policy updates and also depend on the repository, policy path and ref. Miopa uses the policy cache directory for both histories. Existing caches can supply the last accepted policy. A new key or deleted cache has no history.
- An omitted reservation behaves like a `local` assignment. A direct switch to a registry is rejected unless the owner releases the reservation. Miopa checks the replacement configuration before committing a release. If activation fails, the old reservation remains in force and a later revision cannot silently drop it. Simulations read the relevant history without changing it.
- To release a reservation deliberately, remove the mapping and corresponding `local` entry and add `"unreserve": ["@team/widget"]` to the same document. Use a nonempty list of unique lower-case package names or scopes such as `@team/*`. Upgrade clients before using this field. Leave it in the policy so machines that skip revisions see it.
- To make a registry exception under a retained local scope, also set an exact registry URL. A workstation-local scope requires the same exact exception locally. Neither owner can release the other's reservation. A scope release leaves independently reserved names protected.
- `miopa diff` and `miopa policy diff` report `NAME_RESERVATION_LOST` when fresh clients could lose protection and `NAME_UNRESERVED` for a new explicit release, even without a lockfile in the policy review. Review these changes before contacting a registry.
