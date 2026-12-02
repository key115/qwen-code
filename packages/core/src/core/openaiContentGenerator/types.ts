/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  FinishReason,
  GenerateContentParameters,
  Part,
} from '@google/genai';
import type { Config } from '../../config/config.js';
import type {
  ContentGeneratorConfig,
  InputModalities,
} from '../contentGenerator.js';
import type { OpenAICompatibleProvider } from './provider/index.js';
import type { OpenAIResponseParsingOptions } from './responseParsingOptions.js';
import type { StreamingToolCallParser } from './streamingToolCallParser.js';
import type { TaggedThinkingParser } from './taggedThinkingParser.js';
import type { TrailingThinkingTagFilter } from './trailing-thinking-tag-filter.js';

// 【補足】このファイルの役割: OpenAI 互換コンテンツ生成パイプライン（openaiContentGenerator/）で共有する型定義。
// - StreamingTextDeltaState: ストリーミングのテキスト差分（delta）正規化の状態
// - RequestContext: 1 リクエスト（1 ストリーム）の間だけ生きる可変の作業状態。pipeline.ts が生成し、
//   converter.ts のチャンク変換関数に毎回渡されて書き換えられる。
// - ErrorHandler: エラー処理の抽象（実装は errorHandler.ts の EnhancedErrorHandler）
// - PipelineConfig: パイプライン構築時の設定（openaiContentGenerator.ts で組み立てて pipeline.ts に渡す）
// 型のみのファイルで、`import type` は実行時に消える（Java の import と違いランタイムの依存を作らない）。

// 【補足】一部のプロバイダーは「差分（incremental）」ではなく「それまでの全文（cumulative）」を毎チャンク
// 送ってくる。その場合に重複表示しないよう、出力済みテキストを覚えて差分だけを取り出すための状態。
export interface StreamingTextDeltaState {
  /**
   * Rolling baseline used for prefix/exact-repeat detection. Once the stream
   * has been classified as incremental and the buffer reaches
   * CUMULATIVE_DETECTION_WINDOW_BYTES bytes it is frozen at the cap to bound
   * memory; the true emitted total is tracked separately in `emittedLength`.
   * In cumulative mode this always reflects the full accumulated text.
   *
   * 日本語
   * 接頭辞一致・完全一致の繰り返し検出に使うローリングの基準テキスト。ストリームが差分（incremental）
   * 方式と判定され、バッファが CUMULATIVE_DETECTION_WINDOW_BYTES バイトに達すると、メモリを抑える
   * ため上限で固定される。実際の出力済み総量は `emittedLength` で別に追跡する。
   * 累積（cumulative）モードでは常に蓄積された全文を表す。
   */
  emittedText: string;
  /**
   * Monotonic count of user-visible bytes already emitted on this channel.
   * Diverges from `emittedText.length` only on long incremental streams where
   * `emittedText` is capped at CUMULATIVE_DETECTION_WINDOW_BYTES. Used to slice
   * the correct suffix when an incremental-then-cumulative hybrid stream
   * transitions into cumulative mode after the cap (otherwise the suffix would
   * re-include bytes between the cap and the true emitted length, producing
   * visible duplication).
   *
   * 日本語
   * このチャネルで既に出力したユーザーに見えるバイト数の単調増加カウント。`emittedText` が
   * CUMULATIVE_DETECTION_WINDOW_BYTES で上限固定される長い差分ストリームの場合にだけ
   * `emittedText.length` と食い違う。上限到達後に「差分 → 累積」の混在ストリームが累積モードへ
   * 移行したとき、正しい末尾を切り出すために使う（そうしないと、上限と実際の出力長の間のバイトを
   * 末尾に再び含めてしまい、目に見える重複が生じる）。
   */
  emittedLength: number;
  /** Integer token-estimate units accumulated from normalized emitted text. （正規化済みの出力テキストから積算した、整数のトークン推定単位） */
  emittedTokenUnits?: number;
  // 【補足】累積（cumulative）方式のストリームと判定されたら true。
  cumulativeMode: boolean;
}

