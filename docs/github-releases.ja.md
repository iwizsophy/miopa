# GitHub Releases からの配布

[Miopa](../README.ja.md) · [English](./github-releases.md) · [コマンド一覧](./cli.ja.md)

非公開リポジトリでは最初に[認証を設定](#非公開リポジトリへのアクセスを設定する)してください。利用側は端末で設定するか、[配布設定を共有](./shared-policy.ja.md#github-releases-の配布設定を共有する)します。配布担当者は[公開前にファイルを検査](#リリースにメタデータを添付する)できます。保存容量や復旧については[キャッシュの手順](./cache.ja.md)を参照してください。

- [GitHub Releases のパッケージを起動時に取り込む](#github-releases-のパッケージを起動時に取り込む)
- [インストール時に必要なバージョンを自動で取得する](#インストール時に必要なバージョンを自動で取得する)
- [GitHub のリリース証明を検証する](#github-のリリース証明を検証する)
- [リリースにメタデータを添付する](#リリースにメタデータを添付する)
- [配布状況を確認してメタデータを再取得する](#配布状況を確認してメタデータを再取得する)
- [配信停止とキャッシュの削除](#配信停止とキャッシュの削除)
- [非公開リポジトリへのアクセスを設定する](#非公開リポジトリへのアクセスを設定する)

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
| `keepLatest` | 指定範囲で取得したバージョンを新しい順に何件残すか。既定値は3、最小値は1。`keepVersions` に該当するバージョンは別枠 |
| `keepVersions` | 件数にかかわらず取得して残す版。個別のバージョンや範囲を配列で指定でき、既定値は `[]` |
| `onDemand` | インストール時にも GitHub から取得する場合は `true`。既定値は `false` |
| `requireAttestation` | [リリース証明の検証](#github-のリリース証明を検証する)を必須にする場合は `true`。既定値は `false` |
| `revalidateIntervalMinutes` | 保存済みのバージョンを GitHub で再確認する間隔。0〜5 分の整数で、既定値は 5。0 なら要求のたびに確認 |
| `offlineGraceHours` | 最後に GitHub で確認できた時点からオフラインで使える時間。0〜72 時間の整数で、既定値は 72。0 ならオフラインでは配信しない |

たとえば、初回起動の時点で 1.4.0、1.4.1、1.4.2 が公開済みなら、1.x から取得するのは 1.4.2 だけです。後日 1.4.3 が公開されると、次の起動で取得します。起動時に過去の特定のバージョンも取得するには、そのバージョンを `keepVersions` に追加してください。

npm の `latest` は手動で登録したバージョンや `keepVersions` の対象も含め、配信できる安定版のうち最も新しいものを指します。利用側でも 1.x に限定するには、`npm install @company/tool@1.x` と指定してください。

配布元ではリリースのタグを `v1.4.2` または `1.4.2` の形式で付けます。Miopa は下書きとプレリリースを除き、GitHub が示す SHA-256 とアーカイブ内のパッケージ名・バージョンを照合します。非公開リポジトリを使う場合は、起動前にアクセスを設定してください。[非公開リポジトリへのアクセスを設定する](#非公開リポジトリへのアクセスを設定する)

ローカルの設定でそのスコープをレジストリに割り当て、共有ポリシーで配布元を固定していない場合は、`packageSources` に `"@company/tool": "local"` を追加してください。この個別指定がなければ、Miopa は起動時に配布元の競合を報告します。

ローカルのパッケージだけを既定の `enforce` モードで配信するには、`miopa.allowlist.json` に `{"packages": {}}` を記述し、`miopa start` を実行します。利用側の `.npmrc` に `registry=http://127.0.0.1:4873/` を設定すると、`npm install @company/tool` で取得できます。`miopa doctor @company/tool` では配布元を確認できます。

Miopa は初回起動からその名前の配布元をローカルに固定します。更新に失敗すると警告を出し、ほかのパッケージの同期を続けます。既定の設定で手元にないバージョンを要求すると、Miopa は npm レジストリに問い合わせずにエラーを返します。

Miopa はアーカイブをプロジェクトの外にあるユーザー別のキャッシュに保存します。保存先を変えるには環境変数 `MIOPA_RELEASE_CACHE_DIR` に絶対パスを指定してください。設定ファイルの場所、パッケージ名、リポジトリ、ファイル名パターンが変わると、Miopa は別のキャッシュを使います。更新に成功すると、Miopa は保持条件から外れたアーカイブを整理します。整理後も元の SHA-256 を残し、同じバージョンの差し替えを検出します。[配信停止とキャッシュの削除](#配信停止とキャッシュの削除)は保持条件に優先します。

## インストール時に必要なバージョンを自動で取得する

起動後に公開されたバージョンやキャッシュにない旧バージョンも使うには、パッケージごとに `onDemand` を `true` にします。起動時に選ぶバージョンは同じです。次の例では、ある依存先が `@framework/core` の 1.x を、別の依存先が 2.x を必要とする場合に、両方をインストールできます。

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
- **ロックファイルからの取得**　新しい配信 URL にはバージョンと SHA-512 が入ります。`npm ci` がその URL を直接要求すると、Miopa は指定されたバージョンだけを取得します。`/@framework/core/-/core-1.6.0.tgz` など npm 標準形式のパスでも、要求が Miopa に届けば取得できます。`/-/miopa-local/` の後にハッシュ値だけを含む URL では複数の候補を照合する場合があります。別の配布元を直接指す URL が残っていないか、`miopa doctor --project ./app --server-dir ./gate` で確認してください。Miopa はロックファイルを書き換えません。
- **保存と再取得**　`keepLatest` は保存するアーカイブの件数を制限します。Miopa は保存対象から外れたバージョンを一覧に載せる前に、GitHub にファイルがあり、サイズと SHA-256 が以前と一致することを確認します。オフラインで必要な旧バージョンは `keepVersions` に指定し、事前に取得してください。取得や検証に失敗しても npm レジストリには問い合わせません。

## GitHub のリリース証明を検証する

配布担当者は公開前に `miopa release verify` でアーカイブとメタデータを照合します。`.tgz` と `.tgz.metadata.json` を両方とも下書きに添付します。次に、[変更不可のリリース](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases)として公開してください。公開後は添付ファイルを追加できません。メタデータが不足していた場合は、新しいバージョンを公開します。

利用者は [`gh release verify`](https://cli.github.com/manual/gh_release_verify) が使える GitHub CLI をインストールし、PATH に追加します。リリース証明を検証するには、公開リポジトリでも [GitHub の認証](#非公開リポジトリへのアクセスを設定する)が必要です。まず[検証を必須にした場合の影響](./verification.ja.md#検証を必須にした場合の影響を調べる)を調べてください。

たとえば `@framework/core` で検証を必須にするには、上の例の `"onDemand": true` と同じ階層に `"requireAttestation": true` を追加し、Miopa を再起動します。[共有する全パッケージ](./shared-policy.ja.md#github-releases-の配布設定を共有する)で検証を必須にする場合は、各端末で `sharedPolicy.requireAttestation` を `true` に設定してください。

Miopa が照合するのはリポジトリ、リリース ID、タグ、タグが指すコミット、両方の添付ファイルの名前と SHA-256 です。メタデータに記録された本体の情報も確認します。証明で確認できるのはリリースとファイルの対応です。ビルドに使ったワークフローやコードの安全性は確認できません。

- `onDemand` も有効にすると、Miopa は起動時や一覧の作成時に証明とメタデータを確認します。最新の安定版や `keepVersions` の対象でも、アーカイブ本体は要求を受けてから取得します。オフラインで使う予定がある場合は、接続できるうちに Miopa 経由で本体を取得してください。
- Miopa は同じリリースと添付ファイルの検証結果を再利用します。オフラインで配信できるのは、検証を済ませた本体のうち利用期限を過ぎていないものだけです。アクセス権を失った場合や配信を停止した場合は、証明があっても配信しません。
- 証明がない場合や照合結果が一致しない場合も、Miopa はそのバージョンを配信せず、公開 npm に問い合わせません。`import` や `--local-dir` に同名のアーカイブがあると別のバージョンでも競合します。検証を必須にする前に、手動で登録したアーカイブを移してください。

## リリースにメタデータを添付する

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

CI では配布先の誤りを検出できるように `--repository` を指定してください。省略すると Miopa が配布設定からリポジトリを判定します。終了コードは成功時に `0`、配布物に不備があれば `1`、引数やポリシー、入力先に誤りがあれば `2` です。`--json` を指定すると、ファイルごとの結果を `packages`、入力エラーを `error` で確認できます。手元の検査だけでは GitHub の権限やアップロードの成否は分かりません。

### 公開したファイルをビルド結果と照合する

配布担当者はアップロードしたファイルをそのまま保管してください。正式版を公開したら、リリースを読み取れるアカウントで次のコマンドを実行します。

```sh
miopa release verify ./dist --tag v1.6.0 --repository company/framework-core --policy-file ./miopa.policy.json --published --json
```

手元の検査で不備が一つでも見つかると、Miopa は GitHub に接続しません。不備のある項目を `FAIL`、残りの項目を `SKIPPED` と表示し、終了コード `1` を返します。

すべての項目が手元の検査に合格すると、Miopa は指定したタグから対象の `.tgz` と `.tgz.metadata.json` を取得します。両方のサイズと SHA-256 を手元のファイルと照合するので、JSON の空白だけを変えても不一致になります。`requireAttestation: true` の場合は[リリース証明](#github-のリリース証明を検証する)も検証します。

利用者のロックファイルは不要です。キャッシュや npm レジストリからの代替取得は行いません。配布対象をすべて調べるにはフォルダーを、一組だけ調べるには `.tgz` を指定します。`--check-dependencies` と `--projects` は公開前に別のコマンドで使ってください。

- **終了コード 0**　指定したすべての組が一致しました。`packages[].published` には `tag`、`releaseId`、`archiveDigest`、`metadataDigest`、`attestationVerified` が入ります。最後の項目が `false` なら、配布設定で証明を必須にしていません。利用者ごとのアクセス権とインストールの成否は別途確認してください。
- **終了コード 1**　正式版のタグがない場合や、`v1.6.0` と `1.6.0` が併存する場合、添付ファイルが一意に決まらない場合、内容や証明が一致しない場合などです。`reasonCode` と `suggestions` を確認し、修正が必要なら新しいバージョンで公開します。
- **終了コード 2**　認証、API の利用制限、通信障害などで検査を完了できません。アクセス権と接続を確認してから再検査してください。非公開リポジトリの 404 応答だけではファイルが消えたとは判定しません。

### 公開前に社内の依存パッケージを確認する

```sh
miopa release verify ./dist --tag v1.6.0 --repository company/framework-core --policy-file ./miopa.policy.json --check-dependencies --json
```

手元の配布物が検証に通ると、Miopa は社内パッケージの依存先をたどります。たとえば、公開予定の `ui` が `core` に依存し、配布中の `core` が必要とする `common` が未配布なら、次のように表示します。

```text
FAIL dependencies @team/ui@3.0.0 -> @team/core@2.1.0 -> @team/common@^1
  GITHUB_RELEASE_MISSING  No matching published release.
  - Check the published stable release and tag with the owner or select an available approved version.
```

`--check-dependencies` または `--projects` を使う際は、信頼できる共有ポリシーを指定し、対象の GitHub リポジトリを読み取れるようにしてください。一つのリポジトリの同じタグで複数のパッケージを配布する場合は、すべての配布物をそろえてフォルダーを指定します。同時に公開する依存先でも、Miopa は公開済みのタグと照合します。たとえば、`1.6.0` と `v1.6.0` が両方あると、どちらから取得するか決められません。

Miopa が問い合わせるのは、依存先やロックファイルで指定したバージョンの確認に必要なリポジトリだけです。配布先の一覧に公開予定と同じタグがあれば、公開済みのアーカイブとメタデータについて、ファイル名、サイズ、SHA-256 を手元のファイルと照合します。違いがあれば `RELEASE_TAG_CONFLICT` を返し、シミュレーションの結果は表示しません。内容を変更する場合は、新しいバージョンで公開してください。手元の検証だけで済む場合や配布先に問い合わせない場合は、タグの競合を検出できません。

- Miopa は共有ポリシーで配布元を指定した `dependencies`、`optionalDependencies`、`peerDependencies` を調べます。npm の別名は参照先を確認します。`peerDependenciesMeta` の `optional` には真偽値を指定してください。文字列の `"false"` は無効です。開発用の依存先や、配布元の指定がない名前は対象外です。ローカルや社内レジストリから取得する依存先は、別途確認してください。
- 新しい端末で取得できる安定版のうち、要求範囲に合う版をすべて調べます。同時に公開する依存先には検証済みの配布物を使い、公開済みの依存先には GitHub Releases の `.tgz.metadata.json` を使います。メタデータのサイズと SHA-256 を GitHub の記録と照合し、パッケージ名、バージョン、アーカイブの情報を確かめます。公開済みの依存先にメタデータがない場合、リリース証明が任意なら `REVIEW`、必須なら `FAIL` です。メタデータの内容に不備があれば `FAIL` です。同時に公開するパッケージのリリース証明は公開後に確認します。
- 候補によって取得できるかどうかが変わる場合は、確認が必要です。実際に使う版は npm や pnpm が決めます。同じ経路で同じ名前とバージョンが再び現れたら、Miopa は `cycle` を表示し、その経路の検査を終えます。ほかの経路の検査は続けます。

JSON の `dependencies` では `dependencyPath` が公開予定のパッケージから各依存先までの経路を示します。経路の各要素でパッケージ名（`name`）と、特定できたバージョン（`version`）を確認できます。依存先には依存の種類（`kind`）と、その段階で任意かどうか（`optional`）も表示します。要求範囲（`range`）と別名（`alias`）は該当する場合に表示します。問題がある場合は、経路の末端から理由コード（`reasonCode`）と対応案（`suggestions`）を確認してください。

必須の依存先に `FAIL` または `REVIEW` がある場合の終了コードは `1` です。任意の依存先を経由した問題は警告（`WARN`）とし、警告だけなら `0` を返します。認証や通信の問題で検証できない場合や、検査の上限を超えた場合は `2` を優先します。上限は依存経路の深さが64段階、依存先の判定が1万件、GitHub から取得するメタデータが合計 32 MiB です。

### 新版の公開で既存のプロジェクトが影響を受けるか調べる

```sh
miopa release verify ./dist --tag v1.6.0 --repository company/framework-core --policy-file ./miopa.policy.json --projects ./miopa.projects.json --json
```

`release impact` と同じ[プロジェクトの一覧](./shared-policy.ja.md#複数のプロジェクトへの影響をまとめて調べる)を用意してください。npm や pnpm のロックファイルのパスは一覧ファイルがあるフォルダーからの相対パスです。`--check-dependencies` と併用できます。

たとえば、あるプロジェクトが `@framework/core@1.5.0` を使い、Miopa が起動時にだけ `1.x` の最新版を取り込むとします。`1.6.0` を公開すると、GitHub に `1.5.0` が残っていても、新しい端末では取得できなくなります。判定は `LOST`、理由は `GITHUB_NOT_SELECTED` です。

旧版も初回起動時に取得するには、`keepVersions` に `1.5.0` を加えます。許可範囲内のバージョンを要求時に取得したい場合は、`onDemand` を有効にする方法もあります。`keepLatest` を増やすだけでは初回起動時の取得対象は増えません。

比較対象は今回配布するパッケージのうち、ロックファイルでレジストリ経由の取得を指定したバージョンです。Miopa は現在のリリース一覧と公開予定のタグを加えた一覧を比較します。どちらも同じポリシーを使い、GitHub の配布物キャッシュが空の状態を想定します。

JSON の `projects[].packages` には固定したバージョン、公開前の判定（`before.status`）、公開後の判定（`after.status`）、変化（`change`）を表示します。問題がある場合は `before` と `after` のそれぞれで、理由と対応案を確認してください。たとえば、公開前から旧版のアーカイブがなく、公開後に起動時の取得対象からも外れる場合、`keepVersions` に旧版を加えるだけでは取得できません。

| 変化 | 意味 |
| --- | --- |
| `LOST` | 公開後に取得できなくなります。影響を受けるプロジェクトの数を `summary.affected` に表示し、終了コード `1` を返します。 |
| `GAINED` / `UNCHANGED` | 新たに取得できるようになるか、引き続き取得できます。 |
| `EXISTING` | 公開前から取得できません。この結果だけなら検査は成功します。 |
| `UNKNOWN` | GitHub で取得の可否を確認できません。ロックファイルを読めない場合も、そのプロジェクトをエラーとして残りの検査を続けます。終了コードは `2` を優先します。 |

`AVAILABLE` は配布設定と添付ファイルの一覧から取得できると判定したことを示します。手元の配布候補はロックファイルにあるハッシュ値のうち、Miopa が対応する最も強い方式で照合します。GitHub の SHA-256 が手元のアーカイブと一致する場合は、公開前の判定にも同じ照合結果を使います。ほかの公開済みアーカイブで照合できるのは SHA-256 だけです。各端末の取得経路やインストールの成否は別途確認してください。どちらのオプションでも、Miopa は npm に問い合わせず、依存先のアーカイブもダウンロードしません。パッケージのスクリプトは実行せず、プロジェクト、ポリシー、Miopa のキャッシュも変更しません。公開後に実際のアーカイブを検証するには、利用するプロジェクトで `miopa check --fresh-github --verify-archives` を実行します。

### 配布済みのリリースにメタデータを追加する

添付ファイルを変更できるリリースが対象です。元の `.tgz` をそのリリースからダウンロードし、`miopa generate-metadata` で JSON ファイルを生成します。リリースには JSON ファイルだけを追加してください。

ファイル名は `.tgz` を含む元の名前に `.metadata.json` を付けたものです。同名のファイルがすでにあり、内容が異なる場合、Miopa は上書きせずに処理を中止します。JSON ファイルの上限は 1 MiB です。アーカイブ内の `package.json` の内容と、アーカイブのファイル名、サイズ、SHA-256、SHA-512 が入るので、配布前に内容を確認してください。

## 配布状況を確認してメタデータを再取得する

`onDemand: true` の場合、Miopa は次の手順でメタデータを取得します。通常のインストールでは更新コマンドは不要です。

- **起動時**　Miopa は指定範囲の最新安定版と `keepVersions` に合うすべての安定版を選びます。リリース証明が必須なら証明とメタデータを検証し、本体は要求を受けてから取得します。証明が任意なら起動時に本体を取得します。
- **一覧の取得時**　Miopa は未取得の JSON ファイルと、変更や破損があったものだけを取得します。JSON ファイルがない場合、リリース証明が必須なら候補から外し、任意なら初回に `.tgz` を調べます。Miopa は取得したメタデータを保存し、再起動後やアーカイブの整理後も再利用します。
- **配信時**　Miopa は要求されたアーカイブの SHA-512 と `package.json` の内容をメタデータと照合します。一致しない場合は配信せず、再起動後も同じ組み合わせを候補から外します。JSON ファイル自体の検証に失敗した場合も、そのバージョンの `.tgz` を代わりに取得することはありません。

npm や pnpm はアーカイブを取得する前に JSON ファイルの依存情報を使います。信頼できる配布者のリポジトリを指定してください。

配布状況をすぐに確認するには、Miopa の起動時と同じ作業フォルダー、設定、キャッシュ、GitHub の認証情報を使います。1行目は `githubReleases` に指定した全パッケージを、2行目は指定したパッケージだけを確認します。どちらか一方を実行してください。

```bash
miopa refresh
miopa refresh @framework/core --config ./miopa.config.json
```

`miopa refresh` はサーバーの起動中も停止中も実行できます。`onDemand: true` の場合は対象範囲の JSON ファイルをすべて取得し直します。リリース証明が任意で JSON ファイルがない場合は、保存済みのアーカイブを調べ、手元になければダウンロードします。`onDemand: false` の場合は保存済みのバージョンだけが対象です。どちらの場合も、リリース証明が必須なら証明とメタデータを再検証します。検証に失敗すると、再検証に成功するまで配信を停止します。

更新に失敗した場合、Miopa は次の条件で削除するものを除いて以前のメタデータを残し、ほかのパッケージの処理を続けます。1件でも失敗すると、コマンドはエラーを返します。

## 配信停止とキャッシュの削除

Miopa は起動時に GitHub で配布状況を確認し、起動後も定期的に確認を続けます。これは `onDemand: false` の場合も同じです。確認間隔が過ぎていれば、バージョン一覧やアーカイブを返す前にも確認します。ロックファイルにある URL への `GET` や `HEAD` も対象です。

- リリースや `.tgz` がなくなると、Miopa はそのバージョンを一覧から外し、本体の配信を止めます。非公開リポジトリでは権限不足でも GitHub が `404` を返すことがあります。そこで Miopa は同じ認証情報でリリース一覧を読み取れるか確認します。
- GitHub がリポジトリへのアクセスを拒否した場合、Miopa は現在の設定で使うキャッシュから、そのリポジトリに属する全バージョンの本体とメタデータを削除します。新しいリリースの取得時に `404` が返るなどしてアクセス権を再確認できない場合は、そのリポジトリから取得したパッケージをすべて配信停止にします。再起動しても、アクセス権を確認できるまで配信を再開しません。
- 通信障害や GitHub のサーバー障害、API の利用制限が原因で確認できない場合、`miopa start` では猶予期間内に限り検証済みのアーカイブを配信できます。Miopa はバージョンごとに、最後に GitHub で配布を確認できた時刻から猶予期間を数えます。再起動や設定変更、キャッシュの利用では期限が延びません。[`miopa run` による一時起動](./getting-started.ja.md#github-の通信障害時にインストールする)では、`--allow-cached-github` を指定しても API の利用制限がかかるとインストールを中止します。

GitHub が API の利用を制限すると、起動中の Miopa は同じ認証情報を使う API 呼び出しを一時停止します。匿名での呼び出しも同様です。待ち時間は `Retry-After` に従います。指定がなく、残りの呼び出し回数が 0 なら `X-RateLimit-Reset` が示す時刻まで待ちます。待ち時間が分からない場合は初回に 1 分待ち、制限が続けば最大 1 時間まで待ち時間を倍にします。この間もオフラインで使える期限は変わりません。

リリースや `.tgz` の削除、アーカイブの SHA-256 の変更、猶予期間の満了を確認すると、Miopa は対象の本体とメタデータをキャッシュから削除します。`keepVersions` に指定したバージョンも対象です。同じバージョンを再取得するときは元の SHA-256 と照合し、異なるファイルを拒否します。

`offlineGraceHours` を `0` にすると、通信障害などで再確認できなかった時点で Miopa が対象のキャッシュを削除します。0.2.0 から更新する場合は、最初にオンラインで Miopa を起動してください。以前のキャッシュには確認日時がないため、そのままではオフラインで使えません。

Miopa は配布を確認できたバージョンごとに、GitHub のトークンから計算したハッシュ値をローカルのデータベースに保存します。トークン自体は保存しません。認証情報を変更したら、オンラインで Miopa を起動してください。新しい認証情報で配布を確認できたバージョンは、再びオフラインで使えます。

削除の対象は Miopa が管理する GitHub Releases のキャッシュです。`import` で登録したファイル、`--local-dir` のファイル、`node_modules` にインストール済みのパッケージ、npm や pnpm のキャッシュは残ります。Miopa の停止中に GitHub 側で削除した場合は、次の確認時に反映します。アクセス権が戻ったら、Miopa を再起動するか、`onDemand: true` で必要なバージョンを再度要求してください。

## 非公開リポジトリへのアクセスを設定する

Miopa を起動する端末で、起動時と同じ OS ユーザーとして設定します。以下の `company/tool` は設定ファイルの `repository` に指定した配布元に置き換えてください。公開リポジトリはリリース証明を検証する場合を除き、匿名でも利用できます。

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
