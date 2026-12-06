# 13　テストで実装の契約を読む

「モデルにディレクトリを調べさせたら期待したファイル名が返った」という挙動には、少なくとも三つの契約がある。ツール自身が正しい一覧を作ること、構成に従ってエージェントに公開されること、その結果が次のモデル要求に入ることである。テストを読むときは、どの境界まで本物のコードを通り、何を観測すれば契約を確認できるかを先に決める。[LSTool のテスト](../packages/core/src/tools/ls.test.ts#L20)・[CLI の統合シナリオ](../integration-tests/cli/list_directory.test.ts#L16)

## どのスイートを開くか

| 確認したいこと                     | テストの置き場所と境界                                                                                | 観測例                                                                                                                                                                                                                            |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ツールの入出力、エラー、取消       | Core の実装の隣にある Vitest。必要な設定だけを代替し、一時ディレクトリで OS の実処理も通す            | `llmContent`、`returnDisplay`、起動済みの I/O 数。[LSTool テスト](../packages/core/src/tools/ls.test.ts#L107)                                                                                                                     |
| CLI コマンドが入力をどう解釈するか | CLI の Vitest。実際の yargs パーサーに引数を渡し、設定ストアの境界を置き換える                        | `setValue` の呼び出し引数から保存先スコープ、サーバー名、設定値を検証する。[addCommand テスト](../packages/cli/src/commands/mcp/add.test.ts#L55)                                                                                  |
| 複数の層が同じ約束で動くか         | `integration-tests` の Vitest が CLI を別プロセスで実行し、制御できる HTTP サーバーで応答する         | 第2回のストリーミング要求に含まれる `role: "tool"` の内容を検査する。[TestRig.run](../integration-tests/test-helper.ts#L343)・[runListDirectoryScenario](../integration-tests/cli/list_directory.test.ts#L16)                     |
| ビルドや配布の前提が崩れていないか | `scripts/tests` 専用の Vitest 設定。CLI のコマンド処理とは別に保守用コードを検査する                  | ビルド済みエントリー不足を検出する guard 自体にも回帰テストがある。[test:scripts:unit](../package.json#L71)・[guard のテスト](../scripts/tests/vitest-global-setup.test.js)                                                       |
| SDK 利用側の振る舞い               | TypeScript の統合スイートに加え、Python SDK は pytest、Java SDK は Maven プロジェクトと専用 CI を持つ | テスト対象の SDK 言語、接続先、OS、Java バージョンを明示する。[SDK テストコマンド](../package.json#L113)・[pytest 設定](../packages/sdk-python/pyproject.toml#L42)・[Java CI の組み合わせ](../.github/workflows/sdk-java.yml#L69) |

Vitest の `describe`、`it`、`beforeEach`、`afterEach` は JUnit のテストクラス、テストメソッド、前後処理におおむね対応する。CLI テストの既定環境は Node.js で、一部の DOM テストが jsdom を明示している。Core と CLI はそれぞれ固有の初期化、モジュール解決、レポーターを持つ。テストファイルを別の設定で収集すると、解決されるパッケージや初期状態まで変わりうる。[CLI 設定の environment と setupFiles](../packages/cli/vitest.config.ts#L262)・[Core 設定の globalSetup](../packages/core/vitest.config.ts#L27)

## 単体テストを分解する

1. **入力の配置**。`beforeEach` は二つの実ディレクトリを `fs.mkdtemp` で作る。`Config` の対象ディレクトリなどを返す小さな関数はスタブであり、`getFileService` の返す `FileDiscoveryService` は実物である。したがって「単体」と呼んでも ignore 判定と OS の列挙に関する実装を含む。後処理はこのテストが作った二つのディレクトリを削除する。[beforeEach / afterEach](../packages/core/src/tools/ls.test.ts#L37)
2. **実行する段階の選択**。`run` は `tool.build(params).execute(abortSignal)` を待つ。相対パスは `build` 時点の例外を検証できる。一方、ワークスペース外の絶対パスは引数検証を通っても既定の権限判断が `ask` になる例がある。引数が正しいことと実行許可を分けて観測できる。[run](../packages/core/src/tools/ls.test.ts#L27)・[parameter validation と getDefaultPermission のテスト](../packages/core/src/tools/ls.test.ts#L71)・[LSToolInvocation.getDefaultPermission](../packages/core/src/tools/ls.ts#L133)
3. **結果を二方向から検査**。`file1.txt` と `subdir` を作るケースでは、モデル向けの `llmContent` にファイル名とディレクトリの印が入る。一方、画面用の `returnDisplay` は件数の要約になる。画面表示が正しくてもモデルに渡るリストが空という回帰を検出できる。日本語化された説明や関数名からこの違いを推定せず、戻り値を確認する。[実行と期待値](../packages/core/src/tools/ls.test.ts#L169)・[LSToolInvocation.listDirectory](../packages/core/src/tools/ls.ts#L175)
4. **非同期の失敗を再現**。開始前に abort した場合は `vi.spyOn(fs, 'stat')` が呼ばれなかったことも検証する。処理中の取消では二つの Promise で `stat` の開始と解放を制御し、次の要素の `stat` が発行されないことを確認する。任意の秒数を待つテストよりも競合の起点が明確になる。`finally` で保留中の Promise と spy を戻す。[取消前](../packages/core/src/tools/ls.test.ts#L108)・[取消中](../packages/core/src/tools/ls.test.ts#L123)

CLI のテストは別の境界を取る。`vi.mock` が `loadSettings` を差し替え、固定値を返す部分がスタブ、`vi.fn()` の呼び出し履歴を調べる部分がモックの役割を持つ。`parser.parseAsync` には本物の `addCommand` が登録されている。例えば値が `a=b=c` のケースで、CLI は最初の等号の位置からキーと値を切り出す。テストは実際のユーザー設定を上書きせずに保存予定値を確認している。[loadSettings の差し替え](../packages/cli/src/commands/mcp/add.test.ts#L45)・[等号を含むケース](../packages/cli/src/commands/mcp/add.test.ts#L87)・[addMcpServer の stdio 分岐](../packages/cli/src/commands/mcp/add.ts#L160)

## 統合テストで一往復を観測する

`TestRig.setup` はケースごとの作業場所、設定、信頼フォルダー、テレメトリー出力を用意する。`runForcedToolCallScenario` はローカルの模擬 OpenAI サーバーを起動し、実行対象の CLI にモデル、認証形式、接続 URL を明示する。ストリーミング要求の初回にツール要求、次回に定型の最終テキストを返す。非ストリーミングの補助要求は別扱いで、初回判定のカウンターを消費しない。[TestRig.setup](../integration-tests/test-helper.ts#L232)・[runForcedToolCallScenario](../integration-tests/test-helper.ts#L1060)・[startFakeOpenAIServer](../integration-tests/fake-openai-server.ts#L132)

```mermaid
sequenceDiagram
    participant V as Vitest
    participant R as TestRig
    participant C as CLI 子プロセス
    participant F as 模擬 OpenAI サーバー
    V->>R: setup で作業場所と設定を用意
    V->>R: runForcedToolCallScenario 内で run
    R->>C: ビルド済み CLI を起動
    C->>F: ストリーミング要求
    F-->>C: list_directory の呼び出しを要求
    C->>F: ツール結果を messages に追加した要求
    F-->>C: 定型の最終応答
    R-->>V: 子プロセスの終了
    V->>V: 記録された requests の tool メッセージを検査
```

有効時はツール呼び出しがテレメトリーに存在し、モデルに返す内容に作成した二つの名前が含まれる。設定を省いたケースでも模擬サーバーは同じツールを要求する。こちらではモデルに返る内容に無効である理由が入り、テストファイル名が含まれないことを検証する。固定の最終回答だけを比較してもこの差は見えない。また `run` はこのテスト用に `--yolo` を渡すため、この二件から対話式の承認 UI の動作や実モデルの自発的な選択精度までは判断できない。[有効・無効の期待値](../integration-tests/cli/list_directory.test.ts#L59)・[waitForToolCall](../integration-tests/test-helper.ts#L625)・[run のコマンド構築](../integration-tests/test-helper.ts#L343)

## 手元で実行する

リポジトリ直下から開始する。各サブシェルで対象パッケージに移動しているので、パッケージ固有の Vitest 設定が適用される。初回はビルドとバンドルを済ませる。クラウド環境でのツール切り替えは次章を参照。[開発環境とビルド](14_DEVELOPMENT_GUIDE.md)

```bash
(cd packages/core && ../../node_modules/.bin/vitest run src/tools/ls.test.ts)
(cd packages/cli && ../../node_modules/.bin/vitest run --coverage.enabled=false src/commands/mcp/add.test.ts src/commands/mcp/remove.test.ts)
QWEN_SANDBOX=false node_modules/.bin/vitest run --root ./integration-tests ./cli/list_directory.test.ts
```

- **前回の実行記録**。本書の対象コミットで前段のクラウドセットアップ時に、順に 29 件、44 件、2 件が合格した。本章作成時はソースと設定を照合した。上の件数に全ワークスペース、外部 API、Docker/Podman、ほかの OS の検証は含まれない。
- **収集前の失敗**。`checkUnitTestPrerequisites` は必要なパッケージの生成物や生成ファイルを検査する。エラーに列挙された生成物を作ってから同じテストを再実行する。統合テストが参照する `dist/cli.js` はソース編集だけでは更新されない。[checkUnitTestPrerequisites](../scripts/vitest-global-setup.js#L278)・[TestRig の bundlePath](../integration-tests/test-helper.ts#L221)
- **結果の解釈**。終了コード、選択されたファイル、実行件数を一緒に見る。CLI と Core の通常設定は JUnit 形式のレポートも作る。統合設定にはリトライがあり、最終成功だけでは初回の不安定性は判定できない。[CLI reporters](../packages/cli/vitest.config.ts#L271)・[統合設定の retry](../integration-tests/vitest.config.ts#L17)

## 新しいテストを設計する練習

「一覧上の名前は除外されたのに、表示件数だけが減らない」という仮の報告を調べる。最小の入力は一時ディレクトリ、残す名前、除外する名前、ignore パターンである。まず隣接する既存ケースの `llmContent` と `returnDisplay` の検証を読む。条件が重なる報告なら、追加するテストは既存例と異なる境界条件を一つだけ持たせる。例えば個別の ignore とプロジェクトの ignore を併用する場合、除外された名前を各々別に用意し、表示件数と残存名を期待値にする。実装変更を行う課題では、変更前に失敗を確認して再現を保存し、修正後に同じテストと隣接ケースを通す。モデルへの伝達経路自体に不具合がある場合に限り、模擬 HTTP サーバーの request を検査する統合ケースに広げる。[ignore パターンのテスト](../packages/core/src/tools/ls.test.ts#L201)・[ファイル発見と引数による除外](../packages/core/src/tools/ls.ts#L213)

**理解度確認**。相対パスの誤判定、設定の保存スコープの誤り、モデルへの結果返却漏れについて、それぞれ最初に開くテストと観測する値を挙げられるか。目安は順に「build の例外」「setValue の第1引数」「2回目の要求内の tool メッセージ」である。[学習ロードマップ](15_READING_GUIDE.md)
