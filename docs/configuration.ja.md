# 設定ファイルと環境変数

[Miopa](../README.ja.md) · [English](./configuration.md) · [コマンド一覧](./cli.ja.md)

クライアントはリクエストの送信先を決め、Miopa はパッケージごとに配布元を決めます。利用側のプロジェクトと上流の設定を分けたい場合は、それぞれのディレクトリを用意してください。

- [起動とモードの選択](#起動とモードの選択)
- [設定項目と優先順位](#設定項目と優先順位)
- [上流レジストリと認証](#上流レジストリと認証)
- [ログ](#ログ)
- [実装](#実装)

## 起動とモードの選択

利用側のワークスペースのルートで `.npmrc` に `registry=http://127.0.0.1:4873/` を設定し、[`miopa doctor`](./troubleshooting.ja.md) でスコープ別の設定も確認してください。サーバー側のディレクトリで `miopa start` を実行します。主な既定値を `miopa.config.json` に明記すると次のようになります。

```json
{
  "mode": "enforce",
  "host": "127.0.0.1",
  "port": 4873,
  "allowlistPath": "./miopa.allowlist.json"
}
```

`enforce` モードではローカルパッケージだけを配布する場合にも有効な[許可リスト](./allowlist.ja.md)が必要です。手元の設定でレジストリからの取得を許可しない場合は `{"packages": {}}` を使います。初めて設定する場合は [`miopa init` で設定案を確認](./getting-started.ja.md#既存のプロジェクトに-miopa-を導入する)できます。

| モード | ローカルの許可リスト | 上流から取得するアーカイブの検証 | 監査ログ |
| --- | --- | --- | --- |
| `enforce` | 必須 | 上流が提供する検証値と許可リストで固定した値を照合 | あり |
| `record` | 使用しない | 上流が提供する検証値と共有ポリシーで固定した値を照合 | あり |
| `through` | 使用しない | 共有ポリシーでハッシュ値を固定した場合に検証 | なし |

各モードとも配布元の指定、ローカルアーカイブの検証、共有ポリシー、有効にした公開 npm の取得制限を適用します。

## 設定項目と優先順位

`start` ではコマンドのオプション、環境変数、設定ファイル、既定値の順に優先します。既定の設定ファイルは省略できます。ファイルを明示した場合は読み取れることが必要です。JSON オブジェクトのキーは重複させないでください。未定義の項目やオプション、重複したオプション、不正な値があると起動できません。

| オプション | 環境変数 | JSON のキー | 既定値 |
| --- | --- | --- | --- |
| `--config` | `MIOPA_CONFIG` | — | `./miopa.config.json` |
| `--mode` | `MIOPA_MODE` | `mode` | `enforce` |
| `--host` | `MIOPA_HOST` | `host` | `127.0.0.1` |
| `--port` | `MIOPA_PORT` | `port` | `4873` |
| `--allowlist` | `MIOPA_ALLOWLIST` | `allowlistPath` | `./miopa.allowlist.json` |
| `--local-dir` | `MIOPA_LOCAL_DIR` | `localDir` | 指定なし |
| `--log-file` | `MIOPA_LOG_FILE` | `logFilePath` | 指定なし |
| `--upstream-registry` | `MIOPA_UPSTREAM_REGISTRY` | `upstreamRegistry` | `.npmrc` の設定。指定がなければ公開 npm |
| `--expose-request-id-header` | `MIOPA_EXPOSE_REQUEST_ID_HEADER` | `exposeRequestIdHeader` | `false` |

ポート番号は 1 から 65535 までの整数で指定します。リクエスト ID の表示設定には `true` または `false` を使います。`start` で指定する相対パスの基準は起動時の作業ディレクトリです。`--config` で読み込むファイルを選べます。

次の項目は JSON で指定します。

| キー | 関連する手順 |
| --- | --- |
| `packageSources`、`localDir`、`unreserve` | [社内パッケージの配布元の指定と名前の予約](./internal-packages.ja.md) |
| `githubReleases` | [添付ファイルとバージョンの選択、キャッシュの有効期間](./github-releases.ja.md) |
| `security` | [待機期間、緊急ブロックリスト、悪性パッケージの検査](./security.ja.md) |
| `sharedPolicy` | [リポジトリ、署名の検証に使う公開鍵、更新間隔](./shared-policy.ja.md) |

キャッシュの保存先を変更するときは `MIOPA_RELEASE_CACHE_DIR`、`MIOPA_POLICY_CACHE_DIR`、`MIOPA_OSV_CACHE_DIR` にそれぞれ絶対パスを指定します。サーバーと管理用のコマンドで同じ保存先を使ってください。`generate-allowlist` の入出力には `MIOPA_LOGS`、`MIOPA_LOCKFILE`、`MIOPA_OUT` を使えます。

## 上流レジストリと認証

パッケージの配布元を指定していない場合、Miopa はサーバーの `.npmrc` を読んで上流を決めます。`registry=...` で既定の取得先を、`@scope:registry=...` でそのスコープの取得先を指定します。Miopa はサーバー側のスコープ名を小文字にそろえて照合します。サーバーの `.npmrc` に `//npm.company.example/internal/:_authToken=${COMPANY_NPM_TOKEN}` と書くと、起動時に環境変数からトークンを読み込めます。必須の変数が未設定なら起動できません。

ホームやプロジェクトの `.npmrc` に Miopa 自身を指す設定があっても、Miopa はそこへリクエストを送り返しません。他に使える設定がなければ、既定の上流は `https://registry.npmjs.org/` です。CI などで既定の上流を固定するには `--upstream-registry <url>` または `MIOPA_UPSTREAM_REGISTRY` を指定します。スコープごとの指定は引き続き優先されます。

Miopa はホームの `.npmrc` を読んだ後、作業ディレクトリの `.npmrc` を読みます。同じ設定には後者の値を使います。上流が 401 や 404 を返しても別のレジストリには問い合わせません。

接続先に合わせてサーバー側で `_authToken`、`_auth`、または `username` と `_password` の組み合わせを設定してください。レジストリの URL は HTTP または HTTPS を使い、認証情報、クエリ、フラグメントは含めません。`${NAME?}` と書いた場合、未設定の環境変数は空文字列になります。

## ログ

`record` と `enforce` は監査ログを JSON Lines 形式で標準出力に書きます。`--log-file` を指定すると同じ内容をファイルにも書きます。同じパスで再度起動すると既存の内容は上書きされます。ログのローテーションは行いません。`through` は監査ログを出力せず、`--log-file` も無視します。

アーカイブの `HEAD` にも `GET` と同じバージョンの許可条件が適用されます。`record` と `enforce`、およびハッシュ値を固定した `through` では、クライアントが一部分だけを要求しても上流からアーカイブ全体を取得します。Miopa は `HEAD` の成功を `tarball_head` として記録し、この記録からは許可リストを生成しません。`record` と `enforce` で許可リストの生成に使えるのは、上流から最後まで取得したアーカイブのログだけです。書き換えたメタデータには `Cache-Control: no-store` を付けます。

`requestId` はリクエストとログを対応付ける識別子です。`--expose-request-id-header` を指定すると、レスポンスの `x-miopa-request-id` ヘッダーにも表示されます。`requestedSpec` は、パッケージ名の問い合わせや転送だけのリクエストでは `null`、アーカイブのバージョンが分かる場合はその値です。

Miopa がリクエストやアーカイブの検証などで `400`、`403`、`404`、`502`、`503` を返す場合、応答本文には `statusCode`、`error`、`code`、`message` が入ります。上流のエラーをそのまま転送する場合は、上流の応答本文を返します。

## 実装

Miopa は Fastify でリクエストを受け、`Ajv` で許可リストを検証し、`semver` でバージョンを判定します。クライアントに返すアーカイブの URL は、`Forwarded`、`X-Forwarded-*`、`Host` の順にリクエスト情報を参照して組み立てます。パスの扱いは[仕様書](https://github.com/iwizsophy/miopa/blob/main/SPEC.md)に記載しています。
