# Changelog

[日本語](#日本語)

## 0.20.0

- Fixed TypeScript error `TS7016` for projects that use Miopa without installing `@types/semver`. CI now checks the declarations in the packed archive and runs both CommonJS and ESM consumers.
- Added npm and pnpm regression tests for shared policy refresh, suspended versions and preflight failures. The verification guide explains when `check` and `run` read the shared policy and why a client can reinstall a suspended version from its own cache.
- Before publishing a stable release or prerelease, CI audits Miopa's runtime dependencies, the full development tree and the dependencies resolved by a fresh install. High or critical findings, unavailable audits and invalid reports stop publication.
- Repository administrators can run `npm run verify:security` to check GitHub secret scanning, push protection and CodeQL analyses of the latest `main` commit. Updated scoped package path encoding and Windows test commands.
- Compatibility checks recognize `0.20.0` even when running a development build. The minimum version for `release verify --published` and `doctor --upgrade --require-command` remains `0.19.0`.

## 0.19.0

- After a stable npm update, GitHub Actions checks clean installs of both `miopa@X.Y.Z` and `miopa` on Windows and Linux. It compares the installed package with the GitHub release, verifies npm signatures and provenance, and runs the CLI. You can repeat the checks without publishing again.
- Use [`miopa release verify --published`](./docs/github-releases.md#compare-the-published-files-with-the-build) to compare the archive and metadata on GitHub Releases with your local files. Miopa also verifies the release attestation if the policy requires it.
- Use [`miopa doctor --upgrade --require-command`](./docs/shared-policy.md#check-the-cli-options-used-in-ci) to check which CLI version your CI commands need. Repeat the option for each command. The check runs offline and never executes the supplied text. Upgrade and policy checks still recognize 0.18.0.

## 0.18.0

- **Security update.** Miopa now requires `tar` 8.2.3, `fastify` 5.12.10 and `semver` 7.8.6 or later within their respective major versions. The lockfile also updates `fast-uri` and `find-my-way`. Miopa uses the tar 8 API to inspect npm packages and verify release archives.
- Run `miopa check --offline --require-local` to [check what Miopa can serve locally](./docs/verification.md#check-what-miopa-can-serve-locally) with an empty npm cache or pnpm store. `NEEDS_REGISTRY` identifies locked versions that still require a registry connection.
- Set [the planned end of offline work](./docs/cache.md#prepare-through-a-specific-time) with `miopa cache prepare --until <timestamp>`. Use the same timestamp with `--plan` and `--apply`. Miopa rechecks access for versions that expire by that time without downloading verified archives again.
- To [install during a temporary GitHub outage](./docs/getting-started.md#install-during-a-github-outage), run `miopa run --allow-cached-github -- npm ci` or `miopa run --allow-cached-github -- pnpm install --frozen-lockfile`. Miopa tries GitHub first. It only uses verified, unexpired cached releases during a temporary outage. Access denials and API rate limits still stop the install.
- `miopa doctor --upgrade --from 0.17.0` and `miopa policy validate --min-client 0.17.0` continue to recognize the previous stable release after the upgrade.

## 0.17.0

- [Check client compatibility](./docs/shared-policy.md#check-client-compatibility-before-rollout) before distributing settings, shared policies or pnpm lockfiles. Run `miopa --version` to identify the installed CLI. Use `miopa doctor --upgrade --from <version>` to check a workstation or `miopa policy validate --min-client <version>` to check a policy. Miopa reports unverified inputs separately from known incompatibilities.
- [Prepare GitHub Releases packages for offline use](./docs/cache.md#prepare-for-offline-use) with `miopa cache prepare --projects <file> --plan`. Review the plan, then use `--apply <planId>` to download missing archives and verify offline access. Check `offlineUntil` for each version. Preparation covers the Miopa cache only.
- `miopa check --projects <file> --verify-archives` reuses matching lockfile parses and successful GitHub archive checks within one run. Miopa still checks each project's registry settings and integrity requirements. [Add `--stats`](./docs/verification.md#measure-a-check) to see elapsed time, requests, bytes transferred and reuse counts.
- Miopa checks each pnpm YAML mapping for duplicate keys in one pass. It rejects keys that become identical after conversion, such as `1` and `"1"`.
- When inspecting server settings, Miopa reports an error if the path supplied to `--server-dir` is missing or points to a file, even in `through` mode.

## 0.16.0

- Use `miopa policy sign` and `miopa policy verify` to [sign and verify the exact bytes of a shared policy](./docs/shared-policy.md#sign-and-verify-a-shared-policy). Configure `sharedPolicy.trustedKeys` and enable `sharedPolicy.requireSignature` to require an Ed25519 signature. Offline checks use the currently trusted keys and respect both the policy and cache expiration dates.
- Set `requireAttestation` for one package or all shared mappings to [verify immutable GitHub releases](./docs/github-releases.md#verify-an-immutable-release). Miopa checks the tag commit and the SHA-256 digests of the archive and its metadata. With `onDemand` enabled, Miopa waits for a request before downloading a new archive. The mapping generator accepts `--require-attestation`.
- [Preview the impact of requiring verification](./docs/verification.md#preview-verification-requirements) before enabling either check. Run `miopa doctor --check-github --preview-verification` to inspect the sources. Run `miopa check --projects ./miopa.projects.json --preview-verification` to see which projects would be affected. Neither command changes the applied policy revision, caches or access deadlines. Both requirements are off by default.
- Miopa reads [both YAML documents in pnpm 12 lockfiles](./docs/getting-started.md#check-the-pnpm-lockfile-format). It checks configuration packages and the pinned pnpm version alongside project dependencies. `miopa diff` identifies boot dependencies even when the project uses the same version.
- `miopa check --verify-archives` now verifies pnpm hashes of uncompressed tar streams separately from hashes of compressed `.tgz` files. Only the latter can become [allowlist pins](./docs/allowlist.md).
- The [quick start](./README.md#quick-start) links to task guides in English and Japanese. Both sets of guides ship in the npm package.

## 0.15.0

- Run `miopa run -- npm ci` or `miopa run -- pnpm install --frozen-lockfile` to start a temporary listener, check the locked dependencies and install in one command. The preflight runs even when the client has cached every package. A busy port no longer causes Miopa to truncate an existing audit log.
- Preview generated pin changes with `miopa generate-allowlist --plan`. Review the effects of manual and shared rules and use `--apply <planId>` to save the reviewed update. Both steps support `--json`.
- Combine npm and pnpm lockfiles with `miopa generate-allowlist --projects ./miopa.projects.json --plan`. The report identifies which projects need each version. Missing inputs or conflicting sources or digests stop the update.

## 0.14.0

- Run `miopa cache list` to see GitHub Releases cache usage by package, source and version. It includes earlier sources and separates archive and metadata sizes from SQLite file sizes.
- Preview cleanup with `miopa cache prune --projects ./miopa.projects.json`. List every consumer lockfile to protect referenced versions. Miopa also keeps `keepVersions` and the newest eligible cached archive per source by default. Use `--keep-latest` to change the count. Only unused archives with a matching GitHub listing and an on-demand route are candidates.
- Check stored archives and metadata offline with `miopa cache verify`. Preview recovery with `miopa cache repair`. Both cleanup and repair require `--apply` to write changes. Repair checks downloads against the recorded SHA-256 and preserves access deadlines.

## 0.13.0

- Preview an `enforce` configuration, an empty local allowlist and the workspace `.npmrc` with `miopa init`. Use `--policy owner/repo` to include a shared policy. Only `--write` creates files. Miopa stops if a target already exists, npm selects global mode or the project root is unrelated to the selected directory.
- Use `miopa doctor --plan` to identify registry overrides and see suggested fixes. The plan also lists routes that would still bypass Miopa or need review after the changes. It leaves files untouched.
- Run `miopa doctor --setup` before the first sync to check the client, registry settings, locked versions and local server status. For GitHub sources, Miopa checks the live policy and release listings without downloading archives. Use `--require-running` to require a response from the server. All three commands support `--json`.

## 0.12.0

- **Upgrade workstations and CI runners before enabling `suspendedVersions`.** Older clients reject unknown shared policy fields. Suspend exact internal versions from GitHub Releases or shared `local` sources without releasing the package name. Increase `revision` for each change, including resumption.
- A suspension takes precedence over retention, on-demand downloads and manual archives. Miopa revokes cached GitHub copies and offline access for the suspended version across source changes. It keeps digest history and rechecks GitHub before resuming delivery. Installed copies and package manager caches remain on the client.
- Use `miopa policy diff` to review suspensions and resumptions offline. Add `--policy-file` to `miopa release impact` to trace affected npm and pnpm dependencies. For GitHub sources, Miopa looks for replacements in release and asset listings. Without this option, the command stays offline. A frozen install still requires the pinned version. Regenerate and verify the lockfile before using a replacement.
- `miopa status` compares the revision and contents of the running and saved policies. It reports suspensions, GitHub cache sizes and offline deadlines. The loopback response omits package names and reasons. The CLI reads them locally.

## 0.11.0

- `miopa release verify --check-dependencies` now follows transitive internal dependencies through GitHub Releases metadata. Include a matching `.tgz.metadata.json` with each archive and grant read access to the mapped repositories.
- **CI behavior change.** A required dependency without metadata or with different outcomes across matching versions can now return `REVIEW` and exit 1. A single dependency can appear several times, once per path and candidate. Use `--json` to inspect `dependencyPath`, `reasonCode`, `suggestions` and the overall `exitCode`. Paths identify aliases and optional steps.
- Use `miopa release verify --projects <path>` to see which locked npm and pnpm versions a fresh machine could lose after publication. Compare `before.status` and `after.status` and review the reasons on each side. A new loss returns 1. Existing problems alone do not fail the check. Incomplete checks, including inspection limits and policy expiry, take precedence and return 2.
- When an online check encounters the proposed tag in the target repository, Miopa rejects a different archive or metadata file with `RELEASE_TAG_CONFLICT`. Publish changed files under a new version. Metadata generation and validation now reject non-boolean values for `peerDependenciesMeta.<name>.optional`.

## 0.10.0

- Run `miopa check --fresh-github` before setting up a new machine or CI runner. Miopa checks which locked versions it could fetch with an empty GitHub Releases archive cache. It preserves cached files and offline access deadlines. In JSON, `currentStatus` describes this machine and `status` describes the empty cache. The exit code uses `status`.
- Check npm and pnpm projects together with `miopa check --projects <path>`. Reuse the project list from `policy diff` or `release impact`. Miopa continues after individual project failures and returns the highest exit code. The JSON `issues` list groups matching findings and names the affected projects.
- `miopa check` now reports `reasonCode` and `suggestions` for warnings and failures. Earlier warnings remain visible when a later check blocks a package.
- If your CI distinguishes exit codes, review how it handles `--check-github`. Duplicate matching archives and invalid asset digests now produce `BLOCK` (exit 1) instead of `ERROR` (exit 2). An incomplete check still takes precedence and returns 2.

## 0.9.0

**Breaking change.** At startup, Miopa reserves every package name it finds in `--local-dir`. In every mode, Miopa skips npm registries for those names, even if a registry offers a higher version.

Before upgrading, choose a single source for each name and remove conflicting registry assignments. Miopa rejects archives in this folder if `package/package.json` contains invalid UTF-8 or duplicate JSON keys. Deleting an archive leaves its name reserved. To release the name, remove all its archives, set [`unreserve`](./POLICY.md#retiring-internal-names) in the workstation configuration and restart Miopa. Keep a shared `local` entry to protect new workstations and clean CI runs that lack these archives.

- Run `miopa release verify --check-dependencies` to check direct internal dependencies against the proposed files and stable GitHub releases before publication. For a tag shared by several packages, pass the complete release directory.
- Use `miopa release impact <package@version> --projects <path>` before withdrawing a release. Miopa checks npm and pnpm lockfiles for potential use, including indirect dependencies and aliases. It reports unreadable lockfiles as `UNKNOWN`.
- Generate a shared policy proposal from release metadata with `miopa policy add github <owner/repo> --version-range <range>`. Miopa checks for conflicting mappings across overlapping versions and writes the proposal to standard output. Retention stays in the workstation configuration.

## 0.8.0

Miopa now keeps internal package names reserved when you remove a distribution source. You can also verify archives before publishing them to GitHub Releases or installing locked dependencies.

- Miopa blocks registry access for names and scopes previously reserved on the workstation through GitHub mappings or `local` entries. Keep `local` entries in the shared policy to protect new workstations and clean CI runs. Use `miopa policy retire` to replace a GitHub mapping with a `local` entry. To release a reservation, upgrade clients first and follow the [`unreserve` procedure](./POLICY.md#retiring-internal-names). Both `miopa diff` and `miopa policy diff` distinguish missing reservations from explicit releases.
- Run `miopa release verify` to compare a single archive and its metadata or an entire release directory with the tag and shared policy. Miopa checks filenames, hashes and the full package manifest offline.
- Run `miopa check --verify-archives` to download eligible registry and GitHub archives and check their names, versions and hashes before installation. Miopa neither installs packages nor updates the release cache. This online check cannot be combined with `--offline` or `--policy-file`.

## 0.7.0

You can now check GitHub access before the first sync and see how a proposed shared policy affects one workstation or several projects. Existing configurations need no changes.

- Run `miopa doctor --check-github` to check shared policy access, detect conflicts with local settings and inspect release listings without a lockfile. Miopa checks the selected versions and reports missing or invalid assets without downloading archives or updating caches.
- Run `miopa check --policy-file <path>` to evaluate a candidate against local settings and locked dependencies. The simulation leaves the active policy and caches unchanged. It runs offline by default. Review package sources before adding `--check-npm` for publication dates or `--check-github` for release listings.
- Run `miopa policy diff --base origin/main --projects <path>` with a [project list](./POLICY.md#compare-projects) to compare decisions across npm and pnpm lockfiles. Miopa counts projects with newly blocked dependencies. If a lockfile cannot be checked, Miopa returns exit code `2` and keeps the other results.

## 0.6.0

Miopa can now share GitHub Releases settings across developer machines and CI. Policy owners can also check how a proposed change affects an application's locked dependencies before merging it.

- Add `githubReleases` to `miopa.policy.json` to choose the repository, asset pattern and versions for each package. Miopa synchronizes only new or changed mappings on policy refresh. Set `sharedPolicy.keepLatest` locally to choose how many recent versions to keep per package (default 3). Shared `keepVersions` entries are retained separately.
- Run `miopa policy validate` to check the candidate file and `miopa policy diff --base origin/main` to compare it with a local Git commit. Add `--lockfile` with an npm or pnpm lockfile to see which decisions would change. Both commands work offline. The comparison returns `0` for no findings, `1` for changes that need review and `2` if it cannot complete.

**Before upgrading**, check that shared allowlist keys are valid lowercase registry package names. Resolve any name collisions and increase `revision` if you edit the policy. Upgrade all clients and CI runners before adding `githubReleases`. Older clients reject the new field. Remove conflicting local rules and manual archives before switching to shared delivery. Keep a `local` reservation in `packageSources` to prevent registry lookups after removing a mapping. See the [policy guide](./POLICY.md).

## 0.5.0

Miopa can now verify registry archives against hashes you approve and share security rules across developer machines and CI. Both features are optional.

- Add `integrity` to an exact `pin` or run `miopa generate-allowlist --lockfile` with an npm or pnpm lockfile and review the generated hashes. Miopa verifies the archive before delivery, even when a `pass` or `range` rule also permits that version.
- Set `sharedPolicy` to load package sources, public npm controls and an optional allowlist from GitHub. Miopa checks for updates at startup and periodically. Shared rules apply in all modes. If you share an allowlist in `enforce` mode, the shared and local lists must both permit each version.
- During a temporary outage, Miopa can use a verified policy until it expires. Miopa suspends delivery if GitHub denies access or the policy is invalid. It also rejects older revisions and changed content at the same revision. Run `miopa update-policy` to refresh the cache before diagnostics.
- `miopa check` compares lockfile hashes with approved pins. `miopa explain` shows the pin. `miopa diff` flags changes to approved hashes and shared policy settings that need review.

**Before upgrading**, remove duplicate JSON keys from configuration files, allowlists and npm lockfiles. Pinning one version gives every version of that package a version-specific archive URL. If an older lockfile uses an ambiguous URL such as `latest.tgz`, regenerate it through Miopa and review the changes. See the [policy guide](./POLICY.md).

## 0.4.0

Miopa adds two commands for reviewing npm and pnpm projects before installation. Both work with the Miopa server stopped.

- Run `miopa check` before `npm ci` or `pnpm install --frozen-lockfile`. It checks each locked version, including transitive dependencies, against the client's registry settings, Miopa's policies and local archives.
- Add `--check-github` to check GitHub Releases without downloading archives. A `REMOTE` result means GitHub lists the archive and Miopa has yet to verify its contents locally.
- Run `miopa diff` to compare the working tree with `HEAD` or choose another local commit with `--base`. It flags changes that need review, such as a new package source, a different checksum for the same version or a less restrictive policy.

Use `--json` in CI. Both commands return exit code `2` if they cannot complete. `check` returns `1` for blocked or missing packages and routes that bypass Miopa. `diff` returns `1` for changes that need review. Otherwise, the exit code is `0`.

## 0.3.0

Miopa now checks whether packages from GitHub Releases are still available. After upgrading, start Miopa online once to verify older cache entries before using them offline.

- When a release or its `.tgz` disappears, Miopa stops serving that version at the next check, even for `keepVersions` entries and lockfile requests. It removes the archive and metadata but keeps the original SHA-256. Manual imports and files in `--local-dir` are unaffected.
- If GitHub denies repository access, Miopa removes all cached archives and metadata from that repository. If a `404` leaves access uncertain, Miopa suspends delivery from that repository until it can confirm access, even across restarts.
- Set `revalidateIntervalMinutes` (0–5 minutes, default 5) and `offlineGraceHours` (0–72 hours, default 72) per package. During outages or API rate limits, Miopa serves verified archives only within the grace period measured from the last successful check. It removes expired copies.
- Run `miopa refresh` to check availability immediately, including for packages fetched only at startup. With `onDemand: true`, it also refreshes release metadata.

## 0.2.0

Miopa can now check public npm packages before a download and flag earlier downloads when new malware reports appear. These checks are off by default. They apply to public npm in all three modes. Local archives, GitHub Releases and private registries are outside their scope.

### Download controls

- Set `security.releaseAge.minimumDays` to wait after each version is published. An exact exception in `security.releaseAge.exclude` skips only the waiting period.
- Set `security.malware.enabled` to check active npm malware reports from OSV.dev. Miopa keeps a local database and updates it incrementally. Run `miopa update-osv` to check for updates or add `--full` to rebuild it.
- Add a package or version range to `security.denylist` and restart Miopa to block it, even if the allowlist permits it. Use `*` for all versions.

Miopa checks both version listings and direct archive requests, including downloads pinned by a lockfile. If the OSV database is unavailable or expired, public npm downloads that require an OSV check return HTTP 503 even in warning mode.

### Decisions and earlier downloads

- Run `miopa explain <name@version>` to see the selected source, the outcome of each check and any remaining wait.
- With OSV enabled, `record` and `enforce` retain a history of successful public npm downloads for 30 days by default. Miopa checks this history after each update and warns about new matches. Set `security.malware.historyDays` to `0` to stop recording new downloads.
- Run `miopa scan` to check retained history, audit logs and npm or pnpm lockfiles offline. Use `--server-dir` when scanning from a different directory.

### Registry routing fix

Miopa rejects unsupported GET and HEAD requests for scoped packages if forwarding them to the default registry would ignore the scope's `.npmrc` setting. This fix also applies when the new checks are disabled.

## 0.1.0

Miopa is a local registry proxy for npm and pnpm. This first version includes the following features.

- Record package downloads and generate an allowlist from the log or an existing lockfile. In `enforce` mode, Miopa limits upstream downloads to the versions you allow.
- Assign a package name or scope to a local source or an internal registry. If that source lacks a requested version, Miopa does not try the public registry.
- Register a local `.tgz` with `miopa import` or serve archives from a directory.
- Sync packages from GitHub Releases at startup or fetch versions on demand. Publishers can attach metadata so Miopa can list versions without downloading every archive.
- Run `miopa doctor` to check the registry settings and lockfile of a project before installing dependencies.

## 日本語

### 0.20.0

- TypeScript で Miopa を使うときに、`@types/semver` がないとエラー `TS7016` が発生する問題を修正しました。CI は配布物に含まれる型定義を検査し、CommonJS と ESM の両方で動作を確認します。
- npm と pnpm で共有ポリシーの更新、配信停止、事前検証の失敗を確認するテストを追加しました。検証ガイドでは、`check` と `run` が共有ポリシーを読み込むタイミングと、配信停止後もクライアントのキャッシュから再インストールできる場合があることを説明しています。
- 正式版と開発版の公開前に、CI が Miopa の実行時の依存関係、開発用を含むすべての依存関係、新規インストールで解決した依存関係を監査します。重大度が High または Critical の問題がある場合、監査を実行できない場合、監査結果に不備がある場合は公開を止めます。
- リポジトリの管理者は `npm run verify:security` で、GitHub のシークレットスキャンとプッシュ保護の設定、`main` の最新コミットに対する CodeQL の検査結果を確認できます。スコープ付きパッケージのパスのエンコードと、Windows のテストでコマンドを実行する方法も見直しました。
- 開発版の CLI からも `0.20.0` を指定して互換性を診断できます。`release verify --published` と `doctor --upgrade --require-command` は、引き続き `0.19.0` 以降で使えます。

### 0.19.0

- 正式版を npm に配信すると、GitHub Actions が Windows と Linux で `miopa@X.Y.Z` と `miopa` をそれぞれ空の環境にインストールします。取得したパッケージを GitHub Releases の配布物と照合し、npm の署名と来歴を検証してから CLI の起動を確認します。再配信せずに検証だけをやり直せます。
- [`miopa release verify --published`](./docs/github-releases.ja.md#公開したファイルをビルド結果と照合する) で、GitHub Releases に公開したアーカイブとメタデータを手元のファイルと照合できます。配布設定でリリース証明を必須にしている場合は、証明も検証します。
- [`miopa doctor --upgrade --require-command`](./docs/shared-policy.ja.md#ci-で使うコマンドの互換性を調べる) で、CI のコマンドに必要な CLI のバージョンをオフラインで確認できます。コマンドごとにこのオプションを指定してください。Miopa は入力した文字列を実行しません。端末と共有ポリシーの互換性診断では、引き続き 0.18.0 も比較対象にできます。

### 0.18.0

- **セキュリティ更新**　Miopa が実行時に使う `tar`、`fastify`、`semver` の最低バージョンをそれぞれ 8.2.3、5.12.10、7.8.6 に引き上げました。ロックファイルの `fast-uri` と `find-my-way` も更新しました。npm パッケージの検査とリリース用アーカイブの検証には `tar` 8 の API を使います。
- `miopa check --offline --require-local` で、npm のキャッシュや pnpm のストアが空でも Miopa が[手元のファイルだけで配信できるか](./docs/verification.ja.md#手元のファイルだけで配信できるか調べる)を確認できます。Miopa はロックファイルを読み、レジストリに接続しないと取得できないバージョンに `NEEDS_REGISTRY` と表示します。
- `miopa cache prepare --until <timestamp>` で[オフライン作業の終了予定日時](./docs/cache.ja.md#作業の終了日時を指定する)を指定できます。計画の作成時（`--plan`）と適用時（`--apply`）に同じ日時を指定してください。計画を適用すると、Miopa は指定日時までに利用期限が切れるバージョンの配布状況と権限を再確認します。検証済みの本体は再取得しません。
- [GitHub の一時的な通信障害時にインストールする](./docs/getting-started.ja.md#github-の通信障害時にインストールする)には、`miopa run --allow-cached-github -- npm ci` または `miopa run --allow-cached-github -- pnpm install --frozen-lockfile` を実行してください。Miopa はまず GitHub に接続を試みます。通信障害が一時的な場合に限り、期限内の検証済みキャッシュを使います。アクセス拒否や API の利用制限があれば処理を中止します。
- 更新後も `miopa doctor --upgrade --from 0.17.0` と `miopa policy validate --min-client 0.17.0` で、直前の安定版 `0.17.0` との互換性を確認できます。

### 0.17.0

- 設定、共有ポリシー、pnpm のロックファイルを配布する前に[旧版との互換性](./docs/shared-policy.ja.md#配布前に互換性を確認する)を確認できます。端末で使っているバージョンは `miopa --version` で分かります。端末の診断には `miopa doctor --upgrade --from <version>`、共有ポリシーの検査には `miopa policy validate --min-client <version>` を使います。Miopa は互換性がない場合と確認できない場合を区別して報告します。
- `miopa cache prepare --projects <file> --plan` で、[オフラインで使う GitHub Releases のパッケージ](./docs/cache.ja.md#オフラインで使う版を準備する)をロックファイルから調べられます。内容を確認してから `--apply <planId>` を指定すると、Miopa は不足している本体を取得し、オフラインで使えるか検査します。各バージョンの利用期限は `offlineUntil` で確認してください。準備の対象は Miopa のキャッシュだけです。
- `miopa check --projects <file> --verify-archives` では、直前と拡張子も内容も同じロックファイルの解析結果を再利用します。GitHub から取得して検証を終えたアーカイブは、同じ実行中に条件が一致すれば再取得を省けます。Miopa は取得先の設定とハッシュ値をプロジェクトごとに確認します。[`--stats`](./docs/verification.ja.md#一括検査の所要時間と通信量を調べる) を加えると、所要時間、通信回数、転送量、再利用の回数が分かります。
- Miopa は pnpm のロックファイルを読み込むときに、YAML のマッピングごとにキーの重複を一度の走査で確認します。`1` と `"1"` のように変換後のキーが重複する場合は、検査に失敗します。
- サーバーの設定を調べるときに、`--server-dir` の指定先が存在しない場合やファイルを指定した場合は、`through` モードでもエラーになります。

### 0.16.0

- 配布担当者は `miopa policy sign` で[共有ポリシーに署名](./docs/shared-policy.ja.md#共有ポリシーに署名する)できます。利用者は `miopa policy verify` で署名を検証できます。署名後に改行を変えただけでも検証に失敗します。Ed25519 署名を必須にするには、各端末で `sharedPolicy.trustedKeys` に公開鍵を登録し、`sharedPolicy.requireSignature` を有効にしてください。この設定では、現在の公開鍵で署名を検証でき、ポリシーとキャッシュがともに有効期限内の場合だけ、Miopa は保存済みのポリシーをオフラインで使用します。
- `requireAttestation` を有効にすると、Miopa は[GitHub のリリース証明を検証](./docs/github-releases.ja.md#github-のリリース証明を検証する)し、リリースが変更不可であることとタグが指すコミットを確認します。アーカイブとメタデータは、それぞれの SHA-256 を証明に記載された値と照合します。パッケージごとに指定するか、共有ポリシーの配布設定すべてに適用できます。`onDemand` と併用すると、Miopa は要求を受けてからアーカイブ本体を取得します。配布設定の生成時にも `--require-attestation` を指定できます。
- [検証を必須にした場合の影響](./docs/verification.ja.md#検証を必須にした場合の影響を調べる)を事前に確認できます。配布元を調べるには `miopa doctor --check-github --preview-verification` を使います。プロジェクトごとの影響は `miopa check --projects ./miopa.projects.json --preview-verification` で確認できます。どちらのコマンドも適用済みのリビジョン、キャッシュ、利用期限を変更しません。既定では署名もリリース証明も必須ではありません。
- [pnpm 12 が生成する二つの YAML 文書を含むロックファイル](./docs/getting-started.ja.md#pnpm-のロックファイル形式を確認する)に対応しました。Miopa はプロジェクトの依存先に加え、設定用のパッケージや固定した pnpm のバージョンも検査します。`miopa diff` では、プロジェクトと起動用の設定で同じバージョンを使っていても、起動用の依存関係を区別できます。
- `miopa check --verify-archives` で、pnpm が記録した tar のハッシュ値も検証できます。Miopa は圧縮した `.tgz` と展開後の tar を別々に照合します。[許可リスト](./docs/allowlist.ja.md)に固定できるのは `.tgz` のハッシュ値だけです。
- [クイックスタート](./README.ja.md#クイックスタート)から目的別ガイドを参照できるようにしました。英語と日本語のガイドを npm パッケージにも同梱します。

### 0.15.0

- `miopa run -- npm ci` または `miopa run -- pnpm install --frozen-lockfile` で、一時サーバーの起動から依存関係の検査、インストール、停止までを実行できます。クライアントのキャッシュに全パッケージがあっても検査します。ポートが使用中の場合は既存の監査ログを上書きしません。
- `miopa generate-allowlist --plan` で、許可リストの変更点と、手動ルールや共有ポリシーを考慮した結果を確認できます。更新案を保存するには `--apply <planId>` を指定します。確認と保存の両方で `--json` を使えます。
- `miopa generate-allowlist --projects ./miopa.projects.json --plan` で、npm と pnpm のロックファイルをまとめて読み、各バージョンを必要とするプロジェクトを確認できます。Miopa は入力の不足、配布元の食い違い、ハッシュ値の矛盾を検出すると更新を中止します。

### 0.14.0

- `miopa cache list` で GitHub Releases のキャッシュ使用量をパッケージ、配布元、バージョンごとに確認できます。以前の配布元も集計し、本体とメタデータの容量を SQLite のファイルサイズと分けて表示します。
- `miopa cache prune --projects ./miopa.projects.json` で削除候補を確認できます。参照中のバージョンを保護するため、利用する全プロジェクトのロックファイルを一覧に記載してください。Miopa は `keepVersions` の対象に加え、既定では配布元ごとに取得条件を満たす本体を新しい順に1件残します。件数は `--keep-latest` で変更できます。要求時に再取得する設定があり、GitHub の一覧でサイズと SHA-256 が一致した未使用の本体だけが削除候補になります。
- `miopa cache verify` で保存した本体とメタデータをオフラインで検査し、`miopa cache repair` で復旧計画を確認できます。整理と復旧は `--apply` を付けたときだけ実行します。復旧時は取得した本体を記録済みの SHA-256 と照合し、利用期限は延長しません。

### 0.13.0

- `miopa init` で、`enforce` モードの設定、空のローカル許可リスト、ワークスペースの `.npmrc` を作成前に確認できます。`--policy owner/repo` で共有ポリシーを指定できます。Miopa は `--write` を付けたときだけファイルを作成します。作成先に既存のファイルがある場合や、npm がグローバルモードや対象外のプロジェクトを選んだ場合は、作成を中止します。
- `miopa doctor --plan` で、レジストリの指定を上書きしている設定と修正案を確認できます。修正後も Miopa を経由しない取得経路や、確認が必要な項目も表示します。ファイルは変更しません。
- `miopa doctor --setup` で、初回同期前にクライアント、レジストリ設定、ロックファイルに固定したバージョン、Miopa の稼働状況をまとめて調べられます。GitHub を使う場合は、アーカイブをダウンロードせずに、GitHub 上の共有ポリシーやリリース一覧を確認します。`--require-running` を付けると、Miopa の応答を確認できない場合にエラーになります。三つのコマンドはすべて `--json` に対応しています。

### 0.12.0

- **`suspendedVersions` を使う前に各端末と CI で Miopa を更新してください。** 古い Miopa は未知の設定項目を含む共有ポリシーを拒否します。共有ポリシーで GitHub Releases または `local` に割り当てた社内パッケージは、名前の予約を保ったままバージョンごとに配信を停止できます。停止するときも再開するときも `revision` を増やしてください。
- Miopa は保持設定、要求時の取得、手動登録より配信停止を優先します。GitHub Releases を使う場合は以前の配布元も含めて対象のバージョンをキャッシュから削除し、オフラインでの利用許可を取り消します。ハッシュ値の履歴は保持し、配信を再開する前に GitHub で再確認します。インストール済みのファイルや npm と pnpm のキャッシュは端末に残ります。
- `miopa policy diff` で停止と解除の影響をオフラインで確認できます。`miopa release impact` に `--policy-file` を付けると、影響を受ける npm と pnpm の依存経路を確認できます。配布元が GitHub Releases なら、Miopa はリリースと添付ファイルの一覧から代替候補を探します。このオプションを省くと従来どおりオフラインで調査できます。元のロックファイルを使う限り、固定したバージョンが必要です。代替候補に切り替えるときはロックファイルを作り直して検証してください。
- `miopa status` で適用中と保存済みの共有ポリシーのリビジョンと内容が一致するか確認できます。停止したバージョン、GitHub のキャッシュの容量、オフラインで使える期限も表示します。CLI はパッケージ名と停止理由を端末の保存内容から読み取ります。状態確認用の HTTP 応答にこれらの情報は含まれません。

### 0.11.0

- `miopa release verify --check-dependencies` は GitHub Releases のメタデータを使い、社内パッケージの間接依存も検証します。配布時は各アーカイブに対応する `.tgz.metadata.json` を添付し、検証時は依存先を含めて対象のリポジトリを読み取れるようにしてください。
- **CI の判定が変わります。** 必須の依存先にメタデータがない場合や、候補によって取得の可否が異なる場合は、`REVIEW` で終了コードが `1` になることがあります。同じ依存先でも経路や候補ごとに結果が出ます。`--json` で依存経路（`dependencyPath`）、理由コード（`reasonCode`）、対応案（`suggestions`）、全体の終了コード（`exitCode`）を確認してください。経路には別名や任意依存も表示します。
- `miopa release verify --projects <path>` で、新版の公開後に新しい端末で取得できなくなるバージョンを、npm と pnpm のロックファイルごとに調べられます。`before.status` と `after.status` を比較し、それぞれの理由を確認してください。新たに取得できなくなるバージョンがあれば終了コードは `1` です。公開前からの問題だけなら検査は成功します。検査の上限を超えた場合やポリシーの有効期限が切れた場合など、検証を完了できないときは `2` を優先します。
- オンライン検証で配布先に公開予定と同じタグが見つかると、Miopa は公開済みのアーカイブとメタデータを手元のファイルと照合します。不一致があれば `RELEASE_TAG_CONFLICT` で検証に失敗します。内容を変更した場合は新しいバージョンで公開してください。メタデータの生成時と検証時には、`peerDependenciesMeta` の `optional` に真偽値以外を指定するとエラーになります。

### 0.10.0

- `miopa check --fresh-github` で、新しい端末や CI 環境に GitHub Releases のキャッシュがない場合でも、ロックファイルに記録したバージョンを取得できるか確認できます。Miopa は手元のキャッシュを削除せず、オフラインで利用できる期限も延長しません。JSON の `currentStatus` は現在の端末での判定、`status` はキャッシュが空の端末での判定です。終了コードは `status` に基づきます。
- `miopa check --projects <path>` で npm と pnpm のプロジェクトをまとめて検査できます。`policy diff` や `release impact` と同じ一覧を使えます。Miopa は一部のプロジェクトで検査に失敗しても残りの検査を続け、各プロジェクトの終了コードのうち最大の値を返します。JSON の `issues` には同じ原因の警告や問題と、該当するプロジェクト名をまとめて出力します。
- `miopa check` は警告や問題ごとに理由コード（`reasonCode`）と対応案（`suggestions`）を表示します。後続の検査で配信を拒否した場合も、それまでの警告を確認できます。
- CI で終了コードごとに処理を分けている場合は、`--check-github` の判定を確認してください。条件に合うアーカイブが複数ある場合や添付ファイルの検証値が不正な場合は、判定が `ERROR`（終了コード 2）から `BLOCK`（終了コード 1）に変わりました。ほかに検査を完了できなかった項目があれば、引き続き終了コード 2 が優先されます。

### 0.9.0

**互換性に影響する変更**　Miopa は起動時に `--local-dir` から読み取ったパッケージ名を予約します。npm レジストリに同名の新しいバージョンがあっても、Miopa はどのモードでも予約した名前をレジストリに問い合わせません。

更新前にパッケージ名ごとに配布元を一つに決め、競合するレジストリの設定を取り除いてください。フォルダー内のアーカイブで `package/package.json` が UTF-8 として不正な場合や、同じオブジェクト内でキーが重複する場合は起動できません。

アーカイブを削除しても予約は残ります。予約を解除するには対象のアーカイブをすべて取り除きます。続いて端末の設定で [`unreserve`](./POLICY.md#retiring-internal-names) に名前を指定して Miopa を再起動してください。アーカイブも予約履歴もない新しい端末や CI 環境で名前を保護するには、共有ポリシーに `local` の設定を残してください。

- `miopa release verify` に `--check-dependencies` を付けると、社内の依存パッケージに必要なバージョンがそろっているかを公開前に確認できます。対象は直接の依存先です。Miopa は同時に配布するファイルと GitHub Releases の安定版を調べます。一つのタグで複数のパッケージを配布する場合は、配布物がすべてそろったフォルダーを指定してください。
- `miopa release impact <package@version> --projects <path>` で、配信停止の影響を受ける可能性があるプロジェクトを調べられます。Miopa は npm と pnpm のロックファイルから、間接依存や別名の参照先も含めて一致するパッケージを探します。ロックファイルを確認できない場合は `UNKNOWN` と表示します。
- `miopa policy add github <owner/repo> --version-range <range>` で、リリースのメタデータから共有ポリシー案を生成できます。Miopa はバージョン範囲が重なる配布設定に競合がないかを調べ、設定案を標準出力に書き出します。保持件数は引き続き端末側で設定します。

### 0.8.0

Miopa は配布元の設定を削除した後も、社内パッケージ名の予約を端末に残します。GitHub Releases への公開前や依存パッケージのインストール前に、アーカイブの中身も検証できるようになりました。

- Miopa は、端末に予約が残っている名前やスコープのパッケージをレジストリから取得しません。新しい端末や履歴のない CI 環境でも名前を保護するには、共有ポリシーに `local` の設定を残してください。`miopa policy retire` で GitHub の配布設定を `local` に変更できます。予約を解除する場合は、各端末の Miopa を更新してから、[`unreserve` の手順](./POLICY.md#retiring-internal-names)に従ってください。`miopa diff` と `miopa policy diff` では、予約の記載漏れと明示的な解除を区別して確認できます。
- `miopa release verify` で、アーカイブとメタデータの組み合わせをタグや共有ポリシーと照合できます。Miopa は一組のファイルまたは配布用フォルダー全体を対象に、ファイル名、ハッシュ値、`package.json` の内容をオフラインで検証します。
- `miopa check --verify-archives` で、配布条件を満たすアーカイブをレジストリや GitHub Releases から取得し、パッケージ名、バージョン、ハッシュ値を検証できます。Miopa はパッケージのインストールや配布用キャッシュの更新を行いません。この検証にはネットワーク接続が必要です。`--offline` や `--policy-file` とは併用できません。

### 0.7.0

初回の同期前に GitHub へのアクセスを確認できるようになりました。共有ポリシーを変更する前に、端末の設定と組み合わせて動作を試したり、複数のプロジェクトへの影響をまとめて確認したりできます。既存の設定はそのまま使えます。

- `miopa doctor --check-github` で、共有ポリシーを読み取れるか、GitHub Releases に必要な配布ファイルがそろっているかを確認できます。Miopa は端末の設定との競合も調べ、添付ファイルの不足や不備をバージョンごとに報告します。ロックファイルは不要です。アーカイブのダウンロードやキャッシュの更新は行いません。
- `miopa check --policy-file <path>` で、共有ポリシーの候補と端末の設定を組み合わせて、ロックファイルに記録された依存パッケージを検査できます。Miopa は適用中のポリシーやキャッシュを変更しません。既定ではオフラインで検査します。外部に問い合わせる前に、候補のポリシーで指定した配布元を確認してください。公開日時を調べるには `--check-npm`、配布状況を調べるには `--check-github` を指定してください。
- `miopa policy diff --base origin/main --projects <path>` に[プロジェクトの一覧](./POLICY.md#compare-projects)を渡すと、判定が変わる依存パッケージを npm・pnpm のプロジェクトごとに確認できます。Miopa は新たに拒否される依存パッケージがあるプロジェクトの数も表示します。検査できないロックファイルがある場合も、Miopa はほかの結果を表示し、終了コード `2` を返します。

### 0.6.0

開発者の端末と CI で GitHub Releases の配布設定を共有できるようになりました。共有ポリシーを変更するときは、アプリケーションが使うパッケージへの影響をマージ前に確認できます。

- `miopa.policy.json` の `githubReleases` で、パッケージごとにリポジトリ、ファイル名のパターン、取得するバージョンを指定します。Miopa は定期更新の際に、新しく追加したパッケージと配布設定を変更したパッケージだけを同期します。新しい順に何件残すかは各端末の `sharedPolicy.keepLatest` で指定します。既定値はパッケージごとに3件です。共有ポリシーの `keepVersions` に該当するバージョンは別に残します。
- `miopa policy validate` で変更後のファイルを検査し、`miopa policy diff --base origin/main` でローカルの Git コミットと比較できます。`--lockfile` に npm または pnpm のロックファイルを指定すると、判定が変わる依存パッケージが分かります。どちらのコマンドもオフラインで使えます。比較結果に指摘がない場合の終了コードは `0`、確認が必要な変更がある場合は `1`、比較できない場合は `2` です。

**更新前の確認**　共有の許可リストでは、レジストリで使える小文字のパッケージ名をキーにしてください。名前を修正するときは、ほかのキーと重複しないことを確認し、`revision` を増やしてください。旧版は `githubReleases` を含む共有ポリシーを拒否します。配布設定を共有する前に、すべての端末と CI で Miopa を更新してください。端末に同じパッケージの手動登録や配布設定がある場合は、先に重複を解消してください。配布終了後も外部のレジストリへの問い合わせを防ぐには、`packageSources` に `local` の指定を残してください。詳しくは[共有ポリシーの手引き（英語）](./POLICY.md)を参照してください。

### 0.5.0

レジストリから取得するアーカイブのハッシュ値を固定できるようになりました。開発者の PC と CI でセキュリティポリシーを共有する機能も追加しました。どちらの機能も必要に応じて有効にできます。

- ハッシュ値を固定するには、バージョンを指定した `pin` に `integrity` を追加します。npm や pnpm のロックファイルから `miopa generate-allowlist --lockfile` で候補を取り込む場合は、生成した値を確認してください。同じバージョンを `pass` や `range` で許可していても、Miopa は配信前にアーカイブのハッシュ値を固定値と照合します。
- `sharedPolicy` を設定すると、パッケージの配布元、公開 npm の取得制限、許可リストを GitHub で共有できます。Miopa は起動時にポリシーを取得し、その後も定期的に更新を確認します。共有ルールはすべてのモードで有効です。`enforce` で許可リストを共有する場合は、共有のリストと手元のリストの両方で許可したバージョンだけを取得できます。
- 一時的な通信障害の際は、有効期限内の検証済みポリシーを使えます。Miopa は、GitHub へのアクセス権を失った場合や不正なポリシーを受け取った場合に配信を停止します。以前のリビジョンに戻した場合や、リビジョン番号を変えずに内容を変更した場合も同様です。診断前に手元のポリシーを更新するには `miopa update-policy` を実行します。
- `miopa check` はロックファイルのハッシュ値と固定値を照合し、`miopa explain` は固定値を表示します。`miopa diff` は、固定値や共有ポリシーの設定を変更したときに確認が必要な項目を示します。

**更新前の確認**　設定ファイル、許可リスト、npm のロックファイルに重複する JSON キーがあれば解消してください。ハッシュ値を一つでも固定すると、そのパッケージの全バージョンで配信 URL にバージョン番号が入ります。古いロックファイルに `latest.tgz` などバージョンを特定できない URL があれば、Miopa を経由してロックファイルを作り直し、差分を確認してください。詳しくは[ポリシーの設定手順（英語）](./POLICY.md)を参照してください。

### 0.4.0

npm や pnpm のプロジェクトで、インストール前に依存関係を確認できるコマンドを2つ追加しました。どちらも Miopa のサーバーを起動せずに使えます。

- `npm ci` や `pnpm install --frozen-lockfile` の前に `miopa check` を実行すると、ロックファイルに記録された各バージョンの取得先、配信条件、手元のアーカイブを確認できます。間接的に依存するパッケージも対象です。
- `miopa check` に `--check-github` を付けると、アーカイブをダウンロードせずに GitHub Releases の配布状況を確認できます。`REMOTE` は、GitHub にアーカイブがあり、手元ではまだ中身を検証していないことを示します。
- `miopa diff` は作業ツリーと `HEAD` を比較します。取得先の変更、同じバージョンでのハッシュ値の変更、配信条件の緩和など、確認が必要な変更を報告します。`--base` で比較先を別のローカルコミットに変更できます。

CI ではどちらのコマンドも `--json` で結果を取得できます。検査や比較を完了できなかった場合の終了コードは `2` です。`miopa check` が取得の拒否やアーカイブの不足、Miopa を経由しない取得を検出した場合、または `miopa diff` が確認の必要な変更を検出した場合は `1` を返します。それ以外の終了コードは `0` です。

### 0.3.0

Miopa は GitHub Releases から取得したパッケージの配布状況を定期的に確認します。更新後は初回にオンラインで Miopa を起動し、以前のキャッシュを検証してからオフラインで使ってください。

- リリースや `.tgz` がなくなると、Miopa は次の確認時にそのバージョンの配信を止めます。`keepVersions` で指定したバージョンやロックファイルからの取得も対象です。キャッシュから本体とメタデータを削除し、元の SHA-256 は残します。手動で登録したファイルや `--local-dir` のファイルには影響しません。
- GitHub がリポジトリへのアクセスを拒否すると、Miopa はそのリポジトリから取得したすべてのアーカイブとメタデータをキャッシュから削除します。`404` が返り、アクセス権の有無を判断できない場合は、そのリポジトリからの配信を止めます。再起動しても、アクセス権を確認できるまで配信を再開しません。
- パッケージごとに確認間隔を `revalidateIntervalMinutes`（0〜5 分、既定値は 5）、オフラインで使える時間を `offlineGraceHours`（0〜72 時間、既定値は 72）で指定できます。通信障害や API の利用制限がある場合は、猶予期間内に限り検証済みのアーカイブを配信します。猶予期間は最後に配布を確認できた時点から数えます。期限を過ぎたキャッシュは削除します。
- `miopa refresh` で、起動時にだけ取り込むパッケージも含めて配布状況をすぐに確認できます。`onDemand: true` の場合はメタデータも更新します。

### 0.2.0

Miopa は公開 npm からパッケージを取得する前に配信条件を確認できます。取得後に悪性と報告されたパッケージも検出できます。これらの機能は既定では無効です。どのモードでも公開 npm からの取得を制限できます。ローカルアーカイブ、GitHub Releases、社内レジストリは対象外です。

#### 取得の制限

- `security.releaseAge.minimumDays` でバージョンの公開から取得までの待機日数を指定できます。`security.releaseAge.exclude` に名前とバージョンを指定すると、そのバージョンに限り待機期間の確認を省きます。
- `security.malware.enabled` を有効にすると、Miopa は OSV.dev に登録された npm の悪性パッケージの報告と照合します。報告は手元に保存し、差分を自動で更新します。`miopa update-osv` ですぐに更新できます。`--full` を付けると全件を取得し直します。
- 緊急時は `security.denylist` にパッケージ名とバージョンの範囲を指定して Miopa を再起動します。許可リストに登録済みでも、指定した範囲のバージョンは取得できなくなります。全バージョンを止める場合は `*` を指定します。

Miopa はバージョンの一覧を返すときとアーカイブを直接取得するときに、同じ条件で判定します。ロックファイルでバージョンを固定した場合も同様です。OSV のデータがない場合や期限切れの場合、Miopa は照合が必要な取得要求に HTTP 503 を返します。悪性パッケージの検出時に警告だけを出す設定でも同じです。

#### 判定理由と取得履歴の確認

- `miopa explain <name@version>` で配布元、各条件の判定結果、残りの待ち時間を確認できます。
- OSV との照合を有効にすると、Miopa は `record` と `enforce` で公開 npm から正常に取得したパッケージの履歴を既定で 30 日間保存します。Miopa は OSV の更新後に履歴を照合し、新たに該当する報告があれば警告します。`security.malware.historyDays` に `0` を指定すると、新たな履歴の記録を止められます。
- `miopa scan` で取得履歴、監査ログ、npm や pnpm のロックファイルをオフラインで照合できます。別のディレクトリから調べるときは `--server-dir` で Miopa の起動ディレクトリを指定します。

#### 配布元の選択に関する修正

`.npmrc` でスコープ別のレジストリを指定しても、そのスコープの未対応の `GET` と `HEAD` が別のレジストリに転送される問題を修正しました。この修正は新しい取得制限を無効にしている場合にも適用されます。

### 0.1.0

Miopa は npm と pnpm 向けのローカルプロキシです。初版では次の機能を利用できます。

- パッケージの取得記録や既存のロックファイルから許可リストを作成できます。`enforce` モードでは、Miopa は許可したバージョンだけを上流から取得します。
- パッケージ名やスコープごとに、配布元をローカルまたは社内レジストリに固定できます。指定した配布元に必要なバージョンがなくても、Miopa は公開レジストリに問い合わせません。
- `miopa import` で手元の `.tgz` を登録できます。ディレクトリを指定して複数のアーカイブを配布することもできます。
- GitHub Releases のパッケージを起動時に同期できます。要求に応じて必要なバージョンを取得する設定もあります。配布者がメタデータを添付しておくと、Miopa は各バージョンのアーカイブをすべて取得せずに一覧を返せます。
- 依存パッケージのインストール前に `miopa doctor` を実行すると、プロジェクトのレジストリ設定とロックファイルを確認できます。
