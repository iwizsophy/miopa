# Miopa

[English](./README.md) · [変更履歴](./CHANGELOG.md#日本語) · [コマンド一覧](./docs/cli.ja.md)

Miopa は npm と pnpm で使えるローカルプロキシです。社内パッケージと公開パッケージを同じプロジェクトで使いながら、パッケージごとに取得先と許可するバージョンを指定できます。

たとえば、`--local-dir` で指定したフォルダーに社内パッケージ `@team/widget@1.0.0` を置くと、Miopa は起動時に `@team/widget` という名前を予約します。公開レジストリに同名の `2.0.0` があっても、Miopa は外部に問い合わせずに `@team/widget@2.0.0` の取得を拒否します。

## 主な機能

- パッケージ名やスコープごとに社内レジストリやローカルのアーカイブを指定できます。GitHub Releases から配布する場合はパッケージ名で指定します。
- 取得時のログやロックファイルから許可リストを作成し、アーカイブのハッシュ値を固定できます。
- インストール前に依存パッケージを検査し、変更の影響を複数のプロジェクトで確認できます。
- チームでポリシーを共有し、社内パッケージの配信をバージョンごとに停止できます。共有ポリシーの署名や GitHub のリリース証明の検証も設定できます。
- 公開 npm から取得するパッケージに公開後の待機期間を設けたり、OSV に悪性と報告されたバージョンの取得を防いだりできます。

## 仕組み

開発者の PC や CI の実行環境ごとに Miopa を起動し、クライアントのレジストリに Miopa を指定します。Miopa はバージョンを調べる前に、パッケージ名から取得先を一つに決めます。

```text
npm / pnpm / npx / npm exec
             |
             v
    Miopa (127.0.0.1:4873)
             |
             +-- ローカルの .tgz ファイル
             +-- GitHub Releases と検証済みのキャッシュ
             +-- 社内 npm レジストリ
             +-- 既定の上流レジストリ、またはスコープ別の上流レジストリ
```

Miopa は上流の npm レジストリから取得したパッケージをディスクに保存せずに配信します。GitHub Releases から取得したファイルは専用のキャッシュに保存します。

## インストール

Node.js 24 以降を使います。[npm のパッケージ紹介ページ](https://www.npmjs.com/package/miopa)で配布元が [iwizsophy/miopa](https://github.com/iwizsophy/miopa) であることを確認してください。

```sh
npm install --global miopa
miopa --help
```

プロジェクト内だけで使う場合は `--global` を省き、そのプロジェクトで `npx miopa` を実行します。
ソースからのビルドやダウンロードしたアーカイブのインストール方法は[導入手順](./docs/getting-started.ja.md)を参照してください。

### 開発版を試す

[GitHub Releases](https://github.com/iwizsophy/miopa/releases) から開発版をダウンロードします。
[SHA-256 を確認してプロジェクト内にインストール](./docs/getting-started.ja.md#開発版を試す)すれば、グローバルにインストールした CLI は変わりません。

## クイックスタート

ポート 4873 が空いている状態で、新しい空のディレクトリを使います。公開パッケージを一つだけロックファイルに記録し、そのバージョンを許可して Miopa 経由でインストールします。
すでに設定ファイルがある場合は[既存のプロジェクトへの導入手順](./docs/getting-started.ja.md#既存のプロジェクトに-miopa-を導入する)を参照してください。

### 1. サンプルのロックファイルを作成する

この段階では Miopa を設定していないため、npm は現在のレジストリに接続します。作成した `package-lock.json` でパッケージ名、バージョン、ハッシュ値を確認してください。

```sh
npm init -y
npm install --package-lock-only --ignore-scripts --no-audit --no-fund is-number@7.0.0
```

### 2. npm の取得先を Miopa に設定する

設定案を確認し、問題がなければファイルを作成します。

```sh
miopa init
miopa init --write
```

この例では Miopa が次のファイルを作成します。

| ファイル | 初期設定 |
| --- | --- |
| `.npmrc` | npm の取得先を `http://127.0.0.1:4873/` に設定 |
| `miopa.config.json` | `enforce` モードで起動 |
| `miopa.allowlist.json` | ローカルの許可リストは空 |

### 3. ロックファイルにあるバージョンを許可する

```sh
miopa generate-allowlist --lockfile ./package-lock.json
miopa doctor is-number
miopa check
```

最初のコマンドは許可リストをすぐに保存します。既存の許可リストを更新するときは[先に差分を確認](./docs/allowlist.ja.md#許可リストを更新する前に差分を確認する)してください。
取得先の診断結果が `OK`、`is-number@7.0.0` の検査結果が `PASS` になっていることを確認します。

### 4. インストール中だけ Miopa を起動する

```sh
miopa run -- npm ci --ignore-scripts
npm ls is-number
```

Miopa は起動後にロックファイルを検査し、npm の実行が終わると停止します。
最後のコマンドで `is-number@7.0.0` と表示されれば、インストールは成功です。`miopa explain is-number@6.0.0` を実行すると、別のバージョンを拒否した理由と `BLOCK` が表示されます。この場合の終了コードは 1 です。

pnpm を使う場合は、[`pnpm-lock.yaml` の形式](./docs/getting-started.ja.md#pnpm-のロックファイル形式を確認する)と許可リストを確認してから `miopa run -- pnpm install --frozen-lockfile` を実行します。
繰り返しインストールするときは、別の端末で `miopa start` を実行して起動したままにできます。
[一時起動の手順](./docs/getting-started.ja.md#一時起動してインストールする)で通常の起動との違いを確認できます。

## 目的別ガイド

| ガイド | 主な内容 |
| --- | --- |
| [導入手順](./docs/getting-started.ja.md) | npm やアーカイブからの導入、既存プロジェクトの設定、取得の記録と一時起動 |
| [設定ファイルと環境変数](./docs/configuration.ja.md) | モードの選び方、上流レジストリと認証、監査ログの読み方 |
| [コマンド一覧](./docs/cli.ja.md) | 目的別のコマンド、オプションと結果の読み方 |
| [許可リストとハッシュ値の固定](./docs/allowlist.ja.md) | 更新前の差分確認、複数のロックファイルの集約、ハッシュ値の固定 |
| [社内パッケージ](./docs/internal-packages.ja.md) | ローカルアーカイブの登録、名前やスコープの予約、配布元の指定 |
| [GitHub Releases からの配布](./docs/github-releases.ja.md) | 認証、同期、メタデータの作成、公開前の検査と公開後の証明の検証 |
| [公開 npm の取得制限](./docs/security.ja.md) | 公開後の待機期間、緊急時の取得停止、OSV による取得済みパッケージの検査 |
| [共有ポリシー](./docs/shared-policy.ja.md) | 旧版との互換性、署名と配布、変更の影響調査、特定のバージョンの配信停止と再開 |
| [インストール前の検証](./docs/verification.ja.md) | ロックファイルとアーカイブの検査、依存関係の差分、検証を必須にした場合の影響、一括検査の計測 |
| [GitHub Releases のキャッシュ](./docs/cache.ja.md) | オフライン利用の準備、使用量の確認、整理前の影響調査、破損したデータの復旧 |
| [トラブルシューティング](./docs/troubleshooting.ja.md) | 想定外の取得先や GitHub への接続の調査、理由コードと対応案 |

## 安全に使うための注意点

- Miopa が制御できるのは Miopa を経由するリクエストです。クライアントのキャッシュや直接指定した URL、スコープ別のレジストリ設定で Miopa を経由しない場合があります。利用側のプロジェクトで `miopa doctor` を実行してください。
- 許可リストを作る前にロックファイルと配布元を確認してください。ハッシュ値を固定すると、承認したファイルと同じかどうかを検証できます。コードの安全性は別途確認が必要です。
- `record` と `through` はローカルの許可リストを使いません。設定済みのセキュリティルールと共有ポリシーは適用します。公開後の待機期間と OSV の検査は公開 npm だけが対象です。どちらも既定では無効です。
- Miopa はループバックアドレスで起動してください。信頼できないプロジェクトに認証情報を置かないでください。パッケージのスクリプトは実行した利用者の権限でファイルを読み取れます。

## 開発

`npm ci` を実行すると、統合テストで使う pnpm も指定のバージョンでインストールされます。Corepack や pnpm をグローバルにインストールする必要はありません。

Windows では pnpm のインストールスクリプトがコマンドの起動に必要なファイルを準備します。npm 12 でこのスクリプトを実行できるように、`package.json` の `allowScripts` で指定したバージョンの pnpm だけに実行を許可しています。pnpm を更新する際はスクリプトの内容を確認し、依存関係とロックファイルに加えて `allowScripts` のバージョンも更新してください。

```bash
npm ci
npm run check
npm test
npm run build
```

`npm run test:coverage` で全テストを実行すると、分岐と行のカバレッジが `coverage/` に出力されます。テストでは別の Node.js プロセスを起動し、配布用アーカイブに含まれる CLI の動作も確認します。

### Miopa の配信テストと公開

[CI](https://github.com/iwizsophy/miopa/blob/main/.github/workflows/ci.yml) は Ubuntu と Windows で Node.js 24 と 26 を使い、型検査、カバレッジの計測を含むテスト、ビルドを実行します。一時レジストリの Verdaccio に配信し、毎回空のキャッシュから2通りの方法でインストールして動作を確認します。

- 1回目はバージョン番号を指定します。
- 2回目は正式版なら `miopa`、開発版なら `miopa@dev` を指定します。

GitHub Actions でのアーカイブとメタデータの保存期間は7日間です。プッシュやタグの作成だけで外部に配信されることはありません。

配布担当者が手動で実行する **Publish Miopa** の既定の操作は `verify` です。開発版は `develop` で `development` を選び、GitHub にプレリリースとして登録します。

正式版を更新するときは `main` で `publish` を選びます。初回公開用の操作は `bootstrap` です。ワークフローが GitHub に正式版を公開し、承認後に同じアーカイブを取得してハッシュ値を再確認してから npm に送ります。初回の設定や再試行の方法は[配布担当者向けの手順](https://github.com/iwizsophy/miopa/blob/main/RELEASING.md#日本語)を参照してください。

## プロジェクトへの参加

不具合を報告したり変更を提案したりする場合は、[貢献ガイド](./CONTRIBUTING.md#日本語)を参照してください。脆弱性の報告先は[セキュリティポリシー](./SECURITY.md#日本語)、参加者の言動についての相談先は[行動規範](./CODE_OF_CONDUCT.md#日本語)に記載しています。各バージョンの変更内容は [GitHub Releases](https://github.com/iwizsophy/miopa/releases) で確認できます。

## ライセンス

Miopa 本体のコードとドキュメントには [MIT ライセンス](./LICENSE)を適用します。依存パッケージと Miopa が配信するパッケージには、それぞれのライセンスが適用されます。実行時に直接使う依存パッケージは[第三者の著作権表示](./THIRD-PARTY-NOTICES.md)で確認してください。配布用のアーカイブには `LICENSE` を同梱しています。
