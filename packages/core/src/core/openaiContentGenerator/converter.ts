/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  GenerateContentParameters,
  Part,
  Content,
  Tool,
  ToolListUnion,
  CallableTool,
  FunctionResponse,
  ContentListUnion,
  ContentUnion,
  PartUnion,
  Candidate,
} from '@google/genai';
import { GenerateContentResponse, FinishReason } from '@google/genai';
import type OpenAI from 'openai';
import { safeJsonParse } from '../../utils/safeJsonParse.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { markToolCallArgumentsIncomplete } from '../incomplete-tool-call-args.js';
import { createOpenAIReasoningThoughtPart } from '../../utils/thoughtUtils.js';
import {
  normalizeMediaMimeType,
  resolveAudioMimeAndFormat,
  stripBase64DataUriPrefix,
} from '../../utils/media-mime.js';
import {
  estimateTextTokens,
  estimateTextTokenUnits,
  TOKEN_ESTIMATE_UNITS_PER_TOKEN,
} from '../../utils/request-tokenizer/textTokenizer.js';
import type { RequestContext, StreamingTextDeltaState } from './types.js';
import {
  parseTaggedThinkingText,
  TaggedThinkingParser,
} from './taggedThinkingParser.js';
import {
  convertSchema,
  relaxSchemaForFunctionCalling,
  type SchemaComplianceMode,
} from '../../utils/schemaConverter.js';
import {
  setToolCallPreparations,
  type ToolCallPreparation,
} from '../tool-call-preparation.js';
import { InvalidStreamError } from '../invalid-stream-error.js';
import { normalizeMcpToolName } from '../../utils/tool-name-utils.js';
import { isDisclosureText } from '../../omni/disclosure.js';
import { evictOldestImagesBeyondCap } from './image-budget.js';
import { setGenAiUsageProvenance } from '../../telemetry/gen-ai-usage.js';
import { SchemaValidator } from '../../utils/schemaValidator.js';
import { TrailingThinkingTagFilter } from './trailing-thinking-tag-filter.js';

// 【補足】このファイルの役割: Gemini SDK（@google/genai）形式と OpenAI Chat Completions 形式の
// 相互変換を一手に担う変換器（OpenAIContentConverter）。Qwen Code 内部は Gemini 形式
// （Content / Part / FunctionCall など）で会話を扱うため、OpenAI 互換 API へ送る直前と
// 受け取った直後に必ずここを通る。主な処理:
// 1. リクエスト変換: convertLlmRequestToOpenAI()（履歴・システム指示・画像/音声/動画/ファイル・ツール結果）
// 2. ツール定義変換: convertLlmToolsToOpenAI()（Gemini/MCP のスキーマ → OpenAI の function 定義）
// 3. レスポンス変換: convertOpenAIResponseToLlm()（非ストリーミング）、convertOpenAIChunkToLlm()（ストリーミング）
//    — 思考（reasoning）内容、<think> タグ、ツール呼び出しの断片の組み立て、累積型デルタの正規化、使用量（usage）
// 4. 逆変換: convertLlmResponseToOpenAI()（ログ記録用）
// 主な呼び出し元: ./pipeline.ts の ContentGenerationPipeline、
// ../loggingContentGenerator/loggingContentGenerator.ts（OpenAI 形式でのログ出力）。

const debugLogger = createDebugLogger('CONVERTER');
// 【補足】ツール結果に含まれるメディア（画像など）を tool メッセージとは別の user メッセージに分けて
// 送る際、その user メッセージに添える説明文。OpenAI の tool ロールは画像を含められないため分割する。
const SPLIT_TOOL_MEDIA_TEXT = '(attached media from previous tool call)';

/**
 * Extended usage type that supports both OpenAI standard format and alternative
 * formats: some models return cached_tokens at the top level instead of in
 * prompt_tokens_details.
 *
 * `cache_write_tokens` is a standard OpenAI Chat Completions field, added to
 * the SDK's `PromptTokensDetails` in v7; this package pins v5, so the types
 * here predate it. Moonshot documents it under `prompt_tokens_details`; it is
 * absent from providers that only report cache reads, and stays `undefined`
 * there. The value reaches GenAI telemetry's
 * `gen_ai.usage.cache_creation.input_tokens` unchanged.
 *
 * 日本語
 * OpenAI 標準形式と別形式の両方に対応する拡張 usage（トークン使用量）型: 一部のモデルは
 * cached_tokens を prompt_tokens_details の中ではなくトップレベルで返す。
 *
 * `cache_write_tokens` は OpenAI Chat Completions の標準フィールドで、SDK の
 * `PromptTokensDetails` には v7 で追加された。このパッケージは v5 に固定しているため、
 * ここの型はそれ以前のものである。Moonshot はこれを `prompt_tokens_details` 配下として
 * 文書化している。キャッシュ読み取りしか報告しないプロバイダーでは存在せず `undefined` のまま。
 * 値は GenAI テレメトリの `gen_ai.usage.cache_creation.input_tokens` にそのまま渡る。
 */
interface ExtendedCompletionUsage extends OpenAI.CompletionUsage {
  cached_tokens?: number;
  // The pinned SDK declares `prompt_tokens_details` without this member; both
  // converters read it through this interface so there is one spelling. The
  // base member does not admit `null`, so the override must not either.
  //
  // 日本語
  // 固定している SDK はこのメンバーを持たない `prompt_tokens_details` を宣言している。
  // 両方の変換処理がこのインターフェース経由で読むので、綴りは 1 か所に統一される。
  // 基底のメンバーは `null` を許さないので、上書き側も許してはならない。
  // 【補足】`A & { ... }` は交差型（intersection type）で、A の全プロパティに追加プロパティを足した型。
  prompt_tokens_details?: OpenAI.CompletionUsage.PromptTokensDetails & {
    cache_write_tokens?: number;
  };
}

// 【補足】以下の Extended* 型は、OpenAI 公式 SDK の型に無い非標準フィールド
// （DeepSeek/Qwen などが返す思考内容 `reasoning_content`、OpenRouter などの `reasoning`）を
// 追加したもの。Java でいえばサブインターフェースでフィールドを足すイメージ。
export interface ExtendedChatCompletionAssistantMessageParam
  extends OpenAI.Chat.ChatCompletionAssistantMessageParam {
  reasoning_content?: string | null;
}

type ExtendedChatCompletionMessageParam =
  | OpenAI.Chat.ChatCompletionMessageParam
  | ExtendedChatCompletionAssistantMessageParam;

export interface ExtendedCompletionMessage
  extends OpenAI.Chat.ChatCompletionMessage {
  reasoning_content?: string | null;
  reasoning?: string | null;
}

export interface ExtendedCompletionChunkDelta
  extends OpenAI.Chat.ChatCompletionChunk.Choice.Delta {
  reasoning_content?: string | null;
  reasoning?: string | null;
}

// 【補足】Gemini の OpenAI 互換エンドポイントは、ツール呼び出しに「思考署名（thought signature）」を
// 付けて返し、次ターンで同じ値を送り返すことを求める。その値を保持するための拡張型。
type OpenAIToolCallWithThoughtSignature =
  OpenAI.Chat.ChatCompletionMessageToolCall & {
    thoughtSignature?: string;
    extra_content?: { google: { thought_signature: string } };
  };

// 【補足】ツール呼び出しから思考署名を読み取る。置き場所は 2 通り
// （直下の `thoughtSignature` と `extra_content.google.thought_signature`）。
// 両方あって値が食い違う場合はどちらも信用せず undefined を返す。
// `??` は左辺が null/undefined のときだけ右辺を使う（Null 合体演算子）。
function readThoughtSignature(toolCall: unknown): string | undefined {
  const asRecord = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  const call = asRecord(toolCall);
  const direct = call?.['thoughtSignature'];
  const nested = asRecord(asRecord(call?.['extra_content'])?.['google'])?.[
    'thought_signature'
  ];
  const directSignature = typeof direct === 'string' ? direct : undefined;
  const nestedSignature = typeof nested === 'string' ? nested : undefined;
  if (
    directSignature !== undefined &&
    nestedSignature !== undefined &&
    directSignature !== nestedSignature
  ) {
    return undefined;
  }
  return directSignature ?? nestedSignature;
}

// Threshold for treating an exact-repeat chunk as a cumulative marker rather
// than legitimate repeated content. Cumulative providers replay the entire
// accumulated buffer (typically hundreds of bytes) on each re-send, while
// legitimate repeats in real output (duplicated import lines, repeated short
// boilerplate like "</div>\n</div>", repeated emoji sequences) are usually
// well under this threshold. 64 sits comfortably above realistic legit-repeat
// lengths while remaining far below any practical cumulative-buffer replay,
// so it preserves catch-rate without silently suppressing legitimate chunks.
//
// 日本語
// 完全に同一のチャンクの繰り返しを、正当な繰り返し内容ではなく「累積型」の目印とみなす閾値。
// 累積型プロバイダーは再送のたびにそれまでの全バッファ（通常は数百バイト）を送り直すが、
// 実際の出力での正当な繰り返し（重複した import 行、"</div>\n</div>" のような短い定型文、
// 絵文字の連続など）は通常この閾値を大きく下回る。64 は現実的な正当な繰り返しの長さより十分上で、
// 実用上の累積バッファ再送よりはるかに下なので、検出率を保ちつつ正当なチャンクを黙って
// 握りつぶすことがない。
const CUMULATIVE_DELTA_EXACT_REPEAT_MIN_LENGTH = 64;

// Once this many bytes have been emitted without entering cumulative mode the
// stream is almost certainly a standard incremental provider. Stop growing
// emittedText beyond this point to bound per-stream memory and CPU. The true
// emitted total is preserved separately in `state.emittedLength` so a late
// transition into cumulative mode still slices the correct suffix.
//
// 日本語
// 累積モードに入らないままこのバイト数が出力されたら、そのストリームはほぼ確実に標準的な
// 増分（incremental）型プロバイダーである。ストリームごとのメモリと CPU を抑えるため、
// この時点以降は emittedText を伸ばさない。実際の出力総量は `state.emittedLength` に別途
// 保持するので、後から累積モードに移行しても正しい末尾部分（suffix）を切り出せる。
const CUMULATIVE_DETECTION_WINDOW_BYTES = 1024;

/**
 * Some OpenAI-compatible providers (e.g. DashScope) send the entire
 * accumulated content in each `delta.content` field instead of incremental
 * suffixes. Normalize that shape to incremental suffixes before the Gemini
 * stream layer appends it to the live transcript.
 *
 * State invariants and lifecycle:
 * - `state` is per-stream and per-channel — the content and reasoning
 *   channels are tracked independently to avoid cross-contamination. State
 *   MUST NOT be shared or reused across requests; stale state will silently
 *   corrupt text output.
 * - In cumulative mode `state.emittedText` retains the full accumulated text
 *   for the request lifetime (worst case: ~final response size, e.g. ~100KB
 *   for a long answer). This is single-request scoped and bounded by request
 *   completion. A future optimization could retain only the last N bytes once
 *   cumulative mode is firmly established, but is not required today.
 * - In non-cumulative mode `state.emittedText` is capped at
 *   CUMULATIVE_DETECTION_WINDOW_BYTES; `state.emittedLength` tracks the true
 *   user-visible total separately so a late transition into cumulative mode
 *   still produces the correct suffix.
 * - The "exit cumulative" path is a verbatim-emit path with no overlap
 *   reconciliation: the diverged chunk is assumed to be fully fresh content.
 *   Cumulative providers that emit a half-overlapping chunk on exit (not
 *   observed on DashScope-class providers) would produce visible duplication
 *   on the overlap.
 *
 * 日本語
 * 一部の OpenAI 互換プロバイダー（例: DashScope）は、各 `delta.content` に増分の末尾部分ではなく
 * それまでの累積内容全体を送ってくる。Gemini ストリーム層が表示中のトランスクリプトに
 * 追記する前に、その形を増分の末尾部分へ正規化する。
 *
 * 状態の不変条件とライフサイクル:
 * - `state` はストリームごと・チャネルごと — content チャネルと reasoning チャネルは
 *   相互汚染を避けるため独立に追跡する。state をリクエスト間で共有・再利用してはならない。
 *   古い state はテキスト出力を黙って壊す。
 * - 累積モードでは `state.emittedText` がリクエストの存続期間中、累積テキスト全体を保持する
 *   （最悪で最終応答サイズ程度、長い回答なら約 100KB）。これは単一リクエストの範囲に限られ、
 *   リクエスト完了で解放される。累積モードが確定した後は最後の N バイトだけ保持する最適化も
 *   将来考えられるが、現時点では不要。
 * - 非累積モードでは `state.emittedText` は CUMULATIVE_DETECTION_WINDOW_BYTES で頭打ちになり、
 *   `state.emittedLength` がユーザーに見えた実際の総量を別途追跡するので、後から累積モードに
 *   移行しても正しい末尾部分を生成できる。
 * - 「累積モードを抜ける」経路は重なり調整なしでそのまま出力する経路である: 食い違ったチャンクは
 *   完全に新しい内容だとみなす。抜ける際に半分重なったチャンクを送る累積型プロバイダーが
 *   あれば（DashScope 系では観測されていない）、重なり部分が目に見えて重複する。
 *
 * 【補足】判定の流れ（戻り値は「新たに表示すべき差分文字列」）:
 * 1. 最初のチャンク → そのまま出力し基準（baseline）にする
 * 2. 累積モード中: 前回出力を接頭辞に持つ → 差分だけ返す / 前回出力の接頭辞（巻き戻し）→ 空文字 /
 *    どちらでもない → 累積モードを抜けてそのまま返す
 * 3. 非累積モード中: 前回出力を接頭辞に持ち、より長い → 累積モードに入り差分だけ返す
 * 4. 前回と完全一致: 64 文字以上なら累積モードに入り空文字、短ければ正当な繰り返しとしてそのまま返す
 * 5. それ以外 → 普通の増分としてそのまま返す
 * 例: "Hel" → "Hello" → "Hello, wo" と来たら、"Hel" / "lo" / ", wo" を返す。
 */
function normalizeStreamingTextDelta(
  rawDelta: string,
  state: StreamingTextDeltaState,
): string {
  if (rawDelta.length === 0) {
    return '';
  }

  if (state.emittedText.length === 0) {
    state.emittedText = rawDelta;
    state.emittedLength = rawDelta.length;
    return rawDelta;
  }

  if (state.cumulativeMode) {
    if (rawDelta.startsWith(state.emittedText)) {
      const suffix = rawDelta.slice(state.emittedText.length);
      state.emittedText = rawDelta;
      state.emittedLength = rawDelta.length;
      return suffix;
    }

    if (state.emittedText.startsWith(rawDelta)) {
      debugLogger.debug(
        `normalizeStreamingTextDelta: cumulative rewind suppression (emitted=${state.emittedText.length}b, chunk=${rawDelta.length}b)`,
      );
      return '';
    }

    debugLogger.debug(
      'normalizeStreamingTextDelta: exiting cumulative mode (chunk does not match prior accumulated text)',
    );
    state.cumulativeMode = false;
    // Reset baseline to current chunk so future prefix checks use fresh state.
    // Note: this is a verbatim-emit path with no overlap reconciliation — the
    // diverged chunk is assumed to be fully fresh content. If a cumulative
    // provider were to emit a half-overlapping chunk on exit (rare; not
    // observed on DashScope-class providers) the overlap would be visible.
    //
    // 日本語
    // 以降の接頭辞チェックが新しい状態を使うよう、基準を現在のチャンクにリセットする。
    // 注意: これは重なり調整のない「そのまま出力」経路 — 食い違ったチャンクは完全に新しい
    // 内容とみなす。累積型プロバイダーが抜ける際に半分重なったチャンクを送った場合
    // （まれ。DashScope 系では未観測）、その重なりが表示に現れる。
    state.emittedText = rawDelta;
    state.emittedLength += rawDelta.length;
    return rawDelta;
  }

  if (
    rawDelta.length > state.emittedText.length &&
    rawDelta.startsWith(state.emittedText)
  ) {
    const baselineLen = state.emittedText.length;
    // The baseline may have been frozen at CUMULATIVE_DETECTION_WINDOW_BYTES
    // during a long incremental phase. If the cap actually kicked in and the
    // real emitted total exceeds the (frozen) baseline, slice the suffix from
    // the real total so an incremental-then-cumulative hybrid stream doesn't
    // re-emit bytes the user already saw between the cap and the true total.
    // Outside that hybrid-after-cap case, use the baseline so the historical
    // short-repeat-then-extend behaviour is preserved (the baseline is kept
    // unmodified across short exact repeats specifically to support that
    // case).
    //
    // 日本語
    // 長い増分フェーズの間に、基準が CUMULATIVE_DETECTION_WINDOW_BYTES で凍結されている
    // 可能性がある。上限が実際に効いていて、実際の出力総量が（凍結された）基準を超える場合は、
    // 実際の総量から末尾部分を切り出す。これにより「増分→累積」と切り替わるハイブリッド型
    // ストリームで、上限から実際の総量までの間にユーザーがすでに見たバイトを再出力しない。
    // そのハイブリッドかつ上限到達のケース以外では、短い繰り返しの後に延長されるという従来の
    // 挙動を保つため基準の長さを使う（まさにそのケースのために、短い完全一致の繰り返しの間は
    // 基準を変更せずに保持している）。
    const baselineFrozenAtCap =
      baselineLen >= CUMULATIVE_DETECTION_WINDOW_BYTES &&
      state.emittedLength > baselineLen;
    const sliceFrom = baselineFrozenAtCap ? state.emittedLength : baselineLen;
    if (rawDelta.length > sliceFrom) {
      const suffix = rawDelta.slice(sliceFrom);
      state.emittedText = rawDelta;
      state.emittedLength = rawDelta.length;
      state.cumulativeMode = true;
      debugLogger.debug(
        `normalizeStreamingTextDelta: entered cumulative mode (prefix overlap, baseline=${baselineLen}b sliceFrom=${sliceFrom}b -> curr=${rawDelta.length}b)`,
      );
      return suffix;
    }
    // rawDelta startsWith baseline but isn't strictly longer than sliceFrom.
    // Only reachable in the baselineFrozenAtCap branch when the cumulative
    // chunk is shorter than the real emitted total (a cumulative-rewind-like
    // shape during the transition). Treat as a no-op: don't enter cumulative
    // mode here, fall through to the rewind/passthrough branches below.
    //
    // 日本語
    // rawDelta は基準で始まるが、sliceFrom より厳密に長くはない。これは baselineFrozenAtCap の
    // 分岐で、累積チャンクが実際の出力総量より短い場合（移行中の累積巻き戻しのような形）にのみ
    // 到達する。何もしない扱いにする: ここでは累積モードに入らず、下の巻き戻し/素通し分岐へ進む。
  }

  if (rawDelta === state.emittedText) {
    if (rawDelta.length >= CUMULATIVE_DELTA_EXACT_REPEAT_MIN_LENGTH) {
      state.cumulativeMode = true;
      debugLogger.debug(
        `normalizeStreamingTextDelta: entered cumulative mode (exact repeat, ${rawDelta.length}b)`,
      );
      return '';
    }
    // Short exact repeat: don't mutate emittedText so it remains a valid
    // prefix baseline for the next prefix-overlap check. The chunk is still
    // emitted verbatim, so bump emittedLength to track user-visible bytes.
    //
    // 日本語
    // 短い完全一致の繰り返し: 次の接頭辞重なりチェックで有効な基準であり続けるよう
    // emittedText は変更しない。チャンク自体はそのまま出力するので、ユーザーに見えたバイト数を
    // 追跡するため emittedLength は増やす。
    state.emittedLength += rawDelta.length;
    return rawDelta;
  }

  if (state.emittedText.length < CUMULATIVE_DETECTION_WINDOW_BYTES) {
    state.emittedText += rawDelta;
  }
  state.emittedLength += rawDelta.length;
  return rawDelta;
}

