# 01　Qwen Code はどう仕事をするか

「このディレクトリに何があるか」という質問を例に考える。言語モデルが受け取るのはメッセージと利用可能なツールの説明である。実際にディレクトリを開くコードは利用者側で動く。Qwen Code は、この二つの実行場所を会話で結び、モデルの提案を検査し、ツールの実行結果を次の判断材料として返すコーディングエージェントである。この分担は、ディレクトリ一覧を読む実装と、その結果がモデル宛てリクエストに載ることを検証するテストの両方で確かめられる。[LSToolInvocation.listDirectory](../packages/core/src/tools/ls.ts#L175)・[runListDirectoryScenario](../integration-tests/cli/list_directory.test.ts#L16)

## 一回の依頼を二往復に分解する

| 観察する段階              | 例で起きること                                                                                                                                                                | ソースで確かめる点                                                                                                                                                |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. 依頼を受ける           | テストは一時ディレクトリを作り、ツールを有効にして、ファイルとサブディレクトリを配置する。最初の応答を返すのは模擬モデルである。                                              | [テストの準備](../integration-tests/cli/list_directory.test.ts#L59)                                                                                               |
| 2. モデルが操作を提案する | 最初の応答に名前 `list_directory`、引数 `{path: ...}`、呼び出し ID が含まれる。これは回答本文と区別して扱われる。                                                             | [fakeToolCall の使用](../integration-tests/cli/list_directory.test.ts#L21)・[runModelRound の ToolCallRequest 分岐](../packages/core/src/core/agent-loop.ts#L462) |
| 3. 実行環境が操作する     | `LSToolInvocation.execute` はキャンセルを監視し、`fs.stat` で種類を確認してから `fs.readdir` を呼ぶ。対象が通常ファイルなら専用エラー、空なら空の一覧を表す応答を組み立てる。 | [execute と listDirectory](../packages/core/src/tools/ls.ts#L171)                                                                                                 |
| 4. 結果をモデルに届ける   | 例の OpenAI 互換通信では、次のリクエストの `messages` に `role: 'tool'` が現れる。テストはそのメッセージにファイル名とサブディレクトリ名が含まれることを検査する。            | [結果の抽出](../integration-tests/cli/list_directory.test.ts#L31)・[検査](../integration-tests/cli/list_directory.test.ts#L73)                                    |
| 5. 応答を完了する         | テストでは最後の文も模擬モデルが返す。共有ループの手続き版では、中止理由がなく、モデルラウンドでツール要求がゼロなら `completed` を返す。                                     | [runAgentLoop](../packages/core/src/core/agent-loop.ts#L328)                                                                                                      |

このテストのもう一方のケースでは、既定で無効なツールを模擬モデルが要求する。結果には有効化に必要な設定名が含まれ、テスト用ファイル名は含まれない。この比較から、モデルに操作名を言わせることと、ホストがその機能を提供することが別々の判断だとわかる。ここで検証しているのは通信と実行の契約であり、実モデルが正しい操作を選ぶ確率は測っていない。[無効時のテスト](../integration-tests/cli/list_directory.test.ts#L80)

## 全体構成

矢印は利用する向き。双方向の通信も、呼び出しを始める側から一本の矢印で表した。下図の daemon は CLI を遠隔または別画面から扱う場合の一例である。

```mermaid
flowchart TD
    User["端末の利用者"] --> CLI["CLI / TUI / headless"]
    App["SDK を使うアプリ"] -->|stream-json / stdio| CLI
    Web["Web Shell"] -->|daemon SDK| Daemon["qwen serve"]
    Daemon -->|ACP 子プロセスを使う構成| CLI
    CLI --> Core["会話・ツール・権限の実行環境"]
    Core -->|リクエスト・ストリーム| Provider["設定されたモデル API"]
    Core -->|ツールの実行| Local["ファイル・シェル"]
    Core -->|MCP| Server["設定された MCP サーバー"]
```

図のプロセス境界は `ProcessTransport` による CLI 起動、`createSpawnChannelFactory` による ACP 子プロセス起動、`runAcpAgent` による標準入力の受信から確認できる。ツール拡張側では `McpClient.connect` が相手と接続する。daemon のエンジン選択や Java 制御プレーンは次章で扱う。[SDK の子プロセス](../packages/sdk-typescript/src/transport/ProcessTransport.ts#L134)・[ACP の spawn](../packages/acp-bridge/src/spawnChannel.ts#L549)・[runAcpAgent](../packages/cli/src/acp-integration/acpAgent.ts#L3342)・[McpClient.connect](../packages/core/src/tools/mcp-client.ts#L589)

## 利用者が選べる入口

- **対話端末**。CLI が入力、表示、終了のライフサイクルを持つ。Ink を使う経路では `startInteractiveUI` が React コンポーネントを端末に描画する。OpenTUI を選ぶ経路もある。[main の分岐](../packages/cli/src/llm.tsx#L1540)・[startInteractiveUI の render](../packages/cli/src/ui/startInteractiveUI.tsx#L330)
- **非対話実行とプログラム連携**。一回の質問を渡して結果を受け取る経路と、構造化イベントを扱う stream-json の経路がある。TypeScript SDK の `query` は文字列または非同期列を受け取り、CLI 子プロセスに送る。呼び出し元には `Query` が返る。[main の stream-json 分岐](../packages/cli/src/llm.tsx#L1763)・[query](../packages/sdk-typescript/src/query/createQuery.ts#L24)
- **コードを読む・編集する・コマンドを実行する**。コアにはパスを引数に取る宣言的ツールと、呼び出し一回分の実行オブジェクトがある。シェルの実行時は、ランタイムのポリシーに従って通常の実行サービスかサンドボックス経路を選ぶ。実際の利用可否には設定・権限・実行モードが関係する。[ReadFileTool](../packages/core/src/tools/read-file.ts#L710)・[ShellToolInvocation からの呼び出し](../packages/core/src/tools/shell.ts#L3975)・[executeRuntimeShell](../packages/core/src/sandbox/runtime-shell.ts#L22)・[ツールシステム](08_TOOL_SYSTEM.md)
- **セッション、外部ツール、拡張**。`serve` はセッションの作成・再開・イベント購読の窓口を提供する。MCP サーバーはツールを提供でき、拡張のマニフェストで接続先と公開ツールを指定する例もある。[registerSessionRoutes](../packages/cli/src/serve/routes/session.ts#L3418)・[SSE ルートの登録](../packages/cli/src/serve/server.ts#L4490)・[External Context の宣言](../integrations/external-context/qwen-extension.json#L12)
- **エディタ、メッセージング、Web**。VS Code の拡張は `activate` からコマンドやビューを用意する。Zed のマニフェストはエージェントサーバーを `--acp` で起動する。チャネル用の `DaemonChannelBridge` はメッセージをセッションへの prompt に接続する。接続方式は入口ごとに異なる。[VS Code activate](../packages/vscode-ide-companion/src/extension.ts#L114)・[Zed の targets](../packages/zed-extension/extension.toml#L13)・[DaemonChannelBridge.prompt](../packages/channels/base/src/DaemonChannelBridge.ts#L645)

## 技術を置き場所と結び付ける

| 技術                                            | 採用箇所と意味                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript / Node.js / ESM                      | 入力、イベント、ツールの応答を型で表し、Node がファイルや子プロセスを扱う。通常 CLI は必要な実行経路のモジュールを動的に読み込む。[runCliEntry](../packages/cli/src/cli.ts#L727)                                                                                                                                                                                              |
| React / Ink、React DOM                          | 端末とブラウザで描画先が異なる。同じ「画面の不具合」でも調査開始点が変わる。[端末側の render](../packages/cli/src/ui/startInteractiveUI.tsx#L330)・[ブラウザ側の createRoot](../packages/web-shell/client/main.tsx#L547)                                                                                                                                                      |
| 非同期ジェネレータ、モデル別 SDK                | `ContentGenerator` の契約に通常生成・ストリーム生成・埋め込みがある。ファクトリは OpenAI、OpenAI Responses、Qwen 系、Anthropic、Gemini / Vertex 用の分岐を持つ。各モデルの提供機能や実際の通信可否は個別の設定に依存する。[ContentGenerator](../packages/core/src/core/contentGenerator.ts#L40)・[createContentGenerator](../packages/core/src/core/contentGenerator.ts#L521) |
| Express、REST、SSE、ACP、MCP                    | Express は HTTP アプリを構成する。SSE はサーバーから購読者へのイベント列、ACP はクライアントとエージェント、MCP はクライアントとツール等を提供するサーバーの接点に現れる。[createServeApp](../packages/cli/src/serve/server.ts#L940)・[RestSseTransport](../packages/sdk-typescript/src/daemon/RestSseTransport.ts#L29)・[MCP の詳細](09_MCP.md)                              |
| pnpm / TypeScript コンパイラ / esbuild / Vitest | ワークスペースの依存順ビルドと配布用バンドル作成は別の段階。ソース単位のテストと、バンドルを別プロセスで実行するテストがある。[ビルド対象選択](../scripts/build.js#L69)・[バンドル入力](../esbuild.config.js#L209)・[統合テスト](13_TESTING.md)                                                                                                                               |
| Java / Spring Boot / JDBC                       | 管理サービスは独立した Maven モジュール群であり、セッション管理 API、ランタイム契約、永続化を持つ。[ManagedAgentServerApplication](../packages/managed-agent-server/server/src/main/java/com/alibaba/qwen/code/managedagent/ManagedAgentServerApplication.java#L29)・[モジュール一覧](../packages/managed-agent-server/pom.xml#L50)                                           |

**読むときの基準点**。通常 CLI の質問なら `packages/cli` と `packages/core`、別系統の Harness 版なら `packages/qwen` と `packages/harness` を開く。両方に CLI、ツール、モデル呼び出しが実装されている。どちらを読んでいるかは、ファイル名よりも入口の import で確定できる。[通常 CLI の依存](../packages/cli/package.json#L64)・[Harness 版の runCli 呼び出し](../packages/qwen/src/main.ts#L20)・[アーキテクチャ](02_ARCHITECTURE.md)
