# 18　データフローと状態の寿命

`list_directory` の結果に含まれるファイル名は、どこに届き、いつまで残るか。ローカルのヘッドレス CLI と OpenAI 互換接続を例にすると、表示用データ、次の推論用データ、再開用データは途中で分岐する。Java のアプリケーションで HTTP DTO・ドメインオブジェクト・永続化レコードを分けて追うのと同じ読み方ができる。

```mermaid
flowchart TD
  U["利用者の依頼"] --> CLI["runNonInteractive"]
  CFG["設定・コンテキストファイル"] --> SYS["systemInstruction"]
  CLI --> H["LlmChat の Content 履歴"]
  SYS --> REQ["GenerateContent 要求"]
  H --> REQ
  REG["公開したツール宣言"] --> REQ
  REQ --> CV["ContentGenerationPipeline"]
  CV -->|HTTP の messages と tools| API["モデル接続先"]
  API -->|チャンク| TURN["Turn のイベント"]
  TURN -->|本文| OUT["CLI 出力"]
  TURN -->|ToolCallRequest| EX["許可判定を経たツール実行"]
  FS["作業領域のディレクトリ"] --> EX
  EX -->|functionResponse と callId| H
  EX -->|実行表示| OUT
  CLI --> REC["ChatRecordingService"]
  H -->|採用した応答| REC
  EX -->|確定したツール結果| REC
  REC -->|ローカル記録経路| LOG["セッション JSONL"]
  LOG -->|再開時に投影| H
```

矢印はデータの移動を表す。例えば `Turn` が直接ファイルシステムを呼ぶという意味ではない。呼出元と呼出先の順序は[関数呼び出し図](17_CALL_GRAPH.md)、ポリシーの適用点は[ツールシステム](08_TOOL_SYSTEM.md)にある。

## ディレクトリ名がモデルへ戻るまで