/**
 * Tool call accumulator for streaming responses
 * （ストリーミング応答用のツール呼び出し蓄積器）
 * 【補足】ストリーミングでは 1 つのツール呼び出しの id・name・arguments（JSON 文字列）が
 * 複数チャンクに分割されて届くため、index ごとにこの形で連結していき、完了時に JSON パースする。
 */
export interface ToolCallAccumulator {
  id?: string;
  name?: string;
  arguments: string;
}

// 【補足】OpenAI SDK の型には無い、一部プロバイダー（DashScope の omni モデル等）独自の
// 動画パート / ファイルパート型。OpenAIContentPart はそれらを含めたユニオン型。
type OpenAIContentPartVideoUrl = {
  type: 'video_url';
  video_url: {
    url: string;
  };
};

type OpenAIContentPartFile = {
  type: 'file';
  file: {
    filename: string;
    file_data: string;
  };
};

type OpenAIContentPart =
  | OpenAI.Chat.ChatCompletionContentPartText
  | OpenAI.Chat.ChatCompletionContentPartImage
  | OpenAI.Chat.ChatCompletionContentPartInputAudio
  | OpenAIContentPartVideoUrl
  | OpenAIContentPartFile;

/**
 * Convert Gemini tool parameters to OpenAI JSON Schema format.
 * （Gemini のツールパラメータを OpenAI の JSON Schema 形式に変換する。）
 * 【補足】Gemini のスキーマは型名が大文字（'INTEGER', 'OBJECT' など）で、数値制約が文字列の
 * こともあるため、再帰的に (1) type を小文字化 (2) minimum/maximum/multipleOf を数値化
 * (3) minLength などの長さ制約を整数化 する。元オブジェクトを壊さないよう、
 * JSON.parse(JSON.stringify(...)) でディープコピーしてから処理する。
 */
export function convertLlmToolParametersToOpenAI(
  parameters: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!parameters || typeof parameters !== 'object') {
    return parameters;
  }

  const converted = JSON.parse(JSON.stringify(parameters));

  const convertTypes = (obj: unknown): unknown => {
    if (typeof obj !== 'object' || obj === null) {
      return obj;
    }

    if (Array.isArray(obj)) {
      return obj.map(convertTypes);
    }

    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      // A property can legitimately be NAMED after a JSON-Schema keyword —
      // `{ properties: { maximum: { type: 'INTEGER' } } }` declares a tool
      // parameter called "maximum". Recursing on any object value first keeps
      // such subschemas converted; the keyword branches below then only ever
      // see primitives, which is all they were meant to coerce.
      //
      // 日本語
      // プロパティ名が JSON Schema のキーワードと同じ名前になるのは正当にあり得る —
      // `{ properties: { maximum: { type: 'INTEGER' } } }` は "maximum" という名前のツール
      // パラメータを宣言している。値がオブジェクトなら先に再帰することで、そうしたサブスキーマも
      // 変換される。以下のキーワード分岐はプリミティブ値だけを見ることになり、本来それだけを
      // 型変換する意図だった。
      if (typeof value === 'object' && value !== null) {
        result[key] = convertTypes(value);
      } else if (key === 'type' && typeof value === 'string') {
        // Convert Gemini types to OpenAI JSON Schema types
        // （Gemini の型を OpenAI の JSON Schema の型に変換する）
        const lowerValue = value.toLowerCase();
        if (lowerValue === 'integer') {
          result[key] = 'integer';
        } else if (lowerValue === 'number') {
          result[key] = 'number';
        } else {
          result[key] = lowerValue;
        }
      } else if (
        key === 'minimum' ||
        key === 'maximum' ||
        key === 'multipleOf'
      ) {
        // Ensure numeric constraints are actual numbers, not strings
        // （数値制約が文字列ではなく実際の数値であることを保証する）
        if (typeof value === 'string' && !isNaN(Number(value))) {
          result[key] = Number(value);
        } else {
          result[key] = value;
        }
      } else if (
        key === 'minLength' ||
        key === 'maxLength' ||
        key === 'minItems' ||
        key === 'maxItems'
      ) {
        // Ensure length constraints are integers, not strings
        // （長さ制約が文字列ではなく整数であることを保証する）
        const numberValue = typeof value === 'string' ? Number(value) : NaN;
        if (
          typeof value === 'string' &&
          value.trim() !== '' &&
          Number.isInteger(numberValue)
        ) {
          result[key] = numberValue;
        } else {
          result[key] = value;
        }
      } else {
        result[key] = value;
      }
    }
    return result;
  };

  return convertTypes(converted) as Record<string, unknown> | undefined;
}

/**
 * Convert Gemini tools to OpenAI format for API compatibility.
 * Handles both Gemini tools (using 'parameters' field) and MCP tools
 * (using 'parametersJsonSchema' field).
 *
 * 日本語
 * API 互換のため Gemini のツール定義を OpenAI 形式に変換する。
 * Gemini ツール（'parameters' フィールドを使う）と MCP ツール（'parametersJsonSchema'
 * フィールドを使う）の両方を扱う。
 * 【注意: 実装との差異】この JSDoc は convertLlmToolsToOpenAI() の説明だが、実際には直下の
 * grammarSchemaValidationCache 定数の上に置かれている（関数本体はこの少し下）。
 * 【補足】grammarSchemaValidationCache はスキーマオブジェクト → 「厳密に妥当か」の結果キャッシュ。
 * WeakMap はキーのオブジェクトが他から参照されなくなると自動的にエントリが GC される
 * （Java の WeakHashMap に相当）ため、ツール定義が破棄されてもメモリリークしない。
 */
const grammarSchemaValidationCache = new WeakMap<object, boolean>();

// 【補足】「引数なし」のスキーマに含まれてもよいキーの集合。これ以外のキー（required や
// anyOf など）を含むスキーマは「引数なし」とはみなさない。
const PARAMETERLESS_SCHEMA_KEYS = new Set([
  '$comment',
  '$schema',
  'additionalProperties',
  'deprecated',
  'description',
  'examples',
  'properties',
  'readOnly',
  'title',
  'type',
  'writeOnly',
]);

// 【補足】スキーマが SchemaValidator（Ajv のラッパー。../../utils/schemaValidator.ts）の compileStrict() で厳密モードのままコンパイルできるかを
// 判定し、結果をキャッシュする。妥当なスキーマならクライアント側で引数検証できるので、
// 送信用スキーマを緩めても安全、という判断（canValidateLocally）に使われる。
function isStrictlyValidSchema(schema: object): boolean {
  const cached = grammarSchemaValidationCache.get(schema);
  if (cached !== undefined) {
    return cached;
  }
  const valid = SchemaValidator.compileStrict(schema) === null;
  grammarSchemaValidationCache.set(schema, valid);
  return valid;
}

// 【補足】ツール定義の配列を OpenAI の `tools`（type: 'function'）配列に変換する。
// 呼び出し元: ./pipeline.ts のリクエスト構築処理（baseRequest.tools の設定）。
// 引数:
// - schemaCompliance: スキーマをどの程度プロバイダー互換に変換するか（'auto' など。../../utils/schemaConverter.ts）
// - openUndeclaredObjects: 宣言されていないオブジェクトを開放（additionalProperties を許可）するか
// 処理手順（各関数宣言ごと）:
// 1. MCP ツール（parametersJsonSchema）ならそのまま浅いコピー、Gemini ツール（parameters）なら型変換
// 2. 元スキーマがローカルで厳密検証できるか、「引数なし」を宣言しているかを調べる
// 3. convertSchema → relaxSchemaForFunctionCalling でプロバイダー向けに整形・緩和
// 4. 「引数なし」かつ整形後も余計なキーが無ければ parameters 自体を省略する
// CallableTool（MCP などで tool() を呼んで定義を取得するもの）は await で実体を取り出す。
export async function convertLlmToolsToOpenAI(
  llmTools: ToolListUnion,
  schemaCompliance: SchemaComplianceMode = 'auto',
  openUndeclaredObjects = false,
): Promise<OpenAI.Chat.ChatCompletionTool[]> {
  const openAITools: OpenAI.Chat.ChatCompletionTool[] = [];

  for (const tool of llmTools) {
    let actualTool: Tool;

    // Handle CallableTool vs Tool
    // （CallableTool と Tool を区別して扱う）
    // 【補足】`'tool' in tool` はプロパティ存在チェックによる型の絞り込み（型ガード）。
    if ('tool' in tool) {
      // This is a CallableTool
      // （これは CallableTool）
      actualTool = await (tool as CallableTool).tool();
    } else {
      // This is already a Tool
      // （これはすでに Tool）
      actualTool = tool as Tool;
    }

    if (actualTool.functionDeclarations) {
      for (const func of actualTool.functionDeclarations) {
        if (func.name) {
          let parameters: Record<string, unknown> | undefined;

          // Handle both Gemini tools (parameters) and MCP tools (parametersJsonSchema)
          // （Gemini ツール（parameters）と MCP ツール（parametersJsonSchema）の両方を扱う）
          if (func.parametersJsonSchema) {
            // MCP tool format - use parametersJsonSchema directly
            // Create a shallow copy to avoid mutating the original object
            // （MCP ツール形式 — parametersJsonSchema をそのまま使う。
            //   元オブジェクトを変更しないよう浅いコピーを作る）
            const paramsCopy = {
              ...(func.parametersJsonSchema as Record<string, unknown>),
            };
            parameters = paramsCopy;
          } else if (func.parameters) {
            // Gemini tool format - convert parameters to OpenAI format
            // （Gemini ツール形式 — parameters を OpenAI 形式に変換する）
            parameters = convertLlmToolParametersToOpenAI(
              func.parameters as Record<string, unknown>,
            );
          }

          if (parameters) {
            const sourceSchema =
              typeof func.parametersJsonSchema === 'object' &&
              func.parametersJsonSchema !== null &&
              !Array.isArray(func.parametersJsonSchema)
                ? (func.parametersJsonSchema as Record<string, unknown>)
                : undefined;
            const canValidateLocally =
              sourceSchema !== undefined &&
              !('$id' in sourceSchema) &&
              isStrictlyValidSchema(sourceSchema);
            const sourceProperties = sourceSchema?.['properties'];
            const sourceAdditionalProperties =
              sourceSchema?.['additionalProperties'];
            const hasEmptyProperties =
              typeof sourceProperties === 'object' &&
              sourceProperties !== null &&
              !Array.isArray(sourceProperties) &&
              Object.keys(sourceProperties).length === 0;
            // 【補足】元スキーマが「引数を取らない」ことを宣言しているか。条件:
            // (a) properties が空で additionalProperties が false か未指定、または
            // (b) properties が無く additionalProperties が false、
            // かつ、使われているキーがすべて PARAMETERLESS_SCHEMA_KEYS に含まれること。
            const declaresEmptyArgumentList =
              sourceSchema !== undefined &&
              ((hasEmptyProperties &&
                (sourceAdditionalProperties === false ||
                  sourceAdditionalProperties === undefined)) ||
                (sourceProperties === undefined &&
                  sourceAdditionalProperties === false)) &&
              Object.keys(sourceSchema).every((key) =>
                PARAMETERLESS_SCHEMA_KEYS.has(key),
              );
            parameters = convertSchema(parameters, schemaCompliance);
            // #7315: gateways enforcing OpenAI's structured-output contract
            // promote every property to required when an object level has
            // `additionalProperties: false` — forcing the model to emit
            // mutually exclusive optional fields (Agent working_dir vs
            // isolation). Relax the wire schema; client-side
            // validateToolParams still enforces the source schema.
            //
            // 日本語
            // #7315: OpenAI の構造化出力（structured output）の契約を強制するゲートウェイは、
            // オブジェクト階層に `additionalProperties: false` があると全プロパティを必須に格上げする —
            // その結果モデルは互いに排他的な任意フィールド（Agent の working_dir と isolation）を
            // 出力させられてしまう。送信用スキーマを緩める。クライアント側の validateToolParams が
            // 引き続き元のスキーマで検証する。
            parameters = relaxSchemaForFunctionCalling(
              parameters,
              canValidateLocally,
              openUndeclaredObjects,
            );
            // 【補足】引数なしツールは parameters を送らない（undefined にする）。
            // ローカル検証できる場合に限るのは、省略しても元スキーマで検証できる保証があるため。
            if (
              canValidateLocally &&
              declaresEmptyArgumentList &&
              parameters['type'] === 'object' &&
              Object.keys(parameters).every((key) =>
                PARAMETERLESS_SCHEMA_KEYS.has(key),
              )
            ) {
              parameters = undefined;
            }
          }

          openAITools.push({
            type: 'function',
            function: {
              name: func.name,
              description: func.description ?? '',
              parameters,
            },
          });
        }
      }
    }
  }

  return openAITools;
}

/**
 * Convert Gemini request to OpenAI message format.
 * （Gemini のリクエストを OpenAI のメッセージ形式に変換する。）
 * 【補足】呼び出し元: ./pipeline.ts（API 送信用）と ../loggingContentGenerator/loggingContentGenerator.ts
 * （ログ用）。処理手順:
 * 1. config.systemInstruction を system メッセージとして先頭に追加
 * 2. contents（会話履歴）を 1 件ずつ user / assistant / tool メッセージへ変換
 * 3. 連続する assistant メッセージなどを正規化（normalizeAssistantMessages）
 * 4. 対応する tool 応答の無い tool_calls（孤立したツール呼び出し）を除去し、再度正規化
 * 5. 画像パート数の上限を超えた古い画像をプレースホルダーに置換
 * options の既定値はオブジェクトリテラル `{ cleanOrphanToolCalls: true }`（デフォルト引数）。
 */
