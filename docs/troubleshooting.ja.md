# トラブルシューティング

[Miopa](../README.ja.md) · [English](./troubleshooting.md) · [コマンド一覧](./cli.ja.md)

まずクライアントが Miopa に接続しているか確認します。次に `miopa explain name@version` で配布元を調べ、`miopa check` でロックファイルを検査してください。

- [インストール前に取得先を確認する](#インストール前に取得先を確認する)
- [取得先が意図と違うときに修正箇所を調べる](#取得先が意図と違うときに修正箇所を調べる)
- [新しい端末で GitHub への接続を確認する](#新しい端末で-github-への接続を確認する)
- [検査結果と対応案](#検査結果と対応案)

## インストール前に取得先を確認する

利用側のプロジェクトで `miopa doctor` を実行します。パッケージ名を指定すると、npm または pnpm が接続するレジストリと、リクエストを受けた Miopa が選ぶ配布元を確認できます。

```sh
miopa doctor
miopa doctor @company/offline-tool
miopa doctor @company/tool --project ./app --server-dir ./gate
```

npm workspaces を使う場合は、`workspaces` を宣言したルートの `package.json` と同じ場所に `.npmrc` を置きます。参加パッケージのディレクトリで通常の `npm install` を実行しても、npm が読むのはルートの `.npmrc` です。参加パッケージ直下の `.npmrc` は無視されます。

ルートに `registry` を書くと、ユーザー設定の既定レジストリを上書きできます。ただし、ユーザー設定に `@company:registry` があると、npm は `@company` の取得先にその値を使います。このスコープも Miopa を経由させるには、ルートの `.npmrc` に `@company:registry=http://127.0.0.1:4873/` を追加するか、ユーザー設定から該当の行を削除してください。[npm の設定ファイル](https://docs.npmjs.com/cli/v11/configuring-npm/npmrc/#per-project-config-file)

利用側のディレクトリは `--project`、Miopa の起動ディレクトリは `--server-dir` で指定します。`--server-dir` を省略したときの基準は `--config` で指定したファイルのあるディレクトリです。設定ファイルも省略した場合は、利用側のワークスペースのルートを使います。クライアントから見た Miopa の URL が設定上の待受アドレスと異なる場合は `--gate-url` を指定してください。

`--manager npm` または `--manager pnpm` を付けると、診断に使うクライアントを選べます。`npm install --registry URL` の取得先を確認するときは、`doctor` にも同じ `--registry URL` を渡してください。

`BYPASS` は Miopa を経由しない取得先、`REVIEW` は利用者の確認が必要な項目、`LOCAL` はワークスペース内やファイルシステム上の依存先を示します。終了コードは、指摘がなければ `0`、`BYPASS` または `REVIEW` があれば `1`、設定の読み込みなどに失敗すれば `2` です。診断はレジストリに接続しません。必要なバージョンを取得できるかは、実際にインストールして確認してください。

スコープ名に大文字が含まれる場合、`doctor` は利用側のレジストリを元の表記で調べ、Miopa の配布元を小文字の名前で照合します。

`doctor` は別名の参照先と、ルートの `overrides` による依存先の差し替えも調べます。たとえば、ローカル専用として登録した名前が、別名指定で公開パッケージを指す場合は `REVIEW` と表示します。特定の親パッケージやバージョンに限って外部から取得する指定も確認の対象です。pnpm ではカタログ、名前付きレジストリ、`packageExtensions`、参加パッケージごとのロックファイルも読みます。配布元を変更したあとに `REVIEW` が出たら、ロックファイルのアーカイブ URL が以前の配布元を指していないか確認してください。

インストールスクリプトや pnpm のフックが実行時に行う通信、クライアントのキャッシュ、上流レジストリの転送先は診断の対象外です。リバースプロキシで URL の先頭に `/npm/` などを付ける場合は、クライアントが応答中のアーカイブ URL から取得できることも確認してください。

## 取得先が意図と違うときに修正箇所を調べる

```sh
miopa doctor --plan
miopa doctor @team/core --plan --json
```

たとえば、プロジェクトの `registry` が Miopa を指していても、利用者の `@team:registry` が優先されることがあります。`--plan` は、そのスコープの設定をルートの `.npmrc` に追加する案を示します。環境変数やコマンドの指定が優先されるときは、その指定を見直してください。pnpm では `pnpm-workspace.yaml` の `registries` も確認します。設定元が特定できない場合は、クライアントが実際に使う設定として表示します。サーバーと利用側で `.npmrc` を共有している場合は、変更前に社内の配布元をサーバー側に別途設定してください。

npm が `replace-registry-host` に従ってロックファイルの URL を書き換えるときは、スコープ別の設定があっても既定の `registry` を使います。ロックファイルを作り直す前に、修正案にあるレジストリの設定を確認してください。Miopa が `0.0.0.0` や `::` で待ち受けているときは、提案されたループバックアドレスを使うか、接続先を `--gate-url` で指定します。

`findings` は現在の問題、`changes` は修正案、`remaining` は修正案が有効になっても残る問題です。たとえば、Git の直接指定やロックファイルに残った外部 URL は、レジストリの変更だけでは解消できない場合があります。配布元を確認してからロックファイルを再生成し、再度診断してください。

`--plan` は手元の設定を使うため、共有ポリシーを利用する場合は有効な保存済みデータが必要です。まだ同期していない場合は `--setup` を使ってください。`--plan`、`--setup`、`--check-github` は一つずつ指定します。`--setup` はプロジェクト全体が対象です。診断は設定やキャッシュを変更しません。終了コードは修正前の状態で決まります。検査した範囲で問題がなければ `0`、対応が必要なら `1`、必要な検査を完了できなければ `2` です。`init`、`doctor --plan`、`doctor --setup` は `--json` に対応しています。

## 新しい端末で GitHub への接続を確認する

```sh
miopa doctor --check-github
miopa doctor @team/widget --server-dir ../gate --check-github
```

通常の `doctor` は手元の設定で取得先を調べます。`--check-github` を付けると、Miopa は認証情報の取得元を表示し、GitHub から共有ポリシーと配布状況を読み取ります。トークンの値は表示しません。初回の同期前でも、ロックファイルがなくても実行できます。`enforce` モードでは端末の許可リストを用意してください。

パッケージ名を指定すると、その名前と別名の参照先に絞って配布状況を調べます。通常は指定範囲内の最新安定版と `keepVersions` に該当するバージョンが対象です。`onDemand` が有効なら、指定範囲内と `keepVersions` に該当するすべての安定版が対象です。Miopa は添付ファイルの一覧でファイル名、サイズ、SHA-256 を確認します。リリース証明が必須なら、証明を検証し、メタデータの JSON ファイルも取得して照合します。診断ではアーカイブ本体のダウンロードやキャッシュの更新は行いません。

対象のファイルがない場合やアクセスを拒否された場合は `FAIL` と表示し、終了コード `1` を返します。非公開リポジトリでは権限が足りない場合にも `404` が返ることがあるため、リポジトリ名と読み取り権限の両方を確認してください。通信障害や設定の不備で診断を完了できない場合は、ほかの指摘があっても終了コード `2` を返します。

Miopa を実行するアカウントで [GitHub の認証](./github-releases.ja.md#非公開リポジトリへのアクセスを設定する)を確認してください。導入時には [`doctor --setup`](./getting-started.ja.md#新しい端末でまとめて検証する) を使えます。これまで使えたバージョンが見つからなければ[配布状況](./github-releases.ja.md#配信停止とキャッシュの削除)と[適用中のポリシー](./shared-policy.ja.md#端末に配信停止が反映されたか確認する)を確認します。

## 検査結果と対応案

自動処理には `reasonCode` を使います。原因は `reason` または `error`、対応案は `suggestions` に表示されます。

| 理由コード | 対応案 |
| --- | --- |
| `VERSION_SUSPENDED` | `miopa explain name@version` で理由を確認します。検証した代替バージョンをロックファイルに反映するか、配信再開を待ちます。 |
| `INVALID_OPTIONS`、`PROJECT_LIST_INVALID` | オプション、URL、プロジェクトの一覧を確認します。 |
| `POLICY_EXPIRED` | 有効なポリシー案を用意します。期限が切れた時点のプロジェクトの途中結果は破棄され、後続のプロジェクトも同じエラーになります。 |
| `GITHUB_NOT_RETAINED` | 設定を変更する前に `--fresh-github` で添付ファイルの一覧を確認します。 |
| `GITHUB_NOT_SELECTED` | `currentStatus` と `status` を比較し、必要時に取得する設定や起動時の対象を確認します。 |
| `GITHUB_CACHE_MISS`、`GITHUB_RECHECK` | キャッシュにない場合も公開されていることがあります。オンラインで[キャッシュの準備](./cache.ja.md#オフラインで使う版を準備する)を済ませてから、`check --offline` を再実行してください。 |
| `GITHUB_RELEASE_MISSING`、`GITHUB_ARCHIVE_MISSING` | 配布担当者に正式版のタグと該当するアーカイブを確認します。 |
| `GITHUB_ACCESS_DENIED`、`GITHUB_UNCONFIRMED` | リポジトリの権限と認証情報を確認します。非公開リポジトリでは権限不足でも 404 が返ることがあります。 |
| `GITHUB_RELEASE_AMBIGUOUS`、`GITHUB_ASSETS_INVALID` | タグや添付ファイルの重複、ファイルサイズとハッシュ値を配布担当者に確認します。 |
| `GITHUB_RATE_LIMIT` | API の制限が解除されるまで待ちます。先に 404 や 410 が返った場合はリポジトリにアクセスできるか再確認が必要です。 |
| `GITHUB_UNAVAILABLE` | ネットワークと GitHub の稼働状況を確認して再実行します。 |
| `GITHUB_POLICY_BLOCK`、`ALLOWLIST_MISS`、`DENYLIST_MATCH` | リリースの配布条件、許可リスト、緊急ブロックリストを確認します。 |
| `GITHUB_INTEGRITY_MISMATCH`、`PIN_MISMATCH`、`INTEGRITY_MISMATCH` | インストールを中止し、信頼できる配布物とメタデータ、ロックファイル、承認済みのハッシュ値を照合します。 |
| `CLIENT_REGISTRY_BYPASS`、`LOCKED_ROUTE_BYPASS` | `miopa doctor` と `miopa check` でクライアントの設定と固定した URL を確認します。 |
| `LOCKFILE_INVALID` | エラーに表示されたファイルのパスと形式を確認します。pnpm では[ロックファイル形式](./getting-started.ja.md#pnpm-のロックファイル形式を確認する)に従い、pnpm 12 が出力した二つの文書は両方とも残します。どちらかが壊れていたら、プロジェクトで指定したバージョンの pnpm でファイルを作り直します。 |
| `CLIENT_UNAVAILABLE` | インストール済みのクライアントとワークスペースの設定を確認します。`pnpm config list --json` で設定用パッケージが未導入との警告が出た場合は、承認済みの配布元からそのパッケージを復元して再試行します。出力内容は公開しないでください。 |

Windows で `configDependencies` を使う場合、Miopa は設定用パッケージをインストールせずにメンバーを調べるため、ワークスペースの検索パターンを pnpm に渡します。`pnpm.cmd` に安全に渡せない文字がパターンに含まれているときは、`pnpm.exe` があるディレクトリを `PATH` の先頭に置いて再試行してください。除外指定を含め、パターンは変更する必要がありません。

警告の後で取得を拒否した場合、理由コードは拒否の理由を示します。先に出た警告と対応案も表示します。Miopa は提案した操作を自動で実行しません。未知の理由コードを受け取った場合は、終了コードと判定結果を確認してください。

[プロジェクトごとの結果](./verification.ja.md)、[ログとリクエスト ID](./configuration.ja.md#ログ)、[公開 npm の HTTP エラー](./security.ja.md#検査結果と-http-エラー)も参照してください。
