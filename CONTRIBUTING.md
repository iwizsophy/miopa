# Contributing to Miopa

[日本語](#日本語)

## Propose a change

Use [GitHub Issues](https://github.com/iwizsophy/miopa/issues) for questions, bug reports, and feature proposals. For a bug, include the Miopa and Node.js versions, the proxy mode, and the expected and actual behavior. Use fictional registry URLs and package names. Omit credentials, raw logs and real `.npmrc` files. Report suspected vulnerabilities privately using the [security policy](./SECURITY.md).

Discuss changes to CLI options, configuration, or registry behavior in an issue first. Open pull requests against `develop`. Explain what changed, link the issue if there is one, and list the checks you ran. The [development instructions](./README.md#development) cover setup, type checking, tests, and the build. For dependency changes, check [third-party notices](./THIRD-PARTY-NOTICES.md) against the lockfile. For behavior changes, add or update a test and revise the affected English and Japanese documentation.

## Contributing code you can license

By submitting your own changes for inclusion, you offer them under the [MIT License](./LICENSE). If an employer or client owns the code, confirm that you have permission to contribute it.

If your change copies or adapts third-party code, identify the source, the version or commit, and the original license in the pull request. Preserve any required notices. The maintainer checks whether those terms or a separate permission allow the proposed use. If the rights remain unclear, the maintainer leaves the change unmerged.

## 日本語

### 変更の提案

使い方の質問、不具合の報告、機能の提案は [GitHub Issues](https://github.com/iwizsophy/miopa/issues) で受け付けています。不具合の報告にはMiopa と Node.js のバージョン、プロキシのモード、期待した動作と実際の結果を記載してください。例には架空のレジストリ URL とパッケージ名を使い、認証情報、ログの原文、実際の `.npmrc` は掲載しないでください。脆弱性の疑いがある場合は、[セキュリティポリシー](./SECURITY.md#日本語)に沿って非公開で報告してください。

CLI オプション、設定、レジストリの動作を変えたい場合は、まず Issue で相談してください。プルリクエストのマージ先は `develop` です。変更内容と動作を確認した方法を書き、関連する Issue があればリンクを添えてください。環境の準備、型チェック、テスト、ビルドのコマンドは [README の開発手順](./README.ja.md#開発)にあります。依存関係を変える場合は[第三者の著作権表示](./THIRD-PARTY-NOTICES.md)をロックファイルと照合してください。動作を変える場合はテストを追加または更新し、変更に関係する英語と日本語の文書も更新してください。

### コードの出典と許諾

自分で作成した変更を Miopa に投稿すると、その変更を [MIT ライセンス](./LICENSE)で提供することになります。勤務先や依頼主がコードの権利を持つ場合は、投稿する権限があることを確認してください。

第三者のコードを転載または改変した場合は、出典とライセンスをプルリクエストに明記してください。利用したコードのバージョンかコミットを示し、元のライセンスが求める著作権表示などを残してください。管理者は元のライセンスや権利者からの個別の許諾を確認し、提案どおりに利用できるかを判断します。許諾の根拠を確認できない場合はマージを見送ります。
