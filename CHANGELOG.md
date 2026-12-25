# Changelog

[日本語](#日本語)

## Unreleased

- Pin a registry archive with `integrity` on an exact version. `generate-allowlist --lockfile` can import a digest for review. A broader rule cannot override it. Miopa checks the archive before serving it.
- Set `sharedPolicy` to load package sources, public npm controls and an optional allowlist from GitHub. Shared rules apply in all three modes. Run `miopa update-policy` to refresh the cached copy before diagnostics.
- `check` compares lockfile hashes with approved pins. `explain` shows the pin. `diff` flags changes to approved hashes and shared policy settings that need review.
- Review older lockfiles before enabling a hash pin. Miopa now uses versioned archive URLs for the whole package and rejects ambiguous paths. Use unique JSON keys in configuration files, allowlists and npm lockfiles.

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

### 未リリース

- レジストリから取得するバージョンごとに `pin` の `integrity` でハッシュ値を固定できます。`generate-allowlist --lockfile` で候補を取り込み、内容を確認してください。許可範囲が広い場合も Miopa は配信前にアーカイブと固定値を照合します。
- `sharedPolicy` を設定すると、配布元、公開 npm の取得制限、許可リストを GitHub で共有できます。共有ルールは全モードで有効です。診断前に手元の共有ポリシーを更新するには `miopa update-policy` を実行します。
- `check` はロックファイルのハッシュ値を固定値と照合し、`explain` は固定値を表示します。`diff` は固定値や共有ポリシーの設定を変更したときに、確認が必要な項目を示します。
- ハッシュ値を固定すると、そのパッケージの全バージョンで配信 URL にバージョンが入ります。バージョンを特定できないパスは拒否するので、古いロックファイルを事前に確認してください。設定ファイル、許可リスト、npm のロックファイルでは JSON のキーを重複させないでください。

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
