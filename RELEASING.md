# Releasing Miopa

[日本語](#日本語)

Use **Actions → Publish Miopa → Run workflow** in `iwizsophy/miopa`. Enter the stable version from `package.json` without `v` or a suffix. Choose the branch and operation together. Only `verify` is safe for a rehearsal. **Every other operation publishes files on GitHub before any npm approval.**

| Operation | Branch | GitHub Releases | Official npm registry |
| --- | --- | --- | --- |
| `verify` (default) | Any | No release | No upload |
| `development` | `develop` | Prerelease `vX.Y.Z-dev.RUN_ID` | No upload |
| `bootstrap` | `main` | Stable `vX.Y.Z` | Stage the first version after approval |
| `publish` | `main` | Stable `vX.Y.Z` | Publish an update after approval |

## Set up the public repository

- Include `.github/`, `scripts/`, `test/`, the license and notices when creating the repository. Put [publish.yml](./.github/workflows/publish.yml) on the default branch, `main` and `develop`. Protect both branches. Review changes to the workflows and release scripts. Enable [immutable releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases) before the first release to protect published tags and files.
- Allow the release job to write repository contents. The npm job needs read access to Actions and contents, plus OIDC. In **Settings → Environments**, create [the npm environment](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) named `npm`. Limit deployments to the `main` branch. Set required reviewers and disable administrator bypass. Prevent self-review if a second reviewer is available.
- Enable private vulnerability reporting and check the links in [SECURITY.md](./SECURITY.md). Check the npm name and owner before the first upload. Configure the applicable npm credentials below before starting the release.

Enable secret scanning, push protection and [CodeQL default setup](https://docs.github.com/en/code-security/code-scanning/enabling-code-scanning/configuring-default-setup-for-code-scanning) for JavaScript/TypeScript and Actions. After the initial scan, a repository administrator can sign in with `gh auth login` and run `npm run verify:security` from a trusted checkout. This read-only command checks both protections, the configured languages and both analyses for the current `main` commit. For each language the command reads the most recent analysis GitHub has recorded for that commit. It fails on missing access, a failed analysis or no matching result. Counts are findings in those analyses. A successful check can still report findings. Review [open alerts](https://github.com/iwizsophy/miopa/security/code-scanning) and each pull request's checks separately. Document the reason for any false positive. Keep administrative credentials out of PR jobs.

## Prepare and check a release

1. On `develop`, update `package.json`, `package-lock.json`, [the changelog](./CHANGELOG.md) and any affected [notices](./THIRD-PARTY-NOTICES.md). Use the next stable version as the base. Run `verify`. For testing outside CI, run `development`. The workflow uses the Actions run ID in a temporary manifest, keeps the name `miopa` and leaves Latest unchanged. See [installation instructions](./README.md#try-a-prerelease).
2. For a stable release, merge into `main`, run `verify` there and check the commit. Choose `bootstrap` or `publish`. [CI](./.github/workflows/ci.yml) builds once for distribution, tests that archive on an isolated registry and records the hashes of both files.
3. The release job creates a draft targeting the exact commit, uploads the `.tgz` and `.tgz.metadata.json`, checks both SHA-256 digests, then publishes the release. The seven-day Actions artifact retention period does not apply to GitHub Releases.
4. Before approving the `npm` deployment, compare the tag, commit, files and checksums on GitHub with the run summary. The npm job verifies the approval, downloads both files from that stable release and checks the hashes again. It sends only the original archive to npm.

### Check the candidate before publishing

In the repository root, run `npm ci`, `npm run build` and `npm pack --ignore-scripts`. Use the actual filename in `npm run verify:package -- ./miopa-X.Y.Z.tgz`. CI uses the exact archive it will upload. A failed check stops CI before the GitHub release or prerelease.

The script installs the archive in an empty project with a fresh npm cache and scripts disabled. It runs [npm audit](https://docs.npmjs.com/cli/v12/commands/npm-audit/) against the public npm registry for Miopa's runtime dependencies, the same lock including development dependencies, and the new consumer lock. Only Miopa's own dependency trees are in scope. This release check never reads users' project locks. The audit requires a live connection even when npm inherits an offline setting. Use only Miopa release candidates.

- `AUDIT_BLOCKED` means at least one high or critical finding. Review the affected dependencies and rebuild after fixing the issue.
- `AUDIT_UNAVAILABLE` or `AUDIT_INVALID` means the audit could not complete or the report failed validation. Check registry access and npm output, then rerun the check for the same candidate. Never treat a missing report as zero findings.

For details on source findings, run `npm audit --offline=false --omit=dev` or `npm audit --offline=false --include=dev` in the repository. To investigate the installed archive, create an empty npm project beside the archive, install it with `npm install --ignore-scripts --no-audit ../miopa-X.Y.Z.tgz` and run `npm audit --offline=false --omit=dev` there. Use the actual archive name. Dependency versions may have changed since the failed run.

After the audits the script adds the locked Node.js types, compiles a consumer with `tsc --strict --skipLibCheck false` and runs it as both CommonJS and ESM. The consumer does not install `@types/semver` separately. Apart from TypeScript's standard libraries, every imported declaration must come from that installation. If a parent directory supplies types, fix the package's declarations or dependencies.

## npm credentials and approval

For an unregistered name, store a short-lived, stage-only npm granular token as the `npm` environment secret `NPM_BOOTSTRAP_TOKEN`. Select `Read and write (stage only)` and `All packages` for the new name. Use an account with minimal access and leave 2FA bypass off.

Before the first release, run [Check npm authentication](./.github/workflows/check-npm-auth.yml) from **Actions** on `main`. Review the commit and approve the `npm` environment for this check.

The job runs `npm whoami` against the official registry and expects `iwizsophy`. It creates no deployment, tag or release and uploads no package. Success confirms the token's identity only. Check the staging permission and expiration on npm separately.

If the check fails, verify the account and token, update the environment secret if needed and use **Run workflow** to start a fresh run.

**[Staging](https://docs.npmjs.com/staged-publishing/) immediately makes the placeholder `miopa@0.0.0-stage` public.** Run `bootstrap` only when ready to release. Revoke the token and delete the secret after staging.

As the reviewer, run `npm --version` and check that you have [npm 11.15.0](https://github.com/npm/cli/releases/tag/v11.15.0) or later for `npm stage download`. Sign in with `npm login`, select the entry under **Staged Packages** on npm and check the SHA-256 of the archive retrieved with `npm stage download <stage-id>` against the release notes before approving with 2FA. If the placeholder remains after rejection, resolve any pending stage and use the existing-package procedure.

For an existing package, configure [trusted publishing](https://docs.npmjs.com/trusted-publishers/) on npm for GitHub Actions, owner `iwizsophy`, repository `miopa`, workflow `publish.yml` and environment `npm`. Allow direct `npm publish`, require 2FA and disallow traditional publishing tokens. Run `publish` within two days of configuring trust to validate it.

Compare `npm view miopa@X.Y.Z dist.integrity` with `archive.integrity` in the metadata.

## Check the public npm install

After a successful `publish`, the read-only [Verify public npm installation](./.github/workflows/verify-published.yml) workflow runs on Windows and Linux with Node.js 26 and npm 12. It checks the tag commit, GitHub release asset and approved digest. It installs `miopa@X.Y.Z` and `miopa` in separate empty directories with fresh caches and install scripts disabled. It compares the installed integrity, runs [npm audit signatures](https://docs.npmjs.com/cli/v11/commands/npm-audit/#audit-signatures), checks the verified provenance against the repository, workflow, commit and original run, then runs `miopa --version`. Staging (`bootstrap`) does not trigger this job.

Only the checks retry while npm catches up or a transient error occurs (up to 25 attempts, 15 seconds apart, within a 15-minute job). A digest or signature mismatch stops verification immediately. **A failed verification does not undo publication.** If the package is published, use **Actions → Verify public npm installation → Run workflow** on `main`. Enter the version without `v` and the numeric ID from the original Publish Miopa run URL. This never republishes. If `latest` has advanced, the manual check verifies the pinned release and reports the newer name-only install separately without running that newer CLI.

## Recovery

- Rejecting npm approval leaves the GitHub release public. A new request requires a new approval. Check npm and pending stages before retrying. Do not rerun a publishing job.
- Keep `main` at the release commit until npm publication is complete. If `main` has moved, leave the tag in place and prepare a new version.
- For an npm retry, start a new workflow from the same `main` commit and version. An existing release is reused only if its tag still resolves to that commit and the release type, filenames, sizes and digests match. A new `development` request gets a new tag.
- If an upload stopped partway through, inspect the draft in GitHub Releases. Remove only an abandoned, unpublished draft after checking its owner and files. Investigate any mismatched tag or asset. Never replace a published archive. Use a new version for a correction.
- If GitHub denies tag creation, check repository rules, token permissions and whether the target changes a workflow absent from the default branch. Resolve the discrepancy before a new request.

## 日本語

配布担当者は `iwizsophy/miopa` で **Actions → Publish Miopa → Run workflow** を開きます。バージョン番号には `package.json` の安定版の番号を入力してください。先頭の `v` や開発版の接尾辞は不要です。動作を確認するだけなら `verify` を選びます。**それ以外の操作では npm への配信を承認する前に GitHub でファイルが公開されます。**

| 操作 | ブランチ | GitHub Releases | 公式 npm レジストリ |
| --- | --- | --- | --- |
| `verify`（既定） | 任意 | 公開しない | 送信しない |
| `development` | `develop` | プレリリース `vX.Y.Z-dev.RUN_ID` | 送信しない |
| `bootstrap` | `main` | 正式版 `vX.Y.Z` | 承認後に初回配信の申請を送る |
| `publish` | `main` | 正式版 `vX.Y.Z` | 承認後に更新版を公開する |

### 公開リポジトリの設定

- 管理者は新しいリポジトリに `.github/`、`scripts/`、`test/`、ライセンスと第三者の著作権表示を含めます。既定のブランチと `main`、`develop` に [publish.yml](./.github/workflows/publish.yml) を置いてください。配信元の両ブランチを保護し、ワークフローや配信スクリプトの変更をレビューします。初回の公開前に [Immutable releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases) を有効にすると、公開したタグや添付ファイルを保護できます。
- リリースを作成するジョブにはリポジトリへの書き込みを許可します。npm 配信用のジョブには Actions とリポジトリの読み取り権限に加えて OIDC が必要です。
- **Settings → Environments** で [環境](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) `npm` を作成し、`main` ブランチだけを許可してください。承認者を指定し、管理者による承認の省略を禁止します。ほかの人が承認できる場合は自己承認も禁止してください。
- 脆弱性の非公開報告を有効にして [SECURITY.md](./SECURITY.md#日本語) のリンクを確認します。初回配信の前に npm のパッケージ名と所有者を確認し、後述の手順で認証を設定してください。

管理者はシークレットのスキャンとプッシュ保護を有効にします。[CodeQL の既定設定](https://docs.github.com/en/code-security/code-scanning/enabling-code-scanning/configuring-default-setup-for-code-scanning)で JavaScript・TypeScript と Actions を検査してください。初回の検査が終わったら、管理者は `gh auth login` で認証し、信頼できる作業コピーで `npm run verify:security` を実行します。プルリクエストのジョブに管理者の認証情報を渡さないでください。

このコマンドは GitHub の設定を変更しません。二つの保護機能と検査対象の言語を確認し、`main` の最新コミットに対する検査結果を調べます。判定に使うのは言語ごとに最も新しい記録です。権限が足りないとき、検査に失敗したとき、該当する結果がないときはエラーになります。

検査が成功しても、指摘が残っていることがあります。表示する件数は各検査の指摘数です。管理者は[未解決の警告](https://github.com/iwizsophy/miopa/security/code-scanning)と各プルリクエストの検査結果も確認し、誤検出と判断した場合は理由を記録してください。

### 配信の準備と確認

1. 配布担当者は `develop` で `package.json`、`package-lock.json`、[変更履歴](./CHANGELOG.md#日本語)を更新します。依存関係に変更があれば[第三者の著作権表示](./THIRD-PARTY-NOTICES.md)も確認してください。次の正式版の番号で `verify` を実行します。
2. CI 終了後も試したい場合は `development` を選びます。ワークフローが一時コピーのバージョン番号に実行 ID を付けます。パッケージ名は `miopa` のままで、GitHub の Latest は変わりません。[開発版の導入手順](./README.ja.md#開発版を試す)を参照してください。
3. 正式版を出すときは `main` にマージし、`main` で `verify` を実行してコミットを確認します。次に `bootstrap` または `publish` を選んでください。[CI](./.github/workflows/ci.yml) は配布用アーカイブを一度作り、一時レジストリでテストして、アーカイブとメタデータのハッシュ値を記録します。
4. ワークフローは対象のコミットを指定して GitHub リリースの下書きを作成します。`.tgz` と `.tgz.metadata.json` を添付し、両方の SHA-256 を確認してから公開します。GitHub Actions の7日間の保存期限は GitHub Releases には適用されません。
5. 承認者は GitHub 上のタグ、コミット、両ファイルとハッシュ値を実行結果と照合してから、環境 `npm` への配信を承認してください。npm 配信用のジョブは承認の記録を確認し、その正式リリースから両ファイルを取得します。ハッシュ値を再確認し、アーカイブだけをそのまま npm に送信します。

#### 公開前に配布物を検査する

配布担当者はリポジトリのルートで `npm ci`、`npm run build`、`npm pack --ignore-scripts` を順に実行します。生成したファイル名を指定して `npm run verify:package -- ./miopa-X.Y.Z.tgz` を実行してください。CI は配布予定のアーカイブを検査します。検査に失敗すると、正式版も開発版も GitHub Releases での公開前に処理が止まります。

検査スクリプトは空のプロジェクトと新しい npm キャッシュを用意し、パッケージのスクリプトを無効にしてアーカイブをインストールします。npm をオフラインで使う設定でも、この監査には通信が必要です。検査対象は Miopa の配布物に限ってください。利用者のプロジェクトのロックファイルは読み取りません。

公式 npm レジストリで [npm audit](https://docs.npmjs.com/cli/v12/commands/npm-audit/) を実行する対象は次の三つです。

1. Miopa のロックファイルにある実行時の依存関係
2. 同じロックファイルにある開発用を含む依存関係
3. 新規インストールで生成したロックファイルの依存関係

監査が止まった場合は、次の表示に応じて対処してください。

- `AUDIT_BLOCKED` は、重大度が High または Critical の問題が見つかったことを示します。依存関係を確認し、問題を修正してから配布物を作り直してください。
- `AUDIT_UNAVAILABLE` は監査の実行に失敗したことを、`AUDIT_INVALID` は監査結果の形式や件数に不備があることを示します。接続先と npm の出力を確認し、同じ配布物で検査をやり直してください。結果が得られなかった場合も公開はできません。

Miopa のロックファイルで問題が見つかったら、リポジトリで `npm audit --offline=false --omit=dev` または `npm audit --offline=false --include=dev` を実行してください。

新規インストールでの問題を調べるときは、アーカイブと同じ階層に空の npm プロジェクトを作ります。その中で `npm install --ignore-scripts --no-audit ../miopa-X.Y.Z.tgz` を実行し、続けて `npm audit --offline=false --omit=dev` を実行してください。ファイル名は実際のものに置き換えます。依存先のバージョンは検査時と異なる場合があります。

監査後、スクリプトは Node.js の型定義を追加します。バージョンは Miopa のロックファイルで指定したものです。`@types/semver` を別途追加せずに、利用側のコードを `tsc --strict --skipLibCheck false` でコンパイルし、CommonJS と ESM の両方で実行します。TypeScript の標準ライブラリを除き、型定義はインストール先にあるものだけを使います。親ディレクトリの型定義を参照して検査に失敗した場合は、パッケージの型定義や依存関係を見直してください。

### npm の認証と承認

パッケージ名が未登録の場合は、npm で有効期間の短いトークン（`Read and write (stage only)`）を発行し、環境 `npm` のシークレット `NPM_BOOTSTRAP_TOKEN` に登録します。未登録の名前には `All packages` を選ぶため、権限を絞ったアカウントを使い、2要素認証の省略は許可しません。

初回配信の前に、配布担当者は **Actions** で [Check npm authentication](./.github/workflows/check-npm-auth.yml) を選び、`main` で実行します。承認者は対象のコミットを確認し、環境 `npm` の使用を承認してください。

このジョブは公式 npm レジストリで `npm whoami` を実行し、アカウント名が `iwizsophy` と一致するかを確認します。デプロイ記録やタグ、リリースは作成せず、パッケージも送信しません。ステージングの権限と有効期限は npm の画面で別途確認してください。

認証に失敗した場合は、配布担当者がアカウントとトークンを確認し、必要に応じてシークレットを更新します。その後、**Run workflow** で新しく実行してください。

**[ステージング](https://docs.npmjs.com/staged-publishing/)の時点で仮のバージョン `miopa@0.0.0-stage` が公開されます。** 公開の準備が整ってから `bootstrap` を実行してください。送信後はトークンを失効させ、シークレットを削除します。

承認者は `npm --version` を実行し、`npm stage download` を使える [npm 11.15.0](https://github.com/npm/cli/releases/tag/v11.15.0) 以降であることを確認します。`npm login` でログインし、npm の **Staged Packages** で対象を選んでください。`npm stage download <stage-id>` で取得したファイルの SHA-256 をリリース本文と照合し、2要素認証で承認します。却下後も仮のバージョンが残った場合は、承認待ちの申請がないことを確認して次の手順に進みます。

登録済みの場合は npm の [Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) で GitHub Actions を選び、所有者に `iwizsophy`、リポジトリに `miopa`、ワークフローに `publish.yml`、環境に `npm` を指定してください。`npm publish` による直接公開を許可し、2要素認証を必須にして従来のトークンによる公開を禁止します。設定を有効にするには2日以内に `publish` での公開が必要です。次のリリースに合わせて設定してください。

公開後は `npm view miopa@X.Y.Z dist.integrity` の結果をメタデータの `archive.integrity` と照合します。

### npm からのインストールを検証する

`publish` が成功すると、[Verify public npm installation](./.github/workflows/verify-published.yml) が読み取り専用の権限で動きます。対象は Windows と Linux で、Node.js 26 と npm 12 を使います。初回公開の申請（`bootstrap`）は対象外です。

検証ジョブはタグのコミット、GitHub の添付ファイル、承認済みのハッシュ値を照合します。`miopa@X.Y.Z` と `miopa` を別々の空のディレクトリにインストールし、それぞれ新しいキャッシュを使います。インストールスクリプトは無効です。取得したファイルのハッシュ値を照合し、[npm audit signatures](https://docs.npmjs.com/cli/v11/commands/npm-audit/#audit-signatures) で署名を検証します。検証済みの来歴に記録されたリポジトリ、ワークフロー、コミット、配信時の実行 ID が一致したら、`miopa --version` で起動を確認します。

npm への反映を待つ場合や一時的な通信障害の場合は、検証だけを 15 秒間隔で最大 25 回試します。ジョブの上限は 15 分です。ハッシュ値や署名が一致しない場合は直ちに終了します。

**検証に失敗しても npm への配信は取り消されません。** 公開済みなら **Actions → Verify public npm installation → Run workflow** で `main` を選んでください。先頭の `v` を外したバージョン番号と、配信した Publish Miopa の実行 URL にある数字の ID を入力します。この操作で再配信されることはありません。`latest` がすでに更新されていれば、指定したバージョンを検証し、名前だけで取得した新しいバージョンは番号を別に報告します。新しい方の CLI は実行しません。

### 途中で止まったとき

- npm への配信を却下しても GitHub のリリースは公開されたままです。npm で公開済みのバージョンと承認待ちの申請を確認してください。配信ジョブを再実行しても公開できません。
- npm への配信が完了するまで `main` を更新しないでください。すでに更新した場合は、既存のタグを動かさず、新しいバージョンを準備します。
- npm への配信をやり直すには、同じ `main` のコミットとバージョンでワークフローを新たに開始し、改めて承認を受けます。タグの指すコミット、リリースの種類、ファイル名、サイズ、ハッシュ値がすべて一致すれば、既存のリリースを使います。`development` を新たに実行すると、別のタグが付きます。
- アップロードが途中で止まったら GitHub Releases の下書きを確認してください。作成者と内容を確認し、不要になった未公開の下書きだけを削除します。タグや添付ファイルが一致しない場合は原因を調べてください。公開済みのファイルの修正が必要なときは、新しいバージョンで配布します。
- GitHub がタグの作成を拒否したら、リポジトリのルールとトークンの権限を確認します。対象コミットに含まれるワークフローの変更が既定のブランチに反映されているかも確認してください。