export function convertLlmRequestToOpenAI(
  request: GenerateContentParameters,
  requestContext: RequestContext,
  options: { cleanOrphanToolCalls: boolean } = { cleanOrphanToolCalls: true },
): OpenAI.Chat.ChatCompletionMessageParam[] {
  let messages: OpenAI.Chat.ChatCompletionMessageParam[] = [];

  // Handle system instruction from config
  // （config のシステム指示を処理する）
  addSystemInstructionMessage(request, messages);

  // Handle contents
  // （contents を処理する）
  processContents(request.contents, messages, requestContext);

  messages = normalizeAssistantMessages(messages);
  if (options.cleanOrphanToolCalls) {
    messages = cleanOrphanedToolCalls(messages);
    messages = normalizeAssistantMessages(messages);
  }

  // Bound the number of images in the assembled request below the backing
  // API's hard per-request image cap (256 on qwen-omni). Omni keyframes
  // accumulate across turns; without this a long look-closer trajectory
  // eventually sends >256 image parts and the API rejects the whole request.
  //
  // 日本語
  // 組み立て済みリクエストの画像数を、裏側 API のリクエストあたり画像数の上限
  // （qwen-omni では 256）より下に抑える。Omni のキーフレームはターンをまたいで蓄積するので、
  // これが無いと長い「もっと近くで見る」軌跡でいずれ 256 を超える画像パートを送り、
  // API がリクエスト全体を拒否する。
  evictOldestImagesBeyondCap(messages);

  return messages;
}

/**
 * Convert Gemini response to OpenAI completion format (for logging).
 * （Gemini のレスポンスを OpenAI の completion 形式に変換する（ログ用）。）
 * 【補足】呼び出し元: ../loggingContentGenerator/loggingContentGenerator.ts。実際の API 通信には
 * 使われず、内部の Gemini 形式レスポンスを OpenAI 形式でログに残すための逆変換。
 * thought パートは reasoning_content に、通常テキストは content に、functionCall は tool_calls にまとめる。
 */
export function convertLlmResponseToOpenAI(
  response: GenerateContentResponse,
  requestContext: RequestContext,
): OpenAI.Chat.ChatCompletion {
  const candidate = response.candidates?.[0];
  const parts = (candidate?.content?.parts || []) as Part[];

  // Parse parts inline
  // （parts をその場で解析する）
  const thoughtParts: string[] = [];
  const contentParts: string[] = [];
  const toolCalls: OpenAI.Chat.ChatCompletionMessageToolCall[] = [];
  let toolCallIndex = 0;

  for (const part of parts) {
    if (typeof part === 'string') {
      contentParts.push(part);
    } else if ('text' in part && part.text) {
      if ('thought' in part && part.thought) {
        thoughtParts.push(part.text);
      } else {
        contentParts.push(part.text);
      }
    } else if ('functionCall' in part && part.functionCall) {
      toolCalls.push({
        id: part.functionCall.id || `call_${toolCallIndex}`,
        type: 'function' as const,
        function: {
          name: part.functionCall.name || '',
          arguments: JSON.stringify(part.functionCall.args || {}),
        },
      });
      toolCallIndex += 1;
    }
  }

  const message: ExtendedCompletionMessage = {
    role: 'assistant',
    content: contentParts.join('') || null,
    refusal: null,
  };

  const reasoningContent = thoughtParts.join('');
  if (reasoningContent) {
    message.reasoning_content = reasoningContent;
  }

  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls;
  }

  const finishReason = mapLlmFinishReasonToOpenAI(candidate?.finishReason);

  const usageMetadata = response.usageMetadata;
  const usage: OpenAI.CompletionUsage = {
    prompt_tokens: usageMetadata?.promptTokenCount || 0,
    completion_tokens: usageMetadata?.candidatesTokenCount || 0,
    total_tokens: usageMetadata?.totalTokenCount || 0,
  };

  if (usageMetadata?.cachedContentTokenCount !== undefined) {
    (
      usage as OpenAI.CompletionUsage & {
        prompt_tokens_details?: { cached_tokens?: number };
      }
    ).prompt_tokens_details = {
      cached_tokens: usageMetadata.cachedContentTokenCount,
    };
  }

  // 【補足】OpenAI の `created` は Unix 秒なので、ミリ秒から変換する。数値化できなければ現在時刻を使う。
  const createdMs = response.createTime
    ? Number(response.createTime)
    : Date.now();
  const createdSeconds = Number.isFinite(createdMs)
    ? Math.floor(createdMs / 1000)
    : Math.floor(Date.now() / 1000);

  return {
    id: response.responseId || `gemini-${Date.now()}`,
    object: 'chat.completion',
    created: createdSeconds,
    model: response.modelVersion || requestContext.model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: finishReason,
        logprobs: null,
      },
    ],
    usage,
  };
}

/**
 * Extract and add system instruction message from request config.
 * （リクエストの config からシステム指示を取り出し、system メッセージとして追加する。）
 */
function addSystemInstructionMessage(
  request: GenerateContentParameters,
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
): void {
  if (!request.config?.systemInstruction) return;

  const systemText = extractTextFromContentUnion(
    request.config.systemInstruction,
  );

  if (systemText) {
    messages.push({
      role: 'system' as const,
      content: systemText,
    });
  }
}

/**
 * Process contents and convert to OpenAI messages.
 * （contents を処理して OpenAI メッセージに変換する。）
 * 【補足】ContentListUnion は「Content 配列」または「単一の Content/文字列」を取りうるユニオン型なので、
 * 配列かどうかで分岐する。
 */
function processContents(
  contents: ContentListUnion,
  messages: ExtendedChatCompletionMessageParam[],
  requestContext: RequestContext,
): void {
  if (Array.isArray(contents)) {
    for (const content of contents) {
      processContent(content, messages, requestContext);
    }
  } else if (contents) {
    processContent(contents, messages, requestContext);
  }
}

/**
 * Process a single content item and convert to OpenAI message(s).
 * （単一の content 項目を処理し、OpenAI メッセージ（複数の場合あり）に変換する。）
 * 【補足】Gemini の 1 つの Content は OpenAI では複数メッセージになり得る。
 * - role 'model' → 'assistant'、それ以外 → 'user'
 * - assistant 側: thought → reasoning_content、text → content、functionCall → tool_calls
 *   （思考が他の内容の後に現れたら、そこで assistant メッセージを区切って出力する）
 * - user 側: text・メディア → user メッセージの content パーツ、
 *   functionResponse → role: 'tool' メッセージ（ツール実行結果）
 * 同じ ID の functionCall / functionResponse が重複していたら 2 つ目以降は捨てる。
 */
function processContent(
  content: ContentUnion | PartUnion,
  messages: ExtendedChatCompletionMessageParam[],
  requestContext: RequestContext,
): void {
  if (typeof content === 'string') {
    messages.push({ role: 'user' as const, content });
    return;
  }

  if (!isContentObject(content)) return;
  const parts = content.parts || [];
  const role = content.role === 'model' ? 'assistant' : 'user';

  const contentParts: OpenAIContentPart[] = [];
  const reasoningParts: string[] = [];
  const toolCalls: OpenAIToolCallWithThoughtSignature[] = [];
  let toolCallIndex = 0;
  const emittedFunctionCallIds = new Set<string>();
  const emittedFunctionResponseIds = new Set<string>();
  // New history is normalized before reaching this converter. These local
  // guards only keep already-corrupted or programmatic duplicate parts from
  // leaking duplicate IDs into OpenAI payloads.
  // When `splitToolMedia` is enabled, media stripped from tool messages is
  // accumulated here and emitted as a single follow-up user message after
  // ALL tool messages in this group have been pushed. OpenAI Chat
  // Completions requires every `role: "tool"` response for a given assistant
  // turn to appear contiguously before any non-tool message; emitting the
  // user message inline (after each tool message) would interleave and
  // break that contract when multiple parallel tool calls return media.
  //
  // 日本語
  // 新しい履歴はこの変換器に届く前に正規化済み。以下のローカルなガードは、すでに壊れた、
  // あるいはプログラム的に重複したパートが OpenAI ペイロードに重複 ID を漏らさないようにするためだけのもの。
  // `splitToolMedia` が有効な場合、tool メッセージから取り除いたメディアはここに蓄積され、
  // このグループのすべての tool メッセージを追加し終えた後に 1 つの後続 user メッセージとして出力される。
  // OpenAI Chat Completions は、ある assistant ターンに対するすべての `role: "tool"` 応答が、
  // tool 以外のメッセージより前に連続して現れることを要求する。user メッセージを（各 tool
  // メッセージの直後に）インラインで出すと、複数の並列ツール呼び出しがメディアを返したときに
  // 順序が入り混じり、その契約を破ってしまう。
  const accumulatedSplitMedia: OpenAIContentPart[] = [];

  // 【補足】ここまでに溜めた text / reasoning / tool_calls を 1 つの assistant メッセージとして
  // messages に追加し、バッファを空にするクロージャ（外側の変数を参照する内部関数）。
  // `array.length = 0` は配列を空にする JS の慣用句。
  const flushAssistantMessage = () => {
    if (
      contentParts.length === 0 &&
      toolCalls.length === 0 &&
      reasoningParts.length === 0
    ) {
      return;
    }

    const assistantTextContent = contentParts
      .filter(
        (part): part is OpenAI.Chat.ChatCompletionContentPartText =>
          part.type === 'text',
      )
      .map((part) => part.text)
      .join('');
    const assistantMessage: ExtendedChatCompletionAssistantMessageParam = {
      role: 'assistant',
      // When there is reasoning content but no text, use "" instead of null.
      // Some OpenAI-compatible providers (e.g. Ollama) reject content: null
      // when reasoning_content is present, returning HTTP 400.
      // For tool-call-only messages we keep null to stay spec-compliant.
      //
      // 日本語
      // 推論（reasoning）内容があってテキストが無いときは null ではなく "" を使う。
      // 一部の OpenAI 互換プロバイダー（例: Ollama）は reasoning_content があるときに
      // content: null を拒否し、HTTP 400 を返すため。
      // ツール呼び出しのみのメッセージでは、仕様に準拠するため null のままにする。
      content: assistantTextContent || (reasoningParts.length > 0 ? '' : null),
    };

    if (toolCalls.length > 0) {
      assistantMessage.tool_calls = [...toolCalls];
    }

    const reasoningContent = reasoningParts.join('');
    if (reasoningContent) {
      assistantMessage.reasoning_content = reasoningContent;
    }

    messages.push(assistantMessage);
    contentParts.length = 0;
    reasoningParts.length = 0;
    toolCalls.length = 0;
  };

  for (const part of parts) {
    if (typeof part === 'string') {
      contentParts.push({ type: 'text' as const, text: part });
      continue;
    }

    // 【補足】思考パート。すでに本文やツール呼び出しが溜まっていれば、順序を保つため
    // 先にそれを 1 メッセージとして確定させてから思考を積む。
    if ('text' in part && 'thought' in part && part.thought) {
      if (role === 'assistant' && part.text) {
        if (contentParts.length > 0 || toolCalls.length > 0) {
          flushAssistantMessage();
        }
        reasoningParts.push(part.text);
      }
    }

    if ('text' in part && part.text && !('thought' in part && part.thought)) {
      contentParts.push({ type: 'text' as const, text: part.text });
    }

    // 【補足】インラインデータ/ファイル参照（画像・音声・動画・PDF など）は user 側だけで送る。
    const mediaPart = createMediaContentPart(part, requestContext);
    if (mediaPart && role === 'user') {
      contentParts.push(mediaPart);
    }

    if ('functionCall' in part && part.functionCall && role === 'assistant') {
      const callId = part.functionCall.id;
      if (callId) {
        if (emittedFunctionCallIds.has(callId)) {
          debugLogger.debug(
            `Dropping duplicate functionCall id=${callId} while converting content`,
          );
          continue;
        }
        emittedFunctionCallIds.add(callId);
      }

      // 【補足】ツール名は MCP 由来の名前を API が受け付ける形に正規化し、引数は JSON 文字列化する。
      // 思考署名があれば 2 通りの置き場所の両方に入れて送り返す（Gemini の OpenAI 互換 API 対策）。
      const thoughtSignature = part.thoughtSignature;
      toolCalls.push({
        id: callId || `call_${toolCallIndex}`,
        type: 'function' as const,
        function: {
          name: normalizeMcpToolName(part.functionCall.name || ''),
          arguments: JSON.stringify(part.functionCall.args || {}),
        },
        ...(typeof thoughtSignature === 'string'
          ? {
              thoughtSignature,
              extra_content: {
                google: { thought_signature: thoughtSignature },
              },
            }
          : {}),
      });
      toolCallIndex += 1;
    }

    if (part.functionResponse && role === 'user') {
      const responseId = part.functionResponse.id;
      if (responseId) {
        if (emittedFunctionResponseIds.has(responseId)) {
          continue;
        }
        emittedFunctionResponseIds.add(responseId);
      }

      // Create tool message for the function response (with embedded media)
      // （関数応答用の tool メッセージを作成する（メディアを埋め込んだ形で））
      const toolMessage = createToolMessage(
        part.functionResponse,
        requestContext,
      );
      if (toolMessage) {
        // Controlled by ContentGeneratorConfig.splitToolMedia (default true;
        // resolved in pipeline.ts). OpenAI spec only permits string / text-part
        // content on `role: "tool"` messages. Strict OpenAI-compatible servers
        // (e.g. doubao / new-api / LM Studio) silently drop or reject tool
        // messages containing image_url / input_audio / video_url / file parts
        // (HTTP 400 "Invalid 'messages' in payload"), so an image read via
        // read_file never reaches the model. When the flag is set, strip
        // non-text media from this tool message and accumulate it; the combined
        // media is emitted as a single follow-up user message after the parts
        // loop completes — preserving the "all tool responses contiguous"
        // requirement for parallel tool calls. Opt out (flag false) to restore
        // the legacy behavior: media embedded in the tool message, which only
        // permissive providers accept. See #4876, #3616.
        //
        // 日本語
        // ContentGeneratorConfig.splitToolMedia で制御する（既定 true。pipeline.ts で解決）。
        // OpenAI の仕様では `role: "tool"` メッセージの content は文字列 / テキストパートしか認められない。
        // 厳格な OpenAI 互換サーバー（例: doubao / new-api / LM Studio）は、image_url / input_audio /
        // video_url / file パートを含む tool メッセージを黙って捨てるか拒否する
        // （HTTP 400 "Invalid 'messages' in payload"）ため、read_file で読んだ画像がモデルに届かない。
        // フラグが有効なら、この tool メッセージからテキスト以外のメディアを取り除いて蓄積し、
        // まとめたメディアを parts ループ完了後に 1 つの後続 user メッセージとして出力する —
        // 並列ツール呼び出しにおける「すべての tool 応答は連続する」要件を守るため。
        // フラグを false にすると従来の挙動（tool メッセージにメディアを埋め込む。寛容な
        // プロバイダーしか受け付けない）に戻せる。#4876、#3616 を参照。
        if (
          requestContext.splitToolMedia &&
          Array.isArray(toolMessage.content)
        ) {
          const mediaParts: OpenAIContentPart[] = [];
          const textParts: OpenAI.Chat.ChatCompletionContentPartText[] = [];
          // Track the previous part so an omni media-degradation disclosure
          // (emitted immediately before its media part) moves WITH the media
          // into the follow-up user message instead of being stranded in the
          // text-only tool message, where the model could not attribute it.
          // The asymmetry with transcript text (§6.2) is deliberate:
          // transcripts FOLLOW their media part and read fine as plain text
          // in the tool message — only the disclosure carries the D8
          // adjacency requirement, so only the preceding disclosure migrates.
          //
          // 日本語
          // 直前のパートを追跡し、omni のメディア劣化開示文（そのメディアパートの直前に出力される）が
          // テキストのみの tool メッセージに取り残されず、メディアと「一緒に」後続 user メッセージへ
          // 移るようにする。取り残されるとモデルはそれがどのメディアの話か判断できない。
          // 書き起こし（transcript）テキスト（§6.2）との非対称は意図的: 書き起こしはメディアパートの
          // 「後」に続き、tool メッセージ内の普通のテキストとして問題なく読める — D8 の隣接要件を
          // 持つのは開示文だけなので、移動するのは直前の開示文だけ。
          let prev: OpenAIContentPart | undefined;
          for (const cp of toolMessage.content as OpenAIContentPart[]) {
            if (
              cp &&
              (cp.type === 'image_url' ||
                cp.type === 'input_audio' ||
                cp.type === 'video_url' ||
                cp.type === 'file')
            ) {
              if (prev?.type === 'text' && isDisclosureText(prev.text)) {
                textParts.pop();
                mediaParts.push(prev);
              }
              mediaParts.push(cp);
            } else if (cp && cp.type === 'text') {
              textParts.push(cp);
            }
            // Consecutive media parts after one disclosure must not each
            // claim it: only the part directly following the text does.
            // （1 つの開示文の後に続く連続したメディアパートが、それぞれ開示文を取り合ってはならない:
            //   テキストの直後のパートだけが持っていく。）
            prev = cp;
          }
          if (mediaParts.length > 0) {
            const textOnly = textParts.map((p) => p.text).join('\n');
            toolMessage.content =
              textOnly || '[media attached in following user message]';
            accumulatedSplitMedia.push(...mediaParts);
          }
        }
        // 【補足】プロバイダーが tool の content に文字列しか受け付けない設定（'string'）なら、
        // テキストパートだけで構成されている場合に限り改行で連結した文字列に変換する。
        if (
          requestContext.toolResultContentFormat === 'string' &&
          Array.isArray(toolMessage.content)
        ) {
          const toolContent = toolMessage.content as OpenAIContentPart[];
          if (
            toolContent.every(
              (cp): cp is OpenAI.Chat.ChatCompletionContentPartText =>
                cp?.type === 'text',
            )
          ) {
            toolMessage.content = toolContent.map((cp) => cp.text).join('\n');
          }
        }
        messages.push(toolMessage);
      }
    }
  }

  // Emit one combined user message containing all media stripped from the
  // tool messages in this group. Runs after the parts loop so all tool
  // messages remain contiguous (OpenAI requirement for parallel tool calls).
  //
  // 日本語
  // このグループの tool メッセージから取り除いたすべてのメディアを含む、まとめた user メッセージを
  // 1 つ出力する。parts ループの後に実行するので、すべての tool メッセージは連続したまま保たれる
  // （並列ツール呼び出しに対する OpenAI の要件）。
  if (accumulatedSplitMedia.length > 0) {
    messages.push({
      role: 'user',
      content: [
        {
          type: 'text',
          text: SPLIT_TOOL_MEDIA_TEXT,
        },
        ...accumulatedSplitMedia,
      ] as unknown as OpenAI.Chat.ChatCompletionContentPartText[],
    });
  }

  if (role === 'assistant') {
    flushAssistantMessage();
    return;
  }

  if (contentParts.length > 0) {
    messages.push({
      role: 'user',
      content:
        contentParts as unknown as OpenAI.Chat.ChatCompletionContentPart[],
    });
  }
}

