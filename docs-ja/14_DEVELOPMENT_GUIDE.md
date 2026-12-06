# 14　開発環境からコントリビューションまで

同じコミットでも、ソースを読む開発ランチャー、コンパイル済みの CLI、配布用バンドルでは起動するファイルが異なる。修正した箇所と再現に使う実行形態の組み合わせを最初に記録すると、「修正が効かない」現象を切り分けやすい。[scripts の定義](../package.json#L47)・[TestRig のエントリー選択](../integration-tests/test-helper.ts#L320)

## 開発環境を確かめる

| 確認対象       | 対象コミットでの値・意味                                                                                                                | 確認先                                                                                                                                            |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node.js        | エンジン制約は 22 以上。開発用の `.nvmrc` は 22 系。前段のクラウド検証は 22.23.5                                                        | [.nvmrc](../.nvmrc)・[engines](../package.json#L6)                                                                                                |
| 依存解決       | `packageManager` は pnpm 11.24.0 とハッシュを指定。Corepack 経由の pnpm がロックファイルを使い、保守スクリプトの多くは `npm run` で呼ぶ | [packageManager](../package.json#L5)・[ワークスペースの定義と hoisted レイアウト](../pnpm-workspace.yaml)                                         |
| ライフサイクル | 通常インストールの `postinstall` でパッチ、`prepare` で Husky、ビルド、バンドルを実行する。CLI はパッチ適用後の Ink の型を参照する      | [scripts.prepare と postinstall](../package.json#L139)・[prepare.js](../scripts/prepare.js#L28)・[build.js の preflight](../scripts/build.js#L30) |

**このクラウド環境**。前段で作ったツール切替ファイルはリポジトリの外にある。既存のチェックアウトで次を実行すると、検証時と同じ環境を選択できる。新規に取得した別のチェックアウトでは次の「新規環境」の方法を使う。

```bash
cd /workspace/qwen-code
. /workspace/.qwen-code-tools/activate.sh
node --version
corepack pnpm --version
npm run dev -- --version
npm start -- --version
```

検証履歴は Node.js `v22.23.5`、pnpm `11.24.0`、両ランチャーの出力が `0.29.2`。本章作成時には `activate.sh`、`node_modules/.bin/vitest`、`dist/cli.js` が存在することを確認した。実モデルに接続する認証設定は別に必要になる。まず API キーを使わない統合シナリオで動作を確かめられる。[代表テストの手順](13_TESTING.md)

**新規環境**。リポジトリ直下で、`.nvmrc` に対応する Node.js と Corepack を利用して `corepack pnpm install --frozen-lockfile` を実行する。既定の `prepare` にはビルドとバンドルまで含まれる。対象を CLI 開発に絞って同じビルドを二度行うのを避けたい場合は、前段のクラウドセットアップで使った次の手順を選べる。シェル例は Bash 用である。[CONTRIBUTING の依存導入](../CONTRIBUTING.md#L178)・[QWEN_SKIP_PREPARE の実装](../scripts/prepare.js#L11)

```bash
QWEN_SKIP_PREPARE=1 corepack pnpm install --frozen-lockfile
npm run build -- --cli-only
DEV=true npm run bundle
npm start -- --version
```

`QWEN_SKIP_PREPARE` を立てた場合もコミット情報を生成する。後続の `--cli-only` は CLI の依存閉包に加え、Node REPL、チャネルプラグインの例、Generated UI の各対象をビルドする。その後、設定スキーマを生成する。バンドルは esbuild とアセットコピーからなる。ビルドが成功していても `dist/cli.js` や同梱アセットが古ければ、統合テストでは前回の動作が観測される。[prepare のスキップ分岐](../scripts/prepare.js#L15)・[build.js の filter とスキーマ生成](../scripts/build.js#L65)・[bundle スクリプト](../package.json#L62)

## 実行形態とデバッグ方法を選ぶ

| 作業                        | コマンド・設定                                                                                      | 動作の根拠                                                                                                                                                                                                                                                                                                |
| --------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI/Core のソース変更を試す | `npm run dev`。一回分のコマンドなら `npm run dev -- --help`                                         | `scripts/dev.js` が CLI の `index.ts`、tsconfig、渡された引数を選び、tsx を子プロセスで起動する。個別にビルドされた依存モジュールもある。[cliEntry](../scripts/dev.js#L63)・[tsxArgs と spawn](../scripts/dev.js#L220)・[Browser Use の開発手順](../AGENTS.md#L69)                                        |
| コンパイル結果を試す        | `npm start -- --version`、必要なら先に CLI ビルド                                                   | `scripts/start.js` が build 状態を確認し、Node に `packages/cli` を渡す。[build 状態の確認](../scripts/start.js#L50)・[子プロセスの起動](../scripts/start.js#L80)                                                                                                                                         |
| 配布形態で再現する          | ビルド後に `DEV=true npm run bundle`。第13章の統合テストを実行                                      | ソース用ランチャーを経由せず `TestRig` がバンドルを駆動する。[TestRig.constructor](../integration-tests/test-helper.ts#L221)                                                                                                                                                                              |
| ステップ実行する            | ローカルの VS Code では `Build & Launch CLI`、アタッチなら `npm run debug` と `Attach` の設定を読む | 実際のスクリプトは `DEBUG=1 node --inspect-brk scripts/start.js`。ランチャーが停止し、子側にも条件付きで inspector 用引数を渡す。停止中のプロセスとポートを確認する。[debug](../package.json#L52)・[DEBUG と sandboxCommand の判定](../scripts/start.js#L68)・[VS Code の設定](../.vscode/launch.json#L6) |

## 問題を追うときの観測点

**再現条件を固定する**。コミット、開発用か配布用か、cwd、対象機能の設定、UI の有無、OS、期待値と実際値を記録する。タイムアウトであれば、待っている対象が HTTP 応答、実行承認、テレメトリー書き出しのどれかを調べる。例えば `TestRig.waitForToolCall` はまずテレメトリーの準備を待ち、その後に呼び出し名で検出する。この待機の失敗だけでモデル要求が未送信と結論付けられない。[waitForToolCall](../integration-tests/test-helper.ts#L625)・[統合テストの実際の要求の検査](../integration-tests/cli/list_directory.test.ts#L31)

**対象セッションのログを読む**。`npm run dev -- --debug` で初期化が `debugMode` を有効と判定すると、`QWEN_DEBUG_LOG_FILE` が未設定なら `1` を入れる。対話 UI の `DebugModeNotification` は実際のパスまたは無効状態を表示する。保存先は `Storage.getDebugLogPath(sessionId)` が組み立てるランタイム基準ディレクトリ配下の `debug/<sessionId>.txt`。複数セッションが同じプロセスにいるときは個別のログを特定する。`latest` は新しい書き込みで対象が移る。[loadCliConfig の debug 設定](../packages/cli/src/config/config.ts#L1780)・[DebugModeNotification](../packages/cli/src/ui/components/DebugModeNotification.tsx#L19)・[Storage.getDebugLogPath](../packages/core/src/config/storage.ts#L233)・[writeLog](../packages/core/src/utils/debugLogger.ts#L144)

**ログの欠落と公開範囲を考える**。`writeLog` はファイルログが無効なら復帰し、書き込みは非同期で行う。異常終了直前の一行がないことは、当該コードを通らなかった証明にはならない。エラーを記録する箇所では `formatArgs` がスタックやオブジェクトを文字列化する。Issue には再現に必要な抜粋を載せ、パス・トークン・会話本文を取り除く。統合テストの調査でも、模擬データで再現できるなら実際のプロジェクトの設定や顧客データをコピーせずに済む。[isDebugLogFileEnabled](../packages/core/src/utils/debugLogger.ts#L52)・[formatArgs](../packages/core/src/utils/debugLogger.ts#L100)・[非同期書き込み](../packages/core/src/utils/debugLogger.ts#L162)・[セキュリティ](10_SECURITY.md)

## 機能を足す場合の読み方

**例　MCP 設定コマンドに省略可能な項目を追加する場合**。これは今後の開発演習で、ここでは既存の `timeout` を手本に伝播経路を読む。

1. まず値を所有する層と利用者を決める。CLI フラグの受理、永続設定の意味、接続時の解釈は別々の契約である。親の MCP コマンドは `addCommand` を登録する。既存の `addCommand.builder` で `timeout` の型と単位を読む。[親コマンドの登録](../packages/cli/src/commands/mcp.ts#L20)・[timeout オプション](../packages/cli/src/commands/mcp/add.ts#L261)
2. `handler` が数値を `addMcpServer` に引き渡す。保存オブジェクトは stdio、HTTP、SSE で形が異なる。既定値、未指定、既存設定の更新、非対応 transport に対する処理を決める。新項目を一分岐にだけ入れると別の transport で消える。[handler](../packages/cli/src/commands/mcp/add.ts#L327)・[addMcpServer の transport 分岐](../packages/cli/src/commands/mcp/add.ts#L135)・[設定ストアへの書き込み](../packages/cli/src/commands/mcp/add.ts#L189)
3. `add.test.ts` のパーサーを再利用し、引数あり・なしの両方で `setValue` の引数を検査する。ここで分かるのは「どんな設定を書こうとしたか」である。接続で実際に値が使われるかは MCP クライアント側を読み、該当する境界のテストを設計する。必要なら利用者向けのオプション説明も同じ変更に含める。[テストのセットアップ](../packages/cli/src/commands/mcp/add.test.ts#L55)・[MCP の実行経路](09_MCP.md)
4. CLI のパースを通っただけでは数値の有効範囲や外部サーバー側の受け付けは保証されない。省略時の互換性、単位の取り違え、エラー時の表示を受け入れ条件にする。汎用ツール自体を追加する場合の登録・許可・実行の手順は別章にまとめた。[ツールの追加方法](08_TOOL_SYSTEM.md)

**例　list_directory の不具合を切り分ける場合**。ディレクトリ名が返らないときは、(1) CLI で設定が `lsToolEnabled` に写ったか、(2) 使用中のレジストリでツールが登録されたか、(3) 個別呼び出しの検証と権限判定を通ったか、(4) `listDirectory` の ignore 条件と `llmContent` がどうなったか、(5) 次の HTTP 要求に入ったか、の順で調べる。通常の登録分岐とシェル実行サンドボックス用分岐で `LSTool` を登録する条件が違うため、どちらで再現したかを残す。テストを追加する場所は、初めて期待値と違った境界から決められる。[設定の変換](../packages/cli/src/config/config.ts#L2886)・[Config.isLsToolEnabled](../packages/core/src/config/config.ts#L11323)・[サンドボックス用登録](../packages/core/src/config/config.ts#L14315)・[通常の登録条件](../packages/core/src/config/config.ts#L14440)・[LSToolInvocation.listDirectory](../packages/core/src/tools/ls.ts#L175)・[テストの設計例](13_TESTING.md)

前段階の `learning-ja` にある日本語補足は、ワークスペース外でも既定で許可される保存先を具体的に挙げている。この記述を現行実装と照合してみよう。`LSToolInvocation.getDefaultPermission` の英語コメントは workspace と userSkills を挙げ、実装はユーザー拡張ディレクトリと memory の配下も `allow` の対象にする。このメソッドから分かるのは個別ツールの既定値までであり、実行全体の認可結論はスケジューラー側の判断と併せて読む。[前段階の日本語補足](https://github.com/key115/qwen-code/blob/6bed25a7b454448f5e9cb37e521f6b0285eea231/packages/core/src/tools/ls.ts#L186)・[main のコメントと getDefaultPermission](../packages/core/src/tools/ls.ts#L129)・[ツールの実行制御](08_TOOL_SYSTEM.md)

## OSS でレビュー可能な変更にする

- **着手時**。リポジトリの貢献手順では不具合は該当報告、機能はメンテナーが承認した提案に紐付ける。該当する Issue と変更対象の `AGENTS.md` を読む。外部から Core を変更する場合の規模・レビュー条件も確認する。[CONTRIBUTING の Issue 方針](../CONTRIBUTING.md#L17)・[Core 向けのガイドライン](../AGENTS.md#L19)
- **設計から検証まで**。利用者が観測する振る舞いを受け入れ条件にする。複数ファイルにまたがる設計変更、ユーザー向け動作変更、Java を含む変更はそれぞれの手順がある。非自明な設計文書を `docs/design` に追加する場合は英語版と中国語版の要件も読む。障害報告から出発したら、修正前の失敗と修正後の成功を同じ条件で比較する。[開発ガイドライン](../AGENTS.md#L217)・[Managed Agent Server の個別ガイド](../packages/managed-agent-server/AGENTS.md)
- **提出前**。差分、意図しない生成物、ロックファイル、テスト件数を確認する。公開手順の `npm run preflight` は `clean`、インストール、リポジトリ全体の `format`、lint、build、typecheck、テスト等を順に実行する。作業ファイルを書き換える段階があるので、調査だけの作業とは実行条件が違う。今回の文書作成ではソース変更や全件テストを実施していない。[preflight の定義](../package.json#L138)・[ドキュメント変更時の検証](../AGENTS.md#L236)
- **PR 本文**。何を変えたか、動機、レビュアーが再現できる手順、期待値と実際値、テストした OS、未確認の範囲、Issue を記す。UI 変更には Before/After を添付する。テンプレートは英語本文と対応する中国語説明を持つ。フォークでのレビュー・深い検証の扱いは貢献ガイドの対象条件に従う。[PR テンプレート](../.github/pull_request_template.md#L7)・[マージ条件](../CONTRIBUTING.md#L69)

**実践課題**。既存の `mcp add` のテスト一件を選び、「CLI 引数」「保存先スコープ」「格納値」「まだ未検証の外部動作」を四行で書く。その記録から、将来の PR の Reviewer Test Plan を組み立てられれば、コードの動作とテストが保証する範囲を分けて説明できている。[テスト実装](../packages/cli/src/commands/mcp/add.test.ts#L73)・[学習ロードマップ](15_READING_GUIDE.md)
