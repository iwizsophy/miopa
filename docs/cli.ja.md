# コマンド一覧

[Miopa](../README.ja.md) · [English](./cli.md)

`miopa --help` でインストールしたバージョンのコマンドと構文を確認できます。開発ブランチの文書を読むときは、[変更履歴](../CHANGELOG.md#日本語)で未公開のコマンドも確認してください。`[ ]` は省略可能な部分、`< >` は置き換える値、`|` は選択肢の区切りです。

- [初期設定とインストール](#初期設定とインストール)
- [依存関係の検査と許可リストの更新](#依存関係の検査と許可リストの更新)
- [社内パッケージの配布](#社内パッケージの配布)
- [共有ポリシーの確認と更新](#共有ポリシーの確認と更新)
- [公開パッケージの調査](#公開パッケージの調査)
- [キャッシュの管理](#キャッシュの管理)
- [結果の読み方](#結果の読み方)

## 初期設定とインストール

[ワークスペースの準備](./getting-started.ja.md)、[サーバーの設定](./configuration.ja.md)、[取得先の診断](./troubleshooting.ja.md)を順に行います。起動したまま使う場合は `start`、ロックファイルに従って一度だけインストールする場合は `run` を使います。`status` で[稼働状況](./shared-policy.ja.md#端末に配信停止が反映されたか確認する)を確認できます。

`miopa --version` で実行中の CLI のバージョンを確認できます。設定や共有ポリシーを配る前に、`doctor --upgrade` や `policy validate --min-client` で[旧版との互換性](./shared-policy.ja.md#配布前に互換性を確認する)を確認してください。

```text
miopa --version
miopa init [--policy <owner/repo>] [--project <dir>] [--server-dir <dir>] [--manager npm|pnpm] [--write] [--json]
miopa doctor [package] [--project <dir>] [--server-dir <dir>] [--config <path>] [--gate-url <url>] [--manager npm|pnpm] [--registry <url>] [--check-github [--preview-verification [--json]] | --plan [--json] | --setup [--check-npm] [--require-running] [--json]]
miopa doctor --upgrade --from <version> [--server-dir <dir>] [--config <path>] [--policy-file <path>] [--projects <path> | --project <dir> | --lockfile <path>] [--require-command <names>]... [--json]
miopa start [--config <path>] [--mode <record|enforce|through>] [--host <host>] [--port <port>] [--local-dir <folder>] [--allowlist <path>] [--log-file <path>] [--upstream-registry <url>] [--expose-request-id-header]
miopa run [--project <dir>] [--server-dir <dir>] [--config <path>] [--allow-cached-github] -- (npm ci | pnpm install --frozen-lockfile) [--ignore-scripts]
miopa status [--server-dir <dir>] [--config <path>] [--port <port>] [--json]
```

## 依存関係の検査と許可リストの更新

[バージョンを検査し、差分を確認](./verification.ja.md)してから[許可リストを更新](./allowlist.ja.md#許可リストを更新する前に差分を確認する)します。

`generate-allowlist` で更新案を確認するときは `--plan`、確認した内容を保存するときは `--apply <planId>` を指定してください。`<planId>` は更新案に表示された計画 ID に置き換えます。`--projects`、`--server-dir`、`--config`、`--policy-file`、`--json` のいずれかを使う場合は、`--plan` か `--apply` が必要です。`--lockfile` や `--logs` だけを指定すると、その場で許可リストを更新します。

```text
miopa check [--projects <path> | [--lockfile <path>] [--project <dir>] [--manager npm|pnpm]] [--server-dir <dir>] [--config <path>] [--gate-url <url>] [--registry <url>] [--policy-file <path> [--check-npm]] [--check-github] [--fresh-github] [--preview-verification] [--verify-archives] [--offline [--require-local]] [--stats] [--json]
miopa diff [--base <ref>] [--project <dir>] [--lockfile <path>] [--manager npm|pnpm] [--server-dir <dir>] [--config <path>] [--json]
miopa generate-allowlist [[--logs <path>] [--lockfile <path>] | --projects <path>] [--out <path>] [--plan | --apply <planId>] [--server-dir <dir>] [--config <path>] [--policy-file <path>] [--json]
```

## 社内パッケージの配布

[ローカルのアーカイブを登録](./internal-packages.ja.md)するか、[GitHub Releases の配布物を準備して検証](./github-releases.ja.md)します。配信を止める前に[影響を受けるプロジェクト](./shared-policy.ja.md#配信を停止する前に利用中のプロジェクトを調べる)を確認してください。`refresh` は配布状況とメタデータを再確認します。

```text
miopa import <file.tgz> [--config <path>] [--local-dir <folder>]
miopa generate-metadata <file.tgz>
miopa release verify <directory|file.tgz> --tag <version> --policy-file <path> [--repository <owner/repo>] [--published | [--check-dependencies] [--projects <path>]] [--json]
miopa release impact <package@version> --projects <path> [--policy-file <path>] [--json]
miopa refresh [package] [--config <path>]
```

## 共有ポリシーの確認と更新

[共有ポリシーを検証し、署名と変更内容を確認](./shared-policy.ja.md)します。`policy add github` と `policy retire` の出力は変更案です。元のファイルとは別に保存して確認してください。[配布を終了したパッケージの名前](./internal-packages.ja.md#配布を終了したパッケージの名前を保護する)は予約したままにできます。`update-policy` で端末の保存内容を更新します。

```text
miopa policy validate [--file <path>] [--min-client <version>] [--json]
miopa policy sign --repository <owner/repo> --key <private-key.pem> [--path <remote-path>] [--file <local-path>] [--json]
miopa policy verify --repository <owner/repo> --public-key <base64> [--path <remote-path>] [--file <local-path>] [--json]
miopa policy add github <owner/repo> --version-range <range> [--file <path>] [--asset-pattern <glob>] [--package <name>] [--keep-latest <count>] [--require-attestation]
miopa policy retire <package> [--file <path>]
miopa policy diff --base <ref> [--file <path>] [--lockfile <path> | --projects <path>] [--json]
miopa update-policy [--config <path>]
```

## 公開パッケージの調査

[取得の可否を調べ、OSV のデータを更新し、過去の取得記録を検査](./security.ja.md)できます。`scan` は端末に保存したデータと照合します。`--history`、`--logs`、`--lockfile` から一つ以上を指定してください。

```text
miopa explain <name@version> [start options]
miopa update-osv [--full]
miopa scan [--history] [--logs <path>] [--lockfile <path>] [--server-dir <dir>] [--config <path>]
```

## キャッシュの管理

[GitHub Releases のキャッシュ](./cache.ja.md)を点検する `list` と `verify` は端末内で使えます。オフライン利用の準備には `prepare --plan` を使い、計画を確認してから `prepare --apply <planId>` で反映してください。整理用の `prune` と復旧用の `repair` は GitHub に問い合わせ、`--apply` を指定したときだけ変更します。整理する際は保護するプロジェクトをすべて一覧に含めてください。

```text
miopa cache list [--server-dir <dir>] [--config <path>] [--json]
miopa cache verify [--server-dir <dir>] [--config <path>] [--json]
miopa cache prepare --projects <file> (--plan | --apply <planId>) [--until <timestamp>] [--server-dir <dir>] [--config <path>] [--json]
miopa cache prune --projects <file> [--keep-latest <count>] [--apply] [--server-dir <dir>] [--config <path>] [--json]
miopa cache repair [--apply] [--server-dir <dir>] [--config <path>] [--json]
```

## 結果の読み方

`doctor --upgrade`、`cache prepare`、`check` で `--server-dir` を使う場合は、Miopa を起動するディレクトリを指定してください。指定先が存在しない場合やファイルを指定した場合は、`through` モードでも終了コードは 2 になります。

診断や検査では、終了コード 0 でも警告や未検証の項目が残ることがあります。各コマンドの結果と[理由コード](./troubleshooting.ja.md#検査結果と対応案)を確認してください。`run` はクライアントを起動した場合、その終了コードを返します。
