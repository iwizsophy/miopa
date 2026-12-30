# 導入手順

[Miopa](../README.ja.md) · [English](./getting-started.md) · [コマンド一覧](./cli.ja.md)

新しいプロジェクトで試すには[クイックスタート](../README.ja.md#クイックスタート)を参照してください。既存のワークスペースに導入する場合は、書き込む前に設定案を確認してください。

- [インストール](#インストール)
- [既存のプロジェクトに Miopa を導入する](#既存のプロジェクトに-miopa-を導入する)
- [pnpm のロックファイル形式を確認する](#pnpm-のロックファイル形式を確認する)
- [取得を記録して許可リストを適用する](#取得を記録して許可リストを適用する)
- [一時起動してインストールする](#一時起動してインストールする)

## インストール

Node.js 24 以降を使います。パッケージ名とコマンド名はどちらも `miopa` です。[npm の紹介ページ](https://www.npmjs.com/package/miopa)で配布元が [iwizsophy/miopa](https://github.com/iwizsophy/miopa) であることを確認してください。

```sh
npm install --global miopa
miopa --help
```

ソースからアーカイブを作成するには、リポジトリのルートで次のコマンドを実行します。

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

設定案に問題がなければ、次のコマンドでファイルを作成します。設定案の確認時に `--policy company/npm-policy` を省いた場合は、ここでも省いてください。

```sh
miopa init --policy company/npm-policy --write
```

対象のファイルが一つでもある場合や、環境変数 `MIOPA_CONFIG`、`MIOPA_MODE`、`MIOPA_HOST`、`MIOPA_PORT`、`MIOPA_ALLOWLIST` のいずれかが設定されている場合、Miopa は作成を見送ります。終了コードは `1` です。既存のファイルには設定案から必要な項目だけを転記してください。書き込み中にエラーが起きた場合は、終了コードが `2` になります。再実行する前に、作成済みのファイルを出力で確認してください。

### 新しい端末でまとめて検証する

非公開リポジトリを使う場合は、読み取り権限のあるアカウントで `gh auth login` を実行してください。CI では Contents の読み取り権限を持つトークンを `GH_TOKEN` に設定できます。トークンは設定案に書き込まないでください。接続先が想定と違う場合は[設定の修正案を確認](./troubleshooting.ja.md#取得先が意図と違うときに修正箇所を調べる)してください。

利用側のプロジェクトで次のどちらかを実行します。結果を JSON で受け取る場合は 2 行目を使います。

```sh
miopa doctor --setup
miopa doctor --setup --json
```

`--setup` は Node.js とクライアントのバージョン、パッケージの取得経路、ロックファイルで固定したバージョン、Miopa の稼働状況を調べます。GitHub を使う場合は、認証情報の取得元や配布状況も確認します。初回の同期は不要です。

共有ポリシーを使う場合、`--setup` は GitHub から取得したポリシーを検証し、同じ内容で取得経路と固定バージョンを判定します。検査したポリシーは保存しません。許可リストの更新案を確認する `miopa generate-allowlist --plan` や通常の `miopa check` には、手元に有効なポリシーが必要です。初回はサーバー側のディレクトリで `miopa update-policy` を実行して[検証済みのポリシーを保存](./shared-policy.ja.md#github-で取得ルールを共有する)してください。

初回の検査で `BLOCK` と `ALLOWLIST_MISS` が表示され、終了コードが `1` になることがあります。`init` が作成した許可リストは空です。`enforce` モードでレジストリから取得するには、共有ポリシーが許可したバージョンもローカルの許可リストに登録する必要があります。[必要なバージョンを確認して許可リストに登録](./allowlist.ja.md#許可リストを更新する前に差分を確認する)し、もう一度 `miopa doctor --setup` を実行してください。

- GitHub Releases のキャッシュが空でも必要なバージョンを取得できるか、タグと添付ファイルの一覧で調べます。`REMOTE` は一覧で確認できたことを示します。アーカイブの中身は [`miopa check --verify-archives`](./verification.ja.md#インストール前にロックファイルを検査する) で検証できます。この検査はサーバーの起動前にも実行できます。
- 公開後の待機期間を設定している場合は、配布元を確認してから `--check-npm` を追加してください。Miopa が公開 npm に公開日時を問い合わせます。必要な日時を確認できない場合はエラーになります。
- ロックファイルがない場合、`lockStatus` は `SKIPPED` です。作成後にもう一度検証してください。pnpm で一部のプロジェクトだけにロックファイルがない場合は、`missingLockDirs` に該当するディレクトリを示し、終了コード `2` を返します。
- 起動中の Miopa を確認できない場合は `UNCONFIRMED` と表示します。`miopa start` で起動した後、別の端末で `miopa doctor --setup --require-running` を実行すると、起動を確認できない場合にエラーになります。起動中は配信状態を調べます。共有ポリシーを使っている場合は、適用中のリビジョンと内容を GitHub 上の文書と照合します。

取得先を確認した後、Miopa の稼働を必須にして、必要に応じて公開 npm に公開日時を問い合わせるには、次のコマンドを使います。

```sh
miopa doctor --setup --check-npm --require-running
```

## pnpm のロックファイル形式を確認する

pnpm が生成した `pnpm-lock.yaml` をそのまま使えます。Miopa は、YAML 文書が一つの形式（ロックファイルのバージョン 5、6、9）と、[pnpm 12 が生成する二つの文書を含む形式](https://pnpm.io/lockfile)に対応しています。ワークスペースでファイルを共有する場合も、プロジェクトごとに分ける場合も同じです。

pnpm 12 は設定に応じて `---` で区切った二つの文書を出力することがあります。たとえば、`package.json` に `"packageManager": "pnpm@12.23.0"` と記載して、pnpm のバージョンを固定した場合です。`pnpm-workspace.yaml` で `configDependencies` を指定した場合もこの形式になります。二つの文書の `lockfileVersion` は同じ値（バージョン 9 系）です。

- 一つ目は起動用の文書（boot）です。`configDependencies` には設定用のパッケージが、`packageManagerDependencies` には pnpm 本体のバージョンが記録されます。片方だけの場合もあります。
- 二つ目の文書にはプロジェクトとワークスペースの各メンバーの依存関係が記録されます。Miopa は文書ごとに依存関係をたどり、両方の文書に記録されたパッケージを検査します。

`miopa generate-allowlist --lockfile ./pnpm-lock.yaml --plan` で[許可リストの変更案を確認します](./allowlist.ja.md#許可リストを更新する前に差分を確認する)。変更案に別の OS や CPU 向けの pnpm 実行ファイルが含まれることがあります。手元の環境にインストールするのが一つでも、Miopa は記録されたすべてのバージョンを検査します。内容を確認して変更案を適用したら、インストール前に `miopa check` を実行してください。

どちらかの文書に不備がある場合、二つの文書で `lockfileVersion` が異なる場合、文書が三つ以上ある場合は、Miopa がファイル全体を拒否します。文書を手作業で削除せず、プロジェクトで指定したバージョンの pnpm でファイルを作り直し、差分を確認してください。

## 取得を記録して許可リストを適用する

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

   どちらのコマンドも実行時に許可リストを保存します。既存のリストを更新する場合は[先に差分を確認](./allowlist.ja.md#許可リストを更新する前に差分を確認する)できます。複数のプロジェクトが同じリストを使う場合は[ロックファイルをまとめて指定](./allowlist.ja.md#複数プロジェクトの許可リストをまとめて生成する)してください。

   ロックファイルを作る間も Miopa を経由させたい場合は、`miopa start --mode through` でサーバーを起動し、手順 1 と同じ方法で npm の取得先を指定します。`through` はローカルの許可リストを使わず、監査ログも出力しません。共有ポリシーは適用します。次の手順に進む前にサーバーを停止します。

3. **許可リストを適用します。** `generated` に並ぶバージョンとハッシュ値を確認し、必要に応じて `manual` にルールを追加します。サーバー側で次のコマンドを実行し、利用者は引き続き同じレジストリを指定します。

   ```bash
   miopa start
   ```

ロックファイルに従って一度だけインストールする場合は、手順 3 の `miopa start` を省き、[インストール中だけ Miopa を起動](#一時起動してインストールする)できます。

モードの既定値は `enforce` です。このモードでは起動時に `./miopa.allowlist.json` を読みます。別のファイルを使うには `--allowlist <path>` を指定します。

Miopa は `enforce` モードで、`npx` や `npm exec` が Miopa 本体を上流から取得するときにも許可リストを適用します。社内レジストリから取得する場合は、`packageSources` で `miopa` の配布元を指定し、許可リストの `pin` でバージョンを固定します。`miopa.config.json` に未定義の設定名がある場合や、起動オプションに誤りがある場合は起動できません。

社内パッケージをインストールする前に、Miopa に配布元を登録してください。利用するプロジェクトで `miopa doctor` を実行すると、パッケージの取得先を確認できます。

`start` の設定はコマンドのオプション、環境変数 `MIOPA_*`、`./miopa.config.json`、既定値の順に優先します。待ち受け先の既定値は `127.0.0.1:4873` です。`--host` と `--port` で変更できます。

## 一時起動してインストールする

利用する npm または pnpm を事前にインストールし、`PATH` を通してください。ロックファイルがある信頼できるプロジェクトで、次のどちらかを実行します。例では Miopa の設定を `../gate` に置いています。

```sh
miopa run --server-dir ../gate -- npm ci
miopa run --server-dir ../gate -- pnpm install --frozen-lockfile
```

現在のディレクトリに Miopa の設定があれば `--server-dir` は省略できます。別のプロジェクトでインストールするには `--project` を指定してください。`--config` に書く相対パスの基準は `--server-dir` です。設定ファイルだけを指定した場合は、その親ディレクトリで Miopa が起動します。

クライアントの既定レジストリと各パッケージの取得先を Miopa が待ち受ける URL に合わせてください。既定の設定なら `.npmrc` に `registry=http://127.0.0.1:4873/` と記載します。ホストには `127.0.0.1` または `::1` を使います。すでに同じポートで Miopa を起動している場合は、先に終了してください。

`run` で実行できるのは上記の二つのコマンドです。末尾に `--ignore-scripts` を追加するとインストール時のスクリプトを省略できます。Miopa は `.npmrc` とロックファイルを書き換えません。

Miopa は子プロセスで Corepack によるダウンロードとバージョンの自動固定を無効にします。pnpm には `.pnpmfile` のフックと実行環境の自動取得を省くよう指定します。[Miopa が読み取れる形式の `pnpm-lock.yaml`](#pnpm-のロックファイル形式を確認する) を使ってください。ブランチ別のロックファイルを使う設定や、ロックファイルを無効にする設定では実行できません。

Miopa は通常の起動時と同じく共有ポリシーの反映、配布物の同期、ログの設定を行います。`enforce` と `record` でログファイルを指定すると、起動時にそのファイルを上書きします。以前の記録が必要な場合は先に別のファイルに保存してください。

Miopa は配信に使うルールでワークスペースのロックファイルを検査します。GitHub Releases の依存先については GitHub の一覧も確認します。`REMOTE` は一覧で存在を確認した段階で、本体は未検証です。

- 警告や `REMOTE` だけならインストールに進みます。終了時に Miopa は一時サーバーを閉じ、クライアントの終了コードを返します。`SIGINT` や `SIGTERM` を受け取ると子プロセスを停止し、一時サーバーを閉じます。終了コードは `SIGINT` が 130、`SIGTERM` が 143 です。
- 取得の拒否、必要なバージョンの欠落、Miopa を経由しない取得先があれば、インストール前に終了コード 1 で停止します。
- 起動や検査に失敗した場合、検査中に入力が変わった場合、クライアントを実行できない場合の終了コードは 2 です。

npm のキャッシュや pnpm のストアにパッケージが残っていても、毎回ロックファイルを検査します。キャッシュの中身は検査しません。npm や pnpm を直接実行すると、この事前検査は働きません。

Miopa は次の環境変数を子プロセスに渡しません。

- Miopa の設定に使う `MIOPA_*`
- `GH_TOKEN`、`GITHUB_TOKEN`、`NPM_TOKEN`、`NODE_AUTH_TOKEN`
- npm や pnpm の認証用の設定変数と、上流レジストリの認証設定が参照する環境変数

インストール時のスクリプトは利用者の権限でファイルを読めるため、認証情報の保管場所にも注意してください。

### GitHub の通信障害時にインストールする

オンラインで [GitHub のアーカイブを準備](./cache.ja.md#オフラインで使う版を準備する)しておきます。通信障害時にキャッシュの利用を許可する場合は区切りの `--` より前に `--allow-cached-github` を指定してください。省略した場合は GitHub での確認が必要です。

```sh
miopa run --server-dir ../gate --allow-cached-github -- npm ci --ignore-scripts
miopa run --server-dir ../gate --allow-cached-github -- pnpm install --frozen-lockfile --ignore-scripts
```

Miopa はまず GitHub に接続して各リリースを確認します。一時的に通信が途切れたり GitHub がサーバーエラーを返したりした場合に限り、同じ認証情報で検証済みのキャッシュを利用できます。

Miopa が確認するのは、パッケージ名とバージョン、本体とロックファイルのハッシュ値、必要なリリース証明です。検査結果には使用するパッケージ名、バージョン、利用期限（UTC）が表示されます。キャッシュを使っても期限は延びません。検査中にキャッシュや認証情報が変わった場合や期限が切れた場合は、原因を確認して再実行してください。

アクセス拒否、権限の確認ができない応答、API の利用制限、証明書のエラー、配布物の削除、配信停止、ハッシュ値やリリース証明の不一致を検出すると Miopa は処理を中止します。リリースや添付ファイルの一覧が複数のページに分かれ、途中で通信が途切れた場合も、そのリポジトリのキャッシュは使いません（`GITHUB_UNCONFIRMED`）。一覧を最後まで取得できるようになってから再実行してください。

通信が途切れている間は新たな配信停止を検出できません。復旧後にオンラインで Miopa を起動し、配布状況を確認してください。

npm や pnpm の接続先は手元の Miopa のままにします。ほかのレジストリからの取得には上流への接続が必要です。通信を切る前に[手元のファイルだけで配信できるか](./verification.ja.md#手元のファイルだけで配信できるか調べる)を確認してください。
