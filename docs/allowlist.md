# Allowlists and archive hashes

[Miopa](../README.md) · [Japanese](./allowlist.ja.md) · [CLI reference](./cli.md)

For an existing list, preview the change and keep the approved hashes for comparison. To start a new list, [record downloads or use a lockfile](./getting-started.md#record-traffic-and-apply-an-allowlist).

- [File format](#file-format)
- [Review an allowlist before saving](#review-an-allowlist-before-saving)
- [Combine projects in one allowlist](#combine-projects-in-one-allowlist)
- [Pin the archive for one version](#pin-the-archive-for-one-version)
- [Review and publish pins](#review-and-publish-pins)

## File format

The default file is `./miopa.allowlist.json`. See the [schema](../miopa.allowlist.schema.json) and the [example](../miopa.allowlist.example.json).

The npm package exports the schema and example as `miopa/miopa.allowlist.schema.json` and `miopa/miopa.allowlist.example.json`.

Use these fields for each package.

- `generated`: required, managed by `generate-allowlist`
- `manual`: optional, managed by humans

Choose the rule to apply.

- `pin`: exact version with an optional archive hash
- `range`: npm semver range syntax
- `pass`: all versions in this list, subject to pinned hashes

Extra properties are allowed. Miopa reserves `integrity` for `pin` rules. Use unique JSON keys in configuration files, allowlists and npm lockfiles.

`generate-allowlist` combines the versions from `--logs` and `--lockfile` when you specify both. It skips local downloads when reading audit logs. It reads the lockfile independently, so a package served by the local registry can still contribute a pin through the lockfile. Supported inputs are `package-lock.json`, `npm-shrinkwrap.json`, and [`pnpm-lock.yaml`](./getting-started.md#check-the-pnpm-lockfile-format). The command preserves `manual` rules and extra properties on package entries. It does not read `package.json`.

For a two-document pnpm 12 lockfile, the plan includes packages from both the boot and project documents. The same name and version produce one rule. If the documents disagree about the hash of the same bytes, Miopa reports `PIN_CONFLICT` and leaves the allowlist unchanged.

With [`lockfile.integrityTarget: tar`](https://pnpm.io/settings/store#lockfileintegritytarget), the project can record a hash of the uncompressed tar while the boot document records a hash of the `.tgz` for the same version. Only the `.tgz` hash can become an allowlist pin. If a version has only a tar hash, Miopa keeps any existing pin and otherwise records just the version. Use `miopa check --verify-archives` to verify both kinds of hashes.

## Review an allowlist before saving

Regeneration rebuilds the generated pins from the selected inputs. A single project's lockfile can remove versions needed by another project. Keep the existing allowlist in the output location so Miopa can compare the approved hashes.

```sh
miopa generate-allowlist --lockfile ./package-lock.json --plan
miopa generate-allowlist --logs ./miopa.log.jsonl --plan --json
```

The offline preview writes no files. It shows `ADD`, `REMOVE`, `UPDATE` (digest change) and `KEEP` for generated pins. A removal can still be allowed by a manual rule. If a manual rule continues to allow an omitted version, Miopa retains its generated hash. `before` and `after` show local grants, integrity and effective decisions. `ALLOW` and `BLOCK` describe the reviewed rules for the selected mode. In `record` and `through`, the local list is inactive. A shared allowlist still applies. `LOCAL` uses separate local or GitHub controls. `REVIEW` needs a time or malware check. Run `miopa check` to confirm real client routes and delivery conditions.

The preview uses the current directory's server settings and any required saved policy. Select another context with `--server-dir` or `--config`. Use `--policy-file` to simulate a trusted policy file. These flags do not select an output. Set `--out` explicitly for a custom list. Without `--plan` or `--apply`, the existing single-lock and log commands still write immediately.

## Combine projects in one allowlist

Use the [project list](./shared-policy.md#review-several-projects-together) accepted by `miopa check`. List every consumer. Paths are relative to the list. Miopa does not discover unlisted users.

```sh
miopa generate-allowlist --projects ./miopa.projects.json --plan --json
miopa generate-allowlist --projects ./miopa.projects.json --apply <planId>
```

Review the plan, then replace `<planId>` with the complete `sha256:…` value from the preview. Repeat the same input, output and configuration arguments. The ID binds the review to this machine's inputs and destination. It is not a signature. Save only after independently checking new pins. A project list requires `--plan` or `--apply <planId>`. Do not combine it with log or single-lock inputs, including `MIOPA_LOGS` and `MIOPA_LOCKFILE`.

The report lists the projects that need each version. For example, if Web uses 2.0.0 and Tools uses 1.0.0, both pins remain. Repeated references produce one pin. Missing files, conflicting source evidence or hashes, and changed plans stop the whole update. The command checks explicit lockfile evidence offline and does not run clients. It edits only the selected local allowlist. Restart a running Miopa to load the change. Workspace links, bundled packages and direct URL dependencies do not generate registry pins. `--projects` cannot check unrecorded client routing. Use `miopa check --projects ./miopa.projects.json` for that step.

With `--plan` or `--apply`, `--json` returns a single report. Exit 0 means preview or save succeeded, 1 means a conflict or changed plan, and 2 means invalid input or an incomplete operation. Check `applied` to tell a preview from a save. If `PLAN_CHANGED` appears, run `--plan` again. Do not reuse an old ID. If `PENDING_WRITE` appears after a write was interrupted, make sure no writer is running before removing a leftover `<output>.miopa-pending` file.

## Pin the archive for one version

Use a reviewed lockfile to generate a candidate allowlist. Before starting Miopa, compare the proposed hashes with values from a trusted source. Substitute a version from your lockfile for `@types/node@24.12.2`. A hash from an untrusted lockfile cannot establish who published a package or whether it is safe.

```sh
miopa generate-allowlist --lockfile ./package-lock.json --out ./miopa.allowlist.json
miopa explain @types/node@24.12.2
```

The [example allowlist](../miopa.allowlist.example.json) shows a pin for `@types/node`. A `pin` in `manual` or `generated` can have one `integrity` value in Subresource Integrity (SRI) format. Use the algorithm name, a hyphen and the Base64 digest of the compressed `.tgz`. For registry entries, the generator prefers SHA-512, then SHA-384, then SHA-256. Logs and SHA-1 alone supply only versions. Regeneration preserves hashes for versions that remain allowed. It stops if digests conflict, even across multiple copies of the same package version. Verify the archive independently before changing an approved value.

- A matching `pass` or `range` cannot override a pin. If the registry publishes a conflicting digest for the same algorithm, Miopa hides the version and rejects direct `GET` and `HEAD` requests with HTTP 403.
- If any version has a pinned hash, Miopa uses a versioned path such as `/@team/widget/-/widget-1.0.0.tgz` for every registry version of that package. Registries assigned by `packageSources` keep the `/-/miopa-registry/` path. If an old lockfile uses an opaque URL such as `/@team/widget/-/latest.tgz`, refresh it through Miopa and review the changes before installing.
- `HEAD` checks metadata only. On `GET`, Miopa verifies the entire archive against the pin and any upstream `dist.integrity` before sending bytes. A mismatch returns HTTP 502. A missing upstream digest never disables the pin.
- `miopa explain` shows the pin. `miopa check` reports `BLOCK` on a conflicting lockfile digest or `WARN` if no digest is comparable. With `--verify-archives`, Miopa can check a pin directly against the downloaded file. `miopa diff` flags changes to the approved hash or its removal while the version remains allowed.

Pins cover registry downloads through Miopa. Local archives and GitHub Releases keep their own checks. Direct downloads and packages reused from a client cache are outside Miopa's control.

## Review and publish pins

From a trusted lockfile, prepare a candidate list and review its diff before committing it in the policy repository. Keep the previous list in the output file when regenerating it. Otherwise Miopa cannot compare the new hashes with the old ones.

```sh
miopa generate-allowlist --lockfile ./package-lock.json --out ./miopa.allowlist.json --plan
miopa generate-allowlist --lockfile ./package-lock.json --out ./miopa.allowlist.json --apply <planId>
```

For multiple consumers, replace `--lockfile ./package-lock.json` in both commands with `--projects ./miopa.projects.json` using the [same project list](./shared-policy.md#review-several-projects-together). A new input set replaces the generated pins. An omitted project can lose its grants. The report lists project references and distinguishes removing a generated pin from losing effective access. Review manual rules, active shared constraints and conditional results as well as version and digest changes. Miopa refuses contradictory sources or digests for the same package version across the listed locks.

The preview runs offline with the selected server settings and any required saved shared policy. Add `--policy-file` to evaluate a trusted candidate. This never activates a shared revision. The plan ID binds the inputs, existing output and review context. Substitute the full ID for `<planId>` after review. If anything relevant changes, preview again. The save step replaces only the specified local list. Check the actual clients with `miopa check --projects ./miopa.projects.json` before relying on these grants.

Use `pnpm-lock.yaml` for pnpm. Copy the reviewed list, including its `packages` field, into the shared document's `allowlist`. The [allowlist schema](../miopa.allowlist.schema.json) applies to both lists. Use lowercase registry package names in the shared list. Invalid names and mixed-case keys fail validation. Pins cover the compressed registry archive. Use one canonical, padded SRI digest for each exact version. The generator selects SHA-512, SHA-384 or SHA-256 in that order. Legacy SHA-1 alone and audit logs alone supply version information only. Review digest-free pins separately. Miopa rejects duplicate JSON keys and inconsistent digests for the same name, version and hash algorithm across multiple lockfile entries, even if the strongest digest agrees. A digest identifies bytes and gives no assurance about the publisher or the safety of their code.

If the lockfile disagrees with an existing pin, investigate the original release before changing any approval. A different hash at the same version can indicate a replaced artifact. Prefer publishing a new package version. A shared policy increasing its revision can intentionally change a pin. A conflicting local pin in enforce mode still prevents activation.
