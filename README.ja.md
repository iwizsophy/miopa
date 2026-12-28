# Miopa

Miopa は npm や pnpm がどのパッケージを取得できるかを管理するローカルプロキシです。パッケージの取得を記録し、許可したバージョンだけを配信できます。`npx` や `npm exec` で取得するパッケージにも同じ設定が適用されます。npm レジストリから取得したパッケージはディスクに保存せずに配信します。

[English](./README.md) · [変更履歴](./CHANGELOG.md#日本語)

パッケージ名とコマンド名はどちらも `miopa` です。Node.js 24 以降を使います。

## インストール

正式版を npm で公開した後は、配布元が [iwizsophy/miopa](https://github.com/iwizsophy/miopa) であることを確認し、`npm install --global miopa` でインストールできます。`miopa --help` で動作を確認してください。

初回の公開前に試す場合は、リポジトリのルートでアーカイブを作成してください。

```bash
npm ci
npm pack
```

`npm pack` が出力したファイル名に合わせて、次の例の `X.Y.Z` をバージョン番号に置き換えてください。[GitHub Releases](https://github.com/iwizsophy/miopa/releases) から `.tgz` をダウンロードした場合は、ファイルの SHA-256 をリリース本文の値と照合してから、保存先で同じコマンドを実行します。

```bash
npm install --global ./miopa-X.Y.Z.tgz
miopa --help
```

プロジェクト内で使う場合は `--global` を省いてインストールし、そのプロジェクトで `npx miopa` を実行します。ソースから起動する場合は `npm run build` を実行し、`node` に `dist/cli.js` の絶対パスを渡してください。

### 開発版を試す

[GitHub Releases](https://github.com/iwizsophy/miopa/releases) で **Pre-release** と表示されたリリースを選びます。ブラウザーで `.tgz` をダウンロードするか、次の例のように GitHub CLI を使ってください。`X.Y.Z-dev.RUN_ID` はリリースに表示されたバージョン番号に置き換えます。

空のディレクトリで実行し、表示された SHA-256 がリリース本文の値と一致することを確認してからインストールしてください。

```bash
gh release download vX.Y.Z-dev.RUN_ID --repo iwizsophy/miopa --pattern "miopa-X.Y.Z-dev.RUN_ID.tgz"
node -e "console.log(require('node:crypto').hash('sha256',require('node:fs').readFileSync(process.argv[1])))" miopa-X.Y.Z-dev.RUN_ID.tgz
npm install ./miopa-X.Y.Z-dev.RUN_ID.tgz
./node_modules/.bin/miopa --help
```

この手順なら、グローバルにインストールした CLI は変わりません。ブラウザーでの取得に npm の認証やレジストリの設定変更は不要です。メタデータはレジストリ向けなので、手動でインストールする際には使いません。Miopa の GitHub Releases 自動同期はプレリリースを除外します。

## 既存のプロジェクトに Miopa を導入する

利用側のプロジェクトで、まず設定案を確認してください。`company/npm-policy` は、管理者が指定した GitHub リポジトリに置き換えます。共有ポリシーを使わない場合は `--policy company/npm-policy` を省略します。

```sh
miopa init --policy company/npm-policy
```

`init` は手元の npm または pnpm を使ってワークスペースのルートを探します。別のプロジェクトを調べるときは `--project <dir>`、クライアントを選ぶときは `--manager npm` または `--manager pnpm` を指定します。

npm がグローバルモードで動作している場合や、プロジェクトと無関係なディレクトリをルートとして返した場合、Miopa は処理を中止します。`npm_config_global` と `npm_config_location` の設定を確認し、ワークスペースのルートで再実行してください。

| 作成先 | 初期設定 |
| --- | --- |
| サーバー側の `miopa.config.json` | `enforce` モード。共有先を指定した場合はリポジトリ名も記載 |
| サーバー側の `miopa.allowlist.json` | 空の許可リスト。共有ポリシーによる許可は別に適用 |
| 利用側のルートの `.npmrc` | `registry=http://127.0.0.1:4873/` |

既定ではサーバー側のファイルも利用側のルートに置きます。社内レジストリの設定や認証情報を分けたい場合は、サーバー用のディレクトリを用意し、`init` と `doctor` の両方に `--server-dir ../gate` のように指定します。Miopa はそのディレクトリで起動してください。

設定案に問題がなければ、次のコマンドでファイルを作成します。

```sh
miopa init --policy company/npm-policy --write
```

対象のファイルが一つでもある場合や、環境変数 `MIOPA_CONFIG`、`MIOPA_MODE`、`MIOPA_HOST`、`MIOPA_PORT`、`MIOPA_ALLOWLIST` のいずれかが設定されている場合、Miopa は作成を見送ります。終了コードは `1` です。既存のファイルには設定案から必要な項目だけを転記してください。書き込み中にエラーが起きた場合は、終了コードが `2` になります。再実行する前に、作成済みのファイルを出力で確認してください。

### 新しい端末でまとめて検証する

非公開リポジトリを使う場合は、読み取り権限のあるアカウントで `gh auth login` を実行してください。CI では Contents の読み取り権限を持つトークンを `GH_TOKEN` に設定できます。トークンは設定案に書き込まないでください。公開パッケージを許可する手順は「クイックスタート」を参照してください。

```sh
miopa doctor --setup
miopa doctor --setup --json
```

`--setup` は、Node.js とクライアントのバージョン、パッケージの取得経路、ロックファイルで固定したバージョン、Miopa の稼働状況を調べます。GitHub を使う場合は、認証情報の取得元や配布状況も確認します。初回の同期は不要です。Miopa は GitHub から読み取った共有ポリシーを検証し、同じ内容で取得経路と固定バージョンを判定します。

- GitHub Releases のキャッシュが空でも必要なバージョンを取得できるか、タグと添付ファイルの一覧で調べます。`REMOTE` は一覧で確認できたことを示します。アーカイブの中身は起動後に `miopa check --verify-archives` で検証してください。
- 公開後の待機期間を設定している場合は、配布元を確認してから `--check-npm` を追加してください。Miopa が公開 npm に公開日時を問い合わせます。必要な日時を確認できない場合はエラーになります。
- ロックファイルがない場合、`lockStatus` は `SKIPPED` です。作成後にもう一度検証してください。pnpm で一部のプロジェクトだけにロックファイルがない場合は、`missingLockDirs` に該当するディレクトリを示し、終了コード `2` を返します。
- 起動中の Miopa を確認できない場合は `UNCONFIRMED` と表示します。`miopa start` で起動した後、別の端末で `miopa doctor --setup --require-running` を実行すると、起動を確認できない場合にエラーになります。起動中は配信状態を調べます。共有ポリシーを使っている場合は、適用中のリビジョンと内容を GitHub 上の文書と照合します。

### 取得先が意図と違うときに修正箇所を調べる

```sh
miopa doctor --plan
miopa doctor @team/core --plan --json
```

たとえば、プロジェクトの `registry` が Miopa を指していても、利用者の `@team:registry` が優先されることがあります。`--plan` は、そのスコープの設定をルートの `.npmrc` に追加する案を示します。環境変数やコマンドの指定が優先されるときは、その指定を見直してください。pnpm では `pnpm-workspace.yaml` の `registries` も確認します。設定元が特定できない場合は、クライアントが実際に使う設定として表示します。サーバーと利用側で `.npmrc` を共有している場合は、変更前に社内の配布元をサーバー側に別途設定してください。

npm が `replace-registry-host` に従ってロックファイルの URL を書き換えるときは、スコープ別の設定があっても既定の `registry` を使います。ロックファイルを作り直す前に、修正案にあるレジストリの設定を確認してください。Miopa が `0.0.0.0` や `::` で待ち受けているときは、提案されたループバックアドレスを使うか、接続先を `--gate-url` で指定します。

`findings` は現在の問題、`changes` は修正案、`remaining` は修正案が有効になっても残る問題です。たとえば、Git の直接指定やロックファイルに残った外部 URL は、レジストリの変更だけでは解消できない場合があります。配布元を確認してからロックファイルを再生成し、再度診断してください。

`--plan` は手元の設定を使うため、共有ポリシーを利用する場合は有効な保存済みデータが必要です。まだ同期していない場合は `--setup` を使ってください。`--plan`、`--setup`、`--check-github` は一つずつ指定します。`--setup` はプロジェクト全体が対象です。診断は設定やキャッシュを変更しません。終了コードは修正前の状態で決まります。検査した範囲で問題がなければ `0`、対応が必要なら `1`、必要な検査を完了できなければ `2` です。`init`、`doctor --plan`、`doctor --setup` は `--json` に対応しています。

## クイックスタート

1. **取得したパッケージを記録します。** ログと許可リストを置くディレクトリでサーバーを起動します。

   ```bash
   miopa start --mode record --log-file ./miopa.log.jsonl
   ```

   別の端末を開き、空のディレクトリで次のコマンドを実行してください。npm がインストール済みのパッケージやキャッシュを使うと、Miopa に取得記録が残らないことがあります。そこで `--cache` で新しい保存先を指定します。インストールが終わったら、サーバー側の端末で Ctrl+C を押して停止してください。既存のプロジェクトにロックファイルがあれば、手順 2 から始められます。

   ```bash
   npm init -y
   npm install is-number@7.0.0 --registry http://127.0.0.1:4873/ --cache ./.npm-cache
   ```

2. **許可リストを作成します。** サーバー側のディレクトリで次のコマンドを実行します。

   ```bash
   miopa generate-allowlist --logs ./miopa.log.jsonl --out ./miopa.allowlist.json
   ```

   すでに `package-lock.json`、`npm-shrinkwrap.json`、`pnpm-lock.yaml` のいずれかがあれば、記録せずに許可リストを作れます。次の例では `package-lock.json` がサーバー側の作業ディレクトリにあります。別の場所にあれば、`--lockfile` にそのファイルのパスを指定してください。

   ```bash
   miopa generate-allowlist --lockfile ./package-lock.json --out ./miopa.allowlist.json
   ```

   ロックファイルを作る間も Miopa を経由させたい場合は、`miopa start --mode through` でサーバーを起動し、手順 1 と同じ方法で npm の取得先を指定します。`through` はローカルの許可リストを使わず、監査ログも出力しません。共有ポリシーは適用します。次の手順に進む前にサーバーを停止します。

3. **許可リストを適用します。** `generated` に並ぶバージョンとハッシュ値を確認し、必要に応じて `manual` にルールを追加します。サーバー側で次のコマンドを実行し、利用者は引き続き同じレジストリを指定します。

   ```bash
   miopa start
   ```

モードの既定値は `enforce` です。このモードでは起動時に `./miopa.allowlist.json` を読みます。別のファイルを使うには `--allowlist <path>` を指定します。

Miopa は `enforce` モードで、`npx` や `npm exec` が Miopa 本体を上流から取得するときにも許可リストを適用します。社内レジストリから取得する場合は、`packageSources` で `miopa` の配布元を指定し、許可リストの `pin` でバージョンを固定します。`miopa.config.json` に未定義の設定名がある場合や、起動オプションに誤りがある場合は起動できません。

社内パッケージをインストールする前に、Miopa に配布元を登録してください。利用するプロジェクトで `miopa doctor` を実行すると、パッケージの取得先を確認できます。

`start` の設定は、コマンドのオプション、環境変数 `MIOPA_*`、`./miopa.config.json`、既定値の順に優先します。待ち受け先の既定値は `127.0.0.1:4873` です。`--host` と `--port` で変更できます。

## 公開直後のパッケージと悪性パッケージの取得を防ぐ

Miopa の起動ディレクトリにある `miopa.config.json` に次の設定を加えます。この例では、各バージョンの公開から 72 時間は取得を認めません。72 時間が過ぎても、OSV.dev に悪性と報告された版は配信しません。

```json
{
  "security": {
    "releaseAge": { "minimumDays": 3 },
    "malware": { "enabled": true }
  }
}
```

設定後に Miopa を起動し直してください。ローカルの許可リストを用意せずに試すには `miopa start --mode record` を実行します。公開 npm の取得制限は既定ではすべて無効です。使いたい機能だけを指定できます。

- **待機期間**　`minimumDays` に 0 以上の整数を指定します。1 日は 24 時間です。待機期間を設けると、Miopa は公開日時が不明なバージョンも除きます。緊急修正を先に使うには `releaseAge` に `"exclude": ["@example/core@1.2.3"]` を加えます。この例外で省けるのは、その版の待機期間だけです。
- **悪性パッケージの照合**　Miopa は [OSV.dev の npm 向けデータ](https://google.github.io/osv.dev/data/)のうち、取り下げられていない `MAL-` の報告を使います。一般の脆弱性は調べません。報告がない版にも未知の危険は残ります。`malware` に `"action": "warn"` を指定すると、該当するアーカイブの取得時に警告を出して配信します。既定の動作は `"block"` です。

対象は Miopa が `registry.npmjs.org` から取得するパッケージです。社内レジストリ、ミラー、ローカルアーカイブ、GitHub Releases は対象外です。`through` でも設定は有効です。`enforce` では許可リストの条件も満たす必要があります。

Miopa はバージョン一覧から対象外の版を除き、アーカイブを取得するときにも条件を確認します。ロックファイルで禁止された版を指定すると取得に失敗します。クライアントのキャッシュや Miopa を経由しない URL からの取得は制御できません。`miopa doctor` で取得先を確認してください。

### OSV のデータを更新する

初回起動時に Miopa は npm 向けの ZIP ファイルを取得し、利用者ごとに SQLite データベースを作成します。初回は数百 MB の通信が発生します。次回からは既定で 1 時間ごとに更新一覧を確認し、追加や変更があった報告だけを取得します。Miopa は照合するパッケージ名や認証情報を OSV に送りません。

```bash
miopa update-osv
miopa update-osv --full
```

最初のコマンドですぐに更新できます。全件を取り直すときだけ `--full` を付けてください。保存先を変える場合は `MIOPA_OSV_CACHE_DIR` に絶対パスを指定し、起動時と更新時に同じ値を使います。

`malware` の `refreshHours` で更新間隔を、`maxAgeHours` で最後に更新を確認してからデータを使える時間を指定します。既定値はそれぞれ 1 時間と 24 時間です。更新に失敗しても期限内は前回のデータを使います。利用できるデータがない場合は、`warn` でも公開 npm からの取得に HTTP `503` を返します。通信環境を確認して `miopa update-osv` を実行してください。

更新間隔と有効期限は 1 以上の整数で指定し、有効期限は更新間隔以上にしてください。更新対象が 500 件を超えた場合や、以前の報告が一覧から消えた場合は全件を取り直します。保存した報告や照合ルールの件数が記録と合わない場合も、全件を取得し直します。保存先やエラーの詳細は[運用ガイド（英語）](./OSV.md)を参照してください。

### 緊急時に特定のパッケージの取得を止める

OSV に報告が載る前でも、`security` に `denylist` を追加して Miopa を再起動すると、指定したパッケージの取得を止められます。次の例では `example-package` の全バージョンと、`@example/core` の 2.0.0 以上 2.1.5 未満を拒否します。

```json
{
  "security": {
    "denylist": {
      "example-package": "*",
      "@example/core": ">=2.0.0 <2.1.5"
    }
  }
}
```

パッケージ名はスコープも含めて正確に指定します。バージョンには `*`、特定のバージョン、または SemVer の範囲を指定できます。範囲の判定にはプレリリースも含めます。許可リストや待機期間の例外に登録した版でも、緊急ブロックリストに該当すると公開 npm から取得できません。アーカイブの取得要求には HTTP `403`（`MIOPA_DENYLIST_BLOCKED`）を返します。

### 取得を許可・拒否した理由を調べる

Miopa を起動するディレクトリで、バージョンを一つ指定して `miopa explain` を実行します。モードや設定ファイルの指定はサーバーの起動時とそろえてください。

```bash
miopa explain @example/core@2.0.0 --mode record
```

Miopa は配布元、各条件の判定、最終結果を表示します。待機期間中は残り時間も分単位で表示します。`SKIP` はその条件を確認しなかったことを示します。終了コードは許可なら `0`、拒否なら `1`、判定できなければ `2` です。

このコマンドは公開日時が必要な場合に限り、公開 npm からメタデータを取得します。OSV の照合には手元のデータを使います。アーカイブはダウンロードしないため、許可と表示されても配布元にその版があるとは限りません。npm や pnpm が実際にどこへ接続するかは `miopa doctor` で確認してください。

`enforce` では、ローカルのパッケージを調べる場合も起動時と同じ許可リストが必要です。許可リストの規則は上流から取得する場合にだけ適用します。`explain` はローカルフォルダーのアーカイブから配布元を判定します。指定したバージョンを取得できるかどうかは、ロックファイルを使って `miopa check` で検査してください。

### 取得した後で悪性と判明したパッケージを見つける

端末の設定で OSV との照合を有効にすると、`record` と `enforce` では公開 npm から取得したパッケージの履歴が残ります。Miopa は OSV の更新に成功するたびに履歴を照合し、新たに該当した報告の ID、パッケージ名、バージョンを標準エラー出力に表示します。

既定では、最後に取得した日から 30 日間、履歴を保存します。`security.malware.historyDays` に `0` を指定すると、以後の取得履歴は残りません。保存済みの履歴は取得時に決まった期限まで照合します。`through` では取得履歴を保存しません。

取得履歴は監査ログとは別に OSV のデータベースに保存します。保存するのはパッケージ名、バージョン、期限、通知済みの報告 ID です。OSV の保存先が同じなら、別のプロジェクトで取得したパッケージも照合の対象です。

手動で調べるには `miopa scan` に履歴、監査ログ、ロックファイルのいずれかを指定します。複数の指定もできます。

```bash
miopa scan --history
miopa scan --logs ./miopa.log.jsonl --lockfile ./package-lock.json
miopa scan --lockfile ./pnpm-lock.yaml --server-dir ../gate
```

`scan` は外部に接続せず、該当するバージョンごとに報告 ID と検出元を表示します。ロックファイルに配布元の情報がない場合や、取得先が Miopa の場合は現在の配布元設定を使います。設定が作成時と変わっていれば、当時の取得先も確認してください。

利用側のプロジェクトから調べる場合は `--server-dir` に Miopa の起動ディレクトリを指定してください。上の例では今のディレクトリにあるロックファイルを調べます。Miopa の設定と `.npmrc` は `../gate` から読みます。`--server-dir` を省略すると、`--config` または `MIOPA_CONFIG` で指定したファイルの親ディレクトリを使います。どちらも指定しなければ、コマンドを実行したディレクトリを使います。

終了コードは該当なしなら `0`、該当ありなら `1`、入力の不備やデータの期限切れなどで確認できなければ `2` です。OSV のデータがない場合や期限切れの場合は、先に `miopa update-osv` を実行します。ロックファイルに記載があるだけでは、実際に取得したか、コードを実行したかは分かりません。

## 社内パッケージをアーカイブから登録する

`npm pack` でアーカイブを作り、Miopa の起動ディレクトリで次のコマンドを実行します。Miopa がすでに動いている場合は、登録後に再起動すると新しい配布元が反映されます。

```sh
miopa import ./axios-helpers-1.26.0.tgz
miopa start
```

既定の `enforce` モードでは許可リストが必要です。ローカルのパッケージだけを配信する場合は、起動前に `miopa.allowlist.json` に `{"packages": {}}` と記述してください。

利用側のプロジェクトで `.npmrc` に `registry=http://127.0.0.1:4873/` を設定すると、`npm install axios-helpers` や `npm install axios-helpers@1.26.0` で取得できます。Miopa はアーカイブ内の `package/package.json` から名前とバージョンを読み取ります。Miopa はどのモードでも、登録した名前をローカルからのみ配信します。利用者がローカルにないバージョンを指定すると、Miopa はレジストリに問い合わせず、インストールは失敗します。

Miopa は `node_modules` など、npm がパッケージ名として受け付けない名前の登録を拒否します。大文字を含む既存のパッケージは小文字の名前で案内し、元のアーカイブをそのまま配信します。

Miopa はアーカイブと SHA-512 の検証値を `miopa.config.json.imports/` に保存します。`--config` や `MIOPA_CONFIG` を使う場合、`import` と `start` には同じ設定ファイルを指定してください。保存先は、その設定ファイル名の末尾に `.imports` を付けたフォルダーです。別の環境に移すときやバックアップを取るときは、設定と一緒にこのフォルダー全体をコピーします。起動中の Miopa に追加の登録を反映するには再起動が必要です。

同じアーカイブは何度でも登録できます。名前とバージョンが同じでも、圧縮済みのファイルが 1 バイトでも違えば登録は失敗します。起動時に `--local-dir` を使う場合は、登録時にも同じフォルダーを指定してください。Miopa はフォルダー内のアーカイブを、今回取り込むアーカイブと登録済みのアーカイブの両方と照合します。

`packageSources` や Miopa 側の `@scope:registry` ですでにレジストリを指定している場合、Miopa は登録を中止し、競合する設定を表示します。共有ポリシーに反しない範囲でそのパッケージだけを例外にするには、先に `packageSources` で個別の名前に `"local"` を指定してください。

## GitHub Releases のパッケージを起動時に取り込む

Miopa 側の `miopa.config.json` に、npm のパッケージ名と GitHub.com の配布元を指定してください。

```json
{
  "githubReleases": {
    "@company/tool": {
      "repository": "company/tool",
      "assetPattern": "tool-*.tgz",
      "versionRange": "1.x",
      "keepLatest": 3,
      "keepVersions": ["0.9.7", "0.8.x"],
      "revalidateIntervalMinutes": 5,
      "offlineGraceHours": 72
    }
  }
}
```

この例では、Miopa は起動するたびに 1.x の最新安定版を取得します。さらに、保持を指定した 0.9.7 と 0.8.x の安定版をすべて取り込みます。

| 設定 | 指定する内容 |
| --- | --- |
| `repository` | 添付ファイルを公開する GitHub リポジトリ。非公開リポジトリも `所有者/リポジトリ名` で指定 |
| `assetPattern` | 添付ファイル名の大文字と小文字を区別する glob パターン。選んだ各リリースに、一致する `.tgz` がちょうど1件必要 |
| `versionRange` | 起動時に最新安定版を探す範囲。`onDemand` が有効な場合はインストール時の取得範囲にも適用 |
| `keepLatest` | 指定範囲で取得済みの版を、新しい順に何件残すか。既定値は3、最小値は1。`keepVersions` に該当する版は別枠 |
| `keepVersions` | 件数にかかわらず取得して残す版。個別のバージョンや範囲を配列で指定でき、既定値は `[]` |
| `onDemand` | インストール時にも GitHub から取得する場合は `true`。既定値は `false` |
| `revalidateIntervalMinutes` | 保存済みのバージョンを GitHub で再確認する間隔。0〜5 分の整数で、既定値は 5。0 なら要求のたびに確認 |
| `offlineGraceHours` | 最後に GitHub で確認できた時点からオフラインで使える時間。0〜72 時間の整数で、既定値は 72。0 ならオフラインでは配信しない |

たとえば、初回起動の時点で 1.4.0、1.4.1、1.4.2 が公開済みなら、1.x から取得するのは 1.4.2 だけです。後日 1.4.3 が公開されると、次の起動で取得します。起動時に特定の旧版も取得するには、その版を `keepVersions` に追加してください。

npm の `latest` は、手動で登録した版や `keepVersions` の対象も含め、配信できる安定版のうち最も新しいものを指します。利用側でも 1.x に限定するには、`npm install @company/tool@1.x` と指定してください。

配布元では、リリースのタグを `v1.4.2` または `1.4.2` の形式で付けます。Miopa は下書きとプレリリースを除き、GitHub が示す SHA-256 とアーカイブ内のパッケージ名・バージョンを照合します。非公開リポジトリを使う場合は、起動前にアクセスを設定してください。[非公開リポジトリへのアクセスを設定する](#非公開リポジトリへのアクセスを設定する)

ローカルの設定でそのスコープをレジストリに割り当て、共有ポリシーで配布元を固定していない場合は、`packageSources` に `"@company/tool": "local"` を追加してください。この個別指定がなければ、Miopa は起動時に配布元の競合を報告します。

ローカルのパッケージだけを既定の `enforce` モードで配信するには、`miopa.allowlist.json` に `{"packages": {}}` を記述し、`miopa start` を実行します。利用側の `.npmrc` に `registry=http://127.0.0.1:4873/` を設定すると、`npm install @company/tool` で取得できます。`miopa doctor @company/tool` では配布元を確認できます。

Miopa は初回起動からその名前の配布元をローカルに固定します。更新に失敗すると警告を出し、ほかのパッケージの同期を続けます。既定の設定で手元にないバージョンを要求すると、Miopa は npm レジストリに問い合わせずにエラーを返します。

Miopa はアーカイブをプロジェクトの外にあるユーザー別のキャッシュに保存します。保存先を変えるには環境変数 `MIOPA_RELEASE_CACHE_DIR` に絶対パスを指定してください。設定ファイルの場所、パッケージ名、リポジトリ、ファイル名パターンが変わると、Miopa は別のキャッシュを使います。更新に成功すると、Miopa は保持条件から外れたアーカイブを整理します。整理後も元の SHA-256 を残し、同じバージョンの差し替えを検出します。[配信停止とキャッシュの削除](#配信停止とキャッシュの削除)は保持条件に優先します。

### インストール時に必要なバージョンを自動で取得する

起動後に公開されたバージョンやキャッシュにない旧版も使うには、パッケージごとに `onDemand` を `true` にします。起動時の取得条件は変わりません。次の例では、ある依存先が `@framework/core` の 1.x を、別の依存先が 2.x を必要とする場合に、両方をインストールできます。

```json
{
  "packageSources": { "@company/*": "local", "@framework/*": "local" },
  "githubReleases": {
    "@framework/core": {
      "repository": "company/framework-core",
      "assetPattern": "core-*.tgz",
      "versionRange": "1.x || 2.x",
      "keepLatest": 3,
      "onDemand": true
    }
  }
}
```

ほかの社内パッケージも名前ごとに `githubReleases` に設定するか、`miopa import` で登録してください。この例のように `packageSources` で両スコープに `local` を指定すると、Miopa は未登録の社内パッケージ名も公開 npm に問い合わせません。

利用側の `.npmrc` で `registry` に Miopa を指定したら、いつもどおり `npm install` や `npm ci`、`pnpm install --frozen-lockfile` を実行します。同期コマンドは不要です。

- **バージョンの選択**　npm や pnpm が一覧を要求すると、Miopa は `versionRange` または `keepVersions` に合う安定版を GitHub で調べます。手元にアーカイブがない場合は、リリースに添付されたメタデータを使います。npm や pnpm は一覧に含まれる依存情報を基にバージョンを選びます。pnpm はロックファイルを固定した場合にも一覧を要求することがあります。
- **ロックファイルからの取得**　新しい配信 URL にはバージョンと SHA-512 が入ります。`npm ci` がその URL を直接要求すると、Miopa は指定されたバージョンだけを取得します。`/@framework/core/-/core-1.6.0.tgz` など npm 標準形式のパスでも、要求が Miopa に届けば取得できます。`/-/miopa-local/` の後にハッシュ値だけを含む URL では、複数の候補を照合する場合があります。別の配布元を直接指す URL が残っていないか、`miopa doctor --project ./app --server-dir ./gate` で確認してください。Miopa はロックファイルを書き換えません。
- **保存と再取得**　`keepLatest` は保存するアーカイブの件数を制限します。Miopa は保存対象から外れたバージョンを一覧に載せる前に、GitHub にファイルがあり、サイズと SHA-256 が以前と一致することを確認します。オフラインで必要な旧バージョンは `keepVersions` に指定し、事前に取得してください。取得や検証に失敗しても npm レジストリには問い合わせません。

### リリースにメタデータを添付する

すでに `onDemand` を有効にしている場合、Miopa は設定を変更しなくても添付されたメタデータを使います。

配布者は依存情報とハッシュ値を含む JSON ファイルをアーカイブごとに添付できます。たとえば、手元にない旧バージョンが2件あり、両方にメタデータが付いていれば、一覧の作成に必要な添付ファイルは2件の JSON だけです。Miopa は npm が選んだバージョンの `.tgz` を後から取得します。

**新しく配布する場合**は、`npm pack` で作ったアーカイブの名前を決めてから、JSON ファイルを生成します。共有ポリシーを使う場合は、GitHub にアップロードする前に配布物を検証できます。

この例では `@framework/core@1.6.0` のアーカイブを `dist/core-1.6.0.tgz` として保存します。次の共有ポリシーを `miopa.policy.json` に記載してください。保持件数を指定する `keepLatest` は端末側の設定にだけ含めます。アップロードする前に GitHub でリリースの下書きを作成し、タグに `v1.6.0` を指定してください。

```json
{
  "schemaVersion": 1,
  "revision": 1,
  "githubReleases": {
    "@framework/core": {
      "repository": "company/framework-core",
      "assetPattern": "core-*.tgz",
      "versionRange": "1.x"
    }
  }
}
```

```bash
miopa generate-metadata dist/core-1.6.0.tgz || exit 1
miopa release verify ./dist --tag v1.6.0 --repository company/framework-core --policy-file ./miopa.policy.json --json || exit 1
# 検証が成功したら、下書きのリリースに両方のファイルを添付します。
gh release upload v1.6.0 dist/core-1.6.0.tgz dist/core-1.6.0.tgz.metadata.json --repo company/framework-core
```

`release verify` は既定で手元のファイルだけを読み、安定版のタグ（`v1.6.0` または `1.6.0`）、パッケージ名、バージョン範囲、ファイル名、ハッシュ値を検査します。依存関係を含む `package.json` の全項目も添付用の JSON と照合します。どちらのファイルにも UTF-8 を使い、同じオブジェクト内でキーが重複しないようにしてください。

フォルダーを指定すると、Miopa は直下のファイルを一つのリリースとして扱います。指定したリポジトリとタグで配布するすべてのパッケージについて、アーカイブと対応する JSON を用意してください。ファイル名のパターンに複数のアーカイブが一致する場合や、片方のファイルしかない場合は検証に失敗します。一組だけ調べるにはフォルダーの代わりに `.tgz` を指定します。

CI では配布先の誤りを検出できるように `--repository` を指定してください。省略すると Miopa が配布設定からリポジトリを判定します。終了コードは成功時に `0`、配布物に不備があれば `1`、引数やポリシー、入力先に誤りがあれば `2` です。`--json` を指定すると、ファイルごとの結果を `packages`、入力エラーを `error` で確認できます。GitHub の権限やアップロードの成否は別途確認してください。

#### 公開前に社内の依存パッケージを確認する

```sh
miopa release verify ./dist --tag v1.6.0 --repository company/framework-core --policy-file ./miopa.policy.json --check-dependencies --json
```

手元の配布物が検証に通ると、Miopa は社内パッケージの依存先をたどります。例えば、公開予定の `ui` が `core` に依存し、配布中の `core` が必要とする `common` が未配布なら、次のように表示します。

```text
FAIL dependencies @team/ui@3.0.0 -> @team/core@2.1.0 -> @team/common@^1
  GITHUB_RELEASE_MISSING  No matching published release.
  - Check the published stable release and tag with the owner or select an available approved version.
```

`--check-dependencies` または `--projects` を使う際は、信頼できる共有ポリシーを指定し、対象の GitHub リポジトリを読み取れるようにしてください。一つのリポジトリの同じタグで複数のパッケージを配布する場合は、すべての配布物をそろえてフォルダーを指定します。同時に公開する依存先でも、Miopa は公開済みのタグと照合します。例えば、`1.6.0` と `v1.6.0` が両方あると、どちらから取得するか決められません。

Miopa が問い合わせるのは、依存先やロックファイルで指定したバージョンの確認に必要なリポジトリだけです。配布先の一覧に公開予定と同じタグがあれば、公開済みのアーカイブとメタデータについて、ファイル名、サイズ、SHA-256 を手元のファイルと照合します。違いがあれば `RELEASE_TAG_CONFLICT` を返し、シミュレーションの結果は表示しません。内容を変更する場合は、新しいバージョンで公開してください。手元の検証だけで済む場合や配布先に問い合わせない場合は、タグの競合を検出できません。

- Miopa は共有ポリシーで配布元を指定した `dependencies`、`optionalDependencies`、`peerDependencies` を調べます。npm の別名は参照先を確認します。`peerDependenciesMeta` の `optional` には真偽値を指定してください。文字列の `"false"` は無効です。開発用の依存先や、配布元の指定がない名前は対象外です。ローカルや社内レジストリから取得する依存先は、別途確認してください。
- 新しい端末で取得できる安定版のうち、要求範囲に合う版をすべて調べます。同時に公開する依存先には検証済みの配布物を使い、公開済みの依存先には GitHub Releases の `.tgz.metadata.json` を使います。メタデータのサイズと SHA-256 を GitHub の記録と照合し、パッケージ名、バージョン、アーカイブの情報を確かめます。アーカイブがあっても、メタデータがなければ `REVIEW`、内容に不備があれば `FAIL` です。
- 候補によって取得できるかどうかが変わる場合は、確認が必要です。実際に使う版は npm や pnpm が決めます。同じ経路で同じ名前とバージョンが再び現れたら、Miopa は `cycle` を表示し、その経路の検査を終えます。ほかの経路の検査は続けます。

JSON の `dependencies` では、`dependencyPath` が公開予定のパッケージから各依存先までの経路を示します。経路の各要素でパッケージ名（`name`）と、特定できたバージョン（`version`）を確認できます。依存先には依存の種類（`kind`）と、その段階で任意かどうか（`optional`）も表示します。要求範囲（`range`）と別名（`alias`）は該当する場合に表示します。問題がある場合は、経路の末端から理由コード（`reasonCode`）と対応案（`suggestions`）を確認してください。

必須の依存先に `FAIL` または `REVIEW` がある場合の終了コードは `1` です。任意の依存先を経由した問題は警告（`WARN`）とし、警告だけなら `0` を返します。認証や通信の問題で検証できない場合や、検査の上限を超えた場合は `2` を優先します。上限は依存経路の深さが64段階、依存先の判定が1万件、GitHub から取得するメタデータが合計 32 MiB です。

#### 新版の公開で既存のプロジェクトが影響を受けるか調べる

```sh
miopa release verify ./dist --tag v1.6.0 --repository company/framework-core --policy-file ./miopa.policy.json --projects ./miopa.projects.json --json
```

`release impact` と同じ[プロジェクトの一覧](#複数のプロジェクトへの影響をまとめて調べる)を用意してください。npm や pnpm のロックファイルのパスは一覧ファイルがあるフォルダーからの相対パスです。`--check-dependencies` と併用できます。

例えば、あるプロジェクトが `@framework/core@1.5.0` を使い、Miopa が起動時にだけ `1.x` の最新版を取り込むとします。`1.6.0` を公開すると、GitHub に `1.5.0` が残っていても、新しい端末では取得できなくなります。判定は `LOST`、理由は `GITHUB_NOT_SELECTED` です。

旧版も初回起動時に取得するには、`keepVersions` に `1.5.0` を加えます。許可範囲内のバージョンを要求時に取得したい場合は、`onDemand` を有効にする方法もあります。`keepLatest` を増やすだけでは初回起動時の取得対象は増えません。

比較対象は、今回配布するパッケージのうち、ロックファイルでレジストリ経由の取得を指定したバージョンです。Miopa は、現在のリリース一覧と公開予定のタグを加えた一覧を比較します。どちらも同じポリシーを使い、GitHub の配布物キャッシュが空の状態を想定します。

JSON の `projects[].packages` には、固定したバージョン、公開前の判定（`before.status`）、公開後の判定（`after.status`）、変化（`change`）を表示します。問題がある場合は `before` と `after` のそれぞれで、理由と対応案を確認してください。例えば、公開前から旧版のアーカイブがなく、公開後に起動時の取得対象からも外れる場合、`keepVersions` に旧版を加えるだけでは取得できません。

| 変化 | 意味 |
| --- | --- |
| `LOST` | 公開後に取得できなくなります。影響を受けるプロジェクトの数を `summary.affected` に表示し、終了コード `1` を返します。 |
| `GAINED` / `UNCHANGED` | 新たに取得できるようになるか、引き続き取得できます。 |
| `EXISTING` | 公開前から取得できません。この結果だけなら検査は成功します。 |
| `UNKNOWN` | GitHub で取得の可否を確認できません。ロックファイルを読めない場合も、そのプロジェクトをエラーとして残りの検査を続けます。終了コードは `2` を優先します。 |

`AVAILABLE` は、配布設定と添付ファイルの一覧から取得できると判定したことを示します。手元の配布候補については、ロックファイルにあるハッシュ値のうち、Miopa が対応する最も強い方式で照合します。GitHub の SHA-256 が手元のアーカイブと一致する場合は、公開前の判定にも同じ照合結果を使います。ほかの公開済みアーカイブで照合できるのは SHA-256 だけです。各端末の取得経路やインストールの成否は別途確認してください。どちらのオプションでも、Miopa は npm に問い合わせず、依存先のアーカイブもダウンロードしません。パッケージのスクリプトは実行せず、プロジェクト、ポリシー、Miopa のキャッシュも変更しません。公開後に実際のアーカイブを検証するには、利用するプロジェクトで `miopa check --fresh-github --verify-archives` を実行します。

#### 配布済みのリリースにメタデータを追加する

元の `.tgz` をそのリリースからダウンロードし、`miopa generate-metadata` で JSON ファイルを生成します。リリースには JSON ファイルだけを追加してください。

ファイル名は `.tgz` を含む元の名前に `.metadata.json` を付けたものです。同名のファイルがすでにあり、内容が異なる場合、Miopa は上書きせずに処理を中止します。JSON ファイルの上限は 1 MiB です。アーカイブ内の `package.json` の内容と、アーカイブのファイル名、サイズ、SHA-256、SHA-512 が入るので、配布前に内容を確認してください。

### 配布状況を確認してメタデータを再取得する

`onDemand: true` の場合、Miopa は次の手順でメタデータを取得します。通常のインストールでは更新コマンドは不要です。

- **起動時**　Miopa は従来どおり、指定範囲の最新安定版と `keepVersions` に合うすべての安定版のアーカイブを確保します。
- **一覧の取得時**　Miopa は未取得の JSON ファイルと、変更や破損があったものだけを取得します。JSON ファイルがないバージョンでは、初回に `.tgz` を調べます。Miopa はどちらの方法で得たメタデータも保存し、再起動後や保持件数に応じてアーカイブを整理した後に再利用します。
- **配信時**　Miopa は要求されたアーカイブの SHA-512 と `package.json` の内容をメタデータと照合します。一致しない場合は配信せず、再起動後も同じ組み合わせを候補から外します。JSON ファイル自体の検証に失敗した場合も、そのバージョンの `.tgz` を代わりに取得することはありません。

npm や pnpm はアーカイブを取得する前に JSON ファイルの依存情報を使います。信頼できる配布者のリポジトリを指定してください。

配布状況をすぐに確認するには、Miopa の起動時と同じ作業フォルダー、設定、キャッシュ、GitHub の認証情報を使います。1行目は `githubReleases` に指定した全パッケージを、2行目は指定したパッケージだけを確認します。どちらか一方を実行してください。

```bash
miopa refresh
miopa refresh @framework/core --config ./miopa.config.json
```

`miopa refresh` はサーバーの起動中も停止中も実行できます。`onDemand: true` の場合は対象範囲の JSON ファイルをすべて取得し直します。JSON ファイルがない場合は保存済みのアーカイブを調べ、手元になければダウンロードします。`onDemand: false` の場合は保存済みのバージョンの配布状況だけを確認します。新しいパッケージやメタデータのファイルは取得しません。

更新に失敗した場合、Miopa は次の条件で削除するものを除いて以前のメタデータを残し、ほかのパッケージの処理を続けます。1件でも失敗すると、コマンドはエラーを返します。

### 配信停止とキャッシュの削除

Miopa は起動時に GitHub で配布状況を確認し、起動後も定期的に確認を続けます。これは `onDemand: false` の場合も同じです。確認間隔が過ぎていれば、バージョン一覧やアーカイブを返す前にも確認します。ロックファイルにある URL への `GET` や `HEAD` も対象です。

- リリースや `.tgz` がなくなると、Miopa はそのバージョンを一覧から外し、本体の配信を止めます。非公開リポジトリでは、権限不足でも GitHub が `404` を返すことがあります。そこで Miopa は同じ認証情報でリリース一覧を読み取れるか確認します。
- GitHub がリポジトリへのアクセスを拒否した場合、Miopa は現在の設定で使うキャッシュから、そのリポジトリに属する全バージョンの本体とメタデータを削除します。新しいリリースの取得時に `404` が返るなどしてアクセス権を再確認できない場合は、そのリポジトリから取得したすべてのパッケージの配信を止めます。再起動しても、アクセス権を確認できるまで配信を再開しません。
- 通信障害や GitHub のサーバー障害、API の利用制限が原因で確認できない場合は、猶予期間内に限り検証済みのアーカイブを配信できます。Miopa はバージョンごとに、最後に GitHub で配布を確認できた時刻から猶予期間を数えます。再起動や設定変更、キャッシュの利用では期限が延びません。

GitHub が API の利用を制限すると、起動中の Miopa は同じ認証情報での新たな API 呼び出しを一時停止します。匿名での呼び出しも同様です。待ち時間は `Retry-After` に従います。指定がなく、残りの呼び出し回数が 0 なら `X-RateLimit-Reset` が示す時刻まで待ちます。待ち時間が分からない場合は初回に 1 分待ち、制限が続けば最大 1 時間まで待ち時間を倍にします。この間もオフラインで使える期限は変わりません。

リリースや `.tgz` の削除、アーカイブの SHA-256 の変更、猶予期間の満了を確認すると、Miopa は対象の本体とメタデータをキャッシュから削除します。`keepVersions` に指定したバージョンも対象です。同じバージョンを再取得するときは元の SHA-256 と照合し、異なるファイルを拒否します。

`offlineGraceHours` を `0` にすると、通信障害などで再確認できなかった時点で Miopa が対象のキャッシュを削除します。0.2.0 から更新する場合は、最初にオンラインで Miopa を起動してください。以前のキャッシュには確認日時がないため、そのままではオフラインで使えません。

Miopa は配布を確認できたバージョンごとに、GitHub のトークンから計算したハッシュ値をローカルのデータベースに保存します。トークン自体は保存しません。認証情報を変更したら、オンラインで Miopa を起動してください。新しい認証情報で配布を確認できたバージョンは、再びオフラインで使えます。

削除の対象は Miopa が管理する GitHub Releases のキャッシュです。`import` で登録したファイル、`--local-dir` のファイル、`node_modules` にインストール済みのパッケージ、npm や pnpm のキャッシュは残ります。Miopa の停止中に GitHub 側で削除した場合は、次の確認時に反映します。アクセス権が戻ったら、Miopa を再起動するか、`onDemand: true` で必要なバージョンを再度要求してください。

### 非公開リポジトリへのアクセスを設定する

Miopa を起動する端末で、起動時と同じ OS ユーザーとして設定します。以下の `company/tool` は、設定ファイルの `repository` に指定した配布元に置き換えてください。公開リポジトリは匿名でも取得できます。

**GitHub CLI を使う場合**は、CLI をインストールし、リポジトリを読める GitHub アカウントでログインします。すでにログインしている場合は2行目から実行してください。最後のコマンドでリリースのタグを表示できれば、そのリポジトリを読み取れています。[GitHub CLI のインストール](https://cli.github.com/)・[ログインの手順](https://cli.github.com/manual/gh_auth_login)

```sh
gh auth login --hostname github.com --web
gh auth status --hostname github.com --active
gh api --hostname github.com repos/company/tool/releases --jq '.[].tag_name'
```

**トークンを使う場合**は、GitHub の **Settings → Developer settings → Personal access tokens → Fine-grained tokens** からトークンを作成します。**Resource owner** で配布元リポジトリの所有者を選び、**Only select repositories** で対象リポジトリを指定してください。リポジトリの権限は **Contents** を **Read-only** にします。組織の承認が必要な場合は、承認後に使えます。[トークンの作成手順](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens#creating-a-fine-grained-personal-access-token)・[リリース添付ファイルに必要な権限](https://docs.github.com/en/rest/releases/assets#get-a-release-asset)

Miopa を起動するシェルで、次のどちらかを実行します。入力したトークンは画面に表示されず、そのシェルの環境変数 `GH_TOKEN` に入ります。最後のコマンドが `200` を返せば、リリース一覧を読み取れています。無人で起動する場合は、起動環境のシークレット管理機能から同じ環境変数を渡してください。

PowerShell を使う場合

```powershell
$env:GH_TOKEN = [Net.NetworkCredential]::new('', (Read-Host 'GitHub token' -AsSecureString)).Password
$headers = @{ Authorization = "Bearer $env:GH_TOKEN" }
(Invoke-WebRequest -UseBasicParsing -Headers $headers -Uri 'https://api.github.com/repos/company/tool/releases?per_page=1').StatusCode
```

Bash を使う場合

```bash
read -rsp 'GitHub token: ' GH_TOKEN
printf '\n'
export GH_TOKEN
printf 'Authorization: Bearer %s\n' "$GH_TOKEN" |
  curl --header @- --silent --show-error --fail --output /dev/null --write-out '%{http_code}\n' \
    'https://api.github.com/repos/company/tool/releases?per_page=1'
```

確認後、同じ環境で `miopa start` を実行します。Miopa は `GH_TOKEN`、`GITHUB_TOKEN`、github.com 用の GitHub CLI ログインの順に、最初に見つかった認証情報を使います。期限切れの環境変数が残っている場合は、その値を更新するか、変数を解除してから再起動してください。トークンは起動環境だけで管理し、設定ファイルや利用側の `.npmrc` には記入しません。

`401` が返ったらトークンの有効性を確認します。`403` や `404` の場合は、リポジトリ名、アカウントとトークンの権限、組織の承認状況を確認してください。Miopa と同じ認証情報で配布元をまとめて確認するには、`miopa doctor --check-github` を実行します。[GitHub REST API のエラーの確認方法](https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api)

## ローカルパッケージと公開パッケージを一緒に配信する

配信するパッケージのディレクトリで `npm pack` を実行し、作成した `.tgz` をサーバーの `./vendor/npm` に置きます。Miopa はどのモードでも、フォルダーから読み取ったパッケージ名をローカルに予約します。ほかの名前のパッケージを上流レジストリから取得する場合は、次の表から目的に合う起動コマンドを選んでください。

次の表は `security` と `sharedPolicy` を設定していない場合の動作です。設定した条件はどのモードでも有効です。

| 上流レジストリの扱い | サーバーで実行するコマンド |
| --- | --- |
| 許可リストにあるバージョンを配信する | `miopa start --local-dir ./vendor/npm --mode enforce` |
| すべてのバージョンを配信し、監査ログを出力する。上流に検証値があれば照合する | `miopa start --local-dir ./vendor/npm --mode record` |
| すべてのバージョンを配信し、監査ログと上流の整合性検証を省く | `miopa start --local-dir ./vendor/npm --mode through` |

`enforce` で `is-number@7.0.0` のみを上流から取得できるようにするには、サーバー側の `miopa.allowlist.json` に次のように記述します。他のパッケージが必要とする依存先も、上流から取得するものは許可リストに加えてください。`enforce` でローカルだけを配信する構成なら、`{"packages": {}}` を許可リストとして使えます。

```json
{ "packages": { "is-number": { "manual": [{ "kind": "pin", "value": "7.0.0" }], "generated": [] } } }
```

例えば、配信するフォルダーに `@team/sample@1.0.0` のアーカイブがあれば、利用者は次のようにインストールできます。サーバーの起動にもインストールにもロックファイルは不要です。

```sh
npm install @team/sample@1.0.0 --registry http://127.0.0.1:4873/
npm install @team/sample --registry http://127.0.0.1:4873/
```

- **名前とバージョン**　Miopa は起動時にサブフォルダーも検索し、各アーカイブの `package/package.json` を読みます。例えば `v1.0.1+build.2` は `1.0.1` として取得できます。`-rc.1` などのプレリリース識別子は残ります。
- **予約する名前**　Miopa は起動時にサブフォルダーも含めて `.tgz` を検索し、各アーカイブの `package/package.json` から名前を読み取ります。JSON が UTF-8 として読めない場合や、同じオブジェクト内に重複するキーがある場合は起動しません。
- **0.8.0 からの変更点**　Miopa はフォルダー内のパッケージと同じ名前をレジストリに問い合わせません。例えば、手元に `@team/sample@1.0.0` しかない場合、許可リストで `99.0.0` を許可していても、公開 npm からは取得できません。`latest` は配信できる最新の安定版を指します。すべてがプレリリースなら、その中の最新版を指します。
- **配布元が競合する場合**　同じ名前にレジストリを割り当てると、Miopa は起動しません。スコープの設定から除外する場合は、共有ポリシーで許される範囲で `packageSources` に個別名を指定し、値を `local` にします。同名のローカル版と公開版を併用していた場合は、配布元を一つに決め、`miopa doctor` でロックファイルの取得先を確認してください。
- **アーカイブを更新する場合**　ファイルを追加、変更、削除した後は Miopa を再起動してください。同じ名前とバージョンで内容の異なるアーカイブがあると、サーバーは起動できません。配信時には全モードでアーカイブの SHA-512 を起動時の値と照合します。

配置先は `--local-dir` のほか、環境変数 `MIOPA_LOCAL_DIR` や設定ファイルの `localDir` でも指定できます。相対パスはサーバーを起動したディレクトリが基準です。

起動に成功すると、Miopa は設定ファイルのパスごとに名前の予約を端末に保存します。アーカイブを削除したり、フォルダーの指定を外したりしても予約は解除されません。ポートが使用中で再起動できなかった場合も、それまでの予約は残ります。

予約を解除するには対象のアーカイブをすべて取り除き、端末の設定で `unreserve` に名前を指定してから再起動してください。履歴のない端末や CI でも名前を保護するには、共有ポリシーに `local` を指定してください。

## 社内パッケージの配布元を固定する

利用者はプロジェクトの `.npmrc` に Miopa の URL を指定します。次の例は、npm と Miopa を同じマシンで動かす場合の設定です。クライアントに別のレジストリを指すスコープ設定があれば削除します。

```ini
registry=http://127.0.0.1:4873/
```

管理者は、サーバーの `miopa.config.json` にパッケージごとの配布元を記述します。次の例の社内 URL は、自社のパッケージを保管するレジストリに置き換えてください。社内レジストリ自体も、見つからない名前を公開レジストリに問い合わせない構成にします。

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

この例では、個別名の指定がスコープ全体の指定に優先します。

| 取得するパッケージ | Miopa が参照する配布元 |
| --- | --- |
| `@company/offline-tool` | `./vendor/npm` のアーカイブのみ |
| その他の `@company` パッケージと `legacy-widget` | 指定した社内レジストリのみ |
| 上記以外 | 予約済みの名前はローカルで配信し、残りはサーバー側のスコープ設定か既定のレジストリを使う |

管理者は `./vendor/npm` を作成し、`miopa start --config ./miopa.config.json` で起動します。明示した設定ファイルが見つからない場合、起動は失敗します。利用者は通常どおり `npm install` や `pnpm install` を実行できます。

Miopa は依存先のパッケージにも同じ規則を適用します。どのモードでも、指定先に必要なバージョンがない場合や接続に失敗した場合に、別のレジストリを探すことはありません。`enforce` で社内レジストリを利用する場合は、取得したいバージョンを許可リストに登録してください。

認証情報はサーバーの `.npmrc` に設定します。登録したレジストリからアーカイブを取得するときは、リダイレクト先を含めて、指定したオリジンとパスの配下だけに接続します。別のホストにアーカイブを置くレジストリは、この指定では利用できません。

配布元を登録すると、Miopa は登録名についてメタデータとアーカイブの取得を受け付けます。`npm audit` や `npm search` は、社内名が外部に送られるのを防ぐために遮断します。この構成では Miopa 経由で脆弱性レポートを取得できません。既存のプロジェクトに導入する際は、ロックファイルの `resolved` や依存関係に記述した URL が Miopa を経由するかも確認してください。

## インストール前に取得先を確認する

利用側のプロジェクトで `miopa doctor` を実行します。パッケージ名を指定すると、npm または pnpm が接続するレジストリと、リクエストを受けた Miopa が選ぶ配布元を確認できます。

```sh
miopa doctor
miopa doctor @company/offline-tool
miopa doctor @company/tool --project ./app --server-dir ./gate
```

npm workspaces を使う場合は、`workspaces` を宣言したルートの `package.json` と同じ場所に `.npmrc` を置きます。参加パッケージのディレクトリで通常の `npm install` を実行しても、npm が読むのはルートの `.npmrc` です。参加パッケージ直下の `.npmrc` は無視されます。

ルートに `registry` を書くと、ユーザー設定の既定レジストリを上書きできます。ただし、ユーザー設定に `@company:registry` があると、npm は `@company` の取得先にその値を使います。このスコープも Miopa を経由させるには、ルートの `.npmrc` に `@company:registry=http://127.0.0.1:4873/` を追加するか、ユーザー設定から該当の行を削除してください。[npm の設定ファイル](https://docs.npmjs.com/cli/v11/configuring-npm/npmrc/#per-project-config-file)

利用側のディレクトリは `--project`、Miopa の起動ディレクトリは `--server-dir` で指定します。`--server-dir` を省略したときの基準は、`--config` で指定したファイルのあるディレクトリです。設定ファイルも省略した場合は、利用側のワークスペースのルートを使います。クライアントから見た Miopa の URL が設定上の待受アドレスと異なる場合は `--gate-url` を指定してください。

`--manager npm` または `--manager pnpm` を付けると、診断に使うクライアントを選べます。`npm install --registry URL` の取得先を確認するときは、`doctor` にも同じ `--registry URL` を渡してください。

`BYPASS` は Miopa を経由しない取得先、`REVIEW` は利用者の確認が必要な項目、`LOCAL` はワークスペース内やファイルシステム上の依存先を示します。終了コードは、指摘がなければ `0`、`BYPASS` または `REVIEW` があれば `1`、設定の読み込みなどに失敗すれば `2` です。診断はレジストリに接続しません。必要なバージョンを取得できるかは、実際にインストールして確認してください。

スコープ名に大文字が含まれる場合、`doctor` は利用側のレジストリを元の表記で調べ、Miopa の配布元を小文字の名前で照合します。

`doctor` は別名の参照先と、ルートの `overrides` による依存先の差し替えも調べます。たとえば、ローカル専用として登録した名前が、別名指定で公開パッケージを指す場合は `REVIEW` と表示します。特定の親パッケージやバージョンに限って外部から取得する指定も確認の対象です。pnpm ではカタログ、名前付きレジストリ、`packageExtensions`、参加パッケージごとのロックファイルも読みます。配布元を変更したあとに `REVIEW` が出たら、ロックファイルのアーカイブ URL が以前の配布元を指していないか確認してください。

インストールスクリプトや pnpm のフックが実行時に行う通信、クライアントのキャッシュ、上流レジストリの転送先は診断の対象外です。リバースプロキシで URL の先頭に `/npm/` などを付ける場合は、クライアントが応答中のアーカイブ URL から取得できることも確認してください。

### 新しい端末で GitHub への接続を確認する

```sh
miopa doctor --check-github
miopa doctor @team/widget --server-dir ../gate --check-github
```

通常の `doctor` は手元の設定で取得先を調べます。`--check-github` を付けると、Miopa は認証情報の取得元を表示し、GitHub から共有ポリシーと配布状況を読み取ります。トークンの値は表示しません。初回の同期前でも、ロックファイルがなくても実行できます。`enforce` モードでは端末の許可リストを用意してください。

パッケージ名を指定すると、その名前と別名の参照先に絞って配布状況を調べます。通常は指定範囲内の最新安定版と `keepVersions` に該当するバージョンが対象です。`onDemand` が有効な場合は取得対象の全バージョンを調べます。Miopa は添付ファイルの一覧でファイル名、サイズ、SHA-256 の記載を確認します。アーカイブやメタデータのファイルはダウンロードせず、キャッシュも更新しません。

対象のファイルがない場合やアクセスを拒否された場合は `FAIL` と表示し、終了コード `1` を返します。非公開リポジトリでは権限が足りない場合にも `404` が返ることがあるため、リポジトリ名と読み取り権限の両方を確認してください。通信障害や設定の不備で診断を完了できない場合は、ほかの指摘があっても終了コード `2` を返します。

## インストール前にロックファイルを検査する

`npm ci` や `pnpm install --frozen-lockfile` の前に、利用側のプロジェクトで `miopa check` を実行します。Miopa はインストール済みのクライアントの設定を読み、ロックファイルに記録されたパッケージのバージョンごとに取得先と配信条件を確認します。間接依存も対象です。サーバーを起動する必要はありません。

```sh
miopa check --server-dir ../gate
miopa check --lockfile ./pnpm-lock.yaml --server-dir ../gate --check-github --json
miopa check --offline --server-dir ../gate
miopa check --server-dir ../gate --verify-archives --json
```

`--project`、`--server-dir`、`--config`、`--manager`、`--gate-url`、`--registry` は `doctor` と同じように指定します。`--lockfile` を指定したときの `--project` の既定値は、そのファイルがあるディレクトリです。既定の `enforce` モードでは有効な許可リストが必要です。

- Miopa はレジストリからの取得に適用する配信条件を判定します。OSV の照合には手元のデータを使います。既定では、公開日時が必要な場合だけ公開 npm からメタデータを取得します。`--offline` を指定するとレジストリには接続しません。この場合、公開日時を確認する必要があると `ERROR` を返します。
- Miopa は手動で登録したアーカイブを手元で検証します。GitHub Releases の同じバージョンの記録とハッシュ値が異なれば `BLOCK` を返します。キャッシュから本体を削除した後も、記録が残っていれば照合の対象です。
- 通常、Miopa は GitHub に接続せずに GitHub Releases のキャッシュを検証します。オンラインでの確認が必要な場合は `--check-github` を付けて再実行してください。リリースと添付ファイルの一覧を確認します。`--offline` とは併用できません。キャッシュやオフラインで使える期限は更新しません。

通常の検査ではアーカイブをダウンロードせず、レジストリにそのバージョンがあるかどうかも確認しません。配布中のファイルを調べるには `--verify-archives` を指定します。

- Miopa は配信条件を満たすアーカイブを取得し、パッケージ名とバージョンを確認します。レジストリから取得する場合は `+cpu.1` などのビルド識別子も照合します。取得したファイルは、ロックファイルのハッシュ値、許可リストの固定値、配布元の検証値のうち、指定があるものすべてと照合します。ロックファイルと配布元の `integrity` がどちらもなく、固定値もない場合は取得を拒否します。リダイレクト先も含め、取得先は設定したレジストリと同じオリジンで、指定のパス配下に限ります。
- GitHub Releases のアーカイブはキャッシュにあっても再取得します。Miopa は GitHub が示すサイズと SHA-256 を検証し、添付のメタデータがあればアーカイブと照合します。

この検査ではダウンロードの通信量が増えます。Miopa はパッケージのインストールやスクリプトの実行、配布用キャッシュの更新、オフラインで使える期限の延長は行いません。`--offline` や `--policy-file` とは併用できません。検査に通ってもインストールが成功するとは限りません。

`--json` を付けると、パッケージごとの結果を `packages`、件数を `summary`、終了コードを `exitCode` に出力します。共有ポリシーを適用した場合は、そのポリシーの `revision` の値を `policyRevision` に出力します。

警告や問題がある場合は `reasonCode` が理由コード、`suggestions` が対応案の一覧です。CI で原因を判別するときは理由コードを使ってください。検査を開始できない場合も `error` と `exitCode` に加えて理由コードと対応案を確認できます。

| 終了コード | 判定結果 |
| --- | --- |
| 0 | `PASS`、`WARN`、`SKIP`（ワークスペースへのリンクや同梱の依存パッケージ）、`REMOTE`（GitHub の一覧にあるが手元で本体を未検証）だけの場合 |
| 1 | `BLOCK`（配信条件、取得先、整合性の問題）、`BYPASS`（Miopa を経由しない取得先や、接続先を特定できない pnpm の名前付きレジストリ）、`MISSING`（必要なアーカイブがない）のいずれかがある場合 |
| 2 | `ERROR`（判定不能）や入力の誤りがある場合。終了コード 1 より優先 |

npm の `replace-registry-host` に完全な URL を指定すると、npm のバージョンによって書き換えの動作が異なります。ロックファイルの取得先が同じホスト名で、パスが指定のパスと同じかその配下にあると、Miopa は `ERROR` を返します。お使いの npm に合わせて設定を確認してください。

### 新しい PC や CI で GitHub Releases から取得できるか調べる

```sh
miopa check --server-dir ../gate --fresh-github
miopa check --server-dir ../gate --fresh-github --verify-archives --json
```

`--fresh-github` を付けると、手元のキャッシュを削除せずに、現在の端末と GitHub Releases のアーカイブをまだ取得していない端末での判定を比較できます。名前の予約、アクセス権、配信条件、過去に記録したハッシュ値はどちらの判定にも使います。

Miopa が GitHub からリリースと添付ファイルの一覧を取得するので、`--check-github` の追加は不要です。`--offline` とは併用できません。

例えば、ロックファイルで指定した `@team/core@1.0.0` と取得範囲内の最新安定版 `1.1.0` が手元にあるとします。起動時だけ同期する設定では`keepLatest: 3` で`1.0.0` も保持できます。初回の起動時に取得するのは範囲内の最新安定版と `keepVersions` に該当するバージョンです。

| 現在の端末 | キャッシュが空の端末 | 確認すること |
| --- | --- | --- |
| `PASS` | `MISSING`（`GITHUB_NOT_SELECTED`） | 許可したバージョンを要求時に取得するには `onDemand: true` を検討してください。起動時に取得するには、配布を許可してよいか確認してから `keepVersions` に必要なバージョンを指定します。`keepLatest` を増やすだけでは取得できません。 |
| `PASS` | `REMOTE` | 取得対象のファイルが一覧にあります。本体を検証するには `--verify-archives` を追加してください。 |
| `MISSING` | `MISSING`（`GITHUB_ARCHIVE_MISSING`） | 添付ファイルの名前が `assetPattern` に一致するか、配布担当者に確認してください。 |
| `BLOCK` | `BLOCK`（`GITHUB_POLICY_BLOCK`） | ロックファイルのバージョンが `versionRange` または `keepVersions` の範囲に含まれるか確認してください。範囲外の場合、Miopa は GitHub に問い合わせずに配信を拒否します。 |

結果の JSON には `"freshGithub": true` が入ります。GitHub Releases のパッケージでは `currentStatus` が現在の端末、`status` がキャッシュが空の端末での判定です。集計と終了コードには `status` を使います。

起動時に複数のバージョンをまとめて取得する場合、Miopa は同時に必要なほかのバージョンについても添付ファイルの一覧を調べます。必要なファイルが一つでも欠けると、更新全体が失敗します。このとき、現在の端末では検証済みの旧版を使えても、キャッシュが空の端末では取得できないことがあります。

`--verify-archives` を付けても、本体を取得するのはロックファイルで指定したバージョンのうち配信条件を満たすものだけです。同時に取得する別のバージョンの本体に問題があると、実際の同期に失敗することがあります。

`--local-dir` や `miopa import` で登録したファイルは手元の端末で検査します。結果の `source` が `local` の場合は、新しい端末にもファイルを用意してください。Miopa は npm や pnpm のキャッシュを消去せず、設定やロックファイルも書き換えません。

### 複数のプロジェクトを一度に検査する

`policy diff` や `release impact` と同じ[プロジェクトの一覧](#複数のプロジェクトへの影響をまとめて調べる)を使えます。各プロジェクトと使用する npm や pnpm を手元に用意してください。Miopa は各プロジェクトでクライアントを実行して設定を読むため、信頼できる一覧とプロジェクトを使ってください。

```sh
miopa check --projects ./miopa.projects.json --server-dir ../gate --fresh-github --json
```

ロックファイルのパスは、一覧ファイルがあるディレクトリからの相対パスで指定してください。Miopa は各ロックファイルのあるディレクトリで npm や pnpm の設定を確認します。`--projects` は `--project`、`--lockfile`、`--manager` と併用できません。

既定ではプロジェクトごとに Miopa の設定を読みます。配布設定を共通にするには `--server-dir` を指定してください。Miopa はクライアントを実行する前にプロジェクトの一覧を確認します。`--gate-url` や `--registry` を指定した場合は、HTTP または HTTPS の URL かどうかも確認します。

Miopa は一覧の順に検査し、一部のプロジェクトで失敗しても残りの検査を続けます。全体の終了コードは各プロジェクトの終了コードのうち最大の値です。JSON の主な項目を次の表に示します。

| 項目 | 内容 |
| --- | --- |
| `projects` | 各プロジェクトの判定。終了コード `0` は `OK`、`1` は `FAIL`、`2` は `ERROR` |
| `summary` | プロジェクトの総数と判定ごとの件数 |
| `summary.packages` | 全プロジェクトのパッケージの判定件数。同じパッケージを複数のプロジェクトで使う場合はそれぞれを集計 |
| `issues` | パッケージ名、バージョン、配布元の種類、判定と原因が同じ警告や問題ごとに、該当するプロジェクトと対応案をまとめた一覧 |

ロックファイルの読み取りやクライアントの実行に失敗した場合は、各プロジェクトの `error` を確認してください。[主な理由コードと対応案（英語）](./POLICY.md#check-results)も参照してください。

### 共有ポリシーの変更を手元で試す

アプリケーションのディレクトリで、適用を検討しているファイルを `--policy-file` に指定します。相対パスの基準はコマンドを実行したディレクトリです。

```sh
miopa check --policy-file ../policies/miopa.policy.json --server-dir ../gate --json
```

Miopa は今回の検査に限り、手元に保存した共有ポリシーの代わりに指定ファイルを使います。端末の配布元や取得制限、手動登録したパッケージ、`enforce` モードの許可リストは引き続き適用します。共有先の設定や初回の同期は不要です。検査結果の JSON には `"simulation": true` と候補の `policyRevision` が入ります。稼働中のサーバーやキャッシュには反映しません。Git の基準版から `revision` を増やしたかどうかは `miopa policy diff` で確認してください。

検査中に候補の有効期限が切れると、Miopa は新たなパッケージの検査を開始しません。検査中のプロジェクトの途中結果を破棄し、そのプロジェクトと後続のプロジェクトに `POLICY_EXPIRED` を返します。検査が完了したプロジェクトの結果は残ります。

候補を指定すると、既定では公開 npm にも GitHub にも問い合わせません。公開日時が必要な場合は `ERROR` になります。予約履歴がない端末で社内パッケージの指定を省くと、公開 npm にその名前を送信する可能性があります。配布元を確認したうえで、公開日時を調べるには `--check-npm` を追加してください。GitHub Releases の一覧だけを調べるには `--check-github`、キャッシュが空の場合も調べるには `--fresh-github` を追加します。いずれも `--check-npm` と併用できます。オンラインでの検査に `--offline` は指定できません。

## Git のコミットと比較して依存関係の変更を調べる

`miopa diff` は作業ツリーをローカルの Git コミットと比較します。ステージしていない変更も対象です。比較元の既定値は `HEAD` です。たとえば CI の実行環境に `origin/main` があれば、`--base origin/main` で比較元に指定できます。Miopa は `git fetch`、チェックアウト、パッケージのインストールを行いません。

```sh
miopa diff
miopa diff --base origin/main --project ./app --server-dir ./gate --json
```

Miopa は既定でプロジェクト直下のロックファイルを一つ選び、同じディレクトリの `package.json` にある依存関係の宣言も比較します。npm と pnpm の両方があれば `--manager npm` または `--manager pnpm` を指定してください。npm では `npm-shrinkwrap.json` を `package-lock.json` より優先します。`--project` の既定値はコマンドを実行したディレクトリです。`--lockfile` でファイルを指定した場合は、その親ディレクトリが既定値になります。

比較できるのは同じ Git リポジトリ内の通常ファイルです。Miopa は既定でプロジェクト直下の設定ファイルと許可リストを使います。場所が違う場合は `--server-dir` や `--config` を指定してください。`.npmrc` と `pnpm-workspace.yaml` のレジストリ設定も比較します。環境変数、ホームディレクトリの設定、認証情報だけの変更は対象外です。

Miopa は間接依存や別名も含めて、追加を `ADDED`、変更を `UPDATED`、削除を `REMOVED` と表示します。同じ組み合わせのまま、二つのインストール先でバージョンが入れ替わった場合も変更の対象です。配布元の変更、同じバージョンの検証値の変更や削除、インストールスクリプトの追加を示す記録、取得制限の緩和などがあると `REVIEW` を表示します。ロックファイルの記録から依存先のスクリプトの内容までは分かりません。

`--json` を付けると、ロックファイルの差分を `changes`、依存関係の宣言の差分を `declarations`、確認が必要な項目を `reviews`（`code`、`subject`、`reason`）に出力します。集計は `summary`、終了コードは `exitCode` です。依存関係の指定値、URL、認証情報は出力しません。

通常の差分だけなら終了コードは `0`、`REVIEW` があれば `1`、比較できなければ `2` です。たとえば、比較元と作業ツリーのどちらにもロックファイルがない場合や、指定した設定ファイルがどちらにもない場合は `2` です。比較できない場合は JSON に `error` と `exitCode` を出力します。

## 上流レジストリと認証

配布元の指定がないパッケージについては、Miopa がサーバーの `.npmrc` を読んで上流を決めます。`registry=...` で既定の取得先を、`@scope:registry=...` でそのスコープの取得先を指定します。Miopa はサーバー側のスコープ名を小文字にそろえて照合します。Miopa は接続先のレジストリに合う認証情報を選びます。サーバーの `.npmrc` に `//npm.company.example/internal/:_authToken=${COMPANY_NPM_TOKEN}` と書くと、起動時に環境変数からトークンを読み込めます。必須の変数が未設定なら起動できません。

ホームやプロジェクトの `.npmrc` に Miopa 自身を指す設定があっても、Miopa はそこへリクエストを送り返しません。他に使える設定がなければ、既定の上流は `https://registry.npmjs.org/` です。CI などで既定の上流を固定するには `--upstream-registry <url>` または `MIOPA_UPSTREAM_REGISTRY` を指定します。スコープごとの指定は引き続き優先されます。

## 許可リスト

既定のファイル名は `miopa.allowlist.json` です。書式は[スキーマ](./miopa.allowlist.schema.json)と[設定例](./miopa.allowlist.example.json)で確認できます。npm パッケージからは `miopa/miopa.allowlist.schema.json` と `miopa/miopa.allowlist.example.json` を読み込めます。

`generate-allowlist` はパッケージごとに `generated` を作り、対象のバージョンを `pin` として書き込みます。ルールがない場合も `generated: []` は必要です。利用者が必要に応じて追加するルールは `manual` に記述します。

| ルール | 許可する範囲 |
| --- | --- |
| `pin` | 指定したバージョンと一致するもの。ハッシュ値も固定できる |
| `range` | `^1.8.0` など、npm のバージョン範囲に一致するもの |
| `pass` | 指定したパッケージのすべてのバージョン。固定したハッシュ値は有効 |

`--logs` と `--lockfile` の両方を指定すると、Miopa は両方の入力に含まれるバージョンをまとめ、重複を除いて `generated` を更新します。監査ログでは、上流からパッケージを取得した記録だけが対象です。ロックファイルは別に読み取るので、配布サーバー経由で取得したローカルパッケージも記載内容に応じて対象になります。`package.json` は入力に使えません。既存の `manual` と、Miopa が判定に使わない独自のプロパティは保持されます。設定ファイル、許可リスト、npm のロックファイルでは同じ JSON オブジェクト内でキーを重複させないでください。

### 特定のバージョンのハッシュ値を固定する

内容を確認したロックファイルから許可リストを作成します。例の `@types/node@24.12.2` はそのファイルにあるパッケージ名とバージョンに置き換えてください。Miopa を起動する前に、生成したハッシュ値を信頼できる配布元の値と照合してください。ハッシュ値の一致だけでは公開者の身元やパッケージの安全性は分かりません。

```sh
miopa generate-allowlist --lockfile ./package-lock.json --out ./miopa.allowlist.json
miopa explain @types/node@24.12.2
```

[設定例](./miopa.allowlist.example.json)では `@types/node` のハッシュ値を固定しています。`manual` と `generated` のどちらでも、`pin` に `integrity` を一つ指定できます。値は SRI（Subresource Integrity）形式です。ハッシュ方式の名前と、圧縮済みの `.tgz` から計算したハッシュ値の Base64 表現をハイフンでつなぎます。

レジストリから取得するパッケージについて、Miopa はロックファイルの検証値を SHA-512、SHA-384、SHA-256 の順に優先します。ログだけの場合や SHA-1 しかない場合に新たに固定できるのはバージョンだけです。再生成後も許可されるバージョンには既存のハッシュ値が残ります。同じパッケージの同じバージョンで検証値が競合する場合や、既存の固定値と異なる場合は生成を中止します。固定値を変更する前にアーカイブの内容を確認してください。

- `pass` や `range` で取得できるバージョンでも固定値は有効です。レジストリが同じ方式で異なるハッシュ値を示すと、Miopa はそのバージョンを一覧から除きます。アーカイブへの直接の `GET` と `HEAD` には HTTP `403` を返します。
- 一つでもハッシュ値を固定すると、Miopa はそのパッケージの全バージョンに `/@team/widget/-/widget-1.0.0.tgz` のようなバージョン入りの配信パスを使います。`packageSources` で指定したレジストリには引き続き `/-/miopa-registry/` を使います。古いロックファイルに `/@team/widget/-/latest.tgz` のようなパスが残っている場合は、Miopa を経由してロックファイルを更新し、差分を確認してください。
- `HEAD` で確認するのはメタデータだけです。`GET` では配信前にアーカイブ全体を固定値と照合します。上流の `dist.integrity` があれば、その値とも照合します。どちらかと一致しなければ HTTP `502` を返します。
- `miopa explain` で固定値を確認できます。`miopa check` はロックファイルの値が固定値と異なると `BLOCK`、同じ方式の値がないと `WARN` を返します。`--verify-archives` を付けると、Miopa は取得したファイルを固定値と直接照合できます。`miopa diff` は固定値の変更や、取得を許可したまま固定値だけを削除した場合に確認を促します。

固定値は Miopa を経由してレジストリから取得するときに適用します。ローカルのアーカイブと GitHub Releases にはそれぞれの検証手順があります。Miopa を経由しない取得やクライアントのキャッシュの再利用は対象外です。

## GitHub で取得ルールを共有する

開発者の PC と CI に同じルールを適用するには、信頼できる GitHub リポジトリに共有ポリシーを置きます。次の例では `company/npm-policy` の既定のブランチに `miopa.policy.json` を保存します。

```json
{
  "schemaVersion": 1,
  "revision": 1,
  "packageSources": { "@company/*": "https://npm.company.example/" },
  "security": { "releaseAge": { "minimumDays": 3 } }
}
```

`revision` には正の整数を指定し、内容を変更するたびに増やしてください。空白だけを変更する場合や以前の設定に戻す場合も同様です。`packageSources`、`githubReleases`、`security`、`allowlist` のうち少なくとも一つを指定します。`allowlist` を含める場合はローカルの許可リストと同じ形式で `packages` を記述し、パッケージ名には小文字を使ってください。`packages` が空のオブジェクトなら、レジストリからは何も取得できません。認証情報、ローカルのパス、`security.malware.historyDays` は各端末で管理します。

各端末の `miopa.config.json` に次の `sharedPolicy` を追加し、`repository` を実際のリポジトリ名に置き換えます。非公開リポジトリでは [GitHub の認証](#非公開リポジトリへのアクセスを設定する)を設定し、**Contents** の読み取り権限を付けてください。

```json
{
  "sharedPolicy": {
    "repository": "company/npm-policy",
    "path": "miopa.policy.json",
    "refreshMinutes": 5,
    "maxAgeHours": 24
  }
}
```

必須項目は `repository` だけです。ほかの項目は例の値が既定値です。既定のブランチ以外を使う場合は `ref` にブランチ名、タグ名、コミットの SHA を指定してください。

CI で診断前に共有ポリシーを取得するには、サーバーの作業ディレクトリで `miopa update-policy` を実行します。既定の `enforce` モードでは先にローカルの許可リストを用意してください。起動中のサーバーは次の定期更新で共有ファイルを確認します。端末の設定、`.npmrc`、ローカルの許可リスト、登録したアーカイブの変更を反映するには Miopa を再起動してください。

```sh
miopa update-policy --config ./miopa.config.json
miopa start --config ./miopa.config.json
```

- 共有の許可リストがあれば `through` と `record` を含む全モードで適用します。`enforce` にはローカルの許可リストも必要です。両方で許可したバージョンだけを取得できます。配布元や固定したハッシュ値が競合すると、Miopa は設定を受け付けません。
- `sharedPolicy` を設定すると、`packageSources` の指定がなくても、Miopa は書き込み、`npm audit` による依存関係の送信、未対応の形式の読み取りを HTTP `403` で拒否します。
- 公開 npm ではどちらかの緊急ブロックリストに該当するバージョンを拒否します。待機期間はそのバージョンに適用するもののうち最長の期間です。例外は指定した側の待機期間だけを免除します。OSV には厳しい方の条件を適用します。共有側だけで OSV を有効にした場合、既定では取得履歴を保存しません。
- Miopa は起動時と、その後は `refreshMinutes`（1〜60 分）ごとに更新を確認します。一時的な通信障害の際は、最後に確認してから `maxAgeHours`（1〜72 時間）を過ぎるまで検証済みの内容を使えます。共有ポリシーに `expiresAt`（UTC）があれば、早い方の期限を適用します。
- 権限の喪失、期限切れ、不正な内容を検出すると、Miopa は起動を中止します。起動中なら配信を停止して HTTP `503` を返します。`revision` を戻した場合や増やさずに内容を変更した場合も同様です。権限を復旧するか、`revision` を増やして修正版を登録してから `miopa update-policy` を実行してください。
- 起動中のサーバーはキャッシュが消えても、最後に受け入れた `revision` とファイルのハッシュ値を記憶しています。再起動後も古い内容への差し戻しを検出できるように、共有ポリシーのキャッシュを残してください。

`doctor`、`check`、`explain`、`scan`、`import`、`refresh` は通常、手元に保存した共有ポリシーを使います。`doctor --check-github` と `doctor --setup` は GitHub 上の共有ポリシーを読み、`check --policy-file` は指定した候補を使います。`check` に `--check-github` を付けて確認するのは GitHub Releases の配布状況だけです。`diff` は共有ポリシーを取得せず、手元の設定で参照先や確認間隔の変更を調べます。詳細は [共有ポリシーの仕様（英語）](./POLICY.md)を参照してください。

### GitHub Releases の配布設定を共有する

共有ポリシーに `githubReleases` を追加すると、開発者が端末ごとに配布元を指定する必要がなくなります。次の例で GitHub Releases から取得するのは `@team/widget` の 1.x の安定版です。ほかの `@team` パッケージも外部のレジストリに問い合わせないように、スコープ全体に `local` を指定しています。

```json
{
  "schemaVersion": 1,
  "revision": 2,
  "packageSources": { "@team/*": "local" },
  "githubReleases": {
    "@team/widget": {
      "repository": "company/widgets",
      "assetPattern": "widget-*.tgz",
      "versionRange": "1.x",
      "onDemand": true
    }
  }
}
```

既存の共有ポリシーに追加するときは、ほかのルールを残して `revision` を増やしてください。配布設定を共有する前に、管理者と開発者は次の点を確認してください。

- すべての端末と CI で、この設定に対応した Miopa を使います。古いバージョンは未知の項目を含む共有ポリシーを拒否します。共有ポリシーと配布用の両方のリポジトリに読み取り権限が必要です。
- 同じパッケージ名で端末の `githubReleases` に設定がある場合や、`import` や `--local-dir` で手動登録している場合は、先に `packageSources` で名前かスコープに `local` を指定してから、重複を解消します。バージョンが違っても Miopa は競合と判定します。端末の設定を変えたら Miopa を再起動してください。
- 保持件数は端末の `miopa.config.json` で `sharedPolicy.keepLatest` に指定します。既定値はパッケージごとに3件です。共有側の `keepVersions` に該当するバージョンは別に残します。共有ファイルに `keepLatest` は書けません。

Miopa は次の定期更新で、共有ポリシーに追加したパッケージと配布設定を変更したパッケージだけを同期します。配布設定が変わらず `onDemand` が `false` のパッケージは、再起動するまで新しい版を取り込みません。端末で保持件数を変更した場合も再起動が必要です。

### GitHub Releases から配布設定案を作る

```sh
miopa policy add github company/framework-core --version-range "2.x" --package @framework/core --keep-latest 5 > next.policy.json
miopa policy validate --file next.policy.json
```

Miopa は指定範囲の最新の安定版を選び、添付されたメタデータを GitHub のファイル情報と照合します。アーカイブ本体はダウンロードしません。パッケージ名はメタデータから読み取り、ファイル名が `core-2.1.0.tgz` なら `core-*.tgz` を提案します。`onDemand` は `true` に設定します。

名前も照合する場合は `--package` を指定します。複数のアーカイブがある場合やパターンを推定できない場合は、`--asset-pattern "core-*.tgz"` で対象を一つに絞ってください。

同じリポジトリに既存の配布設定があれば、Miopa は両方の設定に該当する過去の安定版も調べます。タグや添付ファイルを一つに絞れない場合や、別のパッケージと同じ `.tgz` を選ぶ場合は設定案を出力しません。予約の解除と競合した場合や、処理中にポリシーの有効期限が切れた場合も同様です。

Miopa は `miopa.policy.json` の次のリビジョンを標準出力に書き出します。既定のファイルがなければ初版を作ります。`--file` で入力を指定する場合は既存のファイルを使ってください。元のファイルを上書きしないよう、別のファイルに出力します。配布元とパターンを確認し、作業ツリーに反映してから `miopa policy diff` で変更点を確認してください。終了コードは成功時が `0`、失敗時が `2` です。エラーは標準エラー出力に表示します。

`--keep-latest 5` を指定すると、端末用の設定例が標準エラー出力に表示されます。適用するには端末の `miopa.config.json` にある `sharedPolicy` に `"keepLatest": 5` を追加してください。保持件数は共有ポリシーの全パッケージに適用されます。

### 配布を終了したパッケージの名前を保護する

Miopa は `--local-dir` で読み込んだ名前、`githubReleases` に登録した名前、`packageSources` で `local` を指定した名前やスコープを端末に記録します。後から設定を削除しても、同じ設定を使う端末では予約を維持し、外部のレジストリには問い合わせません。設定の適用に失敗した場合も、それまでの予約は残ります。新しい端末や CI でも保護するために、共有ポリシーにも予約を残してください。

```sh
miopa policy retire @team/widget --file miopa.policy.json > next.policy.json
miopa policy validate --file next.policy.json
```

`policy retire` は対象の配布設定を削除し、名前を `local` として予約した共有ポリシー案を出力します。`revision` は 1 増えます。元のファイルを誤って空にしないよう、出力先には別のファイルを指定してください。内容を確認してから差し替えます。

意図的に予約を解除するときは、予約した設定ファイルから対象の指定を削除し、同じファイルに `"unreserve": ["@team/widget"]` を追加します。`@team/*` が予約されている間は、個別の名前を解除する際にその名前の取得先 URL も指定してください。設定ファイルの場所や共有ポリシーの参照先を変えた場合や、キャッシュを消した場合は、以前の履歴を引き継げません。詳しくは[名前の予約と例外の扱い（英語）](./POLICY.md#retiring-internal-names)を参照してください。

### 共有ポリシーの変更をマージ前に確認する

共有ポリシーのリポジトリで次のコマンドを実行します。既定のファイル名は `miopa.policy.json` です。別の場所にある場合は `--file <path>` で指定してください。

```sh
miopa policy validate
miopa policy diff --base origin/main
miopa policy diff --base origin/main --lockfile ../app/package-lock.json --json
```

`validate` の検査対象は、手元のファイルの書式と有効期限です。`diff` は、ローカルにある Git の基準コミットと比較して、`revision` の更新漏れや配布元の変更、許可済みのバージョンに対するハッシュ固定の追加・変更・解除、取得制限の緩和などを検出します。改行を変えただけでも `revision` を増やしてください。

`--lockfile` に npm または pnpm のロックファイルを指定すると、同じ依存関係について変更前後で判定が変わるものを表示します。`ALLOW` は共有ルールで許可、`BLOCK` は拒否、`REVIEW` は配布元の変更や追加の確認が必要なことを示します。どちらのコマンドも通信せず、サーバーのキャッシュを変更しません。実際の配布状況や端末の設定は確認しないため、必要に応じて導入先でも `miopa check` を実行してください。

終了コードは指摘がなければ `0`、変更の確認が必要なら `1`、入力が不正な場合や比較できない場合は `2` です。どちらも `--json` に対応しています。

### 複数のプロジェクトへの影響をまとめて調べる

各プロジェクトを手元に用意し、次の例のように一覧を `miopa.projects.json` に保存します。`name` には重複しない表示名を指定します。`lockfile` には一覧ファイルがあるディレクトリからの相対パスを指定してください。

```json
{
  "projects": [
    { "name": "Web", "lockfile": "../web/package-lock.json" },
    { "name": "Tools", "lockfile": "../tools/pnpm-lock.yaml" }
  ]
}
```

```sh
miopa policy diff --base origin/main --projects ./miopa.projects.json --json
```

`--projects` と `--lockfile` は併用できません。Miopa は各プロジェクトのロックファイルを新旧の共有ポリシーで検査します。判定が変わる場合の表示は `CHANGED`、変わらない場合は `UNCHANGED` です。変更前から拒否されている依存先は、判定が変わらなければ差分に含めません。

集計の `newlyBlocked` は、新たに拒否される依存先があるプロジェクトの数です。読めないロックファイルがあってもほかの検査を続け、最後に終了コード `2` を返します。CI では信頼できる一覧を使い、プロジェクト名やパッケージ名を含む結果の公開範囲に注意してください。

### 配信を停止する前に利用中のプロジェクトを調べる

```sh
miopa release impact @team/widget@1.4.2 --projects ./miopa.projects.json --json
```

調査対象には `@team/widget@1.4.2` のように安定版のバージョンを一つ指定してください。Miopa は上記と同じプロジェクト一覧を使い、間接依存や別名の参照先も含めて、ロックファイルからパッケージ名とバージョンが一致するものを探します。通信やファイルの削除は行いません。

一致したプロジェクトは `IMPACT`、レジストリ経由の依存先に一致するものがなければ `OK` です。ロックファイルだけでは実際の配布元を特定できません。`IMPACT` と表示されたプロジェクトでは配信を止める前に取得先を確認してください。調査対象は一覧に含めたプロジェクトに限ります。

終了コードは該当なしが `0`、該当ありが `1` です。ロックファイルを確認できない場合は `UNKNOWN` としてほかの結果も表示し、終了コード `2` を返します。入力に誤りがある場合も `2` です。

### 社内パッケージの配信をバージョンごとに止める

GitHub Releases にファイルを残したまま、問題のあるバージョンだけを配信対象から外せます。古い Miopa は未知の設定項目を含む共有ポリシーを拒否します。先に開発者の PC と CI で Miopa を更新してください。

配布担当者は共有ポリシーの既存の設定を残し、`suspendedVersions` を追加して `revision` を増やします。次の例では `@team/widget` の `1.4.2` だけを停止します。

```json
{
  "schemaVersion": 1,
  "revision": 42,
  "githubReleases": {
    "@team/widget": {
      "repository": "team/widgets",
      "assetPattern": "widget-*.tgz",
      "versionRange": "1.x",
      "onDemand": true
    }
  },
  "suspendedVersions": {
    "@team/widget": { "1.4.2": { "reason": "データ消失の報告を調査中" } }
  }
}
```

共有ポリシーで GitHub Releases または `local` に割り当てたパッケージが対象です。スコープ全体を `local` に割り当てた場合も、停止するパッケージの名前は小文字で一つずつ指定します。バージョンには範囲や先頭の `v`、ビルド情報を付けません。`reason` には停止理由を 1 行で記入します。長さの上限は UTF-16 で 240 コード単位です。認証情報は記入しないでください。公開 npm のパッケージを止めるときは `security.denylist` を使います。

```sh
miopa policy validate --file ./miopa.policy.json
miopa policy diff --base origin/main --projects ./miopa.projects.json
miopa release impact @team/widget@1.4.2 --projects ./miopa.projects.json --policy-file ./miopa.policy.json --json
```

停止した場合に影響を受けるプロジェクトを調べるには `release impact` に `--policy-file` を付けてください。共有ポリシーを編集する前でも試せます。共有ポリシーで `local` に割り当てたパッケージはプレリリースのバージョンも指定できます。変更案がある場合は `policy diff` で停止や解除による判定の違いをオフラインで確認できます。

`release impact` で GitHub Releases を使う場合は、指定したポリシーの配布元を確認してから実行してください。Miopa は該当するパッケージのリリース一覧と添付ファイルの一覧を取得します。アーカイブはダウンロードしません。

結果の `recovery` にはロックファイルから分かる依存経路と対応案が入ります。例えば `^1.0.0` の条件で `1.4.2` に固定している場合、`1.4.1` が代替候補に挙がっても、元のロックファイルでは引き続き `1.4.2` が必要です。

`satisfiesRange` が `false` なら依存条件や親パッケージの更新が必要です。この項目がなければ元の指定を確認してください。開発者は候補を検証し、必要に応じて依存条件を変更します。ロックファイルを作り直して `miopa check --fresh-github` を実行してください。Miopa がロックファイルを書き換えることはありません。

GitHub での確認が完了しなかった場合、Miopa は該当するプロジェクトと `recoveryError` を表示し、終了コード `2` を返します。

各端末の Miopa は次の定期更新で共有ポリシーを適用します。停止したバージョンは一覧と `latest` の候補から外れます。`keepVersions` や `onDemand` が有効でも、以前の URL や手元のアーカイブを使って停止したバージョンを取得することはできません。Miopa は許可されたほかのバージョンを引き続き配信し、公開 npm には問い合わせません。

オフラインの端末では有効期限内に限り以前のルールが適用されます。Miopa はインストール済みのファイルや npm と pnpm のキャッシュを回収できません。

配信を再開するには対象のバージョンを `suspendedVersions` から削除します。停止対象がなくなったらパッケージ名の項目も削除します。変更のたびに `revision` を増やしてください。GitHub Releases を使う場合は停止中に配布元を変更しても、Miopa が GitHub で再確認するまで配信を再開できません。内容を修正した場合は新しいバージョンで公開してください。

### 端末に配信停止が反映されたか確認する

```sh
miopa status
miopa status --server-dir ./gate --port 4873 --json
miopa explain @team/widget@1.4.2
```

サーバーと同じ端末で同じ設定を使ってください。`status` は稼働中の Miopa と端末に保存したポリシーを照合します。GitHub には接続しません。停止理由や社内パッケージ名を含む出力の共有先には注意してください。

- `delivery` が `ACTIVE` で `policy.state` が `MATCH` なら、適用中と保存済みの共有ポリシーはリビジョンも内容も一致しています。`cachedSuspensions` に停止したバージョンがあるか確認してください。
- `DIFFERENT` はリビジョンか内容が異なる状態です。`miopa update-policy` で保存済みのポリシーだけを更新した場合は次の定期更新を待つか、Miopa を再起動してください。同じリビジョンで内容が異なる場合は取得元と保存先を確認し、ポリシーを修正するときに `revision` を増やしてください。
- `CACHED_ONLY` では稼働中の Miopa に反映されたか確認できません。`explain` で確認できるのも保存済みのルールです。
- `github` にはキャッシュ内のアーカイブ数、本体とメタデータの容量、各アーカイブを GitHub で最後に確認した日時、オフラインで使える期限が入ります。容量はバイト単位で、日時は UTC です。

正常時の終了コードは `0` です。特定のバージョンを予定どおり停止している場合も `0` を返します。共有ポリシーの不一致、更新待ち、共有ポリシーのオフライン利用、配信全体の停止は `1` です。入力に誤りがある場合、またはサーバーの稼働状況やキャッシュを確認できない場合は `2` を優先します。

## GitHub Releases のキャッシュを点検する

サーバーと同じ設定を使ってください。各コマンドで `--server-dir <dir>`、`--config <path>`、`--json` を指定できます。共有ポリシーを使う場合は、端末に有効なポリシーが必要です。未取得または期限切れなら、先に `miopa update-policy` を実行してください。出力には社内のパッケージ名、リポジトリ名、プロジェクト名が含まれるため、共有先に注意してください。

```sh
miopa cache list
miopa cache verify --json
```

どちらのコマンドもサーバーを起動せずに使えます。GitHub には接続しません。

- `list` は保存したデータの容量が大きい順にパッケージを表示します。配布元とバージョンごとに、本体とメタデータの容量、保持理由、最終確認日時、オフライン利用期限、利用制限を確認できます。同じ設定ファイルで以前使っていた配布元のデータも集計します。SQLite のデータベース、書き込みログ、共有メモリのファイルサイズは別に表示します。
- `verify` は SQLite の整合性、アーカイブのハッシュ値、パッケージ名、バージョン、メタデータ、配信停止の状態を検査します。本体とメタデータの両方があれば、マニフェスト、サイズ、ハッシュ値も照合します。メタデータだけが残っている場合、本体を再取得できるかどうかは分かりません。

### 削除候補と影響を確認する

`miopa check --projects` と同じ形式で、利用するすべてのプロジェクトのロックファイルを `miopa.projects.json` に記載してください。パスは一覧ファイルがあるディレクトリからの相対パスです。一覧やロックファイルに記載のない依存関係は保護できません。

```json
{"projects":[{"name":"app","lockfile":"../app/package-lock.json"},{"name":"tools","lockfile":"../tools/pnpm-lock.yaml"}]}
```

```sh
miopa cache prune --projects ./miopa.projects.json --keep-latest 2
miopa cache prune --projects ./miopa.projects.json --keep-latest 2 --apply
```

最初のコマンドは計画だけを表示します。`--apply` を付けると、Miopa は計画を作り直して削除を実行します。

Miopa はロックファイルで参照するバージョンと `keepVersions` の対象を残します。パッケージの別名やMiopa の標準形式とハッシュ付きの URL による直接参照も確認します。

`--keep-latest` で配布元ごとに残す本体の件数を指定します。Miopa は取得範囲に入る保存済みの本体を新しい順に残します。`keepVersions` の対象、利用制限中または配信停止中のバージョンは件数に含めません。**省略時は1件です。** 通常の保持件数 `keepLatest` は変わりませんが、その件数内の旧バージョンも今回の削除候補に入ることがあります。

一覧に記載したプロジェクトで使っていないアーカイブ本体が削除候補になります。Miopa は要求時に取得できる設定で、GitHub の一覧に同じサイズと SHA-256 のファイルがある場合に限り、削除を提案します。起動時だけ取得する配布元、以前の配布元、利用制限や配信停止の対象は除きます。`ON_DEMAND` は一覧で確認した結果です。本体はダウンロードしません。削除後に通信できなければ再取得できません。

各バージョンの利用先は `projects`、取得可否は `availability`、判断理由は `reason` で確認できます。ロックファイルの記録が食い違うなどの理由で参照を特定できない場合は、`unknownProjects` に表示されたプロジェクトを確認してください。Miopa は参照が不明な場合や GitHub での確認が完了しない場合、本体とメタデータが一致しない場合などに、すべての削除を保留します。

`reclaimableBytes` は削除候補を合計したバイト数です。実際に増える空き容量とは異なる場合があります。メタデータ、ハッシュ値の履歴、名前の予約、アクセス権の確認記録は残ります。

### 破損したデータを復旧する

```sh
miopa cache repair
miopa cache repair --apply
miopa cache verify
```

`repair` は復旧条件を満たす破損データについて GitHub の一覧を確認します。`--apply` を付けたときだけ本体をダウンロードし、以前記録した SHA-256、パッケージ名、バージョン、添付のメタデータを照合します。復旧するのは以前保存していたデータだけです。メタデータの添付がない旧バージョンでは、本体からメタデータを再作成できます。

GitHub の一覧を確認した後でファイルが消えるなど、取得を完了できない場合は、復旧のための書き込みをすべて保留します。`SKIP` と表示された項目は `reason` を確認してください。取得した内容が検証に通らない場合は、その項目を除いて復旧します。

Miopa は復旧時にハッシュ値の履歴を初期化せず、利用期限も延長しません。データベースや過去のハッシュ値を検証できなければ、自動復旧はできません。元のファイルを保全してください。

サーバーがメモリ上に保持するデータも更新するには、適用前に Miopa を停止し、適用後に起動し直してください。共有ポリシーを使う場合、Miopa は配布元への最初の照会前と書き込み前に、端末に保存した内容を GitHub 上の内容と照合します。内容が異なる場合は `miopa update-policy` を実行し、計画を確認し直してください。書き込み前には配布設定を再確認します。整理時にはロックファイルの参照も、復旧時には手動登録との競合も確認します。検査中にデータベースが更新されると、Miopa は書き込みを中止します。

`import`、`--local-dir`、インストール済みのファイル、npm と pnpm のキャッシュは変更しません。配信停止とアクセス権の失効に伴う通常の削除は引き続き優先します。

終了コードは、検査や処理が完了して未解決の問題がなければ `0` です。削除候補があるだけではエラーになりません。整合性の問題や未復旧のデータがあれば `1`、検査や書き込みを完了できなければ `2` です。

## ログ

`record` と `enforce` は監査ログを JSON Lines 形式で標準出力に書きます。`--log-file` を指定すると同じ内容をファイルにも書きます。同じパスで再度起動すると既存の内容は上書きされます。ログのローテーションは行いません。`through` は監査ログを出力せず、`--log-file` も無視します。

アーカイブの `HEAD` にも `GET` と同じバージョンの許可条件が適用されます。Miopa は `HEAD` の成功を `tarball_head` として記録し、この記録からは許可リストを生成しません。`record` と `enforce` で許可リストの生成に使えるのは、上流から最後まで取得したアーカイブのログだけです。書き換えたメタデータには `Cache-Control: no-store` を付けます。

`requestId` はリクエストとログを対応付ける識別子です。`--expose-request-id-header` を指定すると、レスポンスの `x-miopa-request-id` ヘッダーにも表示されます。`requestedSpec` は、パッケージ名の問い合わせや転送だけのリクエストでは `null`、アーカイブのバージョンが分かる場合はその値です。

Miopa がリクエストやアーカイブの検証などで `400`、`403`、`404`、`502`、`503` を返す場合、応答本文には `statusCode`、`error`、`code`、`message` が入ります。上流のエラーをそのまま転送する場合は、上流の応答本文を返します。

## 実装

Miopa は Fastify でリクエストを受け、`Ajv` で許可リストを検証し、`semver` でバージョンを判定します。クライアントに返すアーカイブの URL は、`Forwarded`、`X-Forwarded-*`、`Host` などのリクエスト情報から組み立てます。パスの扱いはリポジトリの `SPEC.md` に記載しています。

## 開発

`npm ci` を実行すると、統合テストで使う pnpm も指定のバージョンでインストールされます。Corepack や pnpm をグローバルにインストールする必要はありません。

Windows では、pnpm のインストールスクリプトがコマンドの起動に必要なファイルを準備します。npm 12 でこのスクリプトを実行できるように、`package.json` の `allowScripts` で指定したバージョンの pnpm だけに実行を許可しています。pnpm を更新する際はスクリプトの内容を確認し、依存関係とロックファイルに加えて `allowScripts` のバージョンも更新してください。

```bash
npm ci
npm run check
npm test
npm run build
```

`npm run test:coverage` で全テストを実行すると、分岐と行のカバレッジが `coverage/` に出力されます。梱包後の CLI はテスト内で別の Node.js プロセスを起動して確認します。

### Miopa の配信テストと公開

[CI](https://github.com/iwizsophy/miopa/blob/main/.github/workflows/ci.yml) は Ubuntu と Windows で Node.js 24 と 26 を使い、型検査、カバレッジの計測を含むテスト、ビルドを実行します。一時レジストリの Verdaccio に配信し、毎回空のキャッシュから2通りの方法でインストールして動作を確認します。

- 1回目はバージョン番号を指定します。
- 2回目は正式版なら `miopa`、開発版なら `miopa@dev` を指定します。

GitHub Actions でのアーカイブとメタデータの保存期間は7日間です。プッシュやタグの作成だけで外部に配信されることはありません。

配布担当者が手動で実行する **Publish Miopa** の既定の操作は `verify` です。開発版は `develop` で `development` を選び、GitHub にプレリリースとして登録します。

正式版は `main` で `bootstrap` または `publish` を選んでください。ワークフローが GitHub に正式版を公開し、承認後に同じアーカイブを取得してハッシュ値を再確認してから npm に送ります。初回の設定や再試行の方法は[配布担当者向けの手順](https://github.com/iwizsophy/miopa/blob/main/RELEASING.md#日本語)を参照してください。

## プロジェクトへの参加

不具合の報告や変更の提案については、[貢献ガイド](./CONTRIBUTING.md#日本語)を参照してください。脆弱性の報告先は[セキュリティポリシー](./SECURITY.md#日本語)、参加者の言動についての相談先は[行動規範](./CODE_OF_CONDUCT.md#日本語)に記載しています。各バージョンの変更内容は [GitHub Releases](https://github.com/iwizsophy/miopa/releases) で確認できます。

## ライセンス

Miopa 本体のコードとドキュメントには [MIT ライセンス](./LICENSE)を適用します。依存パッケージと Miopa が配信するパッケージには、それぞれのライセンスが適用されます。実行時に直接使う依存パッケージは[第三者の著作権表示](./THIRD-PARTY-NOTICES.md)で確認してください。配布用のアーカイブには `LICENSE` を同梱しています。
