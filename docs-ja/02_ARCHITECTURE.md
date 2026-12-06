# 02　アーキテクチャと責務の境界

Java の業務システムで Controller から外部サービスまで追うように、まず「入口で誰が引数を解釈するか」「一回の会話を誰が所有するか」「どこで I/O が起きるか」を分けて読む。Qwen Code には一つの配布物の中にも複数の起動経路があり、さらに別パッケージとして提供される実装もある。

## ローカル CLI を層に分ける

下図は通常 CLI のコンポーネントを、担当する仕事でまとめたもの。矢印のラベルはコード上の関係を表す。`Config` は設定値を格納するだけでなく、実行時に使うオブジェクトを構築する役割を持つ。

```mermaid
flowchart TB
    subgraph Entry["入口と入出力　packages/cli"]
        Boot["runCliEntry"] -->|通常の質問| Main["main"]
        Main -->|端末| UI["startInteractiveUI / startOpenTuiUI"]
        Main -->|非対話| Batch["runNonInteractive"]
        Main -->|設定の構築を依頼| Loader["loadCliConfig"]
    end
    subgraph Engine["モデル・ツールの実行　packages/core"]
        Config["Config"] -->|生成| Client["LlmClient"]
        Config -->|createToolRegistry| Registry["ToolRegistry"]
        Loop["runAgentLoop"] -->|モデルラウンド| Client
        Loop -->|既定 executor| Scheduler["CoreToolScheduler"]
        Scheduler -->|宣言・呼び出しを解決| Registry
        Client -->|Turn と LlmChat| Generator["ContentGenerator"]
    end
    Loader -->|new Config| Config
    Batch -->|共有ループが有効| Loop
    Batch -->|ローカルのループ分岐| Client
    Generator -->|プロバイダー固有の API| API["モデル提供元"]
```

