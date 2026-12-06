# 04　プロセスの起動から終了まで

「このフォルダーに何がある？」という入力を追う。対象はローカル CLI の通常の `-p` 実行で、`list_directory` を有効にしたケースとする。ここでは一回のユーザー入力を**ターン**、その中の一回のモデル問い合わせと応答処理を**ラウンド**と呼ぶ。ストリームには一ラウンドで複数のチャンクが届く。Java の Web アプリに置き換えるなら、HTTP ハンドラ一回が外部サービスを何度も呼ぶ形に近い。この章の順序は実装を静的に追った結果である。外部 API の応答時間やプロバイダー固有の挙動は計測していない。

## どの入口から起動したか

| 入口                                       | 最初に何が動くか                                                                                                                                                      | 読む場所                                                                                                                                                       |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 配布された `qwen`                          | bin ラッパーは更新版の有無、フラグ、実行環境を考慮して CLI を選び、同一プロセスで import または子プロセスで実行する。ビルド時、`dist/cli.js` の元は `src/cli.ts`。    | [cli-entry.js の起動分岐](../scripts/cli-entry.js#L454) · [mainBuild.entryPoints](../esbuild.config.js#L208)                                                   |
| ビルド済みの開発環境で `npm start`         | `scripts/start.js` がビルド状態を確認して Node で `packages/cli` を起動する。パッケージ入口は特殊なワーカーの引数を先に判別し、通常は `runCliEntryPoint` に合流する。 | [start.js の引数構築](../scripts/start.js#L58) · [index.ts の startup](../packages/cli/index.ts#L11)                                                           |
| ヘルプ、バージョン、一部の管理サブコマンド | `runCliEntry` は軽量経路を先に試す。通常の会話ではここを通過し `llm.tsx` を動的 import して `main()` を待つ。`--version` 成功で確認できる範囲は、この分岐まで。       | [runCliEntryPoint](../packages/cli/src/cli.ts#L847) · [runCliEntry の分岐](../packages/cli/src/cli.ts#L650) · [main 呼び出し](../packages/cli/src/cli.ts#L727) |

## 設定値から実行可能なセッションへ

1. **引数と設定の読み込み。** `main` は `parseArguments` を待ち、bare モードなら最小設定、通常は `loadSettings` を選ぶ。設定マージの基本順は system defaults → user → workspace → system。ワークスペースの信頼判定や、特定の設定に対する制限が先に適用される。たとえばプロジェクトに書かれた値をそのまま高権限のフックとして使うモデルでは、この処理を説明できない。[main](../packages/cli/src/llm.tsx#L502) · [bare 分岐](../packages/cli/src/llm.tsx#L575) · [loadSettings](../packages/cli/src/config/settings.ts#L1168) · [mergeSettings](../packages/cli/src/config/settings.ts#L673)
2. **設定を実行オブジェクトに変換。** `loadCliConfig` がマージ済み設定、引数、ワークスペース等から `Config` を生成する。`Config` はサービスの参照も持ち、コンストラクター内で自身を渡して `LlmClient` を作る。`new Config` だけではツール一覧やチャットの初期化完了を意味しない。[loadCliConfig 呼び出し](../packages/cli/src/llm.tsx#L1130) · [new Config](../packages/cli/src/config/config.ts#L3166) · [LlmClient の構築](../packages/core/src/config/config.ts#L4118)
3. **認証と表示環境の準備。** `initializeApp` は言語を決定し、選ばれた認証方式で `performInitialAuth` を待ち、テーマを検証する。戻り値の `authError`、`shouldOpenAuthDialog` などを呼び出し側が使用する。IDE モードでは指定に従い接続を待つか描画後に遅延させる。[initializeApp](../packages/cli/src/core/initializer.ts#L64) · [呼び出し側](../packages/cli/src/llm.tsx#L1391)
4. **実行モードごとの初期化。** 通常の非対話経路は `Config.initialize()` の後 `waitForMcpReady()` を待つ。初回のモデル要求に利用可能なツールを載せるためである。権限マネージャー、ツールレジストリ、LLM クライアントの準備順を追える。対話 Ink では UI 側に初期化の呼び出しがあり、stream-json 入力では SDK からの初期制御要求を扱えるよう初期化タイミングが異なる。[非対話の分岐](../packages/cli/src/llm.tsx#L1640) · [Config のサービス初期化](../packages/core/src/config/config.ts#L4957) · [AppContainer](../packages/cli/src/ui/AppContainer.tsx#L1182)
5. **チャット開始。** `LlmClient.startChat` が初期履歴やスナップショットを取得し、システム指示とツール宣言をそろえる。主セッションの指示には基本指示、メディア関連の指示、コンテキストファイル、追記設定、メモリという層がある。質問するたびに全設定をファイルから再ロードする作りではない。[startChat](../packages/core/src/core/client.ts#L3138) · [getMainSessionSystemInstruction](../packages/core/src/core/client.ts#L2425) · [プロンプト生成の詳細](07_PROMPT_ENGINEERING.md)

## 入力を受け取る場所

`isInteractiveInvocation` は `promptInteractive` がある場合、または `query` と `prompt` がなく stdin が TTY の場合に対話を選ぶ基礎判定である。`main` には ACP などの別の分岐もある。`stream-json` は出力形式としても入力形式としても現れるため、どちらのフラグの話かを区別したい。[isInteractiveInvocation](../packages/cli/src/utils/interactive-mode.ts#L7) · [main のモード分岐](../packages/cli/src/llm.tsx#L1475)

| 入力経路                | 会話への受け渡し                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-p`、通常の標準入力    | 非 TTY かつ stream-json 入力以外なら `readStdin` で読み、入力があれば質問と組み合わせる。`runNonInteractive` は初期入力を `Content[]` の `role: 'user'` と `parts` に置く。[stdin の合成](../packages/cli/src/llm.tsx#L1699) · [初期メッセージ](../packages/cli/src/nonInteractiveCli.ts#L1819)                                                                                                                                                                                                                 |
| ターミナル UI           | 通常の Ink では `startInteractiveUI` が `AppContainer` を描画し、ユーザー入力から `submitQuery(..., SendMessageType.UserQuery, ...)` を呼ぶ。`useLlmStream` がイベント処理とツール結果の再送を UI 状態と結ぶ。OpenTUI の要求、実行環境、strict 設定によってレンダラーの選択は変わる。[Ink の render](../packages/cli/src/ui/startInteractiveUI.tsx#L330) · [AppContainer の送信](../packages/cli/src/ui/AppContainer.tsx#L3554) · [selectTuiRenderer](../packages/cli/src/ui/opentui/renderer-selection.ts#L72) |
| SDK の stream-json 入力 | `runNonInteractiveStreamJson` がセッション単位で入力を扱い、`Session` が受け取った入力から `runNonInteractive` を呼ぶ。一行ごとに CLI のプロセスを起動し直す通信ではない。[runNonInteractiveStreamJson](../packages/cli/src/nonInteractive/session.ts#L1225) · [Session からの呼び出し](../packages/cli/src/nonInteractive/session.ts#L565)                                                                                                                                                                     |

## 質問、ツール要求、回答の一往復

以下は通常の headless、共通ループ・イベントバス有効、モデルが一回ツールを要求するケース。矢印はモジュール間での受け渡しを表し、間にあるアダプターは一部省略した。個々の関数まで辿る場合は [呼び出し関係](17_CALL_GRAPH.md) を使う。

```mermaid
sequenceDiagram
    participant U as 利用者
    participant N as runNonInteractive
    participant K as 共通ループとイベントバス
    participant C as LlmClient と Turn
    participant P as LlmChat とモデル API
    participant S as CoreToolScheduler
    participant F as LSToolInvocation
    U->>N: 質問と設定
    N->>K: UserQuery の parts と promptId
    K->>C: runModelRound
    C->>P: 履歴とツール宣言を含む要求
    P-->>C: モデル応答の functionCall
    C-->>K: ToolCallRequest
    K->>S: バッチ実行を依頼
    S->>F: 検証・許可後に execute
    F-->>S: llmContent と returnDisplay
    S-->>K: 呼び出しに対応した結果
    K-->>N: next_round と結果 parts
    N->>K: ToolResult を次ラウンドに投入
    K->>C: 同じ質問に対する続き
    C->>P: ツール結果を含む履歴
    P-->>C: 回答テキスト
    C-->>K: Content と終了イベント
    K-->>N: ラウンド結果
    N-->>U: 出力形式に応じて回答
```

**送信側。** `LlmClient.sendMessageStream` は送信種別・予算・キャンセルを見ながら今回の `Turn` と送信パーツを用意する。`Turn.run` は通常 `LlmChat.sendMessageStream` へ要求を渡す。`makeApiCallAndProcessStream` のプロバイダー呼び出しは `ContentGenerator.generateContentStream`。OpenAI Chat Completions 経路ならパイプラインが SDK の `chat.completions.create` を呼ぶ。従って質問文字列が直接 HTTP ボディになるわけではなく、履歴、システム指示、モデル設定、ツール宣言が送信内容に関与する。[Turn.run を呼ぶ箇所](../packages/core/src/core/client.ts#L5800) · [Turn.run](../packages/core/src/core/turn.ts#L839) · [generator への引き渡し](../packages/core/src/core/llm-chat.ts#L6566) · [executeStream](../packages/core/src/core/openaiContentGenerator/pipeline.ts#L692)

**受信側。** `Turn.handlePendingFunctionCall` が名前・引数・呼び出し ID 等を `ToolCallRequestInfo` に変換する。共通ループがラウンドの要求を集め、既定 executor が `CoreToolScheduler.schedule` へ渡す。許可されて実行された `LSToolInvocation.listDirectory` はファイル一覧を読み、モデル向けの `llmContent` と表示用の `returnDisplay` を返す。headless の主ループは `maxRounds: 1` で共通ループを呼ぶため、`next_round` を受け取ると `result.parts` を次のメッセージへ移す。これがモデルが実際の一覧を踏まえて回答できる理由である。[handlePendingFunctionCall](../packages/core/src/core/turn.ts#L1136) · [schedule 呼び出し](../packages/core/src/core/agent-loop.ts#L924) · [一覧と結果の分離](../packages/core/src/tools/ls.ts#L298) · [次のメッセージの組み立て](../packages/cli/src/nonInteractiveCli.ts#L3322)

**表示と後始末。** `runNonInteractive` の host はイベントを出力アダプターに渡す。`JsonOutputAdapter.emitResult` はテキストモードの成功を stdout、失敗時のメッセージを stderr に出し、JSON モードでは構造化した結果を出す。`StreamJsonOutputAdapter` は改行区切りのメッセージを出す。`main` は通常の単発実行を `try/finally` で囲み `runExitCleanup` の後、保存した戻り値で終了する。登録済みの処理には `config.shutdown` が含まれる。終了処理は時間制限付きなので、「終了した」だけで全外部処理の完了は証明できない。[イベントの配送](../packages/cli/src/nonInteractiveCli.ts#L2944) · [JsonOutputAdapter.emitResult](../packages/cli/src/nonInteractive/io/JsonOutputAdapter.ts#L116) · [stream-json 書き出し](../packages/cli/src/nonInteractive/io/StreamJsonOutputAdapter.ts#L83) · [shutdown の登録](../packages/cli/src/llm.tsx#L1308) · [finally](../packages/cli/src/llm.tsx#L1808) · [runExitCleanupPass](../packages/cli/src/utils/cleanup.ts#L83)

## どの境界で失敗したか

| 症状                           | 実装で確認する分岐                                                                                                                       | 観測の意味                                                                                                                                                   |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 非対話モードで認証できない     | [validateNonInteractiveAuth](../packages/cli/src/validateNonInterActiveAuth.ts#L16)                                                      | 認証方式の未選択、強制された方式との不一致、資格情報の検証・更新失敗を扱う。JSON 系ではエラー結果を出力し、テキストでは stderr に出してコード 1 で終了する。 |
| 空の入力で終了                 | [main の入力チェック](../packages/cli/src/llm.tsx#L1783)                                                                                 | 通常の非対話経路では stderr と終了コード 1。API への送信以前に止まる。                                                                                       |
| MCP サーバーからツールが出ない | [main の getFailedMcpServerNames](../packages/cli/src/llm.tsx#L1674)                                                                     | 検出の完了後に失敗した名前を警告し、接続できたサーバーと組み込みツールで継続する経路がある。                                                                 |
| 応答途中でフォールバック       | [Turn.run の保留解除](../packages/core/src/core/turn.ts#L904) · [runModelRound の取り消し](../packages/core/src/core/agent-loop.ts#L461) | 放棄した応答の tool call を次の試行に引き継ぐと二重実行になる。両層で未確定要求を破棄する。                                                                  |
| モデル API が失敗              | [Turn.run の構造化エラー](../packages/core/src/core/turn.ts#L1131) · [host.onModelEvent](../packages/cli/src/nonInteractiveCli.ts#L2970) | headless の共有経路は API エラーを形式に応じて整形し `AlreadyReportedError` を投げ、最終処理で二重表示を抑える。                                             |
| ツールの対象を読めない         | [LSToolInvocation.listDirectory](../packages/core/src/tools/ls.ts#L302)                                                                  | 例外を `ToolErrorType.LS_EXECUTION_ERROR` のツール結果に変える経路がある。中断済みの signal は再度 throw する。モデル送信エラーとは調査先が異なる。          |
| 中断、重複、回数上限           | [runNonInteractive の result.reason 分岐](../packages/cli/src/nonInteractiveCli.ts#L3303)                                                | 中断は `routeAbort`、繰り返すプロバイダー ID はループ停止、セッション回数上限は専用経路へ進む。一律に空回答と解釈しない。                                    |

**読解演習。** [list_directory の統合テスト](../integration-tests/cli/list_directory.test.ts#L16) で、最終自然文の前に「モデルへの次のリクエストに実際のファイル名が入った」と確認できる行を探す。`runListDirectoryScenario` が抽出する `role: 'tool'` は外部 API 側の記録であり、CLI 内部の `role: 'user'` と `functionResponse` が境界で変換された結果である。後者だけを検索してもこのテストの観測点には届かない。
