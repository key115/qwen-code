# 09　MCP ── 外部の能力をセッションへ取り込む

コードを読んでいると「サーバーが設定された」「接続した」「ツールを発見した」「モデルに見えている」「今回の実行が許可された」という五つの状態に出会う。例えば、設定に名前があっても、承認待ちならプロセスを起動する前で止まる。以下では通常の CLI に使われる `packages/core` の経路を追う。[設定の組み立て](../packages/cli/src/config/config.ts#L2577)・[McpClientManager.discoverAllMcpTools](../packages/core/src/tools/mcp-client-manager.ts#L1068)・[利用者向け MCP 仕様](../docs/users/features/mcp.md)

## 誰が何を提供するか

MCP（Model Context Protocol）はホストと外部の提供者が能力を交換するプロトコルである。Qwen Code がホストになり、サーバーごとのクライアントが JSON-RPC の要求と応答を仲介する。**Tool** は引数を伴って起動する操作、**Resource** は URI を指定して読むデータ、**Prompt** はサーバーが提供するプロンプトである。クライアントに三つを登録しただけで、リソースの全文が LLM に渡ったり、ツールが実行されたりするわけではない。[McpClient.discoverAndReturn](../packages/core/src/tools/mcp-client.ts#L787)・[McpClient.readResource](../packages/core/src/tools/mcp-client.ts#L960)

| 情報               | 所有者とスコープ                                                                                                 | コード上の確認点                                                                                                                                      |
| ------------------ | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 接続先と起動方法   | CLI が設定スコープを合成する。bare/safe モードでは明示指定のサーバーを扱う                                       | [loadCliConfig 内の mcpServers](../packages/cli/src/config/config.ts#L2577)                                                                           |
| 接続、状態、再接続 | McpClientManager が名前ごとにクライアントを管理し、個々の McpClient が transport と状態を持つ                    | [McpClientManager](../packages/core/src/tools/mcp-client-manager.ts#L388)・[McpClient](../packages/core/src/tools/mcp-client.ts#L549)                 |
| 発見済みの宣言     | 個別接続では各レジストリへ登録する。接続プール利用時には共有スナップショットにセッション単位のフィルタを適用する | [McpClient.discover](../packages/core/src/tools/mcp-client.ts#L705)・[SessionMcpView.applyTools](../packages/core/src/tools/session-mcp-view.ts#L198) |
| 一呼び出しの値     | DiscoveredMCPTool は宣言と生のサーバー名を保持し、Invocation が引数、シグナル、結果を扱う                        | [DiscoveredMCPTool のコンストラクタ](../packages/core/src/tools/mcp-tool.ts#L1237)・[createInvocation](../packages/core/src/tools/mcp-tool.ts#L1436)  |

## 接続と発見

1. 共有可能な project/workspace 設定は、プロジェクトルート、名前、現在の設定ハッシュに一致する承認を調べる。設定が変われば `getState` は pending を返す。パッケージの内容やリモートサーバー実体のハッシュを照合する処理とは区別したい。bare/safe 時や YOLO 時には pending 一覧の扱いが変わる。[LoadedMcpApprovals.getState](../packages/cli/src/config/mcpApprovals.ts#L155)・[getPendingGatedMcpServers](../packages/cli/src/config/mcpApprovals.ts#L251)・[loadCliConfig の分岐](../packages/cli/src/config/config.ts#L2587)
2. 通常の起動は、まずレジストリを作り、対象セッションでは `Config.startMcpDiscoveryInBackground` が差分探索を開始する。フォルダ信頼やサーバーの承認状態を確認し、必要な接続だけを更新する。個別接続では `connect()` の成功後に `discover(cliConfig)` を呼ぶ。探索完了時には `llmClient.setTools()` で次のモデル要求に新しい宣言を反映する。旧来の同期初期化や手動の `restartMcpServers` は一括探索の経路を取る。[Config.initialize の分岐](../packages/core/src/config/config.ts#L4988)・[startMcpDiscoveryInBackground](../packages/core/src/config/config.ts#L5658)・[discoverAllMcpToolsIncremental](../packages/core/src/tools/mcp-client-manager.ts#L2159)・[個別の connect と discover](../packages/core/src/tools/mcp-client-manager.ts#L1434)・[restartMcpServers](../packages/core/src/tools/tool-registry.ts#L843)
3. `McpClient.connect` は transport とエラーハンドラーを準備し、SDK の接続処理を待ってから CONNECTED にする。サーバーからの `roots/list` には現在の作業ディレクトリ群をファイル URI と名前で返す。この能力はワークスペースの場所を通知する機構で、OS のパス制限を設定する機構とは役割が異なる。[McpClient.connect](../packages/core/src/tools/mcp-client.ts#L589)・[roots/list の応答](../packages/core/src/tools/mcp-client.ts#L632)
4. 接続済みのクライアントが prompts、resources、tools の探索を並行する。`discoverToolsWithMetadata` はカーソルをたどり、同一名の宣言の衝突、カーソル循環、ページ数（上限100）を扱う。個別接続のフィルタでは exclude が include より優先する。サーバーの入力スキーマと説明を宣言に変換して、ツール単位のラッパーを生成する。[並行探索](../packages/core/src/tools/mcp-client.ts#L808)・[discoverToolsWithMetadata](../packages/core/src/tools/mcp-client.ts#L1660)・[ラッパー生成](../packages/core/src/tools/mcp-client.ts#L1835)・[isEnabled](../packages/core/src/tools/mcp-client.ts#L2874)
5. 個別接続では `discover` がツールとプロンプトを登録する。リソースは新しい一覧が非空のとき同一サーバーの古い集合を置換する。一時的な一覧取得失敗でも既存リソースが消えにくい一方、サーバーが本当に空になった場合に古い一覧が残りうる。[McpClient.discover](../packages/core/src/tools/mcp-client.ts#L723)

### transport の選択

| 設定・経路         | 実装と境界                                                                                                                                                                                                                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ローカルの command | StdioClientTransport に実行ファイル・引数配列・環境・cwd を渡す。外部サーバーが同じ OS ユーザーの子プロセスになりうる。debug 時の stderr は別のデータ境界。[createTransport の stdio 分岐](../packages/core/src/tools/mcp-client.ts#L2824) |
| httpUrl            | StreamableHTTPClientTransport にエンドポイントとリクエスト用設定を渡す。HTTP 通信路とその認証情報をサーバー単位で確認する。[createTransport の HTTP 分岐](../packages/core/src/tools/mcp-client.ts#L2794)                                  |
| url                | SSEClientTransport を選ぶ。サーバーから継続的にイベントを受け取る旧来の接続方式を区別している。[createTransport の SSE 分岐](../packages/core/src/tools/mcp-client.ts#L2817)                                                               |
| SDK 管理のサーバー | SDK の制御チャネルに委譲する。メッセージ送信用コールバックがないと例外になる。[createTransport と SdkControlClientTransport](../packages/core/src/tools/mcp-client.ts#L2636)                                                               |

## 一件のツール呼び出しを追う

仮にサーバー名を catalog、サーバー側のツール名を lookup とする。モデル側では通常 `mcp__catalog__lookup` のような修飾名を使う。長い名前などは生成時に整形される。送信段階ではラッパーが保持する元の `serverToolName` と実引数を SDK に渡す。サーバー名を引数から再組み立てする必要はない。[名前生成と保持](../packages/core/src/tools/mcp-tool.ts#L1237)・[executeWithDirectClient](../packages/core/src/tools/mcp-tool.ts#L676)

```mermaid
sequenceDiagram
    participant R as ToolRegistry
    participant M as McpClientManager
    participant C as McpClient
    participant S as MCP SDK とサーバー
    participant T as DiscoveredMCPToolInvocation
    Note over R,M: 一括再探索の場合
    R->>M: discoverAllMcpTools
    M->>C: connect
    C->>S: transport 上で connect
    M->>C: discover
    C->>S: tools/list ほかの一覧
    S-->>C: 名前、説明、入力スキーマ等
    C->>R: registerTool
    Note over R,T: 後続ターンでツールを解決し実引数を検証、権限を評価
    T->>S: callTool に元の名前と arguments
    S-->>T: progress 通知、次いで CallToolResult
    T-->>T: 表示用とモデル用に変換
```

`BaseDeclarativeTool.build` はパラメーターを検証して invocation を作る。MCP invocation の既定権限はサーバー設定の trust とフォルダ信頼の両方が真で allow、それ以外は ask。この後に全ツール共通の権限管理がある。MCP サーバー申告の readOnlyHint を根拠に一律許可する仕組みではない。[BaseDeclarativeTool.build](../packages/core/src/tools/tools.ts#L526)・[getDefaultPermission](../packages/core/src/tools/mcp-tool.ts#L402)・[evaluatePermissionFlow](../packages/core/src/core/permissionFlow.ts#L64)

直接接続の `callTool` では進捗通知でアイドル監視を更新し、キャンセルシグナルを伝える。利用可能なクライアントに応じて CallableTool アダプター経由にも分岐する。結果の `buildMcpToolResult` はデータを Part に変換し、画像、メディア、テキストのサイズを扱い、モデル向け `llmContent`、人向け `returnDisplay`、保存した出力の参照を分離する。アプリケーションレベルの `isError` と接続の例外は回復方法が異なる。[execute](../packages/core/src/tools/mcp-tool.ts#L600)・[onprogress](../packages/core/src/tools/mcp-tool.ts#L701)・[buildMcpToolResult](../packages/core/src/tools/mcp-tool.ts#L1060)

## 障害を層ごとに切り分ける

| 観察した状態                     | 次に読む分岐                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 登録済み設定だが接続の形跡がない | pending、rejected、無効な設定、接続枠の順に接続前の処理を追う。[McpClientManager.discoverAllMcpTools](../packages/core/src/tools/mcp-client-manager.ts#L1068)                                                                                                                                                                                                                  |
| 接続したが対象のツールが見えない | サーバーの一覧、重複名、名前の include/exclude、モデル可視性、遅延ロードの別を確認する。全種類の一覧が空で可視性除外もない場合は探索エラー。[discoverAndReturn](../packages/core/src/tools/mcp-client.ts#L819)・[宣言の選別](../packages/core/src/tools/mcp-client.ts#L1796)                                                                                                   |
| 操作中に接続が切れた             | `handleReconnectOnError` はキャンセルやエラー種別を先に確認する。再接続できても結果が不明な書き込みを自動再実行するとは限らない。信頼されたサーバーとフォルダ、矛盾のない読取専用または冪等の注釈等を確認し、再取得した宣言も再検査する。[handleReconnectOnError](../packages/core/src/tools/mcp-tool.ts#L467)・[canSafelyReplay](../packages/core/src/tools/mcp-tool.ts#L545) |
| 認証を求められた                 | MCP 用 OAuth の `authenticate` は PKCE と state を使用し、コールバックが一致するか確認する。モデルへのログインとは資格情報の用途が異なる。[MCPOAuthProvider.authenticate](../packages/core/src/mcp/oauth-provider.ts#L696)・[state 照合](../packages/core/src/mcp/oauth-provider.ts#L277)                                                                                      |

**読解課題**　プロジェクトのサーバー設定を承認してから接続先の設定だけが変わった場合と、同じ接続先が提供するツールの説明だけが変わった場合を比較する。どちらで設定ハッシュが変わり、どちらで宣言の再発見が必要になるか。承認は設定内容に結び付き、外部の説明は探索で得る、という二つの時点をコード上で指せればよい。[承認状態のテスト](../packages/cli/src/config/mcpApprovals.test.ts#L49)・[発見の実装](../packages/core/src/tools/mcp-client.ts#L1835)・[次章の信頼境界](10_SECURITY.md)