// 【補足】FunctionResponse.response（ツール実行結果のオブジェクト）を tool メッセージ用の文字列にする。
// 優先順位: null/undefined → '' / 文字列 → そのまま / `output` 文字列 / `error` 文字列 /
// それ以外は JSON 文字列化（循環参照などで失敗したら String() にフォールバック）。
function extractFunctionResponseContent(response: unknown): string {
  if (response === null || response === undefined) {
    return '';
  }

  if (typeof response === 'string') {
    return response;
  }

  if (typeof response === 'object') {
    const responseObject = response as Record<string, unknown>;
    const output = responseObject['output'];
    if (typeof output === 'string') {
      return output;
    }

    const error = responseObject['error'];
    if (typeof error === 'string') {
      return error;
    }
  }

  try {
    const serialized = JSON.stringify(response);
    return serialized ?? String(response);
  } catch {
    return String(response);
  }
}

/**
 * Create a tool message from function response (with embedded media parts).
 * （関数応答から tool メッセージを作成する（メディアパートを埋め込んだ形で）。）
 * 【補足】tool_call_id は functionResponse.id。対応する assistant の tool_calls[].id と一致しないと
 * API はエラーにするため、ID の対応付けが重要。
 */
function createToolMessage(
  response: FunctionResponse,
  requestContext: RequestContext,
): OpenAI.Chat.ChatCompletionToolMessageParam | null {
  const textContent = extractFunctionResponseContent(response.response);
  const contentParts: OpenAIContentPart[] = [];

  // Add text content first if present
  // （テキスト内容があれば最初に追加する）
  if (textContent) {
    contentParts.push({ type: 'text' as const, text: textContent });
  }

  // Add nested parts from the function response. Most entries here are
  // media (image/document attachments) — but the compaction slimmer
  // replaces inlineData/fileData with text placeholders like
  // `[image: image/png]` so the summary side-query doesn't carry raw
  // base64. Pass those text placeholders through as text content;
  // otherwise they'd be silently dropped by createMediaContentPart
  // (which only knows image_url / file_url shapes), and the summary
  // model would receive an empty tool response with no indication that
  // an image was ever there.
  //
  // 日本語
  // 関数応答に入れ子になったパートを追加する。ここのエントリの大半はメディア（画像/文書の添付）だが、
  // 会話圧縮（compaction）の軽量化処理は、要約用サイドクエリが生の base64 を運ばないよう、
  // inlineData/fileData を `[image: image/png]` のようなテキストのプレースホルダーに置き換える。
  // そうしたテキストのプレースホルダーはテキスト内容としてそのまま通す。さもないと
  // createMediaContentPart（image_url / file_url の形しか知らない）で黙って捨てられ、
  // 要約モデルは画像がそこにあったことを示すものが何も無い空の tool 応答を受け取ってしまう。
  for (const part of response.parts || []) {
    if ('text' in part && typeof part.text === 'string') {
      if (part.text.length > 0) {
        contentParts.push({ type: 'text' as const, text: part.text });
      }
      continue;
    }
    const mediaPart = createMediaContentPart(part, requestContext);
    if (mediaPart) {
      contentParts.push(mediaPart);
    }
  }

  // IMPORTANT: Always return a tool message, even if content is empty
  // OpenAI API requires that every tool call has a corresponding tool response
  // Empty tool results are valid (e.g., reading an empty file, successful operations with no output)
  //
  // 日本語
  // 重要: content が空でも必ず tool メッセージを返すこと。
  // OpenAI API はすべてのツール呼び出しに対応する tool 応答があることを要求する。
  // 空のツール結果は正当である（例: 空ファイルの読み込み、出力の無い成功操作）。
  if (contentParts.length === 0) {
    // Return empty string for empty tool results
    // （空のツール結果には空文字列を返す）
    return {
      role: 'tool' as const,
      tool_call_id: response.id || '',
      content: '',
    };
  }

  // Cast to OpenAI type - some OpenAI-compatible APIs support richer content in tool messages
  // （OpenAI の型にキャストする — 一部の OpenAI 互換 API は tool メッセージでより豊かな content を扱える）
  // 【補足】`as unknown as X` は型を強制的に変換する二段キャスト。実行時の変換は一切行われない
  // （Java のキャストと違い、実行時チェックも無い点に注意）。
  return {
    role: 'tool' as const,
    tool_call_id: response.id || '',
    content: contentParts as unknown as
      | string
      | OpenAI.Chat.ChatCompletionContentPartText[],
  };
}

/**
 * Create OpenAI media content part from Gemini part.
 * Checks modality support before building each media type.
 *
 * 日本語
 * Gemini のパートから OpenAI のメディア content パートを作成する。
 * 各メディア種別を組み立てる前に、モダリティ（画像/PDF/音声/動画の入力）への対応を確認する。
 * 【補足】入力は 2 系統:
 * - inlineData（base64 データ埋め込み）→ `data:<mime>;base64,...` の data URI にする
 * - fileData（アップロード済みファイルの URI。oss:// など）→ URI をそのまま使う
 * 種別ごとの出力: image → image_url / PDF → file / audio → input_audio / video → video_url。
 * モデルがそのモダリティに非対応（requestContext.modalities で判定）なら、モデルへの説明文を含む
 * テキストのプレースホルダーに置き換える。メディアでないパートなら null を返す。
 */
function createMediaContentPart(
  part: Part,
  requestContext: RequestContext,
): OpenAIContentPart | null {
  const { modalities, imageDetail } = requestContext;

  if (part.inlineData?.mimeType && part.inlineData?.data) {
    const rawMimeType = part.inlineData.mimeType;
    const mimeType = normalizeMediaMimeType(rawMimeType) ?? rawMimeType;
    const mediaType = getMediaType(mimeType);
    const displayName = part.inlineData.displayName || rawMimeType;

    if (mediaType === 'image') {
      if (!modalities.image) {
        return unsupportedModalityPlaceholder(
          'image',
          displayName,
          requestContext,
        );
      }
      const dataUrl = `data:${mimeType};base64,${part.inlineData.data}`;
      return {
        type: 'image_url' as const,
        image_url: {
          url: dataUrl,
          ...(imageDetail ? { detail: imageDetail } : {}),
        },
      };
    }

    if (mimeType === 'application/pdf') {
      if (!modalities.pdf) {
        return unsupportedModalityPlaceholder(
          'pdf',
          displayName,
          requestContext,
        );
      }
      const filename = part.inlineData.displayName || 'document.pdf';
      return {
        type: 'file' as const,
        file: {
          filename,
          file_data: `data:${mimeType};base64,${part.inlineData.data}`,
        },
      };
    }

    if (mediaType === 'audio') {
      if (!modalities.audio) {
        return unsupportedModalityPlaceholder(
          'audio',
          displayName,
          requestContext,
        );
      }
      const format = getAudioFormat(mimeType);
      if (format) {
        // 【補足】useAudioDataUri が false のプロバイダーには data URI の接頭辞を除いた生の base64 を渡す。
        const rawData = part.inlineData.data;
        let data: string;
        if (requestContext.useAudioDataUri !== false) {
          data = rawData.startsWith('data:')
            ? rawData
            : `data:${mimeType};base64,${rawData}`;
        } else {
          data = stripBase64DataUriPrefix(rawData);
        }
        return {
          type: 'input_audio' as const,
          input_audio: {
            data,
            // DashScope accepts flac/ogg/m4a/aac beyond the OpenAI SDK's
            // wav|mp3 union; the request wire format is identical.
            // （DashScope は OpenAI SDK の wav|mp3 ユニオン以外に flac/ogg/m4a/aac も受け付ける。
            //   リクエストの送信形式は同一。）
            format: format as 'wav' | 'mp3',
          },
        };
      }
    }

    if (mediaType === 'video') {
      if (!modalities.video) {
        return unsupportedModalityPlaceholder(
          'video',
          displayName,
          requestContext,
        );
      }
      return {
        type: 'video_url' as const,
        video_url: {
          url: `data:${mimeType};base64,${part.inlineData.data}`,
        },
      };
    }

    return {
      type: 'text' as const,
      text: `Unsupported inline media type: ${rawMimeType} (${displayName}).`,
    };
  }

  if (part.fileData?.mimeType && part.fileData?.fileUri) {
    const filename = part.fileData.displayName || 'file';
    const fileUri = part.fileData.fileUri;
    const rawMimeType = part.fileData.mimeType;
    const mimeType = normalizeMediaMimeType(rawMimeType) ?? rawMimeType;
    const mediaType = getMediaType(mimeType);

    if (mediaType === 'image') {
      if (!modalities.image) {
        return unsupportedModalityPlaceholder(
          'image',
          filename,
          requestContext,
        );
      }
      return {
        type: 'image_url' as const,
        image_url: {
          url: fileUri,
          ...(imageDetail ? { detail: imageDetail } : {}),
        },
      };
    }

    if (mimeType === 'application/pdf') {
      if (!modalities.pdf) {
        return unsupportedModalityPlaceholder('pdf', filename, requestContext);
      }
      return {
        type: 'file' as const,
        file: {
          filename,
          file_data: fileUri,
        },
      };
    }

    if (mediaType === 'video') {
      if (!modalities.video) {
        return unsupportedModalityPlaceholder(
          'video',
          filename,
          requestContext,
        );
      }
      return {
        type: 'video_url' as const,
        video_url: {
          url: fileUri,
        },
      };
    }

    if (mediaType === 'audio') {
      if (!modalities.audio) {
        return unsupportedModalityPlaceholder(
          'audio',
          filename,
          requestContext,
        );
      }
      const format = getAudioFormat(mimeType);
      if (format) {
        // Unlike the inline branch (data: URI), the upload channel passes
        // the bare URL — DashScope's input_audio.data accepts either, and
        // oss:// references are resolved server-side via the
        // X-DashScope-OssResourceResolve header (verified live 2026-08-03
        // on qwen3.5-omni-plus).
        //
        // 日本語
        // インライン分岐（data: URI）と異なり、アップロード経路では素の URL を渡す — DashScope の
        // input_audio.data はどちらも受け付け、oss:// 参照は X-DashScope-OssResourceResolve ヘッダーに
        // よってサーバー側で解決される（2026-08-03 に qwen3.5-omni-plus で実際に確認済み）。
        return {
          type: 'input_audio' as const,
          input_audio: {
            data: fileUri,
            // See inline branch: DashScope accepts a wider format set
            // than the OpenAI SDK union.
            // （インライン分岐を参照: DashScope は OpenAI SDK のユニオンより広い形式を受け付ける。）
            format: format as 'wav' | 'mp3',
          },
        };
      }
    }

    const displayNameStr = part.fileData.displayName
      ? ` (${part.fileData.displayName})`
      : '';
    return {
      type: 'text' as const,
      text: `Unsupported file media type: ${mimeType}${displayNameStr}.`,
    };
  }

  return null;
}

/**
 * Create a text placeholder for unsupported modalities.
 * （非対応モダリティ用のテキストプレースホルダーを作成する。）
 * 【補足】単にファイルを消すのではなく、モデルに「このモデルでは扱えない。スキルや他のツールを
 * 試すか、ユーザーに伝えよ」と指示する文言を入れる。PDF のときは pdf スキルの導入方法も案内する。
 */
function unsupportedModalityPlaceholder(
  modality: string,
  displayName: string,
  requestContext: RequestContext,
): OpenAIContentPart {
  debugLogger.warn(
    `Model '${requestContext.model}' does not support ${modality} input. ` +
      `Replacing with text placeholder: ${displayName}`,
  );
  let hint: string;
  if (modality === 'pdf') {
    hint =
      'This model does not support PDF input directly. The read_file tool cannot extract PDF content either. To extract text from the PDF file, try using skills if applicable, or guide user to install pdf skill by running this slash command:\n/extensions install https://github.com/anthropics/skills:document-skills';
  } else {
    hint = `This model does not support ${modality} input. The read_file tool cannot process this type of file either. To handle this file, try using skills if applicable, or any tools installed at system wide, or let the user know you cannot process this type of file.`;
  }
  return {
    type: 'text' as const,
    text: `[Unsupported ${modality} file: "${displayName}". ${hint}]`,
  };
}

// 【補足】MIME タイプの接頭辞（image/、audio/、video/）からメディア種別を判定する。それ以外は 'file'。
function getMediaType(mimeType: string): 'image' | 'audio' | 'video' | 'file' {
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('audio/')) return 'audio';
  if (mimeType.startsWith('video/')) return 'video';
  return 'file';
}

/**
 * Audio formats accepted on the Chat Completions `input_audio` channel. Kept in
 * lockstep with the omni recognizer's audio sniff set — an upload the
 * recognizer accepts must never textify here after paying for transfer.
 *
 * `flac`/`ogg`/`m4a`/`aac` extend beyond the OpenAI SDK's `wav|mp3` union and
 * remain accepted regardless of `RequestContext.useAudioDataUri`, because many
 * OpenAI-compatible servers (DashScope, SGLang, vLLM) support wider audio
 * codecs. The trade is deliberate: a stricter endpoint that rejects an extended
 * format returns an explicit 400, whereas textifying would silently drop the
 * user's audio.
 *
 * 日本語
 * Chat Completions の `input_audio` チャネルで受け付ける音声形式。omni の認識処理
 * （recognizer）の音声判別セットと歩調を合わせている — 認識処理が受け付けたアップロードを、
 * 転送コストを払った後でここでテキスト化してしまうことがあってはならない。
 *
 * `flac`/`ogg`/`m4a`/`aac` は OpenAI SDK の `wav|mp3` ユニオンを超えるが、多くの OpenAI 互換サーバー
 * （DashScope、SGLang、vLLM）がより広い音声コーデックに対応しているため、
 * `RequestContext.useAudioDataUri` に関係なく受け付ける。このトレードオフは意図的: 拡張形式を
 * 拒否する厳格なエンドポイントは明示的な 400 を返すが、テキスト化するとユーザーの音声が
 * 黙って失われてしまう。
 * 【補足】webm は対象外（null を返し、呼び出し側で「非対応メディア」テキストになる）。
 */
function getAudioFormat(
  mimeType: string,
): 'wav' | 'mp3' | 'flac' | 'ogg' | 'm4a' | 'aac' | null {
  const resolved = resolveAudioMimeAndFormat(mimeType);
  if (!resolved || resolved.format === 'webm') return null;
  return resolved.format;
}

// 【補足】ユーザー定義の型ガード。戻り値型 `content is {...}` により、true を返した分岐では
// TypeScript が content をその型として扱えるようになる（Java の instanceof 後の自動キャストに近い）。
function isContentObject(
  content: unknown,
): content is { role: string; parts: Part[] } {
  return (
    typeof content === 'object' &&
    content !== null &&
    'role' in content &&
    'parts' in content &&
    Array.isArray((content as Record<string, unknown>)['parts'])
  );
}

// 【補足】systemInstruction などの ContentUnion（文字列 / 配列 / Content）から、テキストだけを
// 再帰的に抜き出して改行で連結する。テキスト以外のパートは無視する。
function extractTextFromContentUnion(contentUnion: unknown): string {
  if (typeof contentUnion === 'string') {
    return contentUnion;
  }

  if (Array.isArray(contentUnion)) {
    return contentUnion
      .map((item) => extractTextFromContentUnion(item))
      .filter(Boolean)
      .join('\n');
  }

  if (typeof contentUnion === 'object' && contentUnion !== null) {
    if ('parts' in contentUnion) {
      const content = contentUnion as Content;
      return (
        content.parts
          ?.map((part: Part) => {
            if (typeof part === 'string') return part;
            if ('text' in part) return part.text || '';
            return '';
          })
          .filter(Boolean)
          .join('\n') || ''
      );
    }
  }

  return '';
}

