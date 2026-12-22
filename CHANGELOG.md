# Changelog

[日本語](#日本語)

## 0.1.0

Miopa is a local registry proxy for npm and pnpm. This first version includes the following features.

- Record package downloads and generate an allowlist from the log or an existing lockfile. In `enforce` mode, Miopa limits upstream downloads to the versions you allow.
- Assign a package name or scope to a local source or an internal registry. If that source lacks a requested version, Miopa does not try the public registry.
- Register a local `.tgz` with `miopa import` or serve archives from a directory.
- Sync packages from GitHub Releases at startup or fetch versions on demand. Publishers can attach metadata so Miopa can list versions without downloading every archive.
- Run `miopa doctor` to check the registry settings and lockfile of a project before installing dependencies.

## 日本語

### 0.1.0

Miopa は npm と pnpm 向けのローカルプロキシです。初版では次の機能を利用できます。

- パッケージの取得記録や既存のロックファイルから許可リストを作成できます。`enforce` モードでは、Miopa は許可したバージョンだけを上流から取得します。
- パッケージ名やスコープごとに、配布元をローカルまたは社内レジストリに固定できます。指定した配布元に必要なバージョンがなくても、Miopa は公開レジストリに問い合わせません。
- `miopa import` で手元の `.tgz` を登録できます。ディレクトリを指定して複数のアーカイブを配布することもできます。
- GitHub Releases のパッケージを起動時に同期できます。要求に応じて必要なバージョンを取得する設定もあります。配布者がメタデータを添付しておくと、Miopa は各バージョンのアーカイブをすべて取得せずに一覧を返せます。
- 依存パッケージのインストール前に `miopa doctor` を実行すると、プロジェクトのレジストリ設定とロックファイルを確認できます。
