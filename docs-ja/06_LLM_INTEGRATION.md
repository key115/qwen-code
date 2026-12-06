# 06　LLM との通信を一往復ずつ読む

「同じモデル名なのに返答が違う」という現象を調べるとき、確認したいのは、選択されたモデルと接続先、実際に送った履歴、その応答をどこまで受理したかの三点である。本章ではローカル CLI の `packages/core` の主会話を **OpenAI Chat Completions 互換接続**で追う。プロバイダー名、認証方式、HTTP 上の API 形式はそれぞれ別の設定軸になる。本文の数値は対象コミットの既定値である。

## モデルの選択と生成器の寿命

`ContentGenerator` は通常応答、ストリーム応答、埋め込みの契約を定義する。主会話で使うストリームの型は `Promise<AsyncGenerator<GenerateContentResponse>>`。外側の Promise が解決した後にも、内側の列を読む途中で障害が起こり得る。Java でいえばクライアントのインターフェースには似ているが、呼び出し成功を一件の応答完了とみなすと障害箇所を見誤る。[ContentGenerator](../packages/core/src/core/contentGenerator.ts#L40) · [Turn.run](../packages/core/src/core/turn.ts#L881)

`createContentGenerator` は構成を検証し、認証方式で実装を選び、遅延ロードする生成器の内側で `LoggingContentGenerator` に包む。接続先別の実装をアプリ起動時にすべて読み込む必要がなく、記録の入口も共通化できる。Qwen OAuth のクライアント取得は遅延生成器を返す前に行う。[createContentGenerator](../packages/core/src/core/contentGenerator.ts#L521) · [LazyContentGenerator](../packages/core/src/core/contentGenerator.ts#L451)

| 構成                         | 送信の境界と調査の入口                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenAI Chat Completions 互換 | SDK クライアントに API キーや URL を設定し、変換後の要求を `chat.completions.create` に渡す。[DefaultOpenAICompatibleProvider](../packages/core/src/core/openaiContentGenerator/provider/default.ts#L134) · [ContentGenerationPipeline.executeStream](../packages/core/src/core/openaiContentGenerator/pipeline.ts#L692)                                        |
| OpenAI Responses             | `ResponsesPipeline` が別の要求を作る。会話入力は Responses の `input` となり、ペアを欠く function call の整理とプロンプトキャッシュ用の処理を経る。[executeStream](../packages/core/src/core/openaiResponsesContentGenerator/responses-pipeline.ts#L312) · [buildRequest](../packages/core/src/core/openaiResponsesContentGenerator/responses-pipeline.ts#L449) |
| Anthropic                    | ストリーム用に変換した要求を `client.messages.create` に渡す。応答のブロック列をコアの表現に合わせる。[AnthropicContentGenerator.generateContentStream](../packages/core/src/core/anthropicContentGenerator/anthropicContentGenerator.ts#L370)                                                                                                                  |
| Gemini / Vertex AI           | ファクトリーが共通の生成器を選び、その `models.generateContentStream` が SDK 呼び出しを担う。[createLlmContentGenerator](../packages/core/src/core/llm-content-generator/index.ts#L27) · [generateContentStream](../packages/core/src/core/llm-content-generator/llm-content-generator.ts#L1078)                                                                |
| Qwen OAuth / Subscription    | ファクトリーにそれぞれ独立した分岐がある。どの認証を構成したかから読むと、同じ Qwen 名のモデルでもクライアントを取り違えにくい。[認証分岐](../packages/core/src/core/contentGenerator.ts#L559) · [createSubscriptionContentGenerator](../packages/core/src/qwen/subscription-content-generator.ts#L104)                                                         |

モデル切り替えの境界は `Config.switchModel → ModelsConfig.switchModel`。後者は通常の登録モデルを認証方式・モデル ID・任意の base URL で検索する。画像専用・音声専用・リアルタイム専用など主会話に使えないモデルを拒否し、既定値を適用して変更コールバックを待つ。前の鍵を引き継げるかは、認証方式の組み合わせ、前後のエンドポイント、環境変数名などの条件で決まる。失敗時は保存しておいたモデル設定のスナップショットに戻す。ランタイムモデルの参照 ID は別分岐で処理する。[Config.switchModel](../packages/core/src/config/config.ts#L8480) · [ModelsConfig.switchModel](../packages/core/src/models/modelsConfig.ts#L690)

## 一往復のデータ構造

```mermaid
sequenceDiagram
    participant T as Turn
    participant C as LlmChat
    participant G as ContentGenerator のラッパー
    participant P as OpenAIContentGenerator と Pipeline
    participant A as Chat Completions 接続先
    T->>C: sendMessageStream(model, message と abortSignal)
    C->>C: 送信用履歴と generationConfig を構成
    C->>G: generateContentStream(request, prompt_id)
    G->>P: ストリーム生成を委譲
    P->>A: messages / tools / model / stream
    loop 受信中
      A-->>P: ChatCompletionChunk
      P-->>C: GenerateContentResponse
      C-->>T: チャンクまたは制御イベント
    end
    T-->>T: Content または ToolCallRequest 等に振り分け
```

1. `Turn.run` の通常経路が message と abortSignal を渡す。`LlmChat` は送信用の履歴を選び、`model`、`contents`、`config` を整えて送る。system instruction および tool declarations は config 側にある。再試行時には同じ送信試行の入力を再利用する。[Turn.run](../packages/core/src/core/turn.ts#L874) · [LlmChat.getRequestHistory](../packages/core/src/core/llm-chat.ts#L3085) · [makeApiCallAndProcessStream](../packages/core/src/core/llm-chat.ts#L6432)
2. `OpenAIContentGenerator.generateContentStream` がパイプラインを呼ぶ。`buildRequest` はコアの `Content[]` をメッセージ列に変換し、モデル、生成設定、応答形式、ストリーム用の `include_usage` などを組み立てる。関数宣言は OpenAI が読む名前・説明・引数スキーマへ変換される。[OpenAIContentGenerator](../packages/core/src/core/openaiContentGenerator/openaiContentGenerator.ts#L75) · [buildRequest](../packages/core/src/core/openaiContentGenerator/pipeline.ts#L1413) · [convertLlmToolsToOpenAI](../packages/core/src/core/openaiContentGenerator/converter.ts#L415)
3. `executeStream` は SDK が公開する HTTP ヘッダーを取得できる場合、イベント列と互換な Content-Type かを調べる。接続成功を表す HTTP 200 でも、届いたのがゲートウェイの HTML ならストリームとして扱えない。[executeStream の Content-Type 検査](../packages/core/src/core/openaiContentGenerator/pipeline.ts#L749)
4. 受信デルタは本文・思考・ツール呼び出し・終了理由・使用量を含み得る。`convertOpenAIChunkToLlm` の結果を消費し、`Turn` は表示用の Content とツール実行要求を異なるイベントとして通知する。引数 JSON が複数チャンクに分かれる場合があるため、テキスト片を受信するたびにツールを起動する実装にはできない。[convertOpenAIChunkToLlm](../packages/core/src/core/openaiContentGenerator/converter.ts#L1629) · [Turn.run のイベント変換](../packages/core/src/core/turn.ts#L955) · [handlePendingFunctionCall](../packages/core/src/core/turn.ts#L1136)

### 関数呼び出しを再送するときの形

保存済みのモデル発言を次の Chat Completions 要求に入れる場合を縮約して表す。関数名と引数は同じでも、コアの引数はオブジェクト、送信側の `arguments` は JSON 文字列になる。下の ID とパスは型を説明するための例示値である。[変換コード](../packages/core/src/core/openaiContentGenerator/converter.ts#L787)

| コアの Part                                                           | Chat Completions のメッセージ要素                                                                                                                                                                       |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `functionCall: {id: "c1", name: "list_directory", args: {path: "."}}` | assistant の `tool_calls[]` に `id: "c1"`、`type: "function"`、関数名、`JSON.stringify(args)`。                                                                                                         |
| `functionResponse` と同じ呼び出し ID                                  | 次に続く tool メッセージに対応する `tool_call_id` と結果本文。メディアを含む場合には結果の表現が分岐する。[functionResponse の変換](../packages/core/src/core/openaiContentGenerator/converter.ts#L819) |

たとえば画面にツール名は出るのに二度目の要求で拒否される場合、モデルを切り替える前に、この ID とメッセージ順を確かめる。履歴にはすでに関数呼び出しがあっても、相手に送る形への変換時に対応する結果が欠ければ要求の意味が変わる。

## トークン予算とコンテキスト圧縮

同じ「トークン数」でも用途が違う。`usageMetadata` はプロバイダーの報告で、プロンプト・候補出力・キャッシュ等の項目がある。`processStreamResponse` は有限・非負の値かを確認して直近の利用量を更新する。**次の送信量**には前回出力や新しい入力も加わるため、圧縮判定では推定を使う。出力上限も別途、残りのウィンドウに収まるよう調整される。[processStreamResponse](../packages/core/src/core/llm-chat.ts#L7685) · [ChatCompressionService.compressOwned](../packages/core/src/services/chatCompressionService.ts#L687) · [clampOutputTokensToWindow](../packages/core/src/core/tokenLimits.ts#L84)

具体例を算出する。入力ウィンドウを 200,000、閾値設定を既定とすると、比率側の候補は 170,000。要約出力の予約 20,000 とバッファ 13,000 を引いた側は 167,000。小さい方の **167,000 が自動圧縮の閾値**になり、警告は 147,000、最後の強制判定用の閾値は 177,000 となる。小ウィンドウでは絶対値側が非正になる場合の分岐があるので、一律に同じ差を引けない。[computeThresholds](../packages/core/src/services/chatCompressionService.ts#L276) · [ウィンドウサイズ別テスト](../packages/core/src/services/chatCompressionService.test.ts#L2745)

`ChatCompressionService` は毎回 LLM に要約を頼むわけではない。強制でない場合は連続失敗数、推定量、設定されたツール画像の蓄積条件などで先に判定する。要約を使う経路では別要求用の履歴を整え、要約を加工し、再開用の履歴候補と結果ステータスを返す。空の要約や不適切な候補は成功扱いにしない。この変換でモデルが見る過去の精度は落ち得る。ローカルの transcript の削除とは別の操作である。[compressOwned](../packages/core/src/services/chatCompressionService.ts#L631) · [要約用の履歴](../packages/core/src/services/chatCompressionService.ts#L1292) · [結果の判定](../packages/core/src/services/chatCompressionService.ts#L2032) · [データの寿命](18_DATA_FLOW.md)

## エラーが発生した地点を識別する

| 観察                                         | コード内の分岐                                                                                                                                                                                                                                                          | 意味                                                                               |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| ストリーム取得前の 429、5xx、接続失敗        | `makeApiCallAndProcessStream` が再試行条件を与え、`retryWithBackoff` が待機・打ち切り・中断を制御する。待機時間はジッターやサーバーの指示を考慮する。[判定](../packages/core/src/core/llm-chat.ts#L6576) · [retryWithBackoff](../packages/core/src/utils/retry.ts#L260) | 待機後の再送が成功し得る。通常の回数制限と、無人実行向けの条件付き継続を区別する。 |
| 引数やスキーマに起因するエラー               | スキーマ深度、無効な引数を検出したら再試行対象から外す。400 は分類上の transport に該当する場合に限る。[shouldRetryOnError](../packages/core/src/core/llm-chat.ts#L6577)                                                                                                | 同一要求の反復で解決しないエラーを切り分けられる。                                 |
| 部分応答後に試行をやり直す、代替モデルへ遷移 | チャットの制御イベントを受けた `Turn` が未確定ツール呼び出し等をクリアし、Retry または ModelFallback を上位に通知する。[Turn.run](../packages/core/src/core/turn.ts#L902)                                                                                               | UI の途中表示と、履歴に採用された応答がずれる理由になる。                          |
| 利用者が中断                                 | 要求の開始前・待機中・受信中に同じ信号が伝わる。受信ループでも UserCancelled を返す。[送信境界](../packages/core/src/core/llm-chat.ts#L6505) · [Turn.run](../packages/core/src/core/turn.ts#L895)                                                                       | 障害の回復待ちと利用者の操作を区別できる。                                         |

同じモデルへの再送と、別モデルへのフォールバックも区別したい。`LlmChat` は経路を固定した場合やフォールバックを無効化した場合には候補を空にする。候補があり、無人モードでなく、まだチャンクを出していない場合に限ってエラーを分類し、対象なら設定順に代替モデルを検討する。すべての認証失敗を別の鍵やモデルで次々に試す経路ではない。[LlmChat.sendMessageStream の候補判定](../packages/core/src/core/llm-chat.ts#L6065)

**別系統と検証限界。** Harness の `ModelProvider.inference(ModelStreamRequest)` と `CompressionPipeline` は独立した契約を持つ。この章の型名・閾値をそのまま当てはめることはできない。また、実装から確かめられるのは、どの要求を構築し、どの応答を受け付けるかまでである。実サービスの課金、保持期間、キャッシュヒットはプロバイダー側の観測・契約が必要になる。[ModelProvider](../packages/harness/core/src/provider/modelProvider.ts#L17) · [CompressionPipeline](../packages/harness/core/src/compression-v2/pipeline.ts#L247)