// 【補足】OpenAI 応答のテキスト（content）を Gemini の Part 配列に変換する。
// 一部のモデルは思考内容を専用フィールドではなく本文中の `<think>...</think>` タグで返すため、
// 設定に応じて 3 通りに処理する:
// 1. タグ付き思考を扱わない設定 → 必要なら末尾に紛れ込んだ思考タグを除去（TrailingThinkingTagFilter）して
//    テキストパート 1 つにする
// 2. ストリーミング用のタグ付き思考パーサがある → チャンクをまたいでタグを解析し、thought パートと
//    通常パートに分ける
// 3. 非ストリーミング → parseTaggedThinkingText で一括解析
// final: これが最後のテキストか / completed: ストリームが正常終了したか。
// `??=` は「左辺が null/undefined のときだけ代入する」演算子（遅延初期化に使われる）。
function convertOpenAITextToParts(
  text: string,
  requestContext: RequestContext,
  final: boolean,
  completed: boolean,
): Part[] {
  // Tagged-thinking streams are out of scope for the trailing-tag filter: once
  // a stream opens a literal thinking block, the parser below owns its tags.
  //
  // 日本語
  // タグ付き思考のストリームは末尾タグフィルターの対象外: ストリームがリテラルの思考ブロックを
  // 開いたら、そのタグは下のパーサが責任を持つ。
  if (
    !requestContext.responseParsingOptions?.taggedThinkingTags &&
    !requestContext.taggedThinkingParser
  ) {
    if (requestContext.responseParsingOptions?.contentOnlyThinkingTagLeaks) {
      text = (requestContext.trailingThinkingTagFilter ??=
        new TrailingThinkingTagFilter()).parse(
        text,
        final || requestContext.hasThinkingTagInReasoning === true,
        completed && !requestContext.hasThinkingTagInReasoning,
      );
      const filter = requestContext.trailingThinkingTagFilter;
      if (filter.sanitizedTagName) {
        requestContext.protocolTagSanitized = {
          tagName: filter.sanitizedTagName,
          toolCallCount: 0,
        };
        filter.sanitizedTagName = undefined;
      }
    }
    return text ? [{ text }] : [];
  }

  if (requestContext.taggedThinkingParser) {
    return requestContext.taggedThinkingParser.parse(text, final);
  }

  return parseTaggedThinkingText(text);
}

function hasThoughtPart(parts: Part[]): boolean {
  return parts.some((part) => part.thought === true);
}

// 【補足】思考タグ（<think> / </think> / <thinking> / </thinking>）検出用の正規表現群。
// - THINKING_TAG_PATTERN: 位置を問わず開始/終了タグ
// - CLOSING_THINKING_TAG_PATTERN: 改行の後の行頭にある終了タグ
// - LEADING_*: 文字列先頭（空白は許容）のタグ
// - STANDALONE_*: 文字列全体がタグ 1 つだけ（前後空白のみ）
// `[^\S\r\n]` は「改行以外の空白」を表すイディオム。`i` フラグで大文字小文字を無視。
// MAX_THINKING_TAG_CANDIDATE_LENGTH は、タグかどうか未確定のまま保留しておく先頭テキストの最大長。
const THINKING_TAG_PATTERN = /<\/?think(?:ing)?\s*>/i;
const CLOSING_THINKING_TAG_PATTERN = /\n[^\S\r\n]*<\/think(?:ing)?[^\S\r\n]*>/i;
const LEADING_CLOSING_THINKING_TAG_PATTERN =
  /^[^\S\r\n]*<\/think(?:ing)?[^\S\r\n]*>/i;
const LEADING_THINKING_TAG_PATTERN = /^\s*<\/?think(?:ing)?\s*>/i;
const STANDALONE_CLOSING_THINKING_TAG_PATTERN =
  /^\s*<\/(think|thinking)\s*>\s*$/i;
const STANDALONE_OPENING_THINKING_TAG_PATTERN =
  /^\s*<(think|thinking)\s*>\s*$/i;
const MAX_THINKING_TAG_CANDIDATE_LENGTH = 128;

/**
 * "Finished normally" for the trailing-tag filter, spelled with the same
 * finish-reason mapper that stamps the candidate: `tool_calls`,
 * `function_call`, an absent reason, and any casing a gateway uses all report
 * `FinishReason.STOP` downstream, so all of them must suppress a trailing
 * orphan tag. Truncation, safety and unknown reasons stay incomplete and
 * release the tail verbatim instead.
 *
 * The `reasoningText` conjunct is the cross-channel guard, and it is not
 * redundant: `hasThinkingTagInReasoning` is only set inside
 * `convertOpenAIChunkToLlm`, so on the non-streaming path this is the only
 * thing stopping the content channel from being stripped while tagged
 * reasoning survives.
 *
 * 日本語
 * 末尾タグフィルターにとっての「正常終了」。candidate に終了理由を付けるのと同じ
 * 終了理由マッパーで判定する: `tool_calls`、`function_call`、理由なし、およびゲートウェイが使う
 * 任意の大文字小文字表記は、下流ではすべて `FinishReason.STOP` と報告されるので、これらはすべて
 * 末尾に孤立したタグを抑制しなければならない。切り詰め（truncation）、安全性、不明な理由は
 * 未完了のままとし、末尾をそのまま出力する。
 *
 * `reasoningText` の条件はチャネル横断のガードであり、冗長ではない:
 * `hasThinkingTagInReasoning` は `convertOpenAIChunkToLlm` の中でしか設定されないので、
 * 非ストリーミング経路では、タグ付きの推論が残っているのに content チャネルが除去されてしまうのを
 * 防ぐのはこれだけである。
 */
function completedNormally(
  finishReason: string | null | undefined,
  reasoningText: string | null | undefined,
): boolean {
  return (
    mapOpenAIFinishReasonToLlm(finishReason || 'stop') === FinishReason.STOP &&
    !THINKING_TAG_PATTERN.test(reasoningText ?? '')
  );
}

// 【補足】text（先頭空白除去・小文字化後）が、思考タグ単体の「途中まで」または「タグ＋空白/'>' のみ」で
// あり得るかを判定する。ストリーミングでは "<thi" のようにタグが分割されて届くため、
// 確定できるまで出力を保留するかどうかの判断に使う。空文字も true（まだ何も分からない）。
function canBeStandaloneThinkingTagPrefix(text: string): boolean {
  const candidate = text.trimStart().toLowerCase();
  if (!candidate) return true;

  return ['<think', '<thinking', '</think', '</thinking'].some((tag) => {
    if (tag.startsWith(candidate)) return true;
    if (!candidate.startsWith(tag)) return false;
    return /^\s*(?:>\s*)?$/.test(candidate.slice(tag.length));
  });
}

// 【補足】content（本文）チャネルの先頭が思考タグの漏れ（leak）かどうかを分類する。
// 戻り値:
// - 'clean': 漏れではない（通常テキスト、または開始〜終了タグが釣り合っている）
// - 'pending': まだ判断できない（タグが途中まで、終了タグがまだ来るかもしれない）→ 出力を保留
// - 'suspicious': 入れ子の開始タグがあり怪しいが、ストリームはまだ続いている
// - 'leaked': ストリームが終了したのに思考ブロックが閉じていない → プロトコル違反
// 手順: 先頭から「開始タグ → 終了タグ → 開始タグ」の順にタグを消費してみて、その後は
// 残りの文字列でタグの入れ子の深さ（depth）を数え、0 に戻れば clean とする。
// consumeTag の戻り値: 数値 = 消費したタグ長 / null = タグの途中で判断保留 / undefined = 期待するタグではない。
function classifyContentOnlyThinkingTagPrefix(
  text: string,
  streamFinished: boolean,
): 'clean' | 'pending' | 'suspicious' | 'leaked' {
  const candidate = text.trimStart().toLowerCase();
  if (!candidate) return 'clean';

  const consumeTag = (
    value: string,
    closing: boolean,
  ): number | null | undefined => {
    const match = LEADING_THINKING_TAG_PATTERN.exec(value)?.[0];
    if (match) {
      return match.trimStart().startsWith('</') === closing
        ? match.length
        : undefined;
    }

    if (!canBeStandaloneThinkingTagPrefix(value)) return undefined;
    if (!value || value === '<') return null;
    return closing === value.startsWith('</') ? null : undefined;
  };

  let rest = candidate;
  for (const closing of [false, true, false]) {
    const tagLength = consumeTag(rest, closing);
    if (tagLength === null) return 'pending';
    if (tagLength === undefined) {
      if (!closing) return 'clean';
      break;
    }
    rest = rest.slice(tagLength).trimStart();
    if (closing && !rest) return 'clean';
    // An opening tag followed by ordinary text is only a legitimate literal
    // if a closing tag still balances it later. Without one, the turn is an
    // unclosed thinking block — the exact shape of the recorded production
    // leaks (issue #6666). Hold it mid-stream (a closing tag may still
    // arrive) and reject it once the stream finishes. Whitespace-only tails
    // stay undecided: they may still resolve into a closing tag.
    //
    // 日本語
    // 開始タグの後に通常のテキストが続くのは、後で終了タグがそれと釣り合う場合に限り正当なリテラルである。
    // 終了タグが無ければ、そのターンは閉じられていない思考ブロック — 本番環境で記録された漏れ
    // （issue #6666）とまさに同じ形である。ストリーム途中では保留し（終了タグがまだ届くかもしれない）、
    // ストリーム終了後は拒否する。空白だけの末尾は未決定のまま: まだ終了タグになる可能性がある。
    if (
      closing === false &&
      /\S/.test(rest) &&
      !/<\/think(?:ing)?\s*>/i.test(rest)
    ) {
      return streamFinished ? 'leaked' : 'pending';
    }
  }

  let depth = 1;
  let hasNestedOpening = false;
  for (;;) {
    const nextTag = THINKING_TAG_PATTERN.exec(rest);
    if (!nextTag) break;

    const closing = nextTag[0].startsWith('</');
    depth += closing ? -1 : 1;
    if (depth === 0) return 'clean';
    hasNestedOpening ||= !closing;
    rest = rest.slice(nextTag.index + nextTag[0].length);
  }

  if (!hasNestedOpening) return 'pending';
  return streamFinished ? 'leaked' : 'suspicious';
}

// 【補足】思考タグの漏れを検出したときに、保留中の状態を破棄して InvalidStreamError
// （コード 'PROTOCOL_TAG_LEAK'）を投げる。上位（../llm-chat.ts など【推測】）では
// 不正ストリームとしてリトライ判定の対象になる。
function throwProtocolTagLeak(requestContext: RequestContext): never {
  requestContext.pendingThinkingTagCandidate = undefined;
  requestContext.pendingUntrustedResponseParts = undefined;
  throw new InvalidStreamError(
    'Model response leaked thinking tags.',
    'PROTOCOL_TAG_LEAK',
  );
}

/**
 * Convert OpenAI response to Gemini format.
 * （OpenAI のレスポンスを Gemini 形式に変換する。）
 * 【補足】非ストリーミング応答（ChatCompletion）用。呼び出し元: ./pipeline.ts の execute() 系処理。
 * 手順: (1) content を Part に変換（タグ付き思考の解析を含む）(2) reasoning_content / reasoning を
 * thought パートにする (3) tool_calls を functionCall パートにする（引数 JSON は safeJsonParse で
 * 失敗時 {}）(4) finish_reason・ID・作成時刻・モデル名を設定 (5) usage を usageMetadata に変換。
 */
export function convertOpenAIResponseToLlm(
  openaiResponse: OpenAI.Chat.ChatCompletion,
  requestContext: RequestContext,
): GenerateContentResponse {
  const choice = openaiResponse.choices?.[0];
  const message = choice?.message as ExtendedCompletionMessage | undefined;
  const reasoningText = message?.reasoning_content ?? message?.reasoning;
  const response = new GenerateContentResponse();

  if (choice) {
    const parts: Part[] = [];
    const textParts = choice.message.content
      ? convertOpenAITextToParts(
          choice.message.content,
          requestContext,
          true,
          completedNormally(choice.finish_reason, reasoningText),
        )
      : [];

    // Handle reasoning content (thoughts).
    // Tagged thinking providers may put thoughts in content, while other
    // responses still use reasoning_content. Preserve the separate reasoning
    // channel unless content parsing already produced thought parts.
    //
    // 日本語
    // 推論内容（思考）を処理する。
    // タグ付き思考のプロバイダーは思考を content に入れることがあり、それ以外の応答は
    // reasoning_content を使い続ける。content の解析ですでに thought パートが生成されていない限り、
    // 独立した reasoning チャネルを保持する。
    if (reasoningText && !hasThoughtPart(textParts)) {
      parts.push(createOpenAIReasoningThoughtPart(reasoningText));
    }

    // Handle text content
    // （テキスト内容を処理する）
    parts.push(...textParts);

    // Handle tool calls
    // （ツール呼び出しを処理する）
    if (choice.message.tool_calls) {
      for (const toolCall of choice.message.tool_calls) {
        if (toolCall.function) {
          let args: Record<string, unknown> = {};
          if (toolCall.function.arguments) {
            args = safeJsonParse(toolCall.function.arguments, {});
          }
          const thoughtSignature = readThoughtSignature(toolCall);

          parts.push({
            functionCall: {
              id: toolCall.id,
              name: toolCall.function.name,
              args,
            },
            ...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
          });
        }
      }
    }

    response.candidates = [
      {
        content: {
          parts,
          role: 'model' as const,
        },
        finishReason: mapOpenAIFinishReasonToLlm(
          choice.finish_reason || 'stop',
        ),
        index: 0,
        safetyRatings: [],
      },
    ];
  } else {
    response.candidates = [];
  }

  response.responseId = openaiResponse.id;
  response.createTime = openaiResponse.created
    ? openaiResponse.created.toString()
    : new Date().getTime().toString();

  response.modelVersion = openaiResponse.model || undefined;
  response.promptFeedback = { safetyRatings: [] };

  // Add usage metadata if available
  // （使用量メタデータがあれば追加する）
  // 【補足】usageMetadata は後段でコンテキストウィンドウ使用量の表示・会話圧縮の判断・テレメトリに使われる。
  if (openaiResponse.usage) {
    const usage = openaiResponse.usage;

    const promptTokens = usage.prompt_tokens || 0;
    const completionTokens = usage.completion_tokens || 0;
    const totalTokens = usage.total_tokens || 0;
    // Support both formats: prompt_tokens_details.cached_tokens (OpenAI standard)
    // and cached_tokens (some models return it at top level)
    //
    // 日本語
    // 両方の形式に対応する: prompt_tokens_details.cached_tokens（OpenAI 標準）と
    // cached_tokens（一部のモデルはトップレベルで返す）。
    const extendedUsage = usage as ExtendedCompletionUsage;
    const cachedTokens =
      usage.prompt_tokens_details?.cached_tokens ??
      extendedUsage.cached_tokens ??
      0;
    const cachedInputTokensReported =
      typeof usage.prompt_tokens_details?.cached_tokens === 'number' ||
      typeof extendedUsage.cached_tokens === 'number';
    const cacheWriteTokens =
      extendedUsage.prompt_tokens_details?.cache_write_tokens;
    const providerReasoningTokens =
      usage.completion_tokens_details?.reasoning_tokens;
    // 【補足】プロバイダーが reasoning_tokens を返さない場合は、思考テキストからトークン数を推定する
    // （completion_tokens を上限とする）。`== null` は null と undefined の両方に一致する。
    let thinkingTokens = providerReasoningTokens;
    if (thinkingTokens == null) {
      const estimatedThinkingTokens = estimateTextTokens(reasoningText ?? '');
      thinkingTokens =
        completionTokens > 0
          ? Math.min(estimatedThinkingTokens, completionTokens)
          : estimatedThinkingTokens;
      if (thinkingTokens > 0) {
        debugLogger.debug(
          `convertOpenAIResponseToLlm: reasoning_tokens absent; estimated ${thinkingTokens} from text`,
        );
      }
    }

    // 【補足】total だけが報告され prompt/completion が 0 のプロバイダーでは、内訳を 0 として
    // 記録すると誤解を招くため、内訳キー自体を省略する。
    const hasTokenBreakdown =
      totalTokens === 0 || promptTokens !== 0 || completionTokens !== 0;

    response.usageMetadata = {
      ...(hasTokenBreakdown
        ? {
            promptTokenCount: promptTokens,
            candidatesTokenCount: completionTokens,
          }
        : {}),
      totalTokenCount: totalTokens,
      cachedContentTokenCount: cachedTokens,
      thoughtsTokenCount: thinkingTokens,
    };
    setGenAiUsageProvenance(response.usageMetadata, {
      cachedInputTokensReported,
      cacheCreationInputTokens:
        typeof cacheWriteTokens === 'number' ? cacheWriteTokens : undefined,
    });
  }

  return response;
}