// 【補足】1 リクエスト分のパイプライン作業状態。オプショナル（`?`）のフィールドの多くはストリーム処理中に
// 遅延生成され、チャンクをまたいで状態を引き継ぐために使われる。リクエスト間で共有してはならない。
export interface RequestContext {
  model: string;
  modalities: InputModalities;
  // Optional `detail` stamped on each image_url part (see ContentGeneratorConfig).
  // 各 image_url パートに付与する任意の `detail`（ContentGeneratorConfig を参照）。
  imageDetail?: 'low' | 'high' | 'auto';
  startTime: number;
  /**
   * Effective output-token ceiling sent on the wire (`max_tokens` or a
   * provider-specific budget key), set by the pipeline once the request is
   * built. The converter cross-checks it against reported usage before
   * treating incomplete tool-call JSON as max_tokens truncation
   * (QwenLM/qwen-code#12970).
   *
   * 日本語
   * 実際に送信される出力トークン上限（`max_tokens` またはプロバイダー固有の予算キー）。リクエスト
   * 構築後にパイプラインが設定する。converter は、不完全なツール呼び出し JSON を max_tokens による
   * 切り詰めとして扱う前に、報告された使用量（usage）とこの値を照合する（QwenLM/qwen-code#12970）。
   */
  maxOutputTokens?: number;
  /**
   * Set by the converter when it rewrites a provider-reported finish_reason to
   * "length" on incomplete tool-call JSON while that chunk's own usage could
   * not decide whether the response really hit the output limit. The pipeline
   * requests `stream_options.include_usage`, and under that convention usage
   * arrives on a *later* `choices: []` chunk, so the parked finish response is
   * where the delayed evidence first exists: the pipeline settles the rewrite
   * there, before yielding, and restores the provider's own reason when the
   * merged totals disprove truncation (QwenLM/qwen-code#12970).
   *
   * One-shot: set on this stream's own finish chunk and consumed by
   * `settleParkedTruncationOverride` before that response is yielded. Nothing
   * clears it at stream start — a stale park is unreachable only because a
   * RequestContext is fresh per `executeWithErrorHandling` call and the
   * streaming executor returns a lazy generator, so no `executeAttempt` retry
   * can run after the converter has parked one. If that ever changes, this
   * field needs an explicit per-attempt reset.
   *
   * 日本語
   * converter が、不完全なツール呼び出し JSON を理由にプロバイダー報告の finish_reason を "length" に
   * 書き換えたものの、そのチャンク自身の usage では本当に出力上限に達したか判断できなかったときに
   * 設定される。パイプラインは `stream_options.include_usage` を要求しており、その慣例では usage は
   * *後続の* `choices: []` チャンクで届く。そのため遅れて届く証拠が最初に揃うのは保留（park）された
   * 終了レスポンスの時点であり、パイプラインはそこで yield する前に書き換えを確定させ、合算した
   * 合計値が切り詰めを否定すればプロバイダー本来の理由に戻す（QwenLM/qwen-code#12970）。
   *
   * 一度きり（one-shot）: このストリーム自身の終了チャンクで設定され、そのレスポンスが yield される前に
   * `settleParkedTruncationOverride` が消費する。ストリーム開始時にこれをクリアする処理は無い。古い
   * 保留値に到達しないのは、RequestContext が `executeWithErrorHandling` 呼び出しごとに新しく作られ、
   * ストリーミング実行器が遅延ジェネレーターを返すため、converter が保留した後に `executeAttempt` の
   * 再試行が走ることがないからに過ぎない。この前提が変わる場合は、試行ごとの明示的なリセットが必要になる。
   */
  pendingTruncationOverride?: { finishReason: FinishReason };
  // 【補足】ストリーム中で断片的に届くツール呼び出し引数（JSON）を組み立てるパーサ（streamingToolCallParser.ts）。
  toolCallParser?: StreamingToolCallParser;
  // 【補足】プロバイダーが指定するレスポンス解析オプション（responseParsingOptions.ts）。
  responseParsingOptions?: OpenAIResponseParsingOptions;
  // 【補足】タグ形式の思考を分離するストリーミングパーサ（taggedThinkingParser.ts）。必要時に遅延生成される。
  taggedThinkingParser?: TaggedThinkingParser;
  // When true, media parts in tool-result messages are split into a follow-up
  // user message for strict OpenAI-compat servers. See ContentGeneratorConfig
  // for details.
  // true の場合、厳格な OpenAI 互換サーバー向けに、ツール結果メッセージ内のメディアパートを
  // 後続の user メッセージに分離する。詳細は ContentGeneratorConfig を参照。
  splitToolMedia?: boolean;
  // Default keeps tool result text as content parts; "string" is an opt-in
  // compatibility mode for older OpenAI-compatible tool templates.
  // デフォルトではツール結果のテキストを content パート（配列）のまま保つ。"string" は古い
  // OpenAI 互換ツールテンプレート向けに明示的に選ぶ互換モード。
  toolResultContentFormat?: ContentGeneratorConfig['toolResultContentFormat'];
  // Controls whether `input_audio.data` uses DashScope Data URI encoding
  // (`data:audio/...;base64,...`) or standard OpenAI raw base64. Computed
  // automatically in pipeline.ts from the endpoint (DashScope/Qwen OAuth =>
  // true; standard OpenAI / SGLang / others => false). Defaults to true when
  // omitted so direct converter callers retain existing behavior.
  //
  // 日本語
  // `input_audio.data` を DashScope の Data URI 形式（`data:audio/...;base64,...`）にするか、
  // 標準 OpenAI の生 base64 にするかを制御する。pipeline.ts がエンドポイントから自動計算する
  // （DashScope / Qwen OAuth => true、標準 OpenAI / SGLang / その他 => false）。省略時は true とし、
  // converter を直接呼ぶ側が従来の挙動を保てるようにしている。
  useAudioDataUri?: boolean;
  /**
   * Per-stream mutable state for cumulative-delta normalization on the visible
   * content channel. Initialised lazily on first use. Must NOT be shared or
   * reused across requests — stale state will silently corrupt text output.
   *
   * 日本語
   * 可視の本文（content）チャネルにおける累積デルタ正規化のための、ストリーム単位の可変状態。
   * 最初の使用時に遅延初期化される。リクエスト間で共有・再利用してはならない。古い状態が残ると
   * テキスト出力が気付かれないまま壊れる。
   */
  textDeltaState?: StreamingTextDeltaState;
  // 【補足】本文末尾に漏れた孤立閉じタグを取り除くフィルター（trailing-thinking-tag-filter.ts）。
  trailingThinkingTagFilter?: TrailingThinkingTagFilter;
  /**
   * Same as textDeltaState but for the reasoning/thinking content channel.
   * The two channels are tracked independently so interleaved chunks on each
   * channel are deduplicated correctly.
   *
   * 日本語
   * textDeltaState と同じだが、推論（reasoning / thinking）チャネル用。2 つのチャネルは独立して
   * 追跡されるので、各チャネルのチャンクが交互に届いても正しく重複排除される。
   */
  reasoningDeltaState?: StreamingTextDeltaState;
  /**
   * Tracks whether tagged-thinking parsing has emitted a thought part in the
   * current stream. Once true, separate reasoning_content deltas are considered
   * duplicate reasoning and are suppressed.
   *
   * 日本語
   * 現在のストリームで、タグ付き思考の解析が思考パートを出力したかを追跡する。一度 true になると、
   * 別途届く reasoning_content のデルタは重複した推論とみなされ、抑制される。
   */
  hasTaggedThinkingThought?: boolean;
  /**
   * Buffered reasoning_content for tagged-thinking streams until we know
   * whether visible content will emit tagged thought parts.
   *
   * 日本語
   * タグ付き思考ストリームで、可視の本文がタグ付き思考パートを出力するかが分かるまで
   * バッファしておく reasoning_content。
   */
  pendingReasoningText?: string;
  /**
   * Visible content buffered behind pending reasoning_content so it can be
   * emitted after the reasoning thought if no tagged thought appears.
   *
   * 日本語
   * 保留中の reasoning_content の後ろにバッファされた可視の本文。タグ付き思考が現れなかった場合に、
   * 推論の思考パートの後に出力できるようにする。
   */
  pendingContentParts?: Part[];
  /** Tool IDs whose preparing metadata has already been emitted in this stream. （このストリームで「準備中」メタデータを既に出力したツール ID） */
  preparedToolCallIds?: Set<string>;
  // 【補足】以下は思考タグ漏れ・不正ツール呼び出しの検出用（主に converter.ts が使用）。
  // pendingUntrustedResponseParts: まだ信頼できないチャンク（名前未確定のツール呼び出しがある、
  //   思考タグの判定待ちなど）のパーツを溜めておき、確定後にまとめて出す。
  // hasStructuredReasoningContent: reasoning_content 専用フィールドで推論が届いたか。
  // hasThinkingTagInReasoning: 推論チャネル内に思考タグが含まれていたか。
  // hasVisibleContent / atVisibleLineStart: 可視本文を出力したか、それが行頭で終わっているか。
  // pendingThinkingTagCandidate: 思考タグかもしれない本文の候補（判定待ち）。
  // protocolTagSanitized: プロトコル用の思考タグを除去した記録（タグ名と、その時点のツール呼び出し数）。
  pendingUntrustedResponseParts?: Part[];
  hasStructuredReasoningContent?: boolean;
  hasThinkingTagInReasoning?: boolean;
  hasVisibleContent?: boolean;
  atVisibleLineStart?: boolean;
  pendingThinkingTagCandidate?: {
    text: string;
    closingTagName?: 'think' | 'thinking';
  };
  protocolTagSanitized?: {
    tagName: 'think' | 'thinking';
    toolCallCount: number;
  };
}

// 【補足】エラー処理の抽象。handle() は戻り値型 `never`（必ず例外を投げて戻らない）。
// shouldSuppressErrorLogging() はログ出力を抑制すべきエラー（中断など）かを判定する。
// 実装: core/openaiContentGenerator/errorHandler.ts の EnhancedErrorHandler。
export interface ErrorHandler {
  handle(
    error: unknown,
    context: RequestContext,
    request: GenerateContentParameters,
  ): never;
  shouldSuppressErrorLogging(
    error: unknown,
    request: GenerateContentParameters,
  ): boolean;
}

// 【補足】ContentGenerationPipeline（pipeline.ts）の構築設定。CLI 全体設定、プロバイダー実装、
// コンテンツ生成設定、エラーハンドラーをまとめて渡す。
export interface PipelineConfig {
  cliConfig: Config;
  provider: OpenAICompatibleProvider;
  contentGeneratorConfig: ContentGeneratorConfig;
  errorHandler: ErrorHandler;
}
