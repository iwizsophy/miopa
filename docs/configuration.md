# Configuration

[Miopa](../README.md) · [Japanese](./configuration.ja.md) · [CLI reference](./cli.md)

The client chooses where to send requests. The Miopa process chooses which source to contact for each package. Use separate directories if the project should not control the upstream settings.

- [Start the server](#start-the-server)
- [Settings and precedence](#settings-and-precedence)
- [Registry Resolution](#registry-resolution)
- [Logging](#logging)
- [Current Implementation](#current-implementation)

## Start the server

In a consumer workspace, put `registry=http://127.0.0.1:4873/` in the root `.npmrc`. Check for scope overrides with [`miopa doctor`](./troubleshooting.md). In the server directory, run `miopa start`. This `miopa.config.json` makes the basic defaults explicit.

```json
{
  "mode": "enforce",
  "host": "127.0.0.1",
  "port": 4873,
  "allowlistPath": "./miopa.allowlist.json"
}
```

In `enforce` mode you need a valid [allowlist](./allowlist.md), even if the only packages you serve are local. Use `{"packages": {}}` to grant no registry versions locally. For a first setup, [preview the files with `miopa init`](./getting-started.md#set-up-an-existing-project).

| Mode | Local registry allowlist | Upstream archive verification | Audit log |
| --- | --- | --- | --- |
| `enforce` | Required | Check upstream integrity when provided and any approved pin | Yes |
| `record` | Ignored | Check upstream integrity when provided and any shared pin | Yes |
| `through` | Ignored | Verify when the shared policy pins a hash | No |

All modes honor source assignments, local archive checks, shared rules and any enabled public npm checks.

## Settings and precedence

For `start`, command-line options override environment variables, which override the configuration file and then the defaults. The default file is optional. An explicitly selected file must be readable. Use a JSON object with unique keys. Unknown options or keys, repeated options and invalid values stop startup.

| Option | Environment variable | JSON key | Default |
| --- | --- | --- | --- |
| `--config` | `MIOPA_CONFIG` | — | `./miopa.config.json` |
| `--mode` | `MIOPA_MODE` | `mode` | `enforce` |
| `--host` | `MIOPA_HOST` | `host` | `127.0.0.1` |
| `--port` | `MIOPA_PORT` | `port` | `4873` |
| `--allowlist` | `MIOPA_ALLOWLIST` | `allowlistPath` | `./miopa.allowlist.json` |
| `--local-dir` | `MIOPA_LOCAL_DIR` | `localDir` | Unset |
| `--log-file` | `MIOPA_LOG_FILE` | `logFilePath` | Unset |
| `--upstream-registry` | `MIOPA_UPSTREAM_REGISTRY` | `upstreamRegistry` | `.npmrc`, then public npm |
| `--expose-request-id-header` | `MIOPA_EXPOSE_REQUEST_ID_HEADER` | `exposeRequestIdHeader` | `false` |

Use an integer from 1 through 65535 for the port. Use `true` or `false` for the request ID setting. Relative paths for `start` use the working directory. An explicit `--config` selects the input file.

Configure the following sections in JSON.

| Key | Guide |
| --- | --- |
| `packageSources`, `localDir`, `unreserve` | [Assign and reserve internal names](./internal-packages.md) |
| `githubReleases` | [Configure release assets, version selection and cache lifetimes](./github-releases.md) |
| `security` | [Delay releases, block versions and check public npm malware](./security.md) |
| `sharedPolicy` | [Select a repository, signature keys and refresh limits](./shared-policy.md) |

Use absolute paths for `MIOPA_RELEASE_CACHE_DIR`, `MIOPA_POLICY_CACHE_DIR` and `MIOPA_OSV_CACHE_DIR` to override the respective user caches. Use the same directories for the server and maintenance commands. For `generate-allowlist` the input and output variables are `MIOPA_LOGS`, `MIOPA_LOCKFILE` and `MIOPA_OUT`.

## Registry Resolution

For names without an imported or configured source assignment, Miopa resolves upstream registries from the server's `.npmrc`.

- `registry=...` is the default upstream registry
- `@scope:registry=...` selects the upstream for a scope. Miopa matches scope names case-insensitively in its server-side configuration.
- auth is still resolved per registry after the upstream is selected

When a home or project `.npmrc` points `registry` or `@scope:registry` back to Miopa itself, Miopa ignores those self-targeted entries for upstream resolution to avoid proxy loops. In that case it falls back to the remaining non-self `.npmrc` entries or the default `https://registry.npmjs.org/`.

On the proxy, registry and authentication values can reference environment variables, for example `//npm.company.example/internal/:_authToken=${COMPANY_NPM_TOKEN}`. A missing required variable stops startup. Use HTTP(S) registry base URLs and put credentials in per-registry auth entries.

`--upstream-registry <url>` and `MIOPA_UPSTREAM_REGISTRY` are only an explicit override for the default upstream registry. They are useful for CI, temporary environments, or cases where you want to pin the default upstream without relying on a home-level `.npmrc`. They do not replace scoped registry configuration.

Miopa reads the user's `.npmrc` first and then the one in its working directory. A local setting for the same key wins. A 401 or 404 response ends the lookup. Use `_authToken`, `_auth` or `username` with `_password`. The proxy uses server credentials for the selected registry. Keep credentials, query strings and fragments out of registry URLs. The optional form `${NAME?}` expands to an empty string if the variable is missing.

## Logging

- JSON Lines
- stdout output is mandatory in `record` and `enforce`
- file output is optional via `--log-file` in `record` and `enforce`
- a new run overwrites the specified log file, and logs do not rotate
- `through` emits no audit logs and ignores `--log-file`

Archive `HEAD` requests use the same version policy as `GET` and produce a separate `tarball_head` event on success. In `record` and `enforce`, and for pinned downloads in `through`, Miopa requests the entire upstream archive even when a client asks for a byte range. Only completed upstream downloads contribute pins from the log. Miopa sends rewritten metadata with `Cache-Control: no-store`.

`requestId` is for internal correlation and is not exposed in response headers by default.
`requestedSpec` records the selector only when Miopa can actually observe it. Metadata and passthrough events usually log `null`, while tarball events log the resolved concrete version.
Tarball URL rewriting derives the external origin per request with `Forwarded` first, then `X-Forwarded-*`, then `Host`.

Miopa-generated `400`, `403`, `404`, `502`, and `503` responses use a stable JSON body with `statusCode`, `error`, `code`, and `message`. Upstream errors are passed through for packages served exclusively by the upstream registry.

## Current Implementation

- Fastify proxy for metadata, tarball, and passthrough requests
- allowlist validation via `Ajv` and version evaluation via `semver`
- `.npmrc` resolution for default registry, scoped registries, and per-registry auth
- `generate-allowlist` merging that preserves `manual` rules and unknown properties

For request paths and header handling, see the [specification in Japanese](https://github.com/iwizsophy/miopa/blob/main/SPEC.md).