/**
 * Convert OpenAI stream chunk to Gemini format.
 *
 * `requestContext.toolCallParser` carries the tool-call parser for this
 * stream. Callers MUST attach a fresh parser at stream start and pass the
 * same instance for every chunk of that stream. Concurrent streams MUST use
 * distinct parsers or their tool-call buffers will interleave (issue #3516).
 *
 * 日本語
 * OpenAI のストリームチャンクを Gemini 形式に変換する。
 *
 * `requestContext.toolCallParser` はこのストリーム用のツール呼び出しパーサを保持する。
 * 呼び出し側はストリーム開始時に新しいパーサを付与し、そのストリームのすべてのチャンクで
 * 同じインスタンスを渡さなければならない。並行するストリームは別々のパーサを使わなければならず、
 * さもないとツール呼び出しのバッファが混ざり合う（issue #3516）。
 *
 * 【補足】呼び出し元: ./pipeline.ts の executeStream() 系処理（チャンクごとに呼ばれる）。
 * requestContext はストリーム 1 本分の可変状態（累積デルタ状態、保留中の思考タグ候補、保留パーツ、
 * ツール呼び出しパーサなど）を持ち、チャンクをまたいで引き継がれる。大まかな流れ:
 * 1. reasoning_content / reasoning を取り出し、思考タグが含まれていれば記録する
 * 2. delta.content を累積型→増分型に正規化し、タグ付き思考を解析して contentParts にする
 * 3. reasoning を正規化して thought パートにする（タグ付き思考モードでは順序調整のため一時保留）
 * 4. delta.tool_calls の断片をパーサに投入（名前と ID が揃ったら「準備」イベントを登録）
 * 5. 本文先頭の思考タグ漏れ（protocol tag leak）を検査し、疑わしい間は出力を保留・確定したら例外
 * 6. finish_reason が来たら、完成したツール呼び出しを functionCall パートとして出力し、
 *    JSON が途中で切れていれば finishReason を 'length'（切り詰め）に補正する
 * 7. usage があれば usageMetadata を設定する
 */
