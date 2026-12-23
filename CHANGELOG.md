# Changelog

[日本語](#日本語)

## Unreleased

- Reject unsupported GET and HEAD requests for scoped packages when forwarding them to the default registry would ignore the scope’s `.npmrc` setting.
- Block public npm packages immediately with `security.denylist` and inspect decisions with `miopa explain`.
- Check earlier public npm downloads when OSV updates. Use `miopa scan` to inspect retained downloads, audit logs and npm or pnpm lockfiles offline. With OSV enabled, `record` and `enforce` retain downloads for 30 days by default. Set `security.malware.historyDays` to 0 to stop recording new downloads.
- Optionally delay downloads from the public npm registry after each version is published. Exact exceptions apply only to the waiting period.
- Check versions against known npm malware reports from OSV.dev. Miopa stores the data locally, updates it incrementally and checks both package listings and archive requests. Use `miopa update-osv` for an immediate update.

## 0.1.0

Miopa is a local registry proxy for npm and pnpm. This first version includes the following features.

- Record package downloads and generate an allowlist from the log or an existing lockfile. In `enforce` mode, Miopa limits upstream downloads to the versions you allow.
- Assign a package name or scope to a local source or an internal registry. If that source lacks a requested version, Miopa does not try the public registry.
- Register a local `.tgz` with `miopa import` or serve archives from a directory.
- Sync packages from GitHub Releases at startup or fetch versions on demand. Publishers can attach metadata so Miopa can list versions without downloading every archive.
- Run `miopa doctor` to check the registry settings and lockfile of a project before installing dependencies.

## 日本語

### 未リリース

- `.npmrc` でスコープ別のレジストリを指定した場合に、そのスコープの未対応の `GET` と `HEAD` が別のレジストリに転送される問題を修正しました。
- `security.denylist` で公開 npm の特定のバージョンやパッケージ全体の取得を止められます。判定理由は `miopa explain` で確認できます。
- OSV の更新時に過去の取得履歴を照合します。`miopa scan` で履歴、監査ログ、npm と pnpm のロックファイルを手動でも確認できます。OSV を有効にした `record` と `enforce` では、取得履歴を既定で 30 日間保存します。`security.malware.historyDays` を 0 にすると新たな記録を止められます。
- 公開 npm からパッケージを取得するまでに、公開から何日待つかを指定できます。緊急修正が必要なときは、特定のバージョンだけ待たずに取得できます。
- OSV.dev に悪性と報告された版の取得を制限できます。Miopa は報告を手元に保存して差分を更新し、一覧を返すときとアーカイブを取得するときに照合します。`miopa update-osv` ですぐに更新できます。

### 0.1.0

Miopa は npm と pnpm 向けのローカルプロキシです。初版では次の機能を利用できます。

- パッケージの取得記録や既存のロックファイルから許可リストを作成できます。`enforce` モードでは、Miopa は許可したバージョンだけを上流から取得します。
- パッケージ名やスコープごとに、配布元をローカルまたは社内レジストリに固定できます。指定した配布元に必要なバージョンがなくても、Miopa は公開レジストリに問い合わせません。
- `miopa import` で手元の `.tgz` を登録できます。ディレクトリを指定して複数のアーカイブを配布することもできます。
- GitHub Releases のパッケージを起動時に同期できます。要求に応じて必要なバージョンを取得する設定もあります。配布者がメタデータを添付しておくと、Miopa は各バージョンのアーカイブをすべて取得せずに一覧を返せます。
- 依存パッケージのインストール前に `miopa doctor` を実行すると、プロジェクトのレジストリ設定とロックファイルを確認できます。
