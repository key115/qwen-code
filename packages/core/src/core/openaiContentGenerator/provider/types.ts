import type { GenerateContentConfig } from '@google/genai';
import type OpenAI from 'openai';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import type { OpenAIResponseParsingOptions } from '../responseParsingOptions.js';

// 【補足】このファイルの役割: OpenAI 互換プロバイダー層（provider/ 配下）の共通型定義。
// - OpenAICompatibleProvider: 各ベンダー（DashScope, DeepSeek, Mistral など）が実装する
//   インターフェース。Java でいう interface に相当し、default.ts の
//   DefaultOpenAICompatibleProvider が基本実装、各ベンダークラスがそれを継承して差分だけ上書きする。
// - プロバイダーの選択は ../index.ts の determineProvider()、利用側は ../pipeline.ts
//   （ContentGenerationPipeline）がヘッダー構築・クライアント生成・リクエスト整形に使う。
// - `import type` は型情報だけを取り込み、コンパイル後の JS には import 文が残らない（ESM の構文）。

// 【補足】リクエスト変換（Gemini 形式 → OpenAI 形式、../converter.ts）の挙動を
// プロバイダーごとに上書きするためのオプション。`?:` は省略可能プロパティ（未指定なら既定動作）。
// - splitToolMedia: ツール結果に含まれる画像などのメディアを別メッセージに分割するか
// - toolResultContentFormat: ツール結果の content の形式（ContentGeneratorConfig の同名プロパティの型を流用）
// - useAudioDataUri: 音声を data URI 形式で送るか（DashScope 向け）
export type OpenAIRequestContextOverrides = {
  splitToolMedia?: boolean;
  toolResultContentFormat?: ContentGeneratorConfig['toolResultContentFormat'];
  useAudioDataUri?: boolean;
};

// Extended types to support cache_control for DashScope
// DashScope 向けに cache_control（プロンプトキャッシュ指定）を付けられるよう拡張した型
// 【補足】OpenAI SDK 標準のテキストパートに `cache_control` を追加したもの。
// 'ephemeral' は一時キャッシュ、ttl はキャッシュ保持期間（5 分 / 1 時間）。
// 付与処理は dashscope.ts のキャッシュ制御（addDashScopeCacheControl 等）で行われる。
export interface ChatCompletionContentPartTextWithCache
  extends OpenAI.Chat.ChatCompletionContentPartText {
  cache_control?: { type: 'ephemeral'; ttl?: '5m' | '1h' };
}

// 【補足】ユニオン型（`|`）: いずれか 1 つの型を取る。Java の sealed interface + 実装クラス群に近い。
export type ChatCompletionContentPartWithCache =
  | ChatCompletionContentPartTextWithCache
  | OpenAI.Chat.ChatCompletionContentPartImage
  | OpenAI.Chat.ChatCompletionContentPartRefusal;

// 【補足】OpenAI 互換プロバイダーの契約。各メソッドの役割:
// - buildHeaders(): HTTP ヘッダー（User-Agent や認証補助ヘッダー等）を返す。値が undefined のキーは送られない
// - buildClient(): OpenAI SDK のクライアント（baseURL・API キー・タイムアウト等を設定済み）を生成する
// - buildRequest(): 送信直前のリクエストボディをベンダー仕様に合わせて整形する。
//   userPromptId はユーザー 1 回の入力を識別する ID（メタデータやログ用）、
//   reattachBlockCount は最後のメッセージ末尾のうち「再生成される再添付領域」に属するブロック数で、
//   DashScope はキャッシュのブレークポイントをその手前に置く（dashscope.ts の buildRequest 参照）
// - getDefaultGenerationConfig(): ベンダー既定の生成パラメータ（temperature 等）
// - getResponseParsingOptions?(): レスポンス解析の調整（例: <think> タグ形式の思考出力を解析する）。`?` 付きメソッドは実装任意
// - getRequestContextOverrides?(): 上の OpenAIRequestContextOverrides を返す（実装任意）
export interface OpenAICompatibleProvider {
  buildHeaders(): Record<string, string | undefined>;
  buildClient(): OpenAI;
  buildRequest(
    request: OpenAI.Chat.ChatCompletionCreateParams,
    userPromptId: string,
    reattachBlockCount?: number,
  ): OpenAI.Chat.ChatCompletionCreateParams;
  getDefaultGenerationConfig(): GenerateContentConfig;
  getResponseParsingOptions?(model?: string): OpenAIResponseParsingOptions;
  getRequestContextOverrides?(): OpenAIRequestContextOverrides;
}

// 【補足】DashScope へのリクエストに付与する metadata（セッション ID・プロンプト ID・チャネル）。
// サーバー側でのトレースや課金・分析の識別に使われる【推測】。
export type DashScopeRequestMetadata = {
  metadata: {
    sessionId?: string;
    promptId: string;
    channel?: string;
  };
};