export function convertOpenAIChunkToLlm(
  chunk: OpenAI.Chat.ChatCompletionChunk,
  requestContext: RequestContext,
): GenerateContentResponse {
  const choice = chunk.choices?.[0];
  const response = new GenerateContentResponse();
  const preparations: ToolCallPreparation[] = [];
  const toolCallParser = requestContext.toolCallParser;
  if (!toolCallParser) {
    throw new Error(
      'convertOpenAIChunkToLlm requires requestContext.toolCallParser — attach a fresh StreamingToolCallParser at stream start.',
    );
  }

  if (choice) {
    let parts: Part[] = [];
    let contentParts: Part[] = [];

    // Handle reasoning content (thoughts).
    // （推論内容（思考）を処理する。）
    const reasoningText =
      (choice.delta as ExtendedCompletionChunkDelta)?.reasoning_content ??
      (choice.delta as ExtendedCompletionChunkDelta)?.reasoning;

    if (
      !requestContext.responseParsingOptions?.taggedThinkingTags &&
      THINKING_TAG_PATTERN.test(reasoningText ?? '')
    ) {
      requestContext.hasThinkingTagInReasoning = true;
    }

    // Handle text content
    // （テキスト内容を処理する）
    if (typeof choice.delta?.content === 'string') {
      const rawContent = choice.delta.content;
      // 【補足】「推論の後にタグ付き思考が来る」設定のプロバイダーが、すでに出力済みの思考タグ入り
      // テキストを丸ごと再送してきた（スナップショットの再生）場合を検出する。その場合は累積モードに
      // 切り替えて基準を更新し、このチャンクからは何も出力しない。
      const replayState = requestContext.textDeltaState;
      const replayedTaggedThinkingSnapshot =
        requestContext.responseParsingOptions
          ?.taggedThinkingTagsAfterReasoning === true &&
        requestContext.taggedThinkingParser !== undefined &&
        replayState !== undefined &&
        (replayState.emittedText === rawContent ||
          (rawContent.length === replayState.emittedLength &&
            rawContent.startsWith(replayState.emittedText))) &&
        THINKING_TAG_PATTERN.test(rawContent);
      if (replayedTaggedThinkingSnapshot) {
        replayState.emittedText = rawContent;
        replayState.emittedLength = rawContent.length;
        replayState.cumulativeMode = true;
      }
      const normalizedContent = replayedTaggedThinkingSnapshot
        ? ''
        : normalizeStreamingTextDelta(
            rawContent,
            (requestContext.textDeltaState ??= {
              emittedText: '',
              emittedLength: 0,
              cumulativeMode: false,
            }),
          );
      const taggedThinkingCandidate =
        (requestContext.pendingThinkingTagCandidate?.text ?? '') +
        normalizedContent;
      if (
        requestContext.responseParsingOptions
          ?.taggedThinkingTagsAfterReasoning &&
        (requestContext.hasStructuredReasoningContent || reasoningText) &&
        LEADING_THINKING_TAG_PATTERN.test(taggedThinkingCandidate) &&
        !taggedThinkingCandidate.trimStart().startsWith('</')
      ) {
        requestContext.taggedThinkingParser ??= new TaggedThinkingParser();
        requestContext.pendingThinkingTagCandidate = undefined;
        // The takeover stops calling the trailing-tag filter for the rest of
        // the turn, so a whitespace hold it still has is handed over rather
        // than stranded between two prose runs.
        //
        // 日本語
        // この引き継ぎ以降、ターンの残りでは末尾タグフィルターを呼ばなくなるので、フィルターが
        // まだ保持している空白は、2 つの本文の間に取り残されないよう引き渡す。
        const drainedWhitespace =
          requestContext.trailingThinkingTagFilter?.drainWhitespace() ?? '';
        contentParts = requestContext.taggedThinkingParser.parse(
          drainedWhitespace + taggedThinkingCandidate,
          Boolean(choice.finish_reason),
        );
      } else if (normalizedContent || choice.finish_reason) {
        // Skip empty-string push mid-stream; still call on finish_reason to
        // flush any buffered tagged-thinking content.
        // （ストリーム途中では空文字列の追加をスキップする。finish_reason のときは、バッファされた
        //   タグ付き思考の内容を吐き出すため呼び出す。）
        contentParts = convertOpenAITextToParts(
          normalizedContent,
          requestContext,
          Boolean(choice.finish_reason),
          completedNormally(choice.finish_reason, reasoningText),
        );
      }
    } else if (choice.finish_reason) {
      // Flush any buffered tagged-thinking content on stream end
      // （ストリーム終了時に、バッファされたタグ付き思考の内容を吐き出す）
      contentParts = convertOpenAITextToParts(
        '',
        requestContext,
        true,
        completedNormally(choice.finish_reason, reasoningText),
      );
    }

    if (
      choice.finish_reason &&
      requestContext.responseParsingOptions?.taggedThinkingTagsAfterReasoning &&
      requestContext.taggedThinkingParser?.hasUnclosedThought()
    ) {
      throwProtocolTagLeak(requestContext);
    }

    // 【補足】ここから下の数ブロックは「タグ付き思考モード」での順序制御。
    // reasoning_content と本文内 <think> の両方で思考が届き得るため、本文側から thought が出たら
    // バッファしていた reasoning は捨て（二重表示を防ぐ）、保留していた本文を先に吐き出す。
    // 逆に本文の thought がまだ無い間は、reasoning と後続の本文を保留しておき、
    // finish_reason 時に reasoning → 本文の順で出力する。
    if (hasThoughtPart(contentParts)) {
      requestContext.hasTaggedThinkingThought = true;
      requestContext.pendingReasoningText = undefined;
      debugLogger.debug(
        'convertOpenAIChunkToLlm: tagged thinking content emitted a thought; dropping buffered reasoning',
      );
      if (requestContext.pendingContentParts?.length) {
        debugLogger.debug(
          `convertOpenAIChunkToLlm: flushing ${requestContext.pendingContentParts.length} buffered content part(s) before tagged content`,
        );
        parts.push(...requestContext.pendingContentParts);
        requestContext.pendingContentParts = undefined;
      }
    }

    if (
      reasoningText &&
      (!requestContext.responseParsingOptions?.taggedThinkingTags ||
        !requestContext.hasTaggedThinkingThought)
    ) {
      const reasoningDeltaState = (requestContext.reasoningDeltaState ??= {
        emittedText: '',
        emittedLength: 0,
        cumulativeMode: false,
      });
      const normalizedReasoningText = normalizeStreamingTextDelta(
        reasoningText,
        reasoningDeltaState,
      );
      // 【補足】出力した思考テキストのトークン量を積算しておき、usage に reasoning_tokens が
      // 無い場合の推定値（後段の usage 処理）に使う。
      if (normalizedReasoningText) {
        reasoningDeltaState.emittedTokenUnits =
          (reasoningDeltaState.emittedTokenUnits ?? 0) +
          estimateTextTokenUnits(normalizedReasoningText);
        requestContext.hasStructuredReasoningContent = true;
        if (THINKING_TAG_PATTERN.test(normalizedReasoningText)) {
          requestContext.hasThinkingTagInReasoning = true;
        }
      }
      if (
        normalizedReasoningText &&
        !requestContext.responseParsingOptions?.taggedThinkingTags
      ) {
        parts.push(createOpenAIReasoningThoughtPart(normalizedReasoningText));
      } else if (
        normalizedReasoningText &&
        !requestContext.hasTaggedThinkingThought
      ) {
        requestContext.pendingReasoningText =
          (requestContext.pendingReasoningText ?? '') + normalizedReasoningText;
        debugLogger.debug(
          `convertOpenAIChunkToLlm: buffered reasoning text (${requestContext.pendingReasoningText.length} chars) for tagged stream`,
        );
      }
    }

    if (
      requestContext.responseParsingOptions?.taggedThinkingTags &&
      !requestContext.hasTaggedThinkingThought &&
      requestContext.pendingReasoningText &&
      contentParts.length
    ) {
      requestContext.pendingContentParts = [
        ...(requestContext.pendingContentParts ?? []),
        ...contentParts,
      ];
      debugLogger.debug(
        `convertOpenAIChunkToLlm: buffered ${contentParts.length} content part(s) behind pending reasoning`,
      );
      contentParts = [];
    }

    if (
      choice.finish_reason &&
      requestContext.responseParsingOptions?.taggedThinkingTags &&
      !requestContext.hasTaggedThinkingThought &&
      requestContext.pendingReasoningText
    ) {
      debugLogger.debug(
        'convertOpenAIChunkToLlm: flushing buffered reasoning for tagged stream with no tagged thought',
      );
      parts.push(
        createOpenAIReasoningThoughtPart(requestContext.pendingReasoningText),
      );
      requestContext.pendingReasoningText = undefined;
    }
    if (choice.finish_reason && requestContext.pendingContentParts?.length) {
      debugLogger.debug(
        `convertOpenAIChunkToLlm: flushing ${requestContext.pendingContentParts.length} buffered content part(s) on stream finish`,
      );
      parts.push(...requestContext.pendingContentParts);
      requestContext.pendingContentParts = undefined;
    }
    parts.push(...contentParts);

    // Handle tool calls using the stream-local parser
    // （ストリームごとのパーサを使ってツール呼び出しを処理する）
    if (choice.delta?.tool_calls) {
      for (const toolCall of choice.delta.tool_calls) {
        const index = toolCall.index ?? 0;
        const thoughtSignature = readThoughtSignature(toolCall);

        // Process the tool call chunk through the streaming parser
        // （ツール呼び出しのチャンクをストリーミングパーサに通す）
        // 【補足】arguments が無いチャンク（id や name だけ届くメタデータ更新）も空文字で投入する。
        const parseResult = toolCall.function?.arguments
          ? toolCallParser.addChunk(
              index,
              toolCall.function.arguments,
              toolCall.id,
              toolCall.function.name,
              thoughtSignature,
            )
          : toolCallParser.addChunk(
              index,
              '', // Empty chunk for metadata-only updates （メタデータのみの更新用の空チャンク）
              toolCall.id,
              toolCall.function?.name,
              thoughtSignature,
            );

        const { id: callId, name: toolName } = toolCallParser.getToolCallMeta(
          parseResult.actualIndex ?? index,
        );
        // 【補足】ID と名前が判明した時点で一度だけ「ツール呼び出し準備」情報を登録する。
        // 引数の受信完了前に UI 等がツール実行の準備を始められるようにするため【推測】
        // （../tool-call-preparation.ts の setToolCallPreparations でレスポンスに添付される）。
        if (callId && toolName) {
          const emitted = (requestContext.preparedToolCallIds ??= new Set());
          if (!emitted.has(callId)) {
            emitted.add(callId);
            preparations.push({ callId, toolName });
          }
        }
      }
    }

    // 【補足】ここから「本文に思考タグが漏れていないか」の検査。ユーザーに見える（thought でない）
    // テキストを集め、前チャンクから保留中のタグ候補（pendingThinkingTagCandidate）と連結して判定する。
    // - 前回保留した候補と同じテキストが再送された（replay）場合は重複として捨てる
    // - タグの可能性がある間は出力せず保留する
    // - 漏れが確定したら throwProtocolTagLeak() で InvalidStreamError を投げる
    const getVisibleText = (part: Part): string =>
      part.thought !== true && typeof part.text === 'string' ? part.text : '';
    let visibleText = parts.map(getVisibleText).join('');

    const pendingTagCandidate = requestContext.pendingThinkingTagCandidate;
    const replayedTagPrefix =
      !pendingTagCandidate?.closingTagName &&
      /\S/.test(pendingTagCandidate?.text ?? '') &&
      pendingTagCandidate?.text === visibleText;
    const replayedClosingTag =
      STANDALONE_CLOSING_THINKING_TAG_PATTERN.exec(
        visibleText,
      )?.[1]?.toLowerCase();
    if (
      replayedTagPrefix ||
      (pendingTagCandidate?.closingTagName &&
        pendingTagCandidate.closingTagName === replayedClosingTag)
    ) {
      parts = parts.filter((part) => !getVisibleText(part));
      visibleText = '';
    }
    const combinedCandidateText =
      (pendingTagCandidate?.text ?? '') + visibleText;
    const hasStructuredReasoning =
      requestContext.hasStructuredReasoningContent === true;
    const detectContentOnlyThinkingTagLeaks =
      requestContext.responseParsingOptions?.contentOnlyThinkingTagLeaks ===
      true;
    const contentOnlyThinkingState =
      hasStructuredReasoning ||
      requestContext.hasVisibleContent === true ||
      !detectContentOnlyThinkingTagLeaks
        ? 'clean'
        : classifyContentOnlyThinkingTagPrefix(
            combinedCandidateText,
            Boolean(choice.finish_reason),
          );
    const canStartTagCandidate =
      requestContext.hasVisibleContent !== true &&
      visibleText.length > 0 &&
      ((hasStructuredReasoning &&
        canBeStandaloneThinkingTagPrefix(combinedCandidateText)) ||
        contentOnlyThinkingState !== 'clean');

    if (pendingTagCandidate || canStartTagCandidate) {
      const closingTag = STANDALONE_CLOSING_THINKING_TAG_PATTERN.exec(
        combinedCandidateText,
      )?.[1]?.toLowerCase();
      const closingTagName =
        closingTag === 'think' || closingTag === 'thinking'
          ? closingTag
          : undefined;
      const openingTag = STANDALONE_OPENING_THINKING_TAG_PATTERN.test(
        combinedCandidateText,
      );
      const isPossibleTag =
        canBeStandaloneThinkingTagPrefix(combinedCandidateText) ||
        contentOnlyThinkingState === 'pending' ||
        contentOnlyThinkingState === 'suspicious';
      const finishedWhitespaceCandidate =
        Boolean(choice.finish_reason) &&
        !closingTagName &&
        !/\S/.test(combinedCandidateText);
      // The length cap releases undecided prefixes (e.g. a literal "<t" that
      // never resolves) so ordinary content is not buffered forever. Once the
      // candidate has committed to a complete opening tag, though, releasing
      // it can leak the whole block — production thinking-tag leaks are longer
      // than the cap (issue #6666). Keep those held until a closing tag arrives
      // or the finished-stream check rejects an unclosed block.
      //
      // 日本語
      // 長さの上限は、未決定の接頭辞（例: 最後まで解決しないリテラルの "<t"）を解放し、通常の内容が
      // 永遠にバッファされないようにする。しかし候補が完全な開始タグとして確定した後は、解放すると
      // ブロック全体が漏れ得る — 本番環境での思考タグ漏れは上限より長い（issue #6666）。
      // そうした候補は、終了タグが届くか、ストリーム終了時のチェックが閉じられていないブロックを
      // 拒否するまで保持し続ける。
      const confirmedOpeningTagCandidate =
        LEADING_THINKING_TAG_PATTERN.test(combinedCandidateText) &&
        !combinedCandidateText.trimStart().startsWith('</');
      const releaseContentOnlyCandidate =
        contentOnlyThinkingState === 'pending' &&
        !confirmedOpeningTagCandidate &&
        (Boolean(choice.finish_reason) ||
          combinedCandidateText.trimStart().length >
            MAX_THINKING_TAG_CANDIDATE_LENGTH);

      if (contentOnlyThinkingState === 'leaked') {
        throwProtocolTagLeak(requestContext);
      }

      if (openingTag && hasStructuredReasoning) {
        throwProtocolTagLeak(requestContext);
      }

      if (pendingTagCandidate?.closingTagName && !closingTagName) {
        throwProtocolTagLeak(requestContext);
      }

      if (finishedWhitespaceCandidate || releaseContentOnlyCandidate) {
        parts = parts.filter((part) => !getVisibleText(part));
        if (combinedCandidateText) {
          parts.push({ text: combinedCandidateText });
        }
        visibleText = combinedCandidateText;
        requestContext.pendingThinkingTagCandidate = undefined;
      } else if (isPossibleTag) {
        if (
          !confirmedOpeningTagCandidate &&
          !closingTagName &&
          combinedCandidateText.trimStart().length >
            MAX_THINKING_TAG_CANDIDATE_LENGTH
        ) {
          throwProtocolTagLeak(requestContext);
        }
        requestContext.pendingThinkingTagCandidate = closingTagName
          ? { text: `</${closingTagName}>`, closingTagName }
          : { text: combinedCandidateText };
        parts = parts.filter((part) => !getVisibleText(part));
        visibleText = '';

        if (choice.finish_reason && !closingTagName) {
          throwProtocolTagLeak(requestContext);
        }
      } else if (pendingTagCandidate) {
        parts = parts.filter((part) => !getVisibleText(part));
        parts.push({ text: combinedCandidateText });
        visibleText = combinedCandidateText;
        requestContext.pendingThinkingTagCandidate = undefined;
      }
    }

    // 【補足】構造化された reasoning チャネルを持つストリームで、本文の先頭に思考タグが現れた、
    // あるいは reasoning 側にタグがあり本文の行頭に終了タグが現れた場合は「漏れ」とみなす。
    // atVisibleLineStart は、直前までの可視テキストが行頭（改行直後）で終わっているかの追跡。
    const leakedThinkingTag =
      requestContext.hasStructuredReasoningContent === true &&
      ((requestContext.hasVisibleContent !== true &&
        LEADING_THINKING_TAG_PATTERN.test(visibleText)) ||
        (requestContext.hasThinkingTagInReasoning === true &&
          (CLOSING_THINKING_TAG_PATTERN.test(visibleText) ||
            (requestContext.atVisibleLineStart === true &&
              LEADING_CLOSING_THINKING_TAG_PATTERN.test(visibleText)))));

    if (/\S/.test(visibleText)) {
      requestContext.hasVisibleContent = true;
    }
    if (visibleText && requestContext.hasThinkingTagInReasoning === true) {
      const lastLineBreak = visibleText.lastIndexOf('\n');
      const lineSuffix = visibleText.slice(lastLineBreak + 1);
      requestContext.atVisibleLineStart =
        (lastLineBreak >= 0 || requestContext.atVisibleLineStart === true) &&
        /^[^\S\r\n]*$/.test(lineSuffix);
    }
    if (leakedThinkingTag) {
      throwProtocolTagLeak(requestContext);
    }

    const toolCallWithoutName = toolCallParser.hasNamelessToolCall();
    const completedToolCalls = choice.finish_reason
      ? toolCallParser.getCompletedToolCalls()
      : [];
    // Some providers report "stop" or "tool_calls" for JSON cut off by the
    // token limit, so validate the parser state independently of finish_reason.
    // （一部のプロバイダーはトークン上限で途中で切れた JSON に対しても "stop" や "tool_calls" を報告するので、
    //   finish_reason とは独立にパーサの状態を検証する。）
    const toolCallsTruncated = choice.finish_reason
      ? toolCallParser.hasIncompleteToolCalls()
      : false;
    // The trailing-tag filter stamps this from inside convertOpenAITextToParts,
    // which runs before tool calls are parsed, so it can only record the tag
    // name. Fill the count in here, where it exists, so the two writers of one
    // field agree on its meaning.
    //
    // 日本語
    // 末尾タグフィルターはこれを convertOpenAITextToParts の内部で設定するが、それはツール呼び出しの
    // 解析より前に実行されるので、タグ名しか記録できない。件数はそれが判明しているここで埋め、
    // 1 つのフィールドに対する 2 つの書き込み元が意味の上で一致するようにする。
    if (choice.finish_reason && requestContext.protocolTagSanitized) {
      requestContext.protocolTagSanitized.toolCallCount =
        completedToolCalls.length;
    }
    // 【補足】終了タグ（</think>）だけが保留されたままストリームが終わった場合: 正常なツール呼び出しで
    // 終わっているときに限り、そのタグを「除去して許容（sanitized）」として記録する。
    // それ以外（ツール呼び出しが無い・壊れている・切れている等）は漏れとして例外を投げる。
    if (
      choice.finish_reason &&
      requestContext.pendingThinkingTagCandidate?.closingTagName
    ) {
      if (
        requestContext.hasThinkingTagInReasoning === true ||
        choice.finish_reason !== 'tool_calls' ||
        completedToolCalls.length === 0 ||
        toolCallWithoutName ||
        toolCallParser.hasConflictingToolCallIdentity() ||
        toolCallsTruncated ||
        toolCallParser.hasInvalidToolCallArguments()
      ) {
        throwProtocolTagLeak(requestContext);
      }
      requestContext.protocolTagSanitized = {
        tagName: requestContext.pendingThinkingTagCandidate.closingTagName,
        toolCallCount: completedToolCalls.length,
      };
      requestContext.pendingThinkingTagCandidate = undefined;
    }

    // 【補足】不正な index・名前の無いツール呼び出し・tool_calls で終わったのに完成した呼び出しが 0 件、
    // のいずれかなら壊れたツール呼び出しとして InvalidStreamError（MALFORMED_TOOL_CALL）を投げる。
    if (
      choice.finish_reason &&
      (toolCallParser.hasInvalidToolCallIndex() ||
        toolCallWithoutName ||
        (choice.finish_reason === 'tool_calls' &&
          completedToolCalls.length === 0))
    ) {
      requestContext.pendingUntrustedResponseParts = undefined;
      throw new InvalidStreamError(
        'Model response contained a malformed tool call.',
        'MALFORMED_TOOL_CALL',
      );
    }

    // 【補足】まだ信頼できない（名前未確定のツール呼び出しがある、思考タグの判定待ちなど）間は、
    // このチャンクのパーツを外に出さず pendingUntrustedResponseParts に溜め、確定後にまとめて出す。
    const shouldHoldParts =
      !choice.finish_reason &&
      (toolCallWithoutName ||
        requestContext.hasThinkingTagInReasoning === true ||
        requestContext.pendingThinkingTagCandidate !== undefined);
    if (shouldHoldParts) {
      (requestContext.pendingUntrustedResponseParts ??= []).push(...parts);
      parts.length = 0;
    } else if (requestContext.pendingUntrustedResponseParts) {
      parts = requestContext.pendingUntrustedResponseParts.concat(parts);
      requestContext.pendingUntrustedResponseParts = undefined;
    }

    // Only emit function calls when streaming is complete (finish_reason is present)
    // （ストリーミングが完了したとき（finish_reason があるとき）だけ関数呼び出しを出力する）
    // 【補足】ID が無ければ `call_<時刻>_<乱数>` 形式の ID を生成する。
    if (choice.finish_reason) {
      for (const toolCall of completedToolCalls) {
        if (toolCall.name) {
          parts.push({
            functionCall: {
              id:
                toolCall.id ||
                `call_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
              name: toolCall.name,
              args: toolCall.args,
            },
            ...(toolCall.thoughtSignature !== undefined
              ? { thoughtSignature: toolCall.thoughtSignature }
              : {}),
          });
        }
      }
    }

    // If tool call JSON was truncated, override to "length" so downstream
    // (turn.ts) correctly sets wasOutputTruncated=true. Brace depth alone
    // does not prove truncation: providers can emit malformed (e.g. fused)
    // tool-call arguments that end incomplete without any token-limit cut,
    // and the override then misdiagnoses the schema-validation failure as
    // max_tokens truncation (QwenLM/qwen-code#12970). Only apply it when
    // the reported usage cannot disprove truncation.
    //
    // 日本語
    // ツール呼び出しの JSON が切り詰められていたら、下流（turn.ts）が wasOutputTruncated=true を
    // 正しく設定できるよう "length" に上書きする。ただし括弧の深さだけでは切り詰めの証明にならない:
    // プロバイダーはトークン上限による切断なしに、不完全なまま終わる不正な（例: 融合した）ツール呼び出し
    // 引数を出力することがあり、その場合この上書きはスキーマ検証の失敗を max_tokens による切り詰めと
    // 誤診断してしまう（QwenLM/qwen-code#12970）。報告された usage が切り詰めを否定できない場合に限り適用する。
    const suspectTruncation =
      toolCallsTruncated && choice.finish_reason !== 'length';
    const usageVerdict = corroborateTruncationFromCompletionTokens(
      chunk.usage?.completion_tokens,
      requestContext.maxOutputTokens,
    );
    if (suspectTruncation) {
      // This rewrite decides whether a file-modifying call is rejected and
      // whether the max_tokens recovery loop runs, and the heuristic has been
      // wrong in both directions (#4964 missed a real cut, #12970 invented
      // one), so the two numbers it was decided from have to be recoverable
      // from a log rather than re-derived from source.
      //
      // 日本語
      // この書き換えは、ファイルを変更する呼び出しが拒否されるかどうか、および max_tokens の
      // リカバリループが走るかどうかを決める。しかもこのヒューリスティックは両方向に間違えてきた
      // （#4964 は本物の切断を見逃し、#12970 は存在しない切断をでっち上げた）ので、判断の根拠となった
      // 2 つの数値は、ソースから再導出するのではなくログから復元できなければならない。
      debugLogger.debug('Truncated tool-call finish_reason override', {
        providerFinishReason: choice.finish_reason,
        completionTokens: chunk.usage?.completion_tokens ?? null,
        maxOutputTokens: requestContext.maxOutputTokens ?? null,
        verdict: usageVerdict,
        overrideApplied: usageVerdict !== 'disproved',
      });
    }
    const effectiveFinishReason =
      suspectTruncation && usageVerdict !== 'disproved'
        ? 'length'
        : choice.finish_reason;
    if (suspectTruncation && usageVerdict === 'unknown') {
      // This chunk carried no usable usage, which is the normal case rather
      // than an edge one: the pipeline requests `stream_options.include_usage`
      // (pipeline.ts) and under that convention the finish chunk reports
      // `usage: null` while the totals land on a later `choices: []` chunk.
      // Hand the provider's own reason to the pipeline so it can settle the
      // rewrite on the parked finish response, where the delayed evidence is
      // merged in before the response is ever yielded.
      //
      // 日本語
      // このチャンクには使える usage が無かった。これは例外的なケースではなく通常のケースである:
      // パイプラインは `stream_options.include_usage` を要求しており（pipeline.ts）、その慣例では
      // 終了チャンクは `usage: null` を報告し、合計値は後続の `choices: []` チャンクに載る。
      // プロバイダー自身の終了理由をパイプラインに渡し、保留した終了レスポンス上で書き換えを確定させる。
      // そこでは、レスポンスが yield される前に遅れて届いた根拠がマージされる。
      requestContext.pendingTruncationOverride = {
        finishReason: mapOpenAIFinishReasonToLlm(choice.finish_reason),
      };
    }
    if (suspectTruncation && usageVerdict === 'disproved') {
      // The token-limit diagnosis is withdrawn, so `wasOutputTruncated` will
      // not be set downstream — but the arguments really did arrive
      // unterminated and were repaired into shape. Mark them so the
      // scheduler's reject-incomplete-file-writes guard stays armed and only
      // the wording follows the corrected diagnosis (#12970).
      //
      // 日本語
      // トークン上限による診断は取り下げられるので、下流で `wasOutputTruncated` は設定されない —
      // しかし引数は実際に終端されないまま届き、形を整えるよう修復されている。スケジューラの
      // 「不完全なファイル書き込みを拒否する」ガードが有効なままになり、文言だけが訂正された診断に
      // 従うよう、それらに印を付ける（#12970）。
      markToolCallArgumentsIncomplete(parts);
    }

    // Only include finishReason key if finish_reason is present
    // （finish_reason がある場合にだけ finishReason キーを含める）
    const candidate: Candidate = {
      content: {
        parts,
        role: 'model' as const,
      },
      index: 0,
      safetyRatings: [],
    };
    if (effectiveFinishReason) {
      candidate.finishReason = mapOpenAIFinishReasonToLlm(
        effectiveFinishReason,
      );
    }
    response.candidates = [candidate];
  } else {
    response.candidates = [];
  }

  response.responseId = chunk.id;
  response.createTime = chunk.created
    ? chunk.created.toString()
    : new Date().getTime().toString();

  response.modelVersion = chunk.model || undefined;
  response.promptFeedback = { safetyRatings: [] };

  // Add usage metadata if available in the chunk
  // （チャンクに使用量メタデータがあれば追加する）
  // 【補足】ストリーミングでは思考トークン数を、これまでに出力した思考テキストの推定トークン量
  // （emittedTokenUnits を単位換算）から求める。
  if (chunk.usage) {
    const usage = chunk.usage;

    const promptTokens = usage.prompt_tokens || 0;
    const completionTokens = usage.completion_tokens || 0;
    const totalTokens = usage.total_tokens || 0;
    const providerReasoningTokens =
      usage.completion_tokens_details?.reasoning_tokens;
    const estimatedThinkingTokens = Math.ceil(
      (requestContext.reasoningDeltaState?.emittedTokenUnits ?? 0) /
        TOKEN_ESTIMATE_UNITS_PER_TOKEN,
    );
    const thinkingTokens =
      providerReasoningTokens ??
      (completionTokens > 0
        ? Math.min(estimatedThinkingTokens, completionTokens)
        : estimatedThinkingTokens);
    if (providerReasoningTokens == null && estimatedThinkingTokens > 0) {
      debugLogger.debug(
        `convertOpenAIChunkToLlm: reasoning_tokens absent; estimated ${thinkingTokens} from streamed text`,
      );
    }
    // Support both formats: prompt_tokens_details.cached_tokens (OpenAI standard)
    // and cached_tokens (some models return it at top level)
    // （両方の形式に対応する: prompt_tokens_details.cached_tokens（OpenAI 標準）と
    //   cached_tokens（一部のモデルはトップレベルで返す））
    const extendedUsage = usage as ExtendedCompletionUsage;
    const cachedTokens =
      usage.prompt_tokens_details?.cached_tokens ??
      extendedUsage.cached_tokens ??
      0;
    const cachedInputTokensReported =
      typeof usage.prompt_tokens_details?.cached_tokens === 'number' ||
      typeof extendedUsage.cached_tokens === 'number';
    const cacheWriteTokens =
      extendedUsage.prompt_tokens_details?.cache_write_tokens;

    const hasTokenBreakdown =
      totalTokens === 0 || promptTokens !== 0 || completionTokens !== 0;

    response.usageMetadata = {
      ...(hasTokenBreakdown
        ? {
            promptTokenCount: promptTokens,
            candidatesTokenCount: completionTokens,
          }
        : {}),
      thoughtsTokenCount: thinkingTokens,
      totalTokenCount: totalTokens,
      cachedContentTokenCount: cachedTokens,
    };
    setGenAiUsageProvenance(response.usageMetadata, {
      cachedInputTokensReported,
      cacheCreationInputTokens:
        typeof cacheWriteTokens === 'number' ? cacheWriteTokens : undefined,
    });
  }

  if (preparations.length > 0) {
    setToolCallPreparations(response, preparations);
  }

  return response;
}

/**
 * Fraction of the output budget a response must have consumed before
 * incomplete tool-call JSON may be attributed to max_tokens truncation.
 * Deliberately conservative: genuine truncation lands at ~100% of the budget,
 * so 50% keeps the heuristic for plausible cuts while clearing it for
 * responses that ended far below the ceiling.
 *
 * 日本語
 * 不完全なツール呼び出し JSON を max_tokens による切り詰めのせいだとみなすために、応答が消費して
 * いなければならない出力予算の割合。意図的に保守的にしている: 本物の切り詰めは予算の約 100% に
 * 達するので、50% にしておけば、もっともらしい切断にはヒューリスティックを維持しつつ、上限より
 * はるかに下で終わった応答にはそれを適用しない。
 */
const TRUNCATION_COMPLETION_TOKEN_RATIO_THRESHOLD = 0.5;

/** What reported usage says about a suspected token-limit cut. （切り詰めの疑いについて、報告された usage が何を示すか。） */
export type TruncationUsageVerdict =
  /** Consumption reached the threshold, so a real cut is plausible. （消費量が閾値に達したので、本物の切断がもっともらしい。） */
  | 'corroborated'
  /** Consumption is decisively below the ceiling: not a token-limit cut. （消費量が上限より明らかに少ない: トークン上限による切断ではない。） */
  | 'disproved'
  /** No usable evidence either way; the legacy brace-depth inference stands. （どちらとも言える根拠が無い。従来の括弧深さによる推論を採用する。） */
  | 'unknown';

/**
 * The truncated-tool-call finish_reason override exists for providers that
 * report "stop"/"tool_calls" for output actually cut by the token limit
 * (QwenLM/qwen-code#4964). A genuine cut means the model generated (very
 * nearly) the full output budget, so usage reporting completion tokens well
 * below the ceiling disproves truncation — the incomplete tool-call JSON then
 * comes from malformed generation instead (QwenLM/qwen-code#12970). When
 * usage or the ceiling is unavailable the check is inconclusive and the
 * legacy inference stands.
 *
 * A count that is missing, non-numeric or non-positive is *not* a disproof.
 * Callers only consult this once the parser found incomplete tool-call JSON,
 * so output existed and merely went uncounted: providers that zero-fill usage
 * on the finish chunk and send the real totals on a trailing `choices: []`
 * chunk (ModelScope) would otherwise read as proof against truncation, which
 * suppresses the #4964 recovery and disarms the scheduler's
 * reject-file-writes-while-truncated guard on exactly the responses it exists
 * for. Such a count returns `unknown` so the delayed totals can still settle
 * it (see RequestContext.pendingTruncationOverride).
 *
 * 日本語
 * 切り詰められたツール呼び出しに対する finish_reason の上書きは、実際にはトークン上限で切られた
 * 出力に対して "stop"/"tool_calls" を報告するプロバイダーのために存在する（QwenLM/qwen-code#4964）。
 * 本物の切断とは、モデルが出力予算を（ほぼ）使い切ったことを意味するので、usage が上限よりかなり
 * 少ない completion トークン数を報告していれば切り詰めは否定される — その場合、不完全なツール呼び出し
 * JSON は不正な生成に由来する（QwenLM/qwen-code#12970）。usage や上限が得られない場合は判定不能で、
 * 従来の推論を採用する。
 *
 * 欠けている・数値でない・正でないカウントは否定の根拠に「ならない」。呼び出し側がこれを参照するのは
 * パーサが不完全なツール呼び出し JSON を見つけた後だけなので、出力は存在しており、単に数えられて
 * いなかっただけである: 終了チャンクで usage を 0 埋めし、後続の `choices: []` チャンクで実際の合計を
 * 送るプロバイダー（ModelScope）は、さもないと切り詰めを否定する証拠と読まれてしまい、#4964 の
 * リカバリを抑止し、スケジューラの「切り詰め中のファイル書き込みを拒否する」ガードを、まさにそれが
 * 必要な応答で無効化してしまう。そうしたカウントでは `unknown` を返し、遅れて届く合計値で確定
 * できるようにする（RequestContext.pendingTruncationOverride を参照）。
 * 【補足】呼び出し元: 本ファイルの convertOpenAIChunkToLlm() と、./pipeline.ts（遅れて届いた usage での再判定）。
 * 例: maxOutputTokens=8000 のとき completionTokens>=4000 なら 'corroborated'、3000 なら 'disproved'。
 */
export function corroborateTruncationFromCompletionTokens(
  completionTokens: number | null | undefined,
  maxOutputTokens: number | undefined,
): TruncationUsageVerdict {
  if (
    typeof completionTokens !== 'number' ||
    !Number.isFinite(completionTokens) ||
    completionTokens <= 0 ||
    maxOutputTokens === undefined ||
    maxOutputTokens <= 0
  ) {
    return 'unknown';
  }
  return completionTokens >=
    maxOutputTokens * TRUNCATION_COMPLETION_TOKEN_RATIO_THRESHOLD
    ? 'corroborated'
    : 'disproved';
}

// 【補足】OpenAI の finish_reason 文字列を Gemini の FinishReason 列挙値に変換する。
// ツール呼び出しによる終了（tool_calls / function_call）も STOP 扱い（ツール呼び出しかどうかは functionCall パートの
// 有無で判断できるため【推測】）。未知の値は FINISH_REASON_UNSPECIFIED。大文字小文字は無視する。
function mapOpenAIFinishReasonToLlm(openaiReason: string | null): FinishReason {
  if (typeof openaiReason !== 'string') {
    return FinishReason.FINISH_REASON_UNSPECIFIED;
  }
  const mapping: Record<string, FinishReason> = {
    stop: FinishReason.STOP,
    length: FinishReason.MAX_TOKENS,
    max_tokens: FinishReason.MAX_TOKENS,
    content_filter: FinishReason.SAFETY,
    function_call: FinishReason.STOP,
    tool_calls: FinishReason.STOP,
  };
  return (
    mapping[openaiReason.toLowerCase()] ||
    FinishReason.FINISH_REASON_UNSPECIFIED
  );
}

// 【補足】上の逆変換（ログ用の convertLlmResponseToOpenAI から使う）。安全性関連の各理由は
// すべて 'content_filter' にまとめる。
function mapLlmFinishReasonToOpenAI(
  llmReason?: FinishReason,
): 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'function_call' {
  if (!llmReason) {
    return 'stop';
  }

  switch (llmReason) {
    case FinishReason.STOP:
      return 'stop';
    case FinishReason.MAX_TOKENS:
      return 'length';
    case FinishReason.SAFETY:
    case FinishReason.RECITATION:
    case FinishReason.BLOCKLIST:
    case FinishReason.PROHIBITED_CONTENT:
    case FinishReason.SPII:
    case FinishReason.IMAGE_SAFETY:
    case FinishReason.IMAGE_RECITATION:
    case FinishReason.IMAGE_PROHIBITED_CONTENT:
    case FinishReason.IMAGE_OTHER:
      return 'content_filter';
    case FinishReason.NO_IMAGE:
      return 'stop';
    default:
      return 'stop';
  }
}

/** Type guard: is this an assistant message with at least one tool call? （型ガード: ツール呼び出しを 1 つ以上持つ assistant メッセージか？） */
function hasToolCalls(
  message: OpenAI.Chat.ChatCompletionMessageParam,
): message is OpenAI.Chat.ChatCompletionAssistantMessageParam & {
  tool_calls: OpenAI.Chat.ChatCompletionMessageToolCall[];
} {
  return (
    message.role === 'assistant' &&
    'tool_calls' in message &&
    Array.isArray(message.tool_calls) &&
    message.tool_calls.length > 0
  );
}

// 【補足】processContent() が tool メッセージから分離したメディアを入れて作った user メッセージ
// （先頭パートが SPLIT_TOOL_MEDIA_TEXT）かどうかを判定する。孤立ツール呼び出しの掃除で、
// 対応する tool 応答と一緒に残す/捨てるために使う。
function isSplitToolMediaMessage(
  message: OpenAI.Chat.ChatCompletionMessageParam,
): boolean {
  if (
    message.role !== 'user' ||
    !('content' in message) ||
    !Array.isArray(message.content)
  ) {
    return false;
  }

  const firstPart = message.content[0] as
    | { type?: string; text?: string }
    | undefined;
  return firstPart?.type === 'text' && firstPart.text === SPLIT_TOOL_MEDIA_TEXT;
}

/**
 * Clean up orphaned tool calls from message history to prevent OpenAI API errors.
 *
 * Assumes each consecutive assistant run carries its tool batch on the last message.
 *
 * 日本語
 * OpenAI API のエラーを防ぐため、メッセージ履歴から孤立したツール呼び出しを取り除く。
 *
 * 連続する assistant メッセージの並びでは、ツール呼び出しのまとまりが最後のメッセージに載っていると仮定する。
 * 【補足】OpenAI は「assistant の tool_calls[].id ごとに、直後に対応する tool メッセージがある」ことを
 * 厳密に要求し、欠けていると 400 エラーになる。中断やエラーで履歴が不整合になった場合に備え、2 パスで整える:
 * 1 パス目: 各 assistant について、直後に続く tool メッセージ（と分離メディアの user メッセージ）を走査し、
 *   応答が揃っているツール呼び出し（validToolCalls）と、その応答のインデックスを記録する。
 *   重複 ID や、以前の assistant ですでに使われた ID は除外する。
 * 2 パス目: 有効な呼び出しだけを残した assistant の直後に対応する応答を並べ直して出力する。
 *   有効な呼び出しが無い assistant は、テキスト/推論があれば tool_calls を消して残し、無ければ捨てる。
 *   どの assistant にも紐付かない tool 応答や分離メディアのメッセージは捨てる。
 */
function cleanOrphanedToolCalls(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
): OpenAI.Chat.ChatCompletionMessageParam[] {
  const cleaned: OpenAI.Chat.ChatCompletionMessageParam[] = [];
  const validToolCallsByAssistant = new Map<
    number,
    OpenAI.Chat.ChatCompletionMessageToolCall[]
  >();
  const validToolResponseIndexesByAssistant = new Map<number, number[]>();
  const splitMediaIndexesByAssistant = new Map<number, number[]>();
  const emittedWithAssistant = new Set<number>();
  const survivingToolCallIds = new Set<string>();

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (hasToolCalls(message)) {
      const candidateToolCalls: OpenAI.Chat.ChatCompletionMessageToolCall[] =
        [];
      const candidateToolCallIds = new Set<string>();
      for (const toolCall of message.tool_calls) {
        const id = toolCall.id;
        if (!id || survivingToolCallIds.has(id)) {
          continue;
        }
        if (candidateToolCallIds.has(id)) {
          continue;
        }
        candidateToolCallIds.add(id);
        candidateToolCalls.push(toolCall);
      }

      const adjacentToolResponseIds = new Set<string>();
      const toolResponseIndexes: number[] = [];
      const splitMediaIndexes: number[] = [];
      let lastToolResponseMatchesAssistant = false;

      for (
        let nextIndex = index + 1;
        nextIndex < messages.length;
        nextIndex += 1
      ) {
        const nextMessage = messages[nextIndex];
        if (nextMessage.role === 'tool' && 'tool_call_id' in nextMessage) {
          if (!nextMessage.tool_call_id) {
            lastToolResponseMatchesAssistant = false;
            continue;
          }

          if (
            candidateToolCallIds.has(nextMessage.tool_call_id) &&
            !adjacentToolResponseIds.has(nextMessage.tool_call_id)
          ) {
            adjacentToolResponseIds.add(nextMessage.tool_call_id);
            toolResponseIndexes.push(nextIndex);
            lastToolResponseMatchesAssistant = true;
          } else {
            lastToolResponseMatchesAssistant = false;
          }

          // Other tool responses in this block may belong to another assistant.
          // （このブロック内の他の tool 応答は、別の assistant に属している可能性がある。）
          continue;
        }

        if (isSplitToolMediaMessage(nextMessage)) {
          if (lastToolResponseMatchesAssistant) {
            splitMediaIndexes.push(nextIndex);
          }
          continue;
        }

        break;
      }

      const validToolCalls = candidateToolCalls.filter((toolCall) =>
        adjacentToolResponseIds.has(toolCall.id),
      );
      for (const toolCall of validToolCalls) {
        survivingToolCallIds.add(toolCall.id);
      }
      validToolCallsByAssistant.set(index, validToolCalls);
      validToolResponseIndexesByAssistant.set(index, toolResponseIndexes);
      splitMediaIndexesByAssistant.set(index, splitMediaIndexes);
    }
  }

  for (let index = 0; index < messages.length; index += 1) {
    if (emittedWithAssistant.has(index)) {
      continue;
    }

    const message = messages[index];
    if (hasToolCalls(message)) {
      const reasoningContent = (
        message as ExtendedChatCompletionAssistantMessageParam
      ).reasoning_content;
      const validToolCalls = validToolCallsByAssistant.get(index) ?? [];

      if (validToolCalls.length > 0) {
        const cleanedMessage = { ...message };
        (
          cleanedMessage as OpenAI.Chat.ChatCompletionMessageParam & {
            tool_calls?: OpenAI.Chat.ChatCompletionMessageToolCall[];
          }
        ).tool_calls = validToolCalls;
        cleaned.push(cleanedMessage);

        for (const toolResponseIndex of validToolResponseIndexesByAssistant.get(
          index,
        ) ?? []) {
          const toolResponse = messages[toolResponseIndex];
          if (toolResponse) {
            cleaned.push(toolResponse);
            emittedWithAssistant.add(toolResponseIndex);
          }
        }

        for (const splitMediaIndex of splitMediaIndexesByAssistant.get(index) ??
          []) {
          const splitMediaMessage = messages[splitMediaIndex];
          if (splitMediaMessage) {
            cleaned.push(splitMediaMessage);
            emittedWithAssistant.add(splitMediaIndex);
          }
        }
      } else if (
        (typeof message.content === 'string' && message.content.trim()) ||
        reasoningContent
      ) {
        // Keep text/reasoning content, but remove orphaned tool calls.
        // （テキスト/推論の内容は残し、孤立したツール呼び出しだけを取り除く。）
        const cleanedMessage = { ...message };
        delete (
          cleanedMessage as OpenAI.Chat.ChatCompletionMessageParam & {
            tool_calls?: OpenAI.Chat.ChatCompletionMessageToolCall[];
          }
        ).tool_calls;
        cleaned.push(cleanedMessage);
      } else {
        debugLogger.debug(
          `cleanOrphanedToolCalls: dropping assistant with ${message.tool_calls.length} orphaned tool call(s) and no text/reasoning content`,
        );
      }
    } else if (message.role === 'tool' && 'tool_call_id' in message) {
      debugLogger.debug(
        `cleanOrphanedToolCalls: dropping orphaned tool response ${message.tool_call_id || '<empty>'}`,
      );
    } else if (isSplitToolMediaMessage(message)) {
      debugLogger.debug(
        'cleanOrphanedToolCalls: dropping orphaned split tool media message',
      );
    } else {
      cleaned.push(message);
    }
  }

  return cleaned;
}

/**
 * Preserve reasoning/text segments while keeping each tool batch adjacent to
 * its results. Chat cannot interleave assistant segments with unreturned calls.
 *
 * 日本語
 * 推論/テキストの区切りを保ちつつ、各ツール呼び出しのまとまりをその結果と隣接させる。
 * Chat API では、結果が返っていない呼び出しの間に assistant の区切りを挟むことはできない。
 * 【補足】連続する assistant メッセージを走査し:
 * - tool_calls は一旦 toolCalls に集め、assistant 以外のメッセージ（tool/user）が来る直前に
 *   直前の assistant へまとめて付ける（flushToolCalls）
 * - 新しい reasoning_content を持つ assistant は新しいメッセージとして区切る
 * - それ以外の連続する assistant は、直前の assistant に content / reasoning を連結して 1 つにまとめる
 * `const { tool_calls: calls = [], ...next } = message` は分割代入: tool_calls を calls（既定 []）として
 * 取り出し、残りのプロパティを next にまとめる（レスト構文）。`normalized.at(-1)` は配列の最後の要素。
 */
function normalizeAssistantMessages(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
): OpenAI.Chat.ChatCompletionMessageParam[] {
  const normalized: OpenAI.Chat.ChatCompletionMessageParam[] = [];
  let toolCalls: OpenAI.Chat.ChatCompletionMessageToolCall[] = [];
  const flushToolCalls = () => {
    if (toolCalls.length === 0) return;
    const last = normalized.at(-1);
    if (last?.role === 'assistant') {
      last.tool_calls = toolCalls;
    } else {
      normalized.push({
        role: 'assistant',
        content: null,
        tool_calls: toolCalls,
      });
    }
    toolCalls = [];
  };

  for (const message of messages) {
    if (message.role !== 'assistant') {
      flushToolCalls();
      normalized.push(message);
      continue;
    }

    const { tool_calls: calls = [], ...next } =
      message as ExtendedChatCompletionAssistantMessageParam;
    const last = normalized.at(-1) as
      | ExtendedChatCompletionMessageParam
      | undefined;
    const lastAssistant =
      last?.role === 'assistant'
        ? (last as ExtendedChatCompletionAssistantMessageParam)
        : undefined;
    const startsNewReasoning = Boolean(next.reasoning_content);
    toolCalls.push(...calls);

    if (!next.content && !next.reasoning_content && calls.length > 0) {
      continue;
    }
    if (!lastAssistant || startsNewReasoning) {
      normalized.push(next);
      continue;
    }

    const reasoning =
      (lastAssistant.reasoning_content || '') + (next.reasoning_content || '');
    if (reasoning) lastAssistant.reasoning_content = reasoning;
    if (Array.isArray(lastAssistant.content) || Array.isArray(next.content)) {
      const asParts = (
        content: OpenAI.Chat.ChatCompletionAssistantMessageParam['content'],
      ) =>
        Array.isArray(content)
          ? content
          : content
            ? [{ type: 'text' as const, text: content }]
            : [];
      lastAssistant.content = [
        ...asParts(lastAssistant.content),
        ...asParts(next.content),
      ];
    } else {
      const text = (lastAssistant.content || '') + (next.content || '');
      lastAssistant.content = text || (reasoning ? '' : null);
    }
  }

  flushToolCalls();
  return normalized;
}

// 【補足】外部公開用の名前空間オブジェクト。各変換関数をまとめて `OpenAIContentConverter.xxx()` の
// 形で呼べるようにする（Java の static メソッドだけを持つユーティリティクラスに相当）。
// 利用元: ./pipeline.ts、../loggingContentGenerator/loggingContentGenerator.ts。
export const OpenAIContentConverter = {
  convertLlmToolParametersToOpenAI,
  convertLlmToolsToOpenAI,
  convertLlmRequestToOpenAI,
  convertLlmResponseToOpenAI,
  convertOpenAIResponseToLlm,
  convertOpenAIChunkToLlm,
};