**依存を作る場所**。`loadCliConfig` は CLI の引数・設定などから `configParams` を組み、最後に `new Config(configParams)` する。そのコンストラクタは `new LlmClient(this)` を呼ぶ。ツール一覧は `createToolRegistry` で構築し、登録時には対象モードや設定を参照する。Java の設定 POJO と同じ感覚で `Config` のフィールドを見ても、登録のタイミングや依存の所有者はわからない。コンストラクタと非同期の初期化を別々に読む。[loadCliConfig](../packages/cli/src/config/config.ts#L1659)・[new Config](../packages/cli/src/config/config.ts#L3166)・[LlmClient の生成](../packages/core/src/config/config.ts#L4118)・[Config.initialize](../packages/core/src/config/config.ts#L4212)・[createToolRegistry](../packages/core/src/config/config.ts#L14174)

**推論と副作用を分ける場所**。`runModelRound` は `ToolCallRequest` を集め、再試行やモデル切替のイベントでは、その試行で収集した要求を破棄する。手続き版の `runAgentLoop` がモデルラウンドの終了を確認してから `runToolBatch` に渡す。モデルが生成中の引数や撤回された要求でファイルを変更することを避ける仕組みである。バッチの既定実行器は `CoreToolScheduler` を生成し、スケジューラが引数から invocation を構築する。受信、受付、実行済みの三つを同じ状態として記録すると、再試行時に二重実行を見逃す。[runModelRound](../packages/core/src/core/agent-loop.ts#L442)・[runAgentLoop](../packages/core/src/core/agent-loop.ts#L335)・[createSchedulerExecutor](../packages/core/src/core/agent-loop.ts#L847)・[呼び出し構築](../packages/core/src/core/coreToolScheduler.ts#L3069)

**ホスト固有の判断**。非対話ホストは `isUnifiedAgentLoopEnabled('headless')` に従って共有ループか別経路かを選ぶ。共有経路に入った後もイベントバス方式を選択できる。ホストは出力アダプター、キャンセル用 signal、ラウンド開始時・モデルイベント受信時の処理を注入する。これによりコアは端末の描画方法を知る必要がない。一方、同じ入力を異なるホストで試さないと機能差を検出できない。この最後の点は分岐構造からの設計上の考察である。[モード選択](../packages/cli/src/nonInteractiveCli.ts#L2777)・[runAgentLoop に渡す host](../packages/cli/src/nonInteractiveCli.ts#L2890)・[別経路の sendMessageStream](../packages/cli/src/nonInteractiveCli.ts#L3360)

**永続化の境界**。進行中の会話を持つ `LlmClient`、一回の応答を扱う `Turn`、ツール結果を記録して `flush` する `ChatRecordingService` は寿命が違う。モデルからの通信が終了した時点で、すべての保存処理まで完了したと推定してはいけない。セッション復元を調査する場合は、ストリームの終点に加えて記録を待つ場所を追う。[Turn の生成](../packages/core/src/core/client.ts#L5268)・[recordToolResult](../packages/core/src/services/chatRecordingService.ts#L4471)・[flush](../packages/core/src/services/chatRecordingService.ts#L3319)・[ホストが flush を待つ例](../packages/cli/src/nonInteractiveCli.ts#L3332)

## モジュール依存と通信は異なる

下図は**パッケージからパッケージへの依存**である。左側が右側をインポートする、または依存先として明示する。ツールのプロセスを子として起動する関係はこの図に含めていない。

```mermaid
flowchart LR
    CLI["packages/cli"] --> Core["packages/core"]
    CLI --> Bridge["packages/acp-bridge"]
    CLI --> Channels["packages/channels/base ほか"]
    CLI --> Tpl["packages/web-templates"]
    CLI --> SDK["packages/sdk-typescript"]
    Web["packages/web-shell"] --> SDK
    Next["packages/qwen"] --> HK["packages/harness/cli"]
    Next --> HC["packages/harness/core"]
    Next --> HR["packages/harness/resource"]
```

通常 CLI の manifest は内部パッケージを `file:` で参照する。pnpm の `readPackage` フックは対象の名前を `workspace:*` に置換する。この依存グラフを基に `--cli-only` ビルドでは CLI の推移依存と追加指定パッケージを選ぶ。「依存に含まれる」と「起動時に読み込まれる」も別であり、前者はビルド、後者は遅延 import を含む制御フローから判断する。[通常 CLI の dependencies](../packages/cli/package.json#L44)・[Web から SDK を使う createDaemonClient](../packages/web-shell/client/daemon/availability.ts#L378)・[別 CLI の dependencies](../packages/qwen/package.json#L26)・[pnpm フック](../.pnpmfile.mjs#L59)・[ビルドのフィルター](../scripts/build.js#L69)

| 境界                          | 実際に渡るもの                                                                                                                   | 障害を切り分ける観測点                                                                                                                                                                                                                                                                                                       |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI → コア                    | 同じプロセス内の `Config`、`Part`、`AbortSignal`、モデルイベント。                                                               | コアが生成したイベントとホストが採用したイベントを分ける。[runModelRound](../packages/core/src/core/agent-loop.ts#L423)                                                                                                                                                                                                      |
| コア → モデル                 | 内部の生成リクエストを送信形式に変換する。OpenAI Chat Completions 用パイプラインなら SDK の `chat.completions.create` まで届く。 | モデル ID、選択されたプロバイダー、変換前後のフィールドを確認する。[LlmChat の送信](../packages/core/src/core/llm-chat.ts#L6566)・[OpenAI パイプライン](../packages/core/src/core/openaiContentGenerator/pipeline.ts#L715)                                                                                                   |
| TypeScript / Python SDK → CLI | 子プロセスと標準入出力で交換する stream-json。単発文字列でも SDK はセッション ID を持つユーザーメッセージに変換する。            | 実行ファイルの選択、子の終了、行ごとのフレームの順で確認する。[query](../packages/sdk-typescript/src/query/createQuery.ts#L99)・[ProcessTransport の引数](../packages/sdk-typescript/src/transport/ProcessTransport.ts#L334)・[Python の create_subprocess_exec](../packages/sdk-python/src/qwen_code_sdk/transport.py#L116) |
| Web Shell → daemon            | daemon SDK が transport を選び、REST+SSE 経路では操作は HTTP リクエスト、通知は SSE になる。                                     | HTTP の応答と購読ストリームの継続を別々に観測する。[RestSseTransport.fetch](../packages/sdk-typescript/src/daemon/RestSseTransport.ts#L55)・[SSE の変換](../packages/sdk-typescript/src/daemon/RestSseTransport.ts#L225)                                                                                                     |
| daemon → ACP エージェント     | 子プロセスを使う構成では標準入出力上の改行区切り JSON。エージェント側は `AgentSideConnection` で受ける。                         | 子が起動したか、プロトコル接続が成立したか、どのセッションの要求かを区別する。[createSpawnChannelFactory](../packages/acp-bridge/src/spawnChannel.ts#L549)・[ndJsonStream](../packages/acp-bridge/src/spawnChannel.ts#L650)・[runAcpAgent](../packages/cli/src/acp-integration/acpAgent.ts#L3415)                            |
| コア → MCP サーバー           | ツール発見・呼び出しのプロトコルメッセージ。拡張ごとにプロセスまたはネットワーク接続を持てる。                                   | 発見、登録、呼び出しのどこで失敗したかを調べる。[McpClient.connect](../packages/core/src/tools/mcp-client.ts#L589)・[MCP](09_MCP.md)                                                                                                                                                                                         |

## 常駐モードは何を所有するか

`serve` コマンドのハンドラーは `runQwenServe` を呼ぶ。そこでワークスペースに結び付いたブリッジを組み立て、HTTP(S) サーバーを生成し、最後に listen する。Express アプリを構成する `createServeApp` は独立しているため、ルートのテストとリスナーの起動テストを分けられる。セッション作成は `POST /session`、読み込みと再開はそれぞれ別ルート、ストリーム配信も別の登録箇所を持つ。[serve ハンドラー](../packages/cli/src/commands/serve.ts#L1403)・[ブリッジの構築](../packages/cli/src/serve/run-qwen-serve.ts#L6739)・[listen](../packages/cli/src/serve/run-qwen-serve.ts#L12283)・[createServeApp](../packages/cli/src/serve/server.ts#L940)・[復元ルート](../packages/cli/src/serve/routes/session.ts#L4629)

ブリッジが二つの実行エンジンを持つ場合、`createSessionExecutionEngineSelector` は**新規作成と復元で異なる根拠**を使う。新規作成は用途と managed エンジンの互換性で決める。復元は永続化された transcript に記録された所有エンジンを検証する。所有者を確認できなければエラーにし、managed 所有なのに現在のエンジンで処理できない場合もエラーにする。この制約は、別のエンジンが先の実行履歴を誤って継続することを防ぐ。[createSessionExecutionEngineSelector](../packages/cli/src/serve/session-execution-engine-selector.ts#L53)

## Java 制御プレーンで読むべき取引境界

`packages/managed-agent-server` は Java 21 の独立した Spring Boot アプリケーションである。起動時の設定とデータソース、制御、永続化、ランタイムとの契約は Maven の別モジュールに分かれる。ローカル CLI の `main` を理解するだけならデータベースは前提にならない。[Java バージョンとモジュール](../packages/managed-agent-server/pom.xml#L33)・[ManagedAgentServerApplication.main](../packages/managed-agent-server/server/src/main/java/com/alibaba/qwen/code/managedagent/ManagedAgentServerApplication.java#L57)

例えば、ユーザーメッセージキューへの更新が二度届いた場面を考える。`UserMessageController.command` はテナント、actor、session、冪等キー、コマンドをストアに渡す。`JdbcManagedUserMessageStore.command` はトランザクション内で actor を認可し、キーを検証してセッションをロックする。既に同じキーで処理した内容とダイジェストが一致すれば保存済みの結果を返し、異なれば競合を返す。この境界の再送を調査するときに見る識別子は、モデルの tool-call ID とは別に管理されている。[UserMessageController.command](../packages/managed-agent-server/server/src/main/java/com/alibaba/qwen/code/managedagent/api/UserMessageController.java#L28)・[JdbcManagedUserMessageStore.command](../packages/managed-agent-server/persistence/src/main/java/com/alibaba/qwen/code/managedagent/persistence/JdbcManagedUserMessageStore.java#L69)

内部のワーク取得 API にも独立した責務がある。`HarnessWorkController` はプールが有効な場合の `/poll`、返答、claim 放棄を担当する。`poll` は完了または失敗を `DeferredResult` に反映し、タイムアウトなら空の返答にする。ここでの空応答はモデルの生成失敗を意味しない。TypeScript 側の hosted session ルートも、オープン、観測、キャンセル、所有権を別々に登録する。本章の静的調査ではクラスタ上の可用性や再起動後の復元成功率までは評価していない。[HarnessWorkController.poll](../packages/managed-agent-server/server/src/main/java/com/alibaba/qwen/code/managedagent/api/HarnessWorkController.java#L32)・[registerHostedHarnessSessionRoutes](../packages/cli/src/serve/hosted-harness-session.ts#L59)

## Harness 版を読むときの分岐

`packages/qwen/src/main.ts` は旧形式の引数を変換し、`@qwen-code/cli` の `runCli` にモデル設定の準備やコマンド宣言を渡す。ここでの `@qwen-code/cli` は **packages/harness/cli** である。これに対して通常 CLI のパッケージ名は **@qwen-code/qwen-code** である。[製品側の runCli 呼び出し](../packages/qwen/src/main.ts#L14)・[Harness 側の runCli](../packages/harness/cli/src/startup/runCli.ts#L128)・[通常 CLI の manifest](../packages/cli/package.json#L2)

Harness コアの `query` は入力やモデル選択を整え、`createQueryStream` の返す非同期ジェネレータを返す。ストリーム内部ではリスナーがバスを購読し、`query.submitted` を発行してイベントを呼び出し元へ流す。共有ループの手続き版のように `query` 本体でツール実行の反復を探しても、その処理は見つからない。また `ResourceService` はユーザースコープとプロジェクトスコープを区別し、パス以外に信頼状態などを含めて再利用対象のプロジェクトを決める。[Harness の query](../packages/harness/core/src/core/agent-loop.ts#L51)・[QueryListener.submit](../packages/harness/core/src/event-bus/query/query-stream.ts#L118)・[イベントの yield](../packages/harness/core/src/event-bus/query/query-stream.ts#L385)・[contextKey](../packages/harness/resource/src/resource/core/resourceService.ts#L39)

**理解度の目安**。「SDK を使う」とだけ言われたとき、CLI 子プロセス版と daemon クライアント版について、障害が現れる通信境界を一つずつ挙げられるか。モデル応答に不正なツール引数が含まれたとき、応答を受け取る型、実行を判断する場所、結果を見せるホストを別々に指せれば、次は [処理フロー](04_PROCESS_FLOW.md) で時間順に追える。
