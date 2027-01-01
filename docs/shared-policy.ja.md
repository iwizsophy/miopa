# 共有ポリシー

[Miopa](../README.ja.md) · [English](./shared-policy.md) · [コマンド一覧](./cli.ja.md) · [設計方針（英語）](../POLICY.md#design-decisions)

開発者の端末や CI で、GitHub に置いた一つのポリシーを使います。配布元を指定できるリポジトリと Miopa の起動設定を保護してください。設定を書き換えたり Miopa を経由せずに取得したりできる環境では、ルールを適用できない場合があります。

- [GitHub で取得ルールを共有する](#github-で取得ルールを共有する)
- [共有ポリシーに署名する](#共有ポリシーに署名する)
- [GitHub Releases の配布設定を共有する](#github-releases-の配布設定を共有する)
- [GitHub Releases から配布設定案を作る](#github-releases-から配布設定案を作る)
- [配布前に互換性を確認する](#配布前に互換性を確認する)
- [共有ポリシーの変更をマージ前に確認する](#共有ポリシーの変更をマージ前に確認する)
- [複数のプロジェクトへの影響をまとめて調べる](#複数のプロジェクトへの影響をまとめて調べる)
- [配信を停止する前に利用中のプロジェクトを調べる](#配信を停止する前に利用中のプロジェクトを調べる)
- [社内パッケージの配信をバージョンごとに止める](#社内パッケージの配信をバージョンごとに止める)
- [端末に配信停止が反映されたか確認する](#端末に配信停止が反映されたか確認する)
- [更新の失敗から復旧する](#更新の失敗から復旧する)
- [許可リストも共有する例](#許可リストも共有する例)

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

各端末の `miopa.config.json` に次の `sharedPolicy` を追加し、`repository` を実際のリポジトリ名に置き換えます。非公開リポジトリでは [GitHub の認証](./github-releases.ja.md#非公開リポジトリへのアクセスを設定する)を設定し、**Contents** の読み取り権限を付けてください。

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

### 端末ごとに設定する項目

Miopa は既定で [GitHub Contents API](https://docs.github.com/en/rest/repos/contents#get-repository-content) を使い、HTTPS で指定のリポジトリに接続します。リダイレクトは拒否します。信頼する公開鍵はポリシーとは別に配布してください。

| `sharedPolicy` の項目 | 指定方法 |
| --- | --- |
| `repository` | GitHub.com の所有者とリポジトリ名を `owner/repo` の形式で指定します。 |
| `path` | リポジトリのルートからの相対パスです。既定値は `miopa.policy.json` です。 |
| `ref` | 省略すると既定のブランチを使います。コミットを固定すると新しいリビジョンは自動では反映されません。 |
| `refreshMinutes` | 更新間隔は 1～60 分の整数です。既定値は 5 分です。 |
| `maxAgeHours` | 最後に確認に成功してから保存内容を使える時間を 1～72 時間の整数で指定します。既定値は 24 時間です。オフラインでは延長しません。 |
| `keepLatest` | 共有するパッケージごとに残す件数です。1 以上の整数で指定します。既定値は 3 件です。 |
| `trustedKeys` | Ed25519 の公開鍵を DER 形式の SPKI（SubjectPublicKeyInfo）から Base64 に変換し、重複なく一つ以上配列に入れます。鍵を登録するだけなら検証の影響を調べられます。 |
| `requireSignature` | `true` なら登録した公開鍵のいずれかで検証できる署名が必要です。既定値は `false` です。 |
| `requireAttestation` | `true` なら共有する全パッケージの GitHub Releases の証明が必要です。既定値は `false` です。個別に必須にした設定も適用します。端末だけで指定した配布元には個別の設定を使います。 |

`path` と `ref` には英数字、ピリオド、アンダースコア、ハイフンを使い、階層をスラッシュで区切ります。空の要素、`.`、`..` は使えません。ポリシーは BOM なしの UTF-8 の JSON で、上限は 1 MiB です。キーを重複させず、`schemaVersion` は 1、`revision` は 1 以上の整数にします。上限は JavaScript の `Number.MAX_SAFE_INTEGER` です。期限を固定する場合は最上位に `"expiresAt": "2030-01-01T00:00:00Z"` のように指定し、期限前にリビジョンを増やして更新します。

### 共有ポリシーとローカルのルール

- 共有の許可リストがあれば `through` と `record` を含む全モードで適用します。`enforce` にはローカルの許可リストも必要です。両方で許可したバージョンだけを取得できます。配布元や固定したハッシュ値が競合すると、Miopa は設定を受け付けません。
- `sharedPolicy` を設定すると、`packageSources` の指定がなくても、Miopa は書き込み、`npm audit` による依存関係の送信、未対応の形式の読み取りを HTTP `403` で拒否します。
- 公開 npm ではどちらかの緊急ブロックリストに該当するバージョンを拒否します。待機期間はそのバージョンに適用するもののうち最長の期間です。例外は指定した側の待機期間だけを免除します。
- 共有ポリシーと端末の両方で OSV の検査を有効にした場合、Miopa は `warn` よりも `block` を優先します。データベースの更新間隔と有効期間には、それぞれ短い方を採用します。共有ポリシーだけで OSV を有効にした場合、既定では取得履歴を保存しません。
- Miopa は起動時と、その後は `refreshMinutes`（1〜60 分）ごとに更新を確認します。一時的な通信障害の際は、最後に確認してから `maxAgeHours`（1〜72 時間）を過ぎるまで検証済みの内容を使えます。共有ポリシーに `expiresAt`（UTC）があれば、早い方の期限を適用します。
- 権限の喪失、期限切れ、不正な内容を検出すると、Miopa は起動を中止します。起動中なら配信を停止して HTTP `503` を返します。`revision` を戻した場合や増やさずに内容を変更した場合も同様です。権限を復旧するか、`revision` を増やして修正版を登録してから `miopa update-policy` を実行してください。
- 起動中のサーバーはキャッシュが消えても、最後に受け入れた `revision` とファイルのハッシュ値を記憶しています。再起動後も古い内容への差し戻しを検出できるように、共有ポリシーのキャッシュを残してください。

`doctor`、`check`、`explain`、`scan`、`import`、`refresh` は通常、手元に保存した共有ポリシーを使います。`doctor --check-github` と `doctor --setup` は GitHub 上の共有ポリシーを読み、`check --policy-file` は指定した候補を使います。`check` に `--check-github` だけを付けた場合、GitHub で確認するのはリリースの配布状況です。`--preview-verification` を指定すると、共有ポリシーも GitHub から取得します。`diff` は共有ポリシーを取得せず、手元の設定で参照先や確認間隔の変更を調べます。[更新の失敗から復旧する手順](#更新の失敗から復旧する)も参照してください。

Miopa はスコープと個別のパッケージ名が重なる場合も、配布元の指定を照合します。ハッシュ値と取得 URL の確認方法は[許可リストと固定値](./allowlist.ja.md)を参照してください。

## 共有ポリシーに署名する

配布担当者は Ed25519 の鍵を用意します。次の例では Node.js で秘密鍵をファイルに保存し、公開鍵だけを画面に表示します。秘密鍵はリポジトリの外に置き、署名する人だけが読めるようにしてください。開発者の PC や検証用の CI に秘密鍵を配る必要はありません。

リポジトリの外に専用のディレクトリを作り、そこで一度だけ実行します。Windows ではアクセス許可（ACL）も確認してください。既存の `policy-private.pem` は上書きしません。

```sh
node -e "const {privateKey,publicKey}=require('node:crypto').generateKeyPairSync('ed25519');require('node:fs').writeFileSync('policy-private.pem',privateKey.export({type:'pkcs8',format:'pem'}),{flag:'wx',mode:0o600});console.log(publicKey.export({type:'spki',format:'der'}).toString('base64'))"
```

次の例では、配布担当者が `company/npm-policy` のルートで `miopa.policy.json` に署名します。リポジトリ名と鍵のパスは実際の値に置き換えてください。`<public-key>` には DER 形式の公開鍵（SPKI）を Base64 で表した文字列を指定します。

```sh
miopa policy validate --file miopa.policy.json
miopa policy sign --repository company/npm-policy --key ../private/policy-private.pem
miopa policy verify --repository company/npm-policy --public-key "<public-key>"
```

`sign` は同じフォルダーに `miopa.policy.json.sig` を作ります。同名のファイルがあれば上書きしません。再署名の前に古い署名を別の場所に移してください。手元のファイル名と公開先が異なる場合は、`sign` と `verify` の両方に `--file next.json --path config/team.json` のように指定します。この場合は `next.json` と `next.json.sig` をそれぞれ `config/team.json` と `config/team.json.sig` として同じコミットで公開します。

Miopa はリポジトリ名、公開先のパス、本文のバイト列を照合します。署名後に空白や改行コードが変わっても検証に失敗します。Git が改行コードを変換しないように、署名する前に `.gitattributes` に `miopa.policy.json -text` などを指定してください。`policy validate`、`policy diff`、`--policy-file` だけでは署名を検証できません。

署名する内容は UTF-8 の `miopa-policy-v1`、小文字の `owner/repo`、大文字と小文字を区別する公開先のパス、変更を加えていない本文です。各項目を一つの LF で区切ります。署名ファイルには Ed25519 の署名を Base64 で記載します。必要なら末尾に LF または CRLF を一つだけ付けられます。コミットは署名対象に含みません。

`sign` と `verify` は `--json` に対応し、文書の書式と期限も確認します。リポジトリへの接続、端末にあるリビジョン履歴の確認、稼働中のサーバーへの反映は行いません。

### 検証を必須にする手順

1. 管理者は共有ポリシーとは別の経路で公開鍵を配り、各端末の `miopa.config.json` で `sharedPolicy.trustedKeys` に公開鍵を配列で登録します。この段階では署名は任意です。
2. [検証を必須にした場合の影響](./verification.ja.md#検証を必須にした場合の影響を調べる)を確認します。問題がなければ `sharedPolicy.requireSignature` を `true` に設定し、Miopa を再起動します。保存済みのポリシーを使う端末では接続できるうちに `miopa update-policy` で署名付きのポリシーを取得してください。
3. 鍵を切り替えるときは新しい公開鍵と古い公開鍵を両方とも登録して再起動します。配布担当者が新しい鍵で署名した後、各端末で共有ポリシーを更新します。最後に古い公開鍵を削除して再起動してください。本文が完全に同じなら、署名だけを更新しても `revision` を増やす必要はありません。

署名が必須の場合、Miopa は [`ref` が指すコミットを特定](https://docs.github.com/en/rest/commits/commits#get-a-commit)し、同じコミットから本文と署名を取得します。署名がない場合や検証に失敗した場合は配信を停止します。一時的な通信障害の際に保存内容を使えるのは、現在の公開鍵で再検証でき、`maxAgeHours` と `expiresAt` のどちらの期限も過ぎていない場合だけです。古い鍵を削除すると、その鍵で署名したキャッシュは使えません。

## GitHub Releases の配布設定を共有する

共有ポリシーに `githubReleases` を追加すると、開発者が端末ごとに配布元を指定する必要がなくなります。次の例で GitHub Releases から取得するのは `@team/widget` の 1.x の安定版です。ほかの `@team` パッケージも外部のレジストリに問い合わせないように、スコープ全体に `local` を指定しています。

共有設定の各パッケージで `requireAttestation` を有効にすると、そのパッケージの[リリース証明](./github-releases.ja.md#github-のリリース証明を検証する)が必須になります。各端末の `sharedPolicy.requireAttestation` を `true` にすると、共有設定の全パッケージで検証が必須になります。どちらか一方で必須にすれば、もう一方で無効にすることはできません。端末で個別に指定した配布元にはその端末の `githubReleases` で `requireAttestation` を設定してください。共有ポリシーの署名とリリース証明は個別に設定でき、既定ではどちらも任意です。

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

Miopa は次の定期更新で、共有ポリシーに追加したパッケージと配布設定を変更したパッケージだけを同期します。配布設定が変わらず `onDemand` が `false` のパッケージは、再起動するまで新しいバージョンを取り込みません。端末で保持件数を変更した場合も再起動が必要です。

手動登録から移行する場合は Miopa を停止し、設定ファイル名に `.imports` を付けたディレクトリをバックアップします。`registration.json` のパッケージ名を確認し、該当するディレクトリをアーカイブごと `.imports` の外に移してください。中にバックアップを残すと起動できないことがあります。

`keepVersions` の順番や重複だけが変わっても同期は行いません。配布設定を変更しても GitHub の再試行までの待ち時間は変わりません。配布設定の廃止時は[名前を予約したままにする手順](./internal-packages.ja.md#配布を終了したパッケージの名前を保護する)を確認してください。

## GitHub Releases から配布設定案を作る

```sh
miopa policy add github company/framework-core --version-range "2.x" --package @framework/core --keep-latest 5 > next.policy.json
miopa policy validate --file next.policy.json
```

Miopa は指定範囲の最新の安定版を選び、添付されたメタデータを GitHub のファイル情報と照合します。アーカイブ本体はダウンロードしません。パッケージ名はメタデータから読み取り、ファイル名が `core-2.1.0.tgz` なら `core-*.tgz` を提案します。`onDemand` は `true` に設定します。

`--require-attestation` を追加すると、Miopa は選んだリリースの証明を検証し、設定案に `"requireAttestation": true` を追加します。過去のバージョンの証明は生成時に検証しません。利用予定の設定で `miopa doctor --check-github --preview-verification` を実行してください。

名前も照合する場合は `--package` を指定します。複数のアーカイブがある場合やパターンを推定できない場合は、`--asset-pattern "core-*.tgz"` で対象を一つに絞ってください。

同じリポジトリに既存の配布設定があれば、Miopa は両方の設定に該当する過去の安定版も調べます。タグや添付ファイルを一つに絞れない場合や、別のパッケージと同じ `.tgz` を選ぶ場合は設定案を出力しません。予約の解除と競合した場合や、処理中にポリシーの有効期限が切れた場合も同様です。

Miopa は `miopa.policy.json` の次のリビジョンを標準出力に書き出します。既定のファイルがなければ初版を作ります。`--file` で入力を指定する場合は既存のファイルを使ってください。元のファイルを上書きしないよう、別のファイルに出力します。配布元とパターンを確認し、作業ツリーに反映してから `miopa policy diff` で変更点を確認してください。終了コードは成功時が `0`、失敗時が `2` です。エラーは標準エラー出力に表示します。

`--keep-latest 5` を指定すると、端末用の設定例が標準エラー出力に表示されます。適用するには端末の `miopa.config.json` にある `sharedPolicy` に `"keepLatest": 5` を追加してください。保持件数は共有ポリシーの全パッケージに適用されます。

既存のファイルと対象のパターンを明示する例です。配布物の名前が `core.tgz` のように固定されている場合は、同じ名前を提案します。アーカイブ本体は[公開前に検査](./github-releases.ja.md#リリースにメタデータを添付する)してください。

```sh
miopa policy add github company/framework-core --version-range "2.x" --package @framework/core --asset-pattern "core-*.tgz" --file miopa.policy.json > next.policy.json
miopa policy validate --file next.policy.json
```

## 配布前に互換性を確認する

Miopa 0.15.0 は `requireAttestation` を認識できず、値が `false` でもポリシーを受け付けません。配布担当者は新しい CLI で次のコマンドを実行してください。比較対象には開発者の端末と CI で使っている Miopa のうち、最も古いバージョンを指定します。

```sh
miopa --version
miopa policy validate --file ./miopa.policy.json --min-client 0.15.0 --json
miopa doctor --upgrade --from 0.15.0 --server-dir ../gate --policy-file ./miopa.policy.json --projects ./miopa.projects.json --json
```

- `policy validate --min-client` は配布予定のポリシーだけを調べます。`--min-client` を省略すると、従来どおりポリシーを検証します。
- `doctor --upgrade` は端末の設定と共有ポリシーを調べます。既定では現在のディレクトリから設定を読みます。別の場所を指定するには `--server-dir` または `--config` を使います。サーバー用のディレクトリが存在しない場合は `UNCONFIRMED` になります。ディレクトリに設定ファイルがなく、ファイルの指定もなければ、既定の設定を使います。共有ポリシーを使っている場合は、現在の署名要件と有効期限を満たす保存済みのポリシーを読みます。
- `--policy-file` を指定すると、保存済みのポリシーに代えて、配布予定のファイルの形式、有効期限、端末の配布設定との競合を調べます。端末や共有ポリシーで以前に予約したパッケージ名も照合します。診断で予約の記録は変わりません。候補ファイルの署名は `policy verify` で別途検証してください。
- ロックファイルも調べるには、`--project <dir>`、`--lockfile <path>`、[`--projects <path>`](#複数のプロジェクトへの影響をまとめて調べる) のいずれかを指定します。一覧内の相対パスは一覧ファイルの場所が基準です。

診断は端末内で完結します。Miopa は旧版や npm、pnpm を実行せず、ファイルを変更しません。取得やインストールの成否は診断の対象外です。

| 検出する項目 | 必要な Miopa のバージョン |
| --- | --- |
| 端末の `sharedPolicy.trustedKeys`、`sharedPolicy.requireSignature`、`sharedPolicy.requireAttestation` | 0.16.0 |
| 端末の設定や共有ポリシーの `githubReleases.<name>.requireAttestation`。`false` も対象 | 0.16.0 |
| pnpm の起動用とプロジェクト用に分かれた二つの文書、`settings.integrityTarget: tar`、各パッケージの `resolution.revision`。値が 0 の場合も対象 | 0.16.0 |

比較対象は `0.15.0`、`0.16.0`、`0.17.0`、`0.18.0`、`0.19.0`、`0.20.0`、実行中の CLI のバージョンです。先頭の `v` や範囲指定は使えません。

- `COMPATIBLE`（終了コード 0）なら、指定したバージョンは検出した項目に対応しています。
- `INCOMPATIBLE`（1）なら、先に開発者の端末と CI の Miopa を更新してください。再診断してから設定やポリシーを配布します。
- 比較対象にないバージョンや、読み取れない入力があれば `UNCONFIRMED`（2）を優先します。引数の誤りも終了コード 2 です。

JSON の `clientVersion` は実行中のバージョン、`baseline` は比較対象です。`checks` で入力元、該当するプロジェクト名やリビジョン、`features` にある設定の位置と理由を確認できます。問題があれば `error` と `actions` を確認してください。`requiredVersion` が `null` なら表の項目は検出されていません。これより古いバージョンでの動作は保証しません。

### CI で使うコマンドの互換性を調べる

```sh
miopa doctor --upgrade --from 0.17.0 --project . --require-command "check --offline --require-local" --require-command "cache prepare --plan --until" --json
```

`--require-command` はコマンドごとに指定します。コマンド名とオプション名をまとめて引用符で囲んでください。先頭の `miopa` は省略できます。オプションの値、ファイル名、位置引数、インストール手順を区切る `--` 以降は書きません。例えば `"run --allow-cached-github"` と指定します。Miopa は入力された文字列を実行せず、引数の値も検査しません。この指定を省くと、従来どおり設定やファイルの形式だけを調べます。

この例の二つのコマンドには 0.18.0 が必要です。0.17.0 で設定を読めても、コマンドの判定は `INCOMPATIBLE` になります。`checks` のうち `source` が `command` の項目には、指定順に 1 から始まる `index` が付きます。判定できた項目では `command` にコマンド名とオプション名が入り、`features` の `CLI_COMMAND` と `CLI_OPTION` で必要なバージョンを確認できます。`requiredVersion` はすべての検査項目のうち最も新しい要件を示します。未知のコマンドや併用できないオプション、対象外の書式では入力を表示せず `UNCONFIRMED`（2）を返します。

対象は `check`、`diff`、`run`、`doctor`、`doctor --upgrade`、`cache list/prepare/verify/prune/repair`、`release verify/impact`、`policy validate/diff/sign/verify`、`generate-metadata`、`generate-allowlist`、`status`、`miopa --version` です。`/` で区切ったサブコマンドからは一つだけ選びます。比較対象の最も古いバージョンは 0.15.0 です。ポリシーの署名と検証には 0.16.0、`cache prepare` と `check --stats` には 0.17.0 が必要です。`release verify --published` と `doctor --upgrade --require-command` を使うには 0.19.0 以降が必要です。

## 共有ポリシーの変更をマージ前に確認する

共有ポリシーのリポジトリで次のコマンドを実行します。既定のファイル名は `miopa.policy.json` です。別の場所にある場合は `--file <path>` で指定してください。

```sh
miopa policy validate
miopa policy diff --base origin/main
miopa policy diff --base origin/main --lockfile ../app/package-lock.json --json
```

`validate` の検査対象は手元のファイルの書式と有効期限です。`diff` はローカルにある Git の基準コミットと比較して、`revision` の更新漏れや配布元の変更、許可済みのバージョンに対するハッシュ固定の追加・変更・解除、取得制限の緩和などを検出します。改行を変えただけでも `revision` を増やしてください。

`--lockfile` に npm または pnpm のロックファイルを指定すると、同じ依存関係について変更前後で判定が変わるものを表示します。`ALLOW` は共有ルールで許可、`BLOCK` は拒否、`REVIEW` は配布元の変更や追加の確認が必要なことを示します。どちらのコマンドも通信せず、サーバーのキャッシュを変更しません。

共有ポリシーでリリース証明を必須にすると、対象のバージョンの判定は `ALLOW GitHub` から `REVIEW GitHub attestation` に変わります。`--projects` を使うと、どのプロジェクトがそのバージョンを使っているか分かります。実際の証明は導入先で `miopa check --preview-verification` を実行して確認してください。

終了コードは指摘がなければ `0`、変更の確認が必要なら `1`、入力が不正な場合や比較できない場合は `2` です。どちらも `--json` に対応しています。JSON では `revision`、`expiresAt`、`exitCode` を確認できます。単一の比較結果には `baseRevision`、`reviews`、`impact` も含まれます。

`validate` には Git リポジトリは不要です。`diff` を CI で使う場合は基準コミットを含む履歴を取得してください。新規ファイルは確認の対象です。候補の欠落や期限切れはエラーになります。比較元の期限が過ぎていても更新できます。比較元の許可リストのキーに大文字が残っている場合は、Git で変更内容を確認し、小文字に統一してリビジョンを増やし、候補を検証します。

出力にレジストリの URL とハッシュ値は含めません。値は Git の差分で確認します。ローカルの許可リスト、クライアントの設定、直接指定した URL、ワークスペースへのリンク、同梱された依存先は比較の対象外です。配布物が存在するかどうかは別途確認してください。

## 複数のプロジェクトへの影響をまとめて調べる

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

一覧は 1 MiB 以下の UTF-8 の JSON です。`projects` 配列に `name` と `lockfile` だけを持つ項目を一つ以上入れます。表示名には文字、結合文字、数字、先頭と末尾を除く空白、`._@-` を使えます。Unicode の正規化と小文字への変換後に名前が重複しないようにしてください。絶対パス、ドライブ名、URL、JSON キーの重複は認めません。

`--projects` では最上位の `impact` に代えて `projects` と `summary` を返します。`CHANGED` の `impact` には判定の差分が入り、`UNCHANGED` では空になります。`ERROR` の場合はエラーの内容を表示します。集計項目は `total`、`affected`、`newlyBlocked`、`errors` です。端末の設定も含めて調べるには[インストール前の検証](./verification.ja.md)を行います。

## 配信を停止する前に利用中のプロジェクトを調べる

```sh
miopa release impact @team/widget@1.4.2 --projects ./miopa.projects.json --json
```

調査対象には `@team/widget@1.4.2` のように安定版のバージョンを一つ指定してください。Miopa は上記と同じプロジェクト一覧を使い、間接依存や別名の参照先も含めて、ロックファイルからパッケージ名とバージョンが一致するものを探します。通信やファイルの削除は行いません。

一致したプロジェクトは `IMPACT`、レジストリ経由の依存先に一致するものがなければ `OK` です。ロックファイルだけでは実際の配布元を特定できません。`IMPACT` と表示されたプロジェクトでは配信を止める前に取得先を確認してください。調査対象は一覧に含めたプロジェクトに限ります。

終了コードは該当なしが `0`、該当ありが `1` です。ロックファイルを確認できない場合は `UNKNOWN` としてほかの結果も表示し、終了コード `2` を返します。入力に誤りがある場合も `2` です。

## 社内パッケージの配信をバージョンごとに止める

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

### 停止の影響と復旧候補

比較結果には `VERSION_SUSPENDED`、`VERSION_RESUMED`、`SUSPENSION_REASON_CHANGED` が表示されます。新たに拒否される場合の判定は `BLOCK suspended` です。停止理由そのものは差分や HTTP 応答には含めません。停止した手動登録アーカイブが索引に残っている場合、そのファイルへの直接の要求には HTTP 403（`MIOPA_VERSION_SUSPENDED`）を返します。一覧が空の場合や GitHub の取得 URL を特定できない場合は HTTP 404 を返します。

停止した場合に影響を受けるプロジェクトを調べるには `release impact` に `--policy-file` を付けてください。共有ポリシーを編集する前でも試せます。共有ポリシーで `local` に割り当てたパッケージはプレリリースのバージョンも指定できます。変更案がある場合は `policy diff` で停止や解除による判定の違いをオフラインで確認できます。

`release impact` で GitHub Releases を使う場合は、指定したポリシーの配布元を確認してから実行してください。Miopa は該当するパッケージのリリース一覧と添付ファイルの一覧を取得します。リリース証明が必須なら証明と添付メタデータを照合できたバージョンだけを復旧候補にします。アーカイブ本体はダウンロードしません。

結果の `recovery` にはロックファイルから分かる依存経路と対応案が入ります。例えば `^1.0.0` の条件で `1.4.2` に固定している場合、`1.4.1` が代替候補に挙がっても、元のロックファイルでは引き続き `1.4.2` が必要です。

`satisfiesRange` が `false` なら依存条件や親パッケージの更新が必要です。この項目がなければ元の指定を確認してください。開発者は候補を検証し、必要に応じて依存条件を変更します。ロックファイルを作り直して `miopa check --fresh-github` を実行してください。Miopa がロックファイルを書き換えることはありません。

GitHub での確認が完了しなかった場合、Miopa は該当するプロジェクトと `recoveryError` を表示し、終了コード `2` を返します。

各端末の Miopa は次の定期更新で共有ポリシーを適用します。停止したバージョンは一覧と `latest` の候補から外れます。`keepVersions` や `onDemand` が有効でも、以前の URL や手元のアーカイブを使って停止したバージョンを取得することはできません。Miopa は許可されたほかのバージョンを引き続き配信し、公開 npm には問い合わせません。

オフラインの端末では有効期限内に限り以前のルールが適用されます。Miopa はインストール済みのファイルや npm と pnpm のキャッシュを回収できません。

配信を再開するには対象のバージョンを `suspendedVersions` から削除します。停止対象がなくなったらパッケージ名の項目も削除します。変更のたびに `revision` を増やしてください。GitHub Releases を使う場合は停止中に配布元を変更しても、Miopa が GitHub で再確認するまで配信を再開できません。内容を修正した場合は新しいバージョンで公開してください。

結果の `simulation: true` と `policyRevision` を確認してください。依存経路はロックファイルから分かる最短経路の一つで、上限は 64 パッケージです。npm v1 の `requires` と上位にまとめた依存先もたどり、pnpm ではピア依存が異なるものを区別します。元の条件が分からないときは対象だけを表示することがあります。停止中のバージョンを除き、範囲に合う最新の候補を優先します。候補の提示だけでは本体や間接依存、ピア依存の検査は完了しません。

停止すると同じ設定で過去に使った配布元についても該当する本体、メタデータ、オフラインでの利用許可を削除します。差し替えを検出するためにハッシュ値の履歴は残します。停止理由だけを編集しても起動時だけ取得する配布物の再同期は行いません。

## 端末に配信停止が反映されたか確認する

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

`status` は数値のループバックアドレスで稼働状況を調べます。診断によって期限は延長されません。`delivery` は `ACTIVE`、`REFRESH_DUE`、`SUSPENDED`、`UNCONFIRMED` のいずれかです。`policy.state` は共有設定がない場合は `NONE`、キャッシュが使えない場合は `UNAVAILABLE` です。`appliedRevision`、`appliedSuspensions`、`checkedAt`、`validUntil` は稼働中のサーバー、`cachedRevision`、`cachedAt`、`cachedUntil` は保存済みの情報です。GitHub での取得可否は `miopa check --check-github` で確認します。

## 更新の失敗から復旧する

リクエストには処理開始時のポリシーを適用します。共有設定の更新時はまとめて切り替えます。端末側の許可リスト、認証情報、手動登録したアーカイブを変えたときは再起動してください。`miopa update-policy` は保存済みの内容を更新します。すぐに反映するには Miopa を再起動します。

ポリシーは利用者のキャッシュの `miopa/policies` に保存します。設定ファイルのパス、リポジトリ、文書のパス、`ref` ごとに独立しています。`MIOPA_POLICY_CACHE_DIR` に絶対パスを指定して変更できます。保存先を非公開に保ち、復旧の際に自動で削除しないでください。更新が重なると Miopa は遅れて届いた応答を破棄して一度だけ再試行し、競合が続けば中止します。

- 通信障害、API の利用制限、GitHub 側の障害では有効期限内の検証済みデータを使えます。手動更新は失敗を報告します。
- 権限の喪失、ファイルの欠落、不正な応答、期限切れ、リビジョンの差し戻しがあれば、起動を中止するか配信を止めて HTTP 503（`MIOPA_POLICY_UNAVAILABLE`）を返します。拒否した応答の後はオフラインでも再利用できません。権限を確認し、必要なら承認済みの内容を新しいリビジョンで公開します。次の確認に成功すると配信を再開します。
- 診断用のキャッシュがない場合は同じ設定で `miopa update-policy` を実行します。オンラインでのシミュレーションだけでは保存内容を更新しません。

## 許可リストも共有する例

共有先の承認権限を管理し、配布元やハッシュ値の変更を確認してください。この例は社内スコープを予約し、指定した公開パッケージを拒否します。レジストリからは一つのバージョンだけを許可します。

```json
{
  "schemaVersion": 1,
  "revision": 1,
  "packageSources": { "@company/*": "local" },
  "security": {
    "denylist": { "example-blocked": "1.0.0" },
    "releaseAge": { "minimumDays": 3 }
  },
  "allowlist": {
    "packages": {
      "@types/node": {
        "generated": [
          {
            "kind": "pin",
            "value": "24.12.2",
            "integrity": "sha512-A1sre26ke7HDIuY/M23nd9gfB+nrmhtYyMINbjI1zHJxYteKR6qSMX56FsmjMcDb3SMcjJg5BiRRgOCC/yBD0g=="
          }
        ]
      }
    }
  }
}
```

間接依存も含め、ほかのバージョンは取得できません。配布元と公開 npm のルールだけを共有するには `allowlist` を省略してください。`local` を指定した名前にはローカルファイル、手動登録または GitHub Releases の設定が必要です。

次の例では端末の `miopa.config.json` で `record` を指定し、共有の許可リストだけを使います。信頼できるディレクトリに設定を置き、リポジトリ名を置き換えてください。

```json
{
  "mode": "record",
  "sharedPolicy": {
    "repository": "company/npm-policy",
    "path": "miopa.policy.json",
    "ref": "main",
    "refreshMinutes": 5,
    "maxAgeHours": 24
  }
}
```

サーバーのディレクトリで次のコマンドを実行します。起動時にも更新を試みるため、起動するだけなら最初のコマンドは省略できます。

```sh
miopa update-policy
miopa start
```

[許可リストの作成手順](./allowlist.ja.md#共有ポリシーに固定値を登録する)も参照してください。