| 時点               | データ構造と変換                                                               | 確認できる事実                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------ | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ① 依頼受付         | 入力 → `currentMessages[0].parts` と `currentPromptId`                         | ヘッドレス経路の一つで、`runNonInteractive` が Part 列・中断信号・相関 ID をコアへ渡す。ユーザー発話の記録と実際の送信はタイミングが分かれる。[sendMessageStream の呼び出し](../packages/cli/src/nonInteractiveCli.ts#L3364) · [recordUserTurn](../packages/core/src/core/client.ts#L383)                                                                                                                          |
| ② 推論入力         | `Content[]` + `config.systemInstruction` + ツール宣言 → HTTP 本文              | チャットが送信用履歴を準備し、コンバーターが system を先頭に加え、履歴を展開して不整合な関数呼び出しを整理する。[LlmChat.getRequestHistory](../packages/core/src/core/llm-chat.ts#L3085) · [convertLlmRequestToOpenAI](../packages/core/src/core/openaiContentGenerator/converter.ts#L526)                                                                                                                         |
| ③ モデルの提案     | ストリーム中の function call → `ToolCallRequestInfo`                           | 名前、引数、呼び出し ID を保持し、`pendingToolCalls` に載せる。ヘッドレス側に届いた呼び出しはバッチとして実行処理に進む。[Turn.handlePendingFunctionCall](../packages/core/src/core/turn.ts#L1136) · [processToolCallBatch を呼ぶ分岐](../packages/cli/src/nonInteractiveCli.ts#L3446)                                                                                                                             |
| ④ ローカル読み取り | `LSToolParams.path` → ディレクトリエントリー → `ToolResult`                    | `LSToolInvocation` の実装では `fs.readdir` で名前を取得し、フィルタリング・整形してモデル向けの `llmContent` と表示情報を返す。このツールが読む対象は一覧であり、通常ファイルの本文を読む処理とは別である。[LSToolInvocation.execute](../packages/core/src/tools/ls.ts#L171) · [成功結果](../packages/core/src/tools/ls.ts#L298)                                                                                   |
| ⑤ 実行結果の再投入 | ツール名・callId・結果 → `functionResponse` を含む Part → 次の user エントリー | スケジューラのモデル向け変換、バッチの確定、再送の順に追う。UI 表示用の値とは別の経路で、元のツール呼び出しとの対応を保持する。[convertToFunctionResponse の利用箇所](../packages/core/src/core/coreToolScheduler.ts#L7813) · [確定した結果と記録](../packages/cli/src/nonInteractiveCli.ts#L2742) · [currentMessages の更新](../packages/cli/src/nonInteractiveCli.ts#L3533)                                      |
| ⑥ 次のモデル要求   | コア内部の user / functionResponse → Chat Completions の tool メッセージ       | ここで初めて読み取った名前が次の推論入力の一部になる。模擬サーバーのテストは最終表示だけを見るのではなく、**次の要求中の tool メッセージ**に `file1.txt` と `subdir` が入っていることを検査する。機能を有効にしない対照例では名前は返らない。[runListDirectoryScenario](../integration-tests/cli/list_directory.test.ts#L17) · [有効時・既定時のアサーション](../integration-tests/cli/list_directory.test.ts#L55) |

**読解上の落とし穴。** プロバイダーの role は通信形式の属性である。コア内部の `role: 'user'` は人間が入力した文章だけを意味しない。ツール結果や起動時のリマインダーも user 側の Part として表現される。入力の出所は呼び出し ID、Part の種類、記録上の provenance と合わせて調べる。[getInitialChatHistory](../packages/core/src/core/environmentContext.ts#L773) · [ChatRecordingService.createBaseRecord](../packages/core/src/services/chatRecordingService.ts#L2736)

## 何がどこに残るか

| 所有者                     | 表現・寿命                                                                                                                                                                                       | 保存・破棄の境界                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `LlmClient` / `LlmChat`    | 現在のセッションの履歴、生成設定、利用量。送信には必要な履歴を選んで使う。                                                                                                                       | 表示対象の全記録と API 用の履歴は一致しない。圧縮に成功すると過去を要約した履歴へ移行できる。プロセス内オブジェクトの解放とディスク消去は別である。[getHistory](../packages/core/src/core/llm-chat.ts#L6736) · [tryCompressChat](../packages/core/src/core/client.ts#L6758)                                                                                                                                                                                                                                                                                              |
| `Turn`                     | 一回のモデル呼び出しに対応する保留中のツール要求、終了理由、応答 ID 等。                                                                                                                         | 再試行・モデル代替の通知時に部分状態をクリアする。UI に一時表示された文字が、そのまま採用済みの履歴になる保証はない。[Turn.run](../packages/core/src/core/turn.ts#L902) · [採用と記録の判定](../packages/core/src/core/llm-chat.ts#L8274)                                                                                                                                                                                                                                                                                                                                |
| `ChatRecordingService`     | `ChatRecord` に `uuid`、`parentUuid`、`sessionId`、時刻、種類、作業ディレクトリなどを持たせる。ユーザーは Part、アシスタントはメッセージ・モデル・任意の使用量、ツールは結果とメタデータを持つ。 | 書き込みは `operationTail` につなぎ、使用中の writer に渡す。Managed sink がある分岐では同じ生レコードをローカル経路でも追記する二重書き込みを避ける。通常の記録メソッド呼び出しと永続化完了を区別し、終了時の `flush` / `close` を追う。[createBaseRecord](../packages/core/src/services/chatRecordingService.ts#L2736) · [enqueueRecordWrite](../packages/core/src/services/chatRecordingService.ts#L2877) · [recordAssistantTurn](../packages/core/src/services/chatRecordingService.ts#L4304) · [close](../packages/core/src/services/chatRecordingService.ts#L3569) |
| ローカルのセッションストア | 保存場所の起点は `Storage.getProjectDir()`。実行時 base の下でプロジェクトルートを `sanitizeCwd` した識別子に分け、`chats/<sessionId>.jsonl` を扱う。ランタイム用ディレクトリの上書きもある。    | 再開時には選んだセッションから有効な会話を再構成する。アーカイブ（active と別の保管場所へ移す）、セッション削除（関連データの整理を含む）、モデル向け圧縮には別々の入口がある。[Storage.getProjectDir](../packages/core/src/config/storage.ts#L619) · [getChatsDir](../packages/core/src/services/sessionService.ts#L1177) · [loadSession](../packages/core/src/services/sessionService.ts#L3921) · [archiveSessions](../packages/core/src/services/sessionService.ts#L5201) · [removeSession](../packages/core/src/services/sessionService.ts#L4761)                    |
| プロバイダーの接続先       | 一要求に必要な履歴、システム指示、宣言が外部へ出る。画像などを持つ Part が含まれる経路もある。                                                                                                   | Responses 実装ではアプリ側の履歴から再構成し `store: false` を設定する。これはその API 要求の属性であり、接続先や中継サービスのあらゆるログの物理削除を確認したことにはならない。[ResponsesPipeline.buildRequest](../packages/core/src/core/openaiResponsesContentGenerator/responses-pipeline.ts#L449)                                                                                                                                                                                                                                                                  |

## 機密情報の流れを三つに分ける

**接続資格情報。** OpenAI 互換の `buildClient` は `apiKey`、`baseURL`、カスタムヘッダー等を SDK に渡す。一方、モデルの文章入力はコンバーターの `messages` が運ぶ。設定オブジェクトが同じパッケージ内にあることは、API キーをシステム指示に含める根拠にはならない。モデルの切り替えを調べるときには、前の接続先のキーを再利用できる条件を確認する。[buildClient](../packages/core/src/core/openaiContentGenerator/provider/default.ts#L119) · [ModelsConfig.switchModel](../packages/core/src/models/modelsConfig.ts#L735)

**利用者の文章と作業領域の情報。** コンテキストファイル、ユーザー入力、ツールの結果は、送信対象に採用されるとモデルの入力になる。そのためディレクトリを読む許可と、そこから得た名前が次の要求に載ることをセットで考える必要がある。ローカル記録にも情報が残り得る。`createToolResultRecord` には一部の表示内容をコンパクトにする処理があるが、表示の短縮だけで送信済み・保存済みデータ全体の秘匿を保証することはできない。[Config.refreshHierarchicalMemory](../packages/core/src/config/config.ts#L5751) · [createToolResultRecord](../packages/core/src/services/chatRecordingService.ts#L4490)

**観測データ。** `logUserPrompt` の OpenTelemetry 側では長さ・ID と、設定 `getTelemetryLogPromptsEnabled()` に従って加える本文属性を分ける。同じ関数の先頭には別の `QwenLogger` 呼び出しもある。さらに `enableOpenAILogging` は別設定で、要求・応答・エラー等をローカル JSON に書く経路がある。一つの収集設定からすべての保存先の挙動を結論づけてはいけない。外部サービスの保持・削除方針、配備先の ACL、バックアップや各拡張での二次保存はこのコード経路の静的調査では未確認である。[logUserPrompt](../packages/core/src/telemetry/loggers.ts#L304) · [LoggingContentGenerator](../packages/core/src/core/loggingContentGenerator/loggingContentGenerator.ts#L213) · [OpenAILogger.logInteraction](../packages/core/src/utils/openaiLogger.ts#L190) · [信頼境界](10_SECURITY.md)

## 手を動かして確かめる

既存の `list_directory.test.ts` を開き、(1) テストが作ったファイル名、(2) 模擬モデルの引数、(3) 受け取った tool メッセージ、(4) 最終返答、の四つに下線を引く。最終返答を模擬モデルに固定しても、③を検証すればローカルの実行結果を本当に再送したか判定できる理由を説明する。次に「モデルの要求にファイル名がない」と仮定し、`LSToolInvocation` の結果、`currentMessages`、コンバーターの順で、最初に情報が失われた境界を特定する計画を立てる。[統合テスト](../integration-tests/cli/list_directory.test.ts#L17) · [テスト手順](13_TESTING.md)
