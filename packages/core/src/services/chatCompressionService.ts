/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話履歴がコンテキストウィンドウ（モデルが一度に扱えるトークン数）を
// 圧迫したときに、古い履歴を LLM で要約して置き換える「圧縮（compaction / compression）」の中核サービス。
// - 主な呼び出し元: core/llm-chat.ts（送信前の自動圧縮・コンテキスト超過時の反応的圧縮・/compress による手動圧縮）、
//   packages/cli/src/serve/hosted-context-compression.ts（ホスト型セッションの圧縮）。
// - computeThresholds(): warn（警告）/ auto（自動圧縮）/ hard（強制圧縮）の 3 段階しきい値を計算する。
//   UI（cli の useContextualTips.ts）や context-usage-snapshot.ts からも使われる。
// - ChatCompressionService.compress(): しきい値判定 → PreCompact フック → 要約対象と保持する末尾の分割 →
//   入力の軽量化（compactionInputSlimming.ts）→ 要約サイドクエリ（runSideQuery）→ 要約の検証 →
//   圧縮後履歴の組み立て（postCompactAttachments.ts）→ PostCompact フック、という流れ。
// - プロンプトキャッシュを共有する「キャッシュ共有経路（forked）」と、別リクエストとして投げる「cold 経路」の
//   2 種類の要約リクエスト形があり、出力トークン予算やウィンドウ超過時の縮小リトライを細かく制御している。
import type { Content, GenerateContentConfig } from '@google/genai';
import { isDeepStrictEqual } from 'node:util';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import type { GenerateTextResult } from '../core/baseLlmClient.js';
import { AuthType } from '../core/contentGenerator.js';
import type { LlmChat } from '../core/llm-chat.js';
import {
  type ChatCompressionInfo,
  type CompactionTriggerReason,
  CompressionStatus,
} from '../core/turn.js';
import { DEFAULT_TOKEN_LIMIT } from '../core/tokenLimits.js';
import { getCompressionPrompt } from '../core/prompts.js';
import { withoutAutoMemorySnapshots } from '../memory/request-context.js';
import { runSideQuery } from '../utils/sideQuery.js';
import { movePromptContextAheadOfUserText } from '../core/prompt-context-order.js';
import { buildModelIdContext, resolveModelId } from '../utils/modelId.js';
import { supportsOpenAIPrefixCaching } from '../core/openaiContentGenerator/prefix-caching.js';
import {
  outputIncludesThoughts,
  outputTokenCount,
} from '../telemetry/gen-ai-usage.js';
import { logChatCompression } from '../telemetry/loggers.js';
import { withModelObservationSource } from '../telemetry/model-observation.js';
import { makeChatCompressionEvent } from '../telemetry/types.js';
import { PreCompactTrigger, PostCompactTrigger } from '../hooks/types.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  getApiHistoryPromptId,
  markApiHistoryPrompt,
} from '../utils/api-history-metadata.js';
import {
  isContextLengthExceededError,
  statedContextWindows,
} from '../utils/contextLengthError.js';
import {
  resolveCompactionTuning,
  resolveSlimmingConfig,
  slimCompactionInput,
} from './compactionInputSlimming.js';
import {
  CHARS_PER_TOKEN,
  estimateContentTokens,
  estimatePromptTokens,
} from './tokenEstimation.js';
import {
  buildStateReminderParts,
  composePostCompactHistory,
  countToolResponseImages,
  postProcessSummary,
  stripAnalysisBlock,
  type SubagentSnapshot,
} from './postCompactAttachments.js';
import {
  buildCompactionTranscriptHint,
  stripCompactionTranscriptHint,
  withoutCompactionTranscriptHint,
} from './compaction-transcript-hint.js';

import {
  markCompressedHistory,
  RETAINED_COMPACTION_TAIL_REMINDER,
} from '../core/environmentContext.js';
import { findRetainedCompactionTail } from './retained-compaction-tail.js';

const debugLogger = createDebugLogger('COMPRESSION');

/**
 * Hard cap on compression generation. The cold path asks providers to omit
 * returned thoughts. The cache-sharing path preserves Anthropic's
 * cache-sensitive thinking setting and makes the same returned-thought request
 * for Google GenAI. On Google this does not disable thinking or prevent its
 * tokens from sharing the output budget. Mirrors claude-code's
 * MAX_OUTPUT_TOKENS_FOR_SUMMARY (autoCompact.ts:30), which is based on p99.99
 * of real compaction outputs.
 *
 * 日本語
 * 圧縮（要約）生成の出力トークン数の絶対上限。cold 経路では、プロバイダーに思考（thoughts）を返さないよう
 * 求める。キャッシュ共有経路では、キャッシュに影響する Anthropic の thinking 設定を保ったまま、Google GenAI に
 * 対しても同じく「思考を返さない」リクエストを行う。Google ではこれによって thinking が無効になるわけでも、
 * その分のトークンが出力予算を共有しなくなるわけでもない。claude-code の MAX_OUTPUT_TOKENS_FOR_SUMMARY
 * （autoCompact.ts:30）に倣った値で、実際の圧縮出力の p99.99（99.99 パーセンタイル）に基づく。
 * 【補足】`20_000` の `_` は数値リテラルの桁区切り（Java と同じ）。
 */
export const COMPACT_MAX_OUTPUT_TOKENS = 20_000;

/**
 * Safety margin subtracted from the remaining window when computing the
 * compression side-query's output budget. The side-query input size is a
 * char/4 estimate, so this pad absorbs rounding and small per-part drift.
 * It does NOT scale with the estimate: proportional tokenizer error
 * (real tokenizers vary ±30% and under-count CJK-dense content) can still
 * push `prompt + max_tokens` over the window, in which case the backend
 * rejects the request with a 400 that propagates to the caller.
 *
 * 日本語
 * 圧縮サイドクエリの出力予算を計算する際に、残りウィンドウから差し引く安全マージン。サイドクエリの入力サイズは
 * 「文字数／4」による概算なので、このマージンで丸め誤差や part ごとの小さなずれを吸収する。
 * ただし概算値に比例して増えるわけではない: トークナイザーの比例的な誤差（実際のトークナイザーは ±30% ばらつき、
 * CJK（中国語・日本語・韓国語）が多い内容は少なめに数えられる）によって `prompt + max_tokens` がウィンドウを
 * 超えることは依然あり得て、その場合バックエンドは 400 でリクエストを拒否し、エラーは呼び出し元に伝わる。
 */
export const COMPACTION_BUDGET_SAFETY_MARGIN = 1_024;

/**
 * Output room a cold compression request is sized to leave on windows of 16K
 * and up. Below it a `<state_snapshot>` is almost always cut off, so a
 * request that cannot leave this much room is reduced first (#9455). One
 * that then fits the window is sent with the room left, and a summary cut
 * off for lack of room is dropped by the truncation checks; only one that
 * leaves no room at all is not sent (#15936 R3-7). Smaller windows need a
 * quarter of the window instead (minCompactionOutputTokens): a fixed 4,096
 * would take half of an 8K window and all of a 4K one.
 *
 * 日本語
 * 16K 以上のウィンドウで、cold 圧縮リクエストが確保しようとする出力の余地。これを下回ると `<state_snapshot>` は
 * ほぼ確実に途中で切れるので、これだけの余地を残せないリクエストはまず入力を縮小する（#9455）。
 * 縮小後にウィンドウに収まるリクエストは残った余地で送信し、余地不足で途中で切れた要約は切り詰めチェックで
 * 破棄される。まったく余地を残せないものだけは送信しない（#15936 R3-7）。
 * それより小さいウィンドウでは代わりにウィンドウの 1/4 を使う（minCompactionOutputTokens）: 固定の 4,096 だと
 * 8K ウィンドウの半分、4K ウィンドウの全部を占めてしまうため。
 */
export const MIN_COMPACTION_OUTPUT_TOKENS = 4_096;

// 【補足】ウィンドウサイズに応じた最小出力余地: min(4096, window/4)。
function minCompactionOutputTokens(window: number): number {
  return Math.min(MIN_COMPACTION_OUTPUT_TOKENS, Math.floor(window / 4));
}

/**
 * Most output room a retry after a context-length rejection asks for: a
 * quarter of the window, up to the full output budget. The estimate that
 * sized the rejected request has just run low, so room it claims past this
 * is not taken.
 *
 * 日本語
 * コンテキスト長超過で拒否された後のリトライが要求する出力余地の最大値: ウィンドウの 1/4（出力予算の上限まで）。
 * 拒否されたリクエストのサイズ決めに使った概算値はちょうど足りなくなったばかりなので、
 * それがこれ以上の余地を主張しても採用しない。
 */
function compactionOutputReserve(window: number): number {
  return Math.min(COMPACT_MAX_OUTPUT_TOKENS, Math.floor(window / 4));
}

/** What a cold compression request is sized against. （cold 圧縮リクエストのサイズ決めの基準。） */
interface ColdRequestSizing {
  /** The receiving model's window, or the smaller one a rejection reported. （受け取るモデルのウィンドウ、または拒否時に報告されたより小さいウィンドウ。） */
  window: number;
  /** The output budget a retry was sized with. Unset, it follows the estimate. （リトライ時にサイズ決めに使った出力予算。未設定なら概算値に従う。） */
  outputTokens?: number;
}

// 【補足】コンテキスト超過エラー後のリトライ判定結果を表す判別可能ユニオン（discriminated union）。
// kind フィールドの値で分岐し、TypeScript は分岐内で他のフィールドの有無を自動で絞り込む
// （Java の sealed interface + record に近い）。
type OverflowRetry =
  | { kind: 'retry'; history: Content[]; sizing: ColdRequestSizing }
  // The rejection was a context overflow, but no reduction fits the window.
  // 拒否はコンテキスト超過によるものだったが、どう縮小してもウィンドウに収まらない。
  | { kind: 'too-large' }
  | { kind: 'none' };

/**
 * Output budget for the compression side-query: the fixed ceiling clamped to
 * the window's remaining room (window - estimated input - safety margin).
 * Providers validate `prompt_tokens + max_tokens <= window` before
 * generating, so on small-window deployments (e.g. vLLM with a reduced
 * max_model_len) an unclamped ceiling can push the request over the window
 * and the backend rejects it with a 400 before the model runs
 * (https://github.com/QwenLM/qwen-code/issues/7960). Floored at 1 so
 * `maxOutputTokens` stays provider-valid even when the estimate already
 * fills the window — the request itself may still be rejected when the
 * prompt alone leaves no room. The estimate runs on the already-slimmed
 * history, so stripped media is no longer counted.
 *
 * The main send path enforces the same `prompt + max_tokens <= window`
 * invariant via clampOutputTokensToWindow in core/tokenLimits.ts, with
 * deliberately different tunables: that helper's 4K floor can itself exceed
 * a tight window, which this path must never do.
 *
 * Pure function — no I/O, no shared state — safe to call repeatedly.
 *
 * 日本語
 * 圧縮サイドクエリの出力予算: 固定の上限値を、ウィンドウの残り（ウィンドウ − 推定入力 − 安全マージン）で
 * 頭打ちにしたもの。プロバイダーは生成前に `prompt_tokens + max_tokens <= window` を検証するため、
 * ウィンドウの小さい環境（max_model_len を減らした vLLM など）では、頭打ちにしない上限値がリクエストを
 * ウィンドウ超えにし、モデルが動く前にバックエンドが 400 で拒否してしまう
 * （https://github.com/QwenLM/qwen-code/issues/7960）。推定値がすでにウィンドウを埋めていても
 * `maxOutputTokens` がプロバイダー的に有効な値であるよう、下限は 1 にしている — プロンプトだけで余地が無い場合は
 * リクエスト自体が拒否されることもある。推定は軽量化済みの履歴に対して行うので、取り除いたメディアは数えない。
 *
 * メインの送信経路も core/tokenLimits.ts の clampOutputTokensToWindow で同じ不変条件
 * `prompt + max_tokens <= window` を守っているが、調整値は意図的に異なる: あちらの 4K の下限は
 * 窮屈なウィンドウではそれ自体が超過し得るが、こちらの経路では決して超過してはならない。
 *
 * 純粋関数 — I/O も共有状態も無い — 何度呼んでも安全。
 */
export function computeCompactionOutputBudget(
  estimatedInputTokens: number,
  contextLimit: number,
): number {
  const remaining =
    contextLimit - estimatedInputTokens - COMPACTION_BUDGET_SAFETY_MARGIN;
  return Math.max(1, Math.min(COMPACT_MAX_OUTPUT_TOKENS, remaining));
}

// 【補足】要約リクエストの末尾に付ける指示文: まず <analysis> ブロックで考え、次に <state_snapshot> XML を出力させる。
// <analysis> 部分は後で stripAnalysisBlock() により捨てられ、<state_snapshot> だけが要約として残る。
const COMPRESSION_REQUEST_DIRECTIVE =
  'First, reason in your <analysis> block. Then, produce the <state_snapshot> XML.';

/**
 * Default proportional auto-compaction threshold — the preferred trigger and an
 * upper bound on how high it can sit. See computeThresholds for how it combines
 * with the absolute ceiling (it governs large windows; the ceiling governs
 * smaller ones).
 *
 * 日本語
 * 自動圧縮の既定の比例しきい値（ウィンドウの 85%）— 望ましい発動点であり、どこまで高く置けるかの上限でもある。
 * 絶対値の上限との組み合わせ方は computeThresholds を参照（大きいウィンドウではこちらが、小さいウィンドウでは
 * 絶対値の上限が支配的になる）。
 */
export const DEFAULT_PCT = 0.85;

/**
 * Token budget reserved from the window for compression output. Matches
 * COMPACT_MAX_OUTPUT_TOKENS, the hard provider output ceiling for both
 * compression request shapes.
 *
 * 日本語
 * 圧縮出力のためにウィンドウから予約しておくトークン予算。両方の圧縮リクエスト形におけるプロバイダー出力の
 * 絶対上限である COMPACT_MAX_OUTPUT_TOKENS と同じ値。
 */
export const SUMMARY_RESERVE = COMPACT_MAX_OUTPUT_TOKENS; // 20_000

/**
 * Distance between auto threshold and effectiveWindow. Matches claude-code's
 * AUTOCOMPACT_BUFFER_TOKENS (autoCompact.ts:62) — empirically chosen to leave
 * headroom for the compaction sideQuery round-trip plus a few user-message
 * turns before the window saturates.
 *
 * 日本語
 * auto しきい値と effectiveWindow の間隔。claude-code の AUTOCOMPACT_BUFFER_TOKENS（autoCompact.ts:62）と同じ —
 * ウィンドウが飽和する前に、圧縮サイドクエリの往復とユーザーメッセージ数ターン分の余裕を残すよう経験的に選んだ値。
 */
export const AUTOCOMPACT_BUFFER = 13_000;

/**
 * Distance between warn threshold and auto threshold. Matches claude-code's
 * WARNING_THRESHOLD_BUFFER_TOKENS (autoCompact.ts:63) — sized so the warn
 * tier fires a couple of turns before auto-compaction in practice.
 *
 * 日本語
 * warn しきい値と auto しきい値の間隔。claude-code の WARNING_THRESHOLD_BUFFER_TOKENS（autoCompact.ts:63）と同じ —
 * 実際には自動圧縮の数ターン前に警告段階が発動するような大きさ。
 */
export const WARN_BUFFER = 20_000;

/** Distance between hard threshold and effectiveWindow (matches claude-code's MANUAL_COMPACT_BUFFER). （hard しきい値と effectiveWindow の間隔。claude-code の MANUAL_COMPACT_BUFFER と同じ。） */
export const HARD_BUFFER = 3_000;

/**
 * Auto-compaction consecutive-failure circuit breaker. After this many
 * consecutive failures the cheap-gate NOOPs until a successful force
 * compress resets the counter. Co-located here with other compaction-
 * tuning constants; the counter state itself lives on LlmChat.
 *
 * 日本語
 * 自動圧縮の連続失敗に対するサーキットブレーカー。この回数だけ連続で失敗すると、強制圧縮（force）の成功で
 * カウンターがリセットされるまで、簡易判定（cheap-gate）は何もしない（NOOP）。他の圧縮調整用定数と同じ場所に
 * 置いているが、カウンターの状態自体は LlmChat が持っている。
 */
export const MAX_CONSECUTIVE_FAILURES = 3;

// 【補足】CJK 文字は 1 文字あたりのトークン数が多くなりがちなので、要約の出力トークン数を見積もる際に
// 1 文字 = 1.5 トークンとして数える（通常の「4 文字 = 1 トークン」より大幅に重い）。
// 正規表現はひらがな・カタカナ・CJK 統合漢字・互換漢字・ハングルの範囲。
const CJK_CHAR_TOKEN_MULTIPLIER = 1.5;
const CJK_CHAR_PATTERN =
  /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;

// 【補足】要約テキストの出力トークン数を見積もる。汎用見積もりと CJK を考慮した見積もりの大きい方を返す
// （少なめに見積もって「要約が途中で切れていない」と誤判定しないよう、保守的に大きい方を採る）。
function estimateSummaryOutputTokens(
  summary: string,
  imageTokenEstimate: number,
): number {
  const genericEstimate = estimateContentTokens(
    [{ role: 'model', parts: [{ text: summary }] }],
    imageTokenEstimate,
  );
  const cjkCharCount = summary.match(CJK_CHAR_PATTERN)?.length ?? 0;
  if (cjkCharCount === 0) {
    return genericEstimate;
  }

  const nonCjkCharCount = Math.max(0, summary.length - cjkCharCount);
  const cjkAwareEstimate =
    Math.ceil(nonCjkCharCount / CHARS_PER_TOKEN) +
    Math.ceil(cjkCharCount * CJK_CHAR_TOKEN_MULTIPLIER);
  return Math.max(genericEstimate, cjkAwareEstimate);
}

/**
 * Hard cap on the PreCompact hook's `additionalContext` once it is merged
 * into the side-query system prompt. The user-supplied `/compress` text is
 * already capped at `MAX_COMPRESS_INSTRUCTIONS_CHARS` (2000) in
 * compressCommand.ts for exactly this reason — the side-query has no
 * input-truncation retry, so an unbounded hook payload could inflate the
 * prompt and trigger a PTL the compaction path can't recover from. Hooks
 * may legitimately concatenate context across several scripts, so this cap
 * is set higher than the user-text cap.
 *
 * 日本語
 * PreCompact フックの `additionalContext` をサイドクエリのシステムプロンプトに結合した後の文字数の絶対上限。
 * ユーザーが `/compress` で渡すテキストは、まさに同じ理由で compressCommand.ts の
 * `MAX_COMPRESS_INSTRUCTIONS_CHARS`（2000）で既に制限されている — サイドクエリには入力切り詰めのリトライが無いため、
 * 無制限のフックペイロードはプロンプトを膨らませ、圧縮経路では回復できない PTL（prompt too long）を引き起こし得る。
 * フックは複数のスクリプトからコンテキストを正当に連結することがあるので、ユーザーテキストの上限より高めに設定している。
 */
export const MAX_HOOK_INSTRUCTIONS_CHARS = 4000;

// 【補足】computeThresholds() の戻り値。readonly は再代入不可のフィールド（Java の final に相当）。
export interface CompactionThresholds {
  /** Token count at which UI warn tier triggers. （UI の警告段階が発動するトークン数。） */
  readonly warn: number;
  /** Token count at which auto-compaction triggers. （自動圧縮が発動するトークン数。） */
  readonly auto: number;
  /** Token count at which auto-compaction is force-triggered (bypasses the consecutive-failure breaker). （自動圧縮が強制発動するトークン数。連続失敗ブレーカーを無視する。） */
  readonly hard: number;
  /** Window minus SUMMARY_RESERVE; the budget available for input + summary. （ウィンドウ − SUMMARY_RESERVE。入力＋要約に使える予算。） */
  readonly effectiveWindow: number;
}

/**
 * Compute the three-tier threshold ladder for a given context window.
 *
 * The absolute term (effectiveWindow - AUTOCOMPACT_BUFFER) is a *ceiling* —
 * "compact by here, or the summarization side-query has no room to run" — so
 * it is combined with the proportional preference via `min`, not `max`:
 *   auto = absoluteCeiling > 0 ? min(pct * window, absoluteCeiling) : pct * window
 *   warn = max(0, auto - WARN_BUFFER)
 *   hard = min(window, max(effectiveWindow - HARD_BUFFER, auto + HARD_BUFFER))
 *
 * So large windows compact at ~pct (never crowding the ceiling), smaller
 * windows compact at the ceiling (leaving room for the summary), and a window
 * too small for even the ceiling (≤ SUMMARY_RESERVE + AUTOCOMPACT_BUFFER) falls
 * back to the proportional value as a floor. This mirrors claude-code
 * (autoCompact.ts), which combines its percentage override with the absolute
 * ceiling via Math.min. `pct` defaults to DEFAULT_PCT.
 *
 * Pure function — no I/O, no shared state — safe to call repeatedly.
 *
 * 日本語
 * 指定されたコンテキストウィンドウに対する 3 段階のしきい値（ラダー）を計算する。
 *
 * 絶対値の項（effectiveWindow − AUTOCOMPACT_BUFFER）は*上限*である — 「ここまでに圧縮しないと、要約サイドクエリを
 * 実行する余地が無くなる」 — ので、比例による希望値とは `max` ではなく `min` で組み合わせる:
 *   auto = absoluteCeiling > 0 ? min(pct * window, absoluteCeiling) : pct * window
 *   warn = max(0, auto - WARN_BUFFER)
 *   hard = min(window, max(effectiveWindow - HARD_BUFFER, auto + HARD_BUFFER))
 *
 * したがって大きいウィンドウはおよそ pct で圧縮し（上限に迫ることはない）、小さめのウィンドウは上限で圧縮し
 * （要約のための余地を残す）、上限すら取れないほど小さいウィンドウ（≤ SUMMARY_RESERVE + AUTOCOMPACT_BUFFER）は
 * 比例値を下限としてそれにフォールバックする。claude-code（autoCompact.ts）がパーセンテージ指定と絶対値の上限を
 * Math.min で組み合わせているのと同じ。`pct` の既定値は DEFAULT_PCT。
 *
 * 純粋関数 — I/O も共有状態も無い — 何度呼んでも安全。
 * 【補足】計算例（window=128,000, pct=0.85）: effectiveWindow=108,000、proportional=108,800、
 * absoluteCeiling=95,000 → auto=95,000、warn=75,000、hard=max(105,000, 98,000)=105,000。
 */
export function computeThresholds(
  window: number,
  pct?: number,
): CompactionThresholds {
  const effectivePct = Math.min(
    1,
    Math.max(0, pct !== undefined && Number.isFinite(pct) ? pct : DEFAULT_PCT),
  );
  // Clamp to 0 for tiny windows (window < SUMMARY_RESERVE) so the surfaced
  // value in `/context` stays meaningful.
  // 極小ウィンドウ（window < SUMMARY_RESERVE）では 0 に切り上げ、`/context` に表示される値が意味を保つようにする。
  const effectiveWindow = Math.max(0, window - SUMMARY_RESERVE);

  // The absolute term is a ceiling: compact before the prompt leaves too little
  // room for the summarization side-query (which needs up to SUMMARY_RESERVE of
  // output). Combine it with the proportional preference via `min`. When the
  // window is so small the ceiling is non-positive, fall back to the
  // proportional value as a floor so the trigger stays usable.
  // 絶対値の項は上限: プロンプトが要約サイドクエリ（最大 SUMMARY_RESERVE の出力が必要）の余地を残せなくなる前に圧縮する。
  // 比例による希望値とは `min` で組み合わせる。ウィンドウが小さすぎて上限が 0 以下になる場合は、
  // 比例値を下限としてフォールバックし、発動点が使える状態を保つ。
  const proportional = effectivePct * window;
  const absoluteCeiling = effectiveWindow - AUTOCOMPACT_BUFFER;
  const auto =
    absoluteCeiling > 0
      ? Math.min(proportional, absoluteCeiling)
      : proportional;

  // Warn fires WARN_BUFFER below auto (claude-code positions its warning tier
  // the same way, relative to the auto threshold).
  // warn は auto より WARN_BUFFER 下で発動する（claude-code も警告段階を auto しきい値基準で同様に置いている）。
  const warn = Math.max(0, auto - WARN_BUFFER);

  // hard is the last-ditch force-compaction point: the window edge (hardEdge),
  // but never below auto + HARD_BUFFER so it stays a distinct tier above auto on
  // degenerate small windows (where auto is the proportional floor and can
  // exceed hardEdge). Clamp to the window so hard never exceeds the actual limit.
  // hard は最後の手段としての強制圧縮点: ウィンドウの端（hardEdge）。ただし auto + HARD_BUFFER を下回らないようにし、
  // 退化した小さいウィンドウ（auto が比例値の下限になり hardEdge を超え得る）でも auto より上の独立した段階を保つ。
  // 実際の上限を超えないよう、ウィンドウサイズで頭打ちにする。
  const hardEdge = effectiveWindow - HARD_BUFFER;
  const hard = Math.min(window, Math.max(hardEdge, auto + HARD_BUFFER));

  return { warn, auto, hard, effectiveWindow };
}

/**
 * Whether a prompt of `promptTokens` sits below the compaction warning tier
 * for this config's window. Memory extraction cadence (#13004) only *arms* a
 * skip below this tier: a skip armed on an earlier turn can still be pending
 * when compaction fires, and compaction does not flush it.
 *
 * Callers pass the next prompt's known base — the chat's last API-reported
 * prompt count plus its retained output tokens — because both compaction gates
 * measure at least that much, and comparing the bare prompt count would report
 * "below warn" for a turn whose own output budget already reaches the auto
 * tier. What remains between this tier and `auto` is {@link WARN_BUFFER}, the
 * reserve for the next user message and the estimate's error.
 *
 * 日本語
 * `promptTokens` のプロンプトが、この設定のウィンドウにおける圧縮警告段階より下にあるかどうか。
 * メモリ抽出の頻度制御（#13004）は、この段階より下でのみスキップを*準備*する: 前のターンで準備されたスキップは
 * 圧縮発動時にもまだ保留中であり得て、圧縮はそれを解除（flush）しない。
 *
 * 呼び出し元は次のプロンプトの既知の基準値 — チャットが最後に API から報告されたプロンプト数と、保持されている
 * 出力トークン数の合計 — を渡す。どちらの圧縮判定も少なくともその量を測るため、素のプロンプト数で比較すると、
 * 自身の出力予算がすでに auto 段階に達しているターンを「warn 未満」と報告してしまう。
 * この段階と `auto` の間に残るのは {@link WARN_BUFFER} で、次のユーザーメッセージと見積もり誤差のための予備である。
 * 【補足】呼び出し元: core/client.ts（メモリ抽出をスキップしてよいかの判定）。
 */
export function isBelowCompactionWarn(
  config: Config,
  promptTokens: number,
): boolean {
  // A count of 0 means this chat has no API report yet — an un-keyed read
  // adopts the active route, so a zero is this chat's own last report rather
  // than a value borrowed from another route — not an empty prompt: fail
  // closed so no turn is skipped.
  // 0 は「このチャットにまだ API 報告が無い」ことを意味する — キーを指定しない読み取りはアクティブな経路を採用するので、
  // 0 は別経路から借りた値ではなくこのチャット自身の最後の報告である — 空のプロンプトという意味ではない。
  // 安全側に倒して（fail closed）false を返し、ターンがスキップされないようにする。
  if (promptTokens <= 0) return false;
  const window =
    config.getContentGeneratorConfig()?.contextWindowSize ??
    DEFAULT_TOKEN_LIMIT;
  return (
    promptTokens <
    computeThresholds(window, config.getAutoCompactThreshold()).warn
  );
}

// 【補足】圧縮のきっかけ: 'manual'（ユーザーの /compress）か 'auto'（自動）。フックに報告される。
export type CompactTrigger = 'manual' | 'auto';

/**
 * Per-text-payload character cap applied to the compaction side-query when
 * the compaction was triggered by an HTTP 413 request-body overflow
 * (#10380). The side-query travels through the same byte-limited gateway
 * as the rejected request, so large tool-result texts are truncated to a
 * summary-friendly size. Token-driven compactions keep text intact.
 *
 * 日本語
 * HTTP 413（リクエストボディ過大）によって圧縮が発動した場合に、圧縮サイドクエリに適用するテキストペイロードごとの
 * 文字数上限（#10380）。サイドクエリは拒否されたリクエストと同じバイト数制限のあるゲートウェイを通るので、
 * 大きなツール結果テキストは要約に適したサイズに切り詰める。トークン数起因の圧縮ではテキストはそのまま保つ。
 */
export const PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP = 4000;

// 【補足】圧縮結果の候補（まだ履歴に適用していない段階のもの）。newHistory が置き換え後の履歴、
// info が圧縮前後のトークン数などの情報、summary が要約テキスト。
export interface ChatCompressionCandidate {
  readonly newHistory: Content[];
  readonly info: ChatCompressionInfo;
  readonly summary: string;
}

// 【補足】PostCompact フック（ユーザー設定の圧縮後スクリプト）を発火する。フック失敗は通常は警告ログのみだが、
// 管理対象（managed）のフックシステムでは例外を呼び出し元に伝える。`?.` はオプショナルチェーンで、
// getHookSystem() が undefined なら呼び出し自体を行わない。
export async function firePostCompact(
  config: Config,
  candidate: ChatCompressionCandidate,
  signal?: AbortSignal,
  trigger: CompactTrigger = 'manual',
): Promise<void> {
  try {
    await config
      .getHookSystem()
      ?.firePostCompactEvent(
        trigger === 'manual'
          ? PostCompactTrigger.Manual
          : PostCompactTrigger.Auto,
        candidate.summary,
        signal,
      );
  } catch (error) {
    if (config.getHookSystem()?.isManaged()) throw error;
    config.getDebugLogger().warn(`PostCompact hook failed: ${error}`);
  }
}

// 【補足】ChatCompressionService.compress() の引数オブジェクト。promptId は現在のプロンプト ID、
// force は true ならしきい値判定を飛ばして必ず圧縮する。onPreparedCompaction は圧縮候補ができた時点で
// 呼ばれるコールバック（履歴適用前に記録などを行うため）、restoreRecentFiles は最近のファイル内容を
// 圧縮後に再添付するか、getExistingTranscriptPath はトランスクリプト検索ヒント用のパス取得関数。
export interface CompressOptions {
  promptId: string;
  force: boolean;
  config: Config;
  onPreparedCompaction?: (candidate: ChatCompressionCandidate) => Promise<void>;
  restoreRecentFiles?: boolean;
  getExistingTranscriptPath?: () => Promise<string | undefined>;
  /**
   * Number of consecutive auto-compaction failures for this chat. When it reaches
   * MAX_CONSECUTIVE_FAILURES, the cheap-gate stops trying until a successful
   * force=true call resets it.
   *
   * 日本語
   * このチャットでの自動圧縮の連続失敗回数。MAX_CONSECUTIVE_FAILURES に達すると、force=true の呼び出しが
   * 成功してリセットされるまで、簡易判定は試行をやめる。
   */
  consecutiveFailures: number;
  /**
   * Most recent prompt token count for this chat. Compared against
   * `computeThresholds(contextWindowSize).auto` for the auto-compaction
   * gate, optionally augmented by the pending user message's estimated
   * token count via `estimatePromptTokens` (see Task 3 / Task 6). Callers
   * source this from the per-chat counter (main session, subagents alike) —
   * the service does not read or write any global telemetry.
   *
   * 日本語
   * このチャットの直近のプロンプトトークン数。自動圧縮の判定で `computeThresholds(contextWindowSize).auto` と
   * 比較され、必要に応じて `estimatePromptTokens` による送信待ちユーザーメッセージの推定トークン数が加算される
   * （Task 3 / Task 6 参照）。呼び出し元はこれをチャットごとのカウンター（メインセッションもサブエージェントも同様）
   * から取得する — このサービスはグローバルなテレメトリを読み書きしない。
   */
  originalTokenCount: number;
  /** Latest model output omitted by a provider prompt-only anchor. （プロバイダーの「プロンプトのみ」の基準値から漏れている、直近のモデル出力のトークン数。） */
  unaccountedOutputTokens?: number;
  /**
   * Hook trigger to report for this compression. `force=true` bypasses the
   * threshold gate but does not always mean the user manually requested
   * compaction; reactive overflow recovery is forced but still automatic.
   *
   * 日本語
   * この圧縮についてフックに報告するきっかけ。`force=true` はしきい値判定を迂回するが、必ずしもユーザーが手動で
   * 圧縮を要求したことを意味しない。超過からの反応的な回復（reactive overflow recovery）は強制だが自動扱いである。
   */
  trigger?: CompactTrigger;
  signal?: AbortSignal;
  /**
   * Pending user message about to be sent. When present, the cheap-gate
   * adds its estimated token count to `originalTokenCount` (which reflects
   * only the prior turn's API usage) so the gate sees the real prompt size.
   * Optional for backward compatibility with callers that don't have a
   * user message in hand (e.g. manual /compress force=true paths).
   *
   * 日本語
   * これから送信されるユーザーメッセージ。指定されていれば、簡易判定はその推定トークン数を
   * `originalTokenCount`（前ターンの API 使用量しか反映していない）に加え、実際のプロンプトサイズで判定する。
   * 手元にユーザーメッセージが無い呼び出し元（手動 /compress の force=true 経路など）との後方互換のためオプショナル。
   */
  pendingUserMessage?: Content;
  /**
   * Pre-computed all-inclusive effective-token count. This is normally from
   * `estimatePromptTokens()`, or from a provider-reported count after reactive
   * overflow. When provided, the cheap-gate skips its estimation pass and the
   * cache-sharing preflight does not add the previous model output again.
   *
   * 日本語
   * 事前に計算済みの、すべてを含んだ実効トークン数。通常は `estimatePromptTokens()` の結果か、反応的な超過回復後に
   * プロバイダーが報告した数。指定されていれば、簡易判定は見積もり処理を省略し、キャッシュ共有経路の事前チェックも
   * 前回のモデル出力を二重に加算しない。
   */
  precomputedEffectiveTokens?: number;
  /** Per-request overrides used by the main turn, including transient tools. （メインターンで使うリクエスト単位の上書き設定。一時的なツール定義を含む。） */
  // 【補足】キャッシュ共有経路では、メインのリクエストとプレフィックス（システムプロンプト・ツール定義）を一致させないと
  // プロンプトキャッシュが効かないため、メインターンと同じ生成設定を引き継ぐ必要がある。
  requestGenerationConfig?: GenerateContentConfig;
  /**
   * User-supplied focus directives passed to the compression side-query.
   * Appended to the system prompt as an `Additional Instructions:` block.
   * Sourced from `/compress <text>`. PreCompact hooks may further append
   * `additionalContext` via `hookSpecificOutput`; user text always comes
   * first, hook text last (matches claude-code mergeHookInstructions).
   *
   * 日本語
   * 圧縮サイドクエリに渡す、ユーザー指定の重点指示。システムプロンプトに `Additional Instructions:` ブロックとして
   * 付け足される。出所は `/compress <text>`。PreCompact フックが `hookSpecificOutput` 経由で `additionalContext` を
   * さらに追加することもある。常にユーザーのテキストが先、フックのテキストが後（claude-code の mergeHookInstructions と同じ）。
   */
  customInstructions?: string;
  /**
   * Set when the compression is triggered by an HTTP 413 request-body
   * overflow rather than a token-count overflow (#10380). The side-query
   * input then truncates oversized text/tool-result payloads so the
   * compression request can itself fit under the gateway byte limit that
   * rejected the main request.
   *
   * 日本語
   * トークン数の超過ではなく HTTP 413（リクエストボディ過大）によって圧縮が発動した場合に設定する（#10380）。
   * その場合サイドクエリの入力では大きすぎるテキスト／ツール結果のペイロードを切り詰め、圧縮リクエスト自体が
   * メインのリクエストを拒否したゲートウェイのバイト上限に収まるようにする。
   */
  requestPayloadTooLarge?: boolean;
  /**
   * Context ceiling the server itself reported when it rejected the request
   * with a context-overflow error (#13432). `contextWindowSize` is inferred
   * from the model id, which is exactly the number such an error contradicts
   * (a llama.cpp `-c 262144` endpoint serving an id that resolves to the
   * 1_000_000 catalog row). When present, reactive sizing for the main model
   * runs against the lower of the two, but only when `requestRouteKey` names
   * the route the side-query itself resolves to: the number carries no scope
   * of its own, and clamping a side-query against a ceiling reported for
   * another route or model floors the output budget at 1, which the
   * truncation guard then drops on every send (#13876). The proactive
   * threshold gate keeps using the inferred window. Omitted by callers with no
   * server-reported ceiling, which leaves sizing unchanged.
   *
   * 日本語
   * サーバーがコンテキスト超過エラーでリクエストを拒否した際に、サーバー自身が報告したコンテキスト上限（#13432）。
   * `contextWindowSize` はモデル ID から推定されたもので、まさにそのようなエラーが否定する数値である
   * （例: llama.cpp の `-c 262144` のエンドポイントが、カタログ上 1_000_000 の行に解決される ID を提供している場合）。
   * 指定されていれば、メインモデル向けの反応的なサイズ決めは両者の小さい方に対して行う。ただし `requestRouteKey` が
   * サイドクエリ自体の解決先の経路を指している場合に限る: この数値自体はスコープを持たず、別の経路やモデルについて
   * 報告された上限でサイドクエリを頭打ちにすると出力予算が 1 に張り付き、切り詰めガードが送信のたびにそれを破棄して
   * しまう（#13876）。事前のしきい値判定は引き続き推定ウィンドウを使う。サーバー報告の上限を持たない呼び出し元は
   * 省略し、その場合サイズ決めは変わらない。
   */
  observedServerCeiling?: number;
  /**
   * What `observedServerCeiling` bounds, from the wording that reported it. An
   * `'input'` bound names the prompt/input allowance (DashScope's input
   * range), not the context window, so `prompt + max_tokens <= ceiling` is not
   * the server's rule and the number must not size the output budget: the
   * slimmed estimate of a reactive run sits just under an input ceiling by
   * construction, and clamping against it floors the budget at 1, which the
   * truncation guard then drops on every send (#13876 keeps the input-side use
   * of that number). Unset or `'total'` applies the ceiling as before.
   *
   * 日本語
   * `observedServerCeiling` が何の上限かを、それを報告した文言から判断したもの。`'input'` はコンテキストウィンドウでは
   * なくプロンプト／入力の許容量（DashScope の入力範囲）を示すので、`prompt + max_tokens <= ceiling` はサーバーの
   * ルールではなく、この数値で出力予算を決めてはならない: 反応的な実行で軽量化した概算値は構造上、入力上限の
   * すぐ下に位置するため、それで頭打ちにすると予算が 1 に張り付き、切り詰めガードが送信のたびに破棄してしまう
   * （#13876 はこの数値の入力側での利用は維持している）。未設定または `'total'` なら従来どおり上限を適用する。
   */
  observedServerCeilingKind?: 'input' | 'total';
  /**
   * Route identity of the request that reported `observedServerCeiling`
   * (`Config.getModelRouteIdentity` of the send route). The ceiling is applied
   * only when the side-query resolves to the active main route
   * (`baseLlmClient.ts`'s own resolution) and this key equals that route's
   * identity; without a key the ceiling is assumed to belong to the active main
   * route — the route a between-sends caller would retry (#13876).
   *
   * 日本語
   * `observedServerCeiling` を報告したリクエストの経路識別子（送信経路の `Config.getModelRouteIdentity`）。
   * 上限は、サイドクエリがアクティブなメイン経路（`baseLlmClient.ts` 自身の解決結果）に解決され、かつこのキーが
   * その経路の識別子と等しい場合にのみ適用する。キーが無ければ、上限はアクティブなメイン経路 — 送信の合間に
   * 呼び出す側が再試行する経路 — のものとみなす（#13876）。
   */
  requestRouteKey?: string;
}

/**
 * Project active background subagent tasks into the minimal shape
 * `composePostCompactHistory` needs. `running` and `paused` are the only
 * statuses the post-compact agent might need to act on; terminal states
 * (completed / failed / cancelled) already emitted their notification XML
 * and need no reminder. Only `agent` kinds are interactive (shell and
 * monitor kinds are excluded — they don't have a send_message channel).
 *
 * Returns `[]` (not `undefined`) when the registry is absent so the
 * downstream attachment builder takes the empty-array branch and emits
 * no block, rather than treating `undefined` as a configuration error.
 *
 * 日本語
 * 実行中のバックグラウンドサブエージェントのタスクを、`composePostCompactHistory` が必要とする最小限の形に変換する。
 * 圧縮後のエージェントが対処する必要があり得るのは `running` と `paused` の状態だけである。終了状態
 * （completed / failed / cancelled）はすでに通知 XML を出しているのでリマインダーは不要。対話可能なのは `agent` 種別
 * だけである（shell と monitor 種別は send_message のチャネルを持たないので除外）。
 *
 * レジストリが無い場合は `undefined` ではなく `[]` を返す。こうすると下流の添付ビルダーは空配列の分岐に入って
 * ブロックを出さず、`undefined` を設定エラーとして扱うことがない。
 * 【補足】圧縮で会話履歴が要約に置き換わると、モデルは「どのサブエージェントが動いているか」を忘れてしまうため、
 * 圧縮後の履歴に <background-tasks> ブロックとして再提示する目的で使われる。
 */
function collectActiveSubagents(config: Config): SubagentSnapshot[] {
  const registry = config.getBackgroundTaskRegistry?.();
  if (!registry) return [];
  return registry
    .getAll()
    .filter(
      (t) =>
        t.kind === 'agent' &&
        // Only TRUE background subagents belong in a `<background-tasks>`
        // block. Foreground entries (`isBackgrounded: false`) are the
        // parent's synchronously-awaited tool call — their pending
        // functionCall is still in history and resolves through the normal
        // tool-result channel, so a reminder would mislabel them. Mirrors
        // the `getRunningBackgroundCount` filter in background-tasks.ts.
        // `<background-tasks>` ブロックに入れるのは*本当の*バックグラウンドサブエージェントだけ。フォアグラウンドの
        // エントリー（`isBackgrounded: false`）は親が同期的に待っているツール呼び出しであり、保留中の functionCall は
        // まだ履歴にあって通常のツール結果の経路で解決されるので、リマインダーを付けると誤った説明になる。
        // background-tasks.ts の `getRunningBackgroundCount` のフィルタと同じ条件。
        t.isBackgrounded &&
        (t.status === 'running' || t.status === 'paused'),
    )
    .map((t) => ({
      id: t.id,
      description: t.description,
      status: t.status as 'running' | 'paused',
      startTime: t.startTime,
    }));
}

/**
 * Compose the compression side-query system prompt: the base template,
 * optionally followed by an `Additional Instructions:` block containing
 * the user's `/compress <text>` directives and any `additionalContext`
 * returned by PreCompact hooks. Order is user-first / hook-appended so an
 * explicit user intent outranks a global hook policy when both speak.
 *
 * 日本語
 * 圧縮サイドクエリのシステムプロンプトを組み立てる: 基本テンプレートに、必要に応じて `Additional Instructions:`
 * ブロック（ユーザーの `/compress <text>` 指示と、PreCompact フックが返した `additionalContext`）を続ける。
 * 順序はユーザーが先・フックが後で、両方が指示した場合にユーザーの明示的な意図がグローバルなフック方針より優先される。
 */
function buildCompressionSystemPrompt(
  userInstructions: string | undefined,
  hookInstructions: string,
): string {
  const base = getCompressionPrompt();
  const parts: string[] = [];
  if (userInstructions && userInstructions.trim().length > 0) {
    parts.push(userInstructions.trim());
  }
  if (hookInstructions.length > 0) {
    parts.push(hookInstructions);
  }
  if (parts.length === 0) return base;
  return `${base}\n\nAdditional Instructions:\n${parts.join('\n\n')}`;
}

// 【補足】要約サイドクエリでメインチャットのプロンプトキャッシュを共有できるプロバイダーかどうか。
// 共有できる場合は「メインの履歴＋要約指示」を同じプレフィックスで送ることで、履歴部分の入力コストを
// キャッシュヒットで大幅に下げられる。Gemini/Vertex は常に可、Anthropic はキャッシュ制御が無効でなければ可、
// OpenAI 互換はプレフィックスキャッシュ対応かどうかで判定。
function supportsCompressionCacheSharing(config: Config): boolean {
  const provider = config.getContentGeneratorConfig();
  // Google GenAI prefix caching is implicit. `enableCacheControl` configures
  // explicit provider cache markers, so it must not disable Gemini/Vertex
  // cache sharing as an unrelated side effect.
  // Google GenAI のプレフィックスキャッシュは暗黙的に働く。`enableCacheControl` は明示的なプロバイダーの
  // キャッシュマーカーを設定するものなので、無関係な副作用として Gemini/Vertex のキャッシュ共有を無効にしてはならない。
  if (
    provider.authType === AuthType.USE_GEMINI ||
    provider.authType === AuthType.USE_VERTEX_AI
  ) {
    return true;
  }
  if (provider.enableCacheControl === false) return false;
  if (provider.authType === AuthType.USE_ANTHROPIC) return true;
  return supportsOpenAIPrefixCaching(provider);
}

// 【補足】要約に中身のある <state_snapshot>...</state_snapshot> が含まれるか（<analysis> を除いた後で判定）。
// 含まれなければ要約失敗とみなされる。
function hasStateSnapshot(summary: string): boolean {
  const stripped = stripAnalysisBlock(summary);
  const startTag = '<state_snapshot>';
  const start = stripped.indexOf(startTag);
  const end = stripped.indexOf('</state_snapshot>', start + startTag.length);
  return (
    start >= 0 &&
    end > start + startTag.length &&
    stripped.slice(start + startTag.length, end).trim().length > 0
  );
}

/**
 * Whether the summary was cut off inside the `<state_snapshot>` it opened.
 * Only closed `<analysis>` blocks are set aside: a snapshot often quotes the
 * compression directive, `<analysis>` tag included, and stripping from an
 * unclosed `<analysis>` to the end would take the snapshot's closing tag too.
 * The first opening tag that starts a line is the one that counts: a tag
 * named mid-sentence, before the snapshot or after it, opens nothing. The
 * cost is the opposite shape: a summary that first quotes a complete example
 * snapshot and is then cut inside its real one passes this check. The guard
 * this one extends missed that shape too.
 *
 * 日本語
 * 要約が、自分で開いた `<state_snapshot>` の中で途切れているかどうか。除外するのは閉じた `<analysis>` ブロック
 * だけ: スナップショットは `<analysis>` タグを含めて圧縮指示文を引用することがよくあり、閉じていない `<analysis>`
 * から末尾までを削ると、スナップショットの閉じタグまで消えてしまう。
 * 数えるのは行頭にある最初の開きタグ: 文の途中で名前が出てくるだけのタグは、スナップショットの前でも後でも
 * 何も開かない。代償は逆の形である: 最初に完全な例のスナップショットを引用し、その後の本物のスナップショットの
 * 中で切れた要約はこのチェックを通過してしまう。このチェックが拡張している元のガードも、その形を見逃していた。
 */
function hasUnclosedStateSnapshot(summary: string): boolean {
  const body = summary.replace(/<analysis>[\s\S]*?<\/analysis>/g, '');
  const opening = /(?:^|\n)[ \t]*<state_snapshot>/.exec(body);
  return opening !== null && !body.includes('</state_snapshot>', opening.index);
}

const STATE_SNAPSHOT_OPENING = '<state_snapshot>';

/**
 * Whether the summary ends inside the snapshot's opening tag (`<state_snap`,
 * down to a bare `<`) or right after it. A model does not stop there, so only
 * a cut can leave it, whatever the usage says. Only the text from the last
 * line's last `<` is read, so prose before the tag on its line does not hide
 * it (#15936 R5-9); a mention followed by anything (`<state_snapshot>.`)
 * is not a cut.
 *
 * 日本語
 * 要約がスナップショットの開きタグの途中（`<state_snap` から裸の `<` まで）か、その直後で終わっているかどうか。
 * モデルが自らそこで止まることは無いので、usage が何と言おうと、そうなるのは途中で切られた場合だけである。
 * 読むのは最終行の最後の `<` 以降のテキストだけなので、同じ行のタグより前の文章があっても見逃さない（#15936 R5-9）。
 * 何かが後に続く言及（`<state_snapshot>.`）は切断ではない。
 */
function endsInsideSnapshotOpening(summary: string): boolean {
  const trimmed = summary.trimEnd();
  const lastLine = trimmed.slice(trimmed.lastIndexOf('\n') + 1);
  const tail = lastLine.slice(lastLine.lastIndexOf('<'));
  return tail.startsWith('<') && STATE_SNAPSHOT_OPENING.startsWith(tail);
}

/**
 * Whether the summary ends inside a tag's name: `<cur`, `</overall_go`, or a
 * closing tag's bare `</`. A model does not stop there, so only a cut can
 * leave it, whichever tag it is and wherever it sits. The name must start
 * with a letter, so `<5ms` at the end of a sentence is not one; a finished
 * tag (`Promise<void>`, `mid-<state_snapshot>.`) is not one either. A cut
 * anywhere else, in a tag's text or right after a tag, cannot be told from
 * a summary that just ends, and is left to the stop reason this path does
 * not yet carry (#15936 R8-2).
 *
 * 日本語
 * 要約がタグ名の途中で終わっているかどうか: `<cur`、`</overall_go`、または閉じタグの裸の `</`。モデルが自らそこで
 * 止まることは無いので、どのタグでもどこにあっても、そうなるのは途中で切られた場合だけである。タグ名は英字で
 * 始まらなければならないので、文末の `<5ms` は該当しない。完結したタグ（`Promise<void>`、`mid-<state_snapshot>.`）も
 * 該当しない。それ以外の場所（タグのテキスト内やタグの直後）での切断は、単に終わっただけの要約と区別できないため、
 * この経路がまだ持っていない停止理由（stop reason）に委ねる（#15936 R8-2）。
 */
function endsInsideTag(summary: string): boolean {
  return /<\/?[A-Za-z_][\w.-]*$|<\/$/.test(summary.trimEnd());
}

// 【補足】圧縮サービス本体。状態を持たないので呼び出しごとに `new ChatCompressionService()` して使われる
// （core/llm-chat.ts、cli/src/serve/hosted-context-compression.ts）。
export class ChatCompressionService {
  // 【補足】公開エントリーポイント。withModelObservationSource() でテレメトリ上の「呼び出し元種別」を
  // 'compression' として記録しつつ、実処理 compressOwned() を実行する。
  // 戻り値の newHistory が null なら圧縮しなかった（NOOP／失敗）ことを意味し、info.compressionStatus に理由が入る。
  async compress(
    chat: LlmChat,
    opts: CompressOptions,
  ): Promise<{ newHistory: Content[] | null; info: ChatCompressionInfo }> {
    return withModelObservationSource('compression', () =>
      this.compressOwned(chat, opts),
    );
  }

  // 【補足】圧縮の実処理。大まかな流れ:
  //   1. 簡易判定（cheap gate）: 連続失敗ブレーカー、しきい値（auto）未満かどうか、スクリーンショット枚数トリガー。
  //   2. 履歴が空・1 件だけなら NOOP。
  //   3. PreCompact フックを発火（ブロックされたら手動は例外、自動は NOOP）。
  //   4. 要約対象（historyToCompress）と、圧縮後もそのまま残す末尾（retained tail）に分割。
  //   5. 入力の軽量化 → キャッシュ共有経路 or cold 経路で要約サイドクエリを実行（超過時は縮小リトライ）。
  //   6. 要約の妥当性検証（空・途中切れ・トークン数が減っていない等）。
  //   7. 圧縮後の履歴を組み立て、テレメトリ記録・onPreparedCompaction・PostCompact フック。
  // 【補足】下の `const { ... } = opts;` はオブジェクトの分割代入で、opts の各プロパティを同名のローカル変数に取り出す。
  private async compressOwned(
    chat: LlmChat,
    opts: CompressOptions,
  ): Promise<{ newHistory: Content[] | null; info: ChatCompressionInfo }> {
    const {
      promptId,
      force,
      config,
      consecutiveFailures,
      originalTokenCount,
      trigger,
      signal,
    } = opts;
    const compactTrigger = trigger ?? (force ? 'manual' : 'auto');
    // Why this compaction fired, surfaced on the COMPRESSED result so the UI
    // notice is accurate. Defaults by trigger; the gate below upgrades it to
    // 'image_overflow' when the screenshot trigger is what let it through.
    // 413-driven compactions report 'payload_overflow' so the notice (and the
    // recorded payload) doesn't claim a token overflow the request never
    // reached (#10380). The reactive 413 path is force=true, so the
    // non-forced gate below cannot overwrite this.
    // この圧縮がなぜ発動したかを、UI の通知が正確になるよう COMPRESSED（圧縮成功）の結果に載せる。既定値はきっかけ
    // （trigger）から決め、下の判定でスクリーンショットトリガーが通過理由だった場合は 'image_overflow' に格上げする。
    // 413 起因の圧縮は 'payload_overflow' と報告し、通知（と記録されるペイロード）が、リクエストが実際には達していない
    // トークン超過を主張しないようにする（#10380）。反応的な 413 経路は force=true なので、下の非強制判定がこれを
    // 上書きすることはない。
    // 【補足】三項演算子のネスト: payload 超過 → 'payload_overflow'、手動 → 'manual'、それ以外 → 'token_limit'。
    let triggerReason: CompactionTriggerReason = opts.requestPayloadTooLarge
      ? 'payload_overflow'
      : compactTrigger === 'manual'
        ? 'manual'
        : 'token_limit';
    const chatCompressionSettings = config.getChatCompression();
    const slimmingConfig = resolveSlimmingConfig(chatCompressionSettings);
    const tuning = resolveCompactionTuning(chatCompressionSettings);
    const contentGeneratorConfig = config.getContentGeneratorConfig();
    const contextLimit =
      contentGeneratorConfig.contextWindowSize ?? DEFAULT_TOKEN_LIMIT;

    // Cheap gates first — these don't need the curated history. Forward
    // originalTokenCount on NOOP (matching the threshold-gate branch below)
    // so telemetry consumers can distinguish "breaker tripped at N tokens"
    // from "session has zero tokens".
    // まず安価な判定から — これらは整形済み履歴を必要としない。NOOP の場合も（下のしきい値判定の分岐と同様に）
    // originalTokenCount をそのまま返し、テレメトリの利用者が「N トークンの時点でブレーカーが作動した」と
    // 「セッションのトークンが 0」を区別できるようにする。
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES && !force) {
      return {
        newHistory: null,
        info: {
          originalTokenCount,
          newTokenCount: originalTokenCount,
          compressionStatus: CompressionStatus.NOOP,
        },
      };
    }

    if (!force) {
      // Thresholds run against the FULL window: the send-path output clamp
      // guarantees `prompt + max_tokens ≤ window`, so no output budget needs
      // to be reserved out of the window here (this replaced the
      // #5957/#6266 reservedOutputTokens machinery).
      // しきい値はウィンドウ*全体*に対して判定する: 送信経路の出力の頭打ちが `prompt + max_tokens ≤ window` を
      // 保証するので、ここでウィンドウから出力予算を予約しておく必要はない（これが #5957/#6266 の
      // reservedOutputTokens の仕組みを置き換えた）。
      const { auto } = computeThresholds(
        contextLimit,
        config.getAutoCompactThreshold(),
      );
      // Order of preference for the effective-token estimate:
      //   1. Caller already computed it (sendMessageStream hard-tier rescue)
      //   2. Compute it here from history + pending user message
      //   3. Fall back to the raw API-reported count
      // Path 1 avoids a second `getHistoryShallow(true)` clone per send when
      // sendMessageStream already paid for one. (R1.3 / R1.4)
      //
      // 日本語
      // 実効トークン数の見積もりに使う値の優先順位:
      //   1. 呼び出し元が計算済み（sendMessageStream の hard 段階による救済）
      //   2. 履歴＋送信待ちユーザーメッセージからここで計算
      //   3. API が報告した生の数にフォールバック
      // 1 の経路により、sendMessageStream がすでに `getHistoryShallow(true)` のコピーを作っている場合に、
      // 送信ごとに 2 度目のコピーを作らずに済む（R1.3 / R1.4）。
      const pendingUserMessage = opts.pendingUserMessage;
      const effectiveTokens =
        opts.precomputedEffectiveTokens !== undefined
          ? opts.precomputedEffectiveTokens
          : pendingUserMessage
            ? estimatePromptTokens(
                chat.getHistoryShallow(true),
                pendingUserMessage,
                originalTokenCount,
                // lastOutputTokenCount is unavailable here. The common
                // sendMessageStream path passes precomputedEffectiveTokens,
                // which already includes the chat's previous output tokens.
                // lastOutputTokenCount はここでは得られない。よくある sendMessageStream の経路は、チャットの
                // 前回の出力トークンをすでに含んだ precomputedEffectiveTokens を渡してくる。
                0,
                slimmingConfig.imageTokenEstimate,
              )
            : originalTokenCount;
      if (effectiveTokens < auto) {
        // Screenshot-overflow trigger: even below the token threshold,
        // compact once tool-returned images accumulate past the configured
        // count, so tool-driven visual sessions don't drown the model in stale
        // screenshots. Only counted in the would-be-NOOP path and only when
        // enabled, so the common case pays nothing. Counts NESTED tool media
        // only (countToolResponseImages), not user-pasted top-level images.
        // スクリーンショット超過トリガー: トークンしきい値未満でも、ツールが返した画像が設定枚数を超えて溜まったら
        // 一度圧縮し、ツール主導の視覚的なセッションでモデルが古いスクリーンショットに埋もれないようにする。
        // NOOP になりそうな経路で、かつ有効な場合にだけ数えるので、通常のケースでは負担は無い。
        // 数えるのはツールのネストされたメディア（countToolResponseImages）だけで、ユーザーが貼り付けた
        // トップレベルの画像は数えない。
        const screenshotOverflow =
          tuning.enableScreenshotTrigger &&
          countToolResponseImages(chat.getHistoryShallow(true)) >=
            tuning.screenshotTriggerThreshold;
        if (!screenshotOverflow) {
          debugLogger.debug(
            `[compaction] cheap-gate NOOP: effectiveTokens=${effectiveTokens}, ` +
              `auto=${auto}, contextLimit=${contextLimit}`,
          );
          return {
            newHistory: null,
            info: {
              originalTokenCount,
              newTokenCount: originalTokenCount,
              compressionStatus: CompressionStatus.NOOP,
            },
          };
        }
        // Below the token threshold but the screenshot trigger fired.
        // トークンしきい値未満だが、スクリーンショットトリガーが発動した。
        triggerReason = 'image_overflow';
      }
    }

    // Compression reads existing history plus any pending tool result while
    // preparing the side-query payload. Avoid `getHistory(true)` here: long
    // tool-heavy sessions can make a defensive deep clone larger than the
    // remaining V8 heap headroom at exactly the moment compaction is trying to
    // reduce memory pressure.
    // 圧縮は、サイドクエリのペイロードを準備する間、既存の履歴と保留中のツール結果を読む。ここで `getHistory(true)` は
    // 使わない: ツールを多用する長いセッションでは、防御的なディープコピーが V8 ヒープの残り容量より大きくなり得る —
    // しかもそれは、まさに圧縮がメモリ負荷を減らそうとしている瞬間である。
    // 【補足】getHistoryShallow はシャローコピー（配列だけ複製し要素は共有）なので、要素を書き換えないこと。
    const curatedHistory = chat.getHistoryShallow(true);
    if (curatedHistory.length === 0) {
      return {
        newHistory: null,
        info: {
          originalTokenCount,
          newTokenCount: originalTokenCount,
          compressionStatus: CompressionStatus.NOOP,
        },
      };
    }

    // Guard: need at least a user+model pair for a meaningful summary.
    // This runs BEFORE the PreCompact hook fires — a hook with side effects
    // (transcript dump, external notification) shouldn't be triggered for
    // a session we're about to NOOP on anyway.
    // ガード: 意味のある要約には少なくとも user と model の 1 組が必要。これは PreCompact フックの発火*前*に行う —
    // 副作用のあるフック（トランスクリプトの書き出し、外部通知）を、どうせ NOOP にするセッションのために
    // 発動させるべきではない。
    if (curatedHistory.length < 2) {
      return {
        newHistory: null,
        info: {
          originalTokenCount,
          newTokenCount: originalTokenCount,
          compressionStatus: CompressionStatus.NOOP,
        },
      };
    }

    // Fire PreCompact hook before compression begins. Pass any user-supplied
    // `/compress` instructions so hook scripts can read / log / amend them
    // via `hookSpecificOutput.additionalContext`. The aggregator concatenates
    // additionalContext across all hooks with '\n' separators.
    // 圧縮開始前に PreCompact フックを発火する。ユーザー指定の `/compress` 指示を渡し、フックのスクリプトが
    // `hookSpecificOutput.additionalContext` を通じてそれを読む／記録する／補足できるようにする。
    // 集約処理は全フックの additionalContext を '\n' 区切りで連結する。
    let hookExtraInstructions = '';
    let hookBlockReason: string | undefined;
    const hookSystem = config.getHookSystem();
    if (hookSystem) {
      const preCompactTrigger =
        compactTrigger === 'manual'
          ? PreCompactTrigger.Manual
          : PreCompactTrigger.Auto;
      try {
        const result = await hookSystem.firePreCompactEvent(
          preCompactTrigger,
          opts.customInstructions ?? '',
          signal,
        );
        if (result?.isBlockingDecision()) {
          hookBlockReason = result.getEffectiveReason();
        }
        // `getAdditionalContext()` sanitises (`<`/`>` → `&lt;`/`&gt;`) so a
        // hook can't inject XML structure into the summary prompt. Mirrors
        // every other call-site in this repo (toolHookTriggers, agent.ts,
        // client.ts) — keep it consistent.
        // `getAdditionalContext()` は無害化（`<`/`>` → `&lt;`/`&gt;`）を行うので、フックが要約プロンプトに
        // XML 構造を注入することはできない。このリポジトリの他の呼び出し箇所（toolHookTriggers、agent.ts、
        // client.ts）すべてと同じ — 一貫性を保つこと。
        const merged = result?.getAdditionalContext();
        if (merged && merged.trim().length > 0) {
          // Cap like the user-text path: an unbounded hook payload would
          // otherwise bypass MAX_COMPRESS_INSTRUCTIONS_CHARS and inflate the
          // side-query prompt past a recoverable size.
          // ユーザーテキストの経路と同様に上限を設ける: さもないと無制限のフックペイロードが
          // MAX_COMPRESS_INSTRUCTIONS_CHARS を迂回し、サイドクエリのプロンプトを回復不能なサイズまで膨らませてしまう。
          hookExtraInstructions = merged
            .trim()
            .slice(0, MAX_HOOK_INSTRUCTIONS_CHARS);
        }
      } catch (err) {
        if (hookSystem.isManaged()) throw err;
        config.getDebugLogger().warn(`PreCompact hook failed: ${err}`);
      }
    }
    if (hookBlockReason !== undefined) {
      // A manual compaction reports the hook's reason to whoever asked for
      // it; an automatic one is skipped without counting as a failure.
      // 手動の圧縮では、フックの理由を要求者に伝える（例外を投げる）。自動の圧縮は失敗として数えずにスキップする。
      if (compactTrigger === 'manual') {
        throw new Error(
          `Compaction was blocked by a PreCompact hook: ${hookBlockReason}`,
        );
      }
      config
        .getDebugLogger()
        .warn(`PreCompact hook blocked compaction: ${hookBlockReason}`);
      return {
        newHistory: null,
        info: {
          originalTokenCount,
          newTokenCount: originalTokenCount,
          compressionStatus: CompressionStatus.NOOP,
          hookBlockReason,
        },
      };
    }

    // A tool result is still pending when automatic compaction runs before
    // sendMessageStream commits the current user turn to chat history. Include
    // it in the side-query so Anthropic-compatible providers see it immediately
    // after the preceding tool_use block.
    // 自動圧縮が、sendMessageStream が現在のユーザーターンをチャット履歴へ確定する前に走る場合、ツール結果は
    // まだ保留中である。それをサイドクエリに含め、Anthropic 互換のプロバイダーが直前の tool_use ブロックの直後に
    // それを見られるようにする。
    // 【補足】`!!x` は値を真偽値に変換するイディオム（Java の `x != null` に近い）。
    const pendingToolResult = opts.pendingUserMessage?.parts?.some(
      (part) => !!part.functionResponse,
    );
    // With no pending functionResponse to pair with it, a trailing
    // model[functionCall] (e.g. a restored ask_user_question preserved by
    // startChat) would put `model[functionCall] → user[directive]` on the
    // wire — the shape the API rejects. Strip it like the manual-trigger
    // strip below; the preserved call stays in chat history untouched.
    // 対になる保留中の functionResponse が無いと、末尾の model[functionCall]（startChat が保持した、復元済みの
    // ask_user_question など）によって `model[functionCall] → user[指示文]` という形で送信されてしまう —
    // これは API が拒否する形である。下の手動トリガー時の除去と同様にそれを取り除く。保持された呼び出し自体は
    // チャット履歴にそのまま残る。
    const lastCurated = curatedHistory[curatedHistory.length - 1];
    const sideQueryBase =
      !pendingToolResult &&
      lastCurated?.role === 'model' &&
      lastCurated.parts?.some((part) => !!part.functionCall)
        ? curatedHistory.slice(0, -1)
        : curatedHistory;
    const pendingHistory = pendingToolResult ? [opts.pendingUserMessage!] : [];
    // Keep raw pending input intact for replay and compression checkpoints.
    // 再送と圧縮チェックポイントのために、保留中の生の入力は手を付けずに保つ。
    // 【補足】以下は「圧縮後もそのまま残す末尾（retained tail）」の決定処理。直近のプロンプトとその応答を
    // 要約せずに残すことで、圧縮直後のモデルが直前のやり取りを正確に把握できる。413 超過・画像超過時は残さない。
    const visiblePendingHistory = config.getAutoMemoryContext?.()
      ? pendingHistory
      : withoutAutoMemorySnapshots(pendingHistory);
    const candidateTailStart =
      opts.requestPayloadTooLarge || triggerReason === 'image_overflow'
        ? undefined
        : findRetainedCompactionTail(curatedHistory, visiblePendingHistory[0]);
    const candidateTail =
      candidateTailStart === undefined
        ? []
        : curatedHistory.slice(candidateTailStart);
    const history = candidateTail.length > 0 ? chat.getHistoryShallow() : [];
    const responseIndex = history.findLastIndex(
      (entry) => entry.role === 'model',
    );
    // Coalesced user entries can lose a following prompt's identity.
    // 結合されたユーザーエントリーでは、後続のプロンプトの識別子（prompt id）が失われることがある。
    // 【補足】整形済み履歴の末尾が、生の履歴の「最後の model 応答以降」と完全一致するか（isDeepStrictEqual は深い比較）を確認する。
    const tailMatches =
      responseIndex >= 0 &&
      isDeepStrictEqual(history.slice(responseIndex), candidateTail);
    let retainedPromptId = candidateTail[0]
      ? getApiHistoryPromptId(candidateTail[0])
      : undefined;
    if (candidateTail.length > 0 && !retainedPromptId) {
      // Curation coalesces adjacent user entries and can lose the newer
      // prompt identity. Resolve ownership from the raw history instead.
      // 整形処理は隣接するユーザーエントリーを結合するため、新しい方のプロンプト識別子が失われることがある。
      // 代わりに生の履歴からどのプロンプトに属するかを解決する。
      const responseMatches =
        tailMatches && history[responseIndex - 1]?.role !== 'model';
      for (
        let index = responseMatches ? responseIndex - 1 : -1;
        index >= 0;
        index--
      ) {
        const entry = history[index];
        retainedPromptId = getApiHistoryPromptId(entry);
        if (
          retainedPromptId ||
          (entry.role === 'user' &&
            !entry.parts?.some((part) => part.functionResponse))
        ) {
          break;
        }
      }
    }
    // Bound the *whole* operation, including results not yet committed to
    // history. Never slice a tool call away from its result to fit a budget.
    // まだ履歴に確定していない結果も含めて、操作*全体*のサイズに上限を設ける。予算に収めるためにツール呼び出しを
    // その結果から切り離すことは決してしない。
    // 【補足】残す末尾のトークン数が min(出力上限, ウィンドウの 1/5) 以下のときだけ末尾を保持する。
    const preserveTail =
      candidateTail.length > 0 &&
      tailMatches &&
      retainedPromptId !== undefined &&
      estimateContentTokens(
        [...candidateTail, ...visiblePendingHistory],
        slimmingConfig.imageTokenEstimate,
      ) <= Math.min(COMPACT_MAX_OUTPUT_TOKENS, contextLimit / 5);
    const retainedTail = preserveTail ? candidateTail : [];
    if (preserveTail) markApiHistoryPrompt(retainedTail[0], retainedPromptId);
    const originalHistoryTokenCount =
      originalTokenCount +
      (preserveTail ? (opts.unaccountedOutputTokens ?? 0) : 0);
    const historyToSummarize = preserveTail
      ? curatedHistory.slice(0, candidateTailStart)
      : [...sideQueryBase, ...visiblePendingHistory];
    const sideQueryHistory =
      withoutCompactionTranscriptHint(historyToSummarize);
    const summaryHistoryChanged = historyToSummarize !== sideQueryHistory;
    const pendingToolResultTokenCount = estimateContentTokens(
      visiblePendingHistory,
      slimmingConfig.imageTokenEstimate,
    );

    // Lazy: the cold fallback input is slimmed on demand. The original
    // history keeps its media: the shared request needs it for cache-prefix
    // identity, and the post-compact image restoration block reads it
    // afterwards.
    // 遅延評価: cold 経路のフォールバック用入力は必要になった時点で軽量化する。元の履歴はメディアを保持したままにする:
    // 共有リクエストはキャッシュのプレフィックス一致のためにそれを必要とし、圧縮後の画像復元ブロックも後でそれを読む。
    // 【補足】`ReturnType<typeof slimCompactionInput>` は「関数の戻り値の型」を取り出す型演算（ユーティリティ型）。
    let coldInput: ReturnType<typeof slimCompactionInput> | undefined;
    const getColdInput = () => {
      coldInput ??= slimCompactionInput(
        sideQueryHistory,
        undefined,
        opts.requestPayloadTooLarge
          ? {
              maxTextChars: PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP,
              stripUnsignedThoughts: true,
            }
          : { stripUnsignedThoughts: true },
      );
      return coldInput;
    };

    // Hoist the system prompt so the guard can include it in the estimate.
    // 下のガードが見積もりにシステムプロンプトを含められるよう、先に組み立てておく。
    const systemInstruction = buildCompressionSystemPrompt(
      opts.customInstructions,
      hookExtraInstructions,
    );

    // Guard: if the compaction model's context window is too small for the
    // slimmed payload, fall back to the main model for this compression only.
    // Coalesce to the main model so an undefined getCompactionModel() (e.g.
    // validation failure) never leaks to the fast model via resolveDefaultModel.
    // ガード: 圧縮用モデルのコンテキストウィンドウが軽量化後のペイロードに対して小さすぎる場合、この圧縮に限り
    // メインモデルにフォールバックする。getCompactionModel() が undefined（検証失敗など）でも resolveDefaultModel 経由で
    // 高速モデル（fast model）に漏れないよう、メインモデルで補う。
    let effectiveCompactionModel =
      config.getCompactionModel?.() ?? config.getModel();
    let compactionWarning: string | undefined;
    // Shared estimate of the slimmed side-query payload (history + system
    // instruction), memoized and lazy: the cache-sharing path must not pay
    // for slimming. The compaction-model guard adds the output reserve as
    // its third term; the budget clamp adds the directive — keeping the
    // leading terms in one place so the two checks cannot drift.
    // 軽量化したサイドクエリのペイロード（履歴＋システム指示）の共有見積もり。メモ化かつ遅延評価: キャッシュ共有経路が
    // 軽量化のコストを払わずに済むようにする。圧縮モデルのガードは 3 項目として出力予約を足し、予算の頭打ち処理は
    // 指示文を足す — 先頭の項を 1 か所にまとめ、2 つのチェックがずれないようにしている。
    let cachedColdInputEstimate: number | undefined;
    const getColdInputEstimate = () =>
      (cachedColdInputEstimate ??=
        estimateContentTokens(
          getColdInput().slimmedHistory,
          slimmingConfig.imageTokenEstimate,
        ) + Math.ceil(systemInstruction.length / CHARS_PER_TOKEN));
    // Window of a distinct compaction model this guard keeps for the
    // side-query (issue #7960). Left unset when the side-query runs on the
    // main model, whose window `budgetWindow` then comes from below.
    // このガードがサイドクエリのために保持する、別の圧縮モデルのウィンドウ（issue #7960）。サイドクエリがメインモデルで
    // 動く場合は未設定のままで、そのときの `budgetWindow` は下で決まる。
    let compactionModelWindow: number | undefined;
    // Which route a selector is actually sent on: `runSideQuery` forwards it
    // to the send layer, where `resolveForModel` hands back the main content
    // generator on exactly these terms (baseLlmClient.ts:861-871) — the
    // resolved model is the main one, a spelled authType is the main one, and
    // the `\0` endpoint pin matches the main base URL. That normalization is
    // the only thing that makes `openai:test-model` and `test-model` one
    // route; comparing route keys never would, because
    // `resolvedModelIdentity` passes the model half through verbatim.
    // セレクター（モデル指定文字列）が実際にどの経路で送信されるか: `runSideQuery` はそれを送信層へ渡し、そこで
    // `resolveForModel` がまさに次の条件でメインのコンテンツジェネレーターを返す（baseLlmClient.ts:861-871）—
    // 解決後のモデルがメインのもの、明示された authType がメインのもの、`\0` によるエンドポイント固定がメインの
    // ベース URL と一致。`openai:test-model` と `test-model` を同じ経路とみなせるのはこの正規化だけである。
    // 経路キー同士の比較では決してそうならない。`resolvedModelIdentity` はモデル部分をそのまま通すため。
    // 【補足】セレクターの形式は "authType:modelId\0baseUrl"（\0 以降は省略可）。split('\0') で分解している。
    const onMainRoute = (selector: string) => {
      const [model, pin] = selector.split('\0');
      const resolved = resolveModelId(model, buildModelIdContext(config));
      return (
        (resolved?.modelId ?? model) === config.getModel() &&
        (!resolved?.authType ||
          resolved.authType === contentGeneratorConfig.authType) &&
        (pin === undefined || pin === contentGeneratorConfig.baseUrl)
      );
    };
    // Only check the window when the side-query is not on the main route —
    // warning about the main model being "too small" is confusing when no
    // compaction model was explicitly configured, and an equivalent
    // picker-saved selector (provider-qualified or endpoint-pinned) IS the
    // main route: the shared path posts the history unslimmed, so the guard
    // must not pay for the slimming estimate either.
    // サイドクエリがメイン経路でない場合にだけウィンドウを確認する — 圧縮モデルが明示的に設定されていないのに
    // メインモデルが「小さすぎる」と警告するのは紛らわしく、また同等のピッカー保存セレクター（プロバイダー修飾付きや
    // エンドポイント固定付き）はメイン経路*そのもの*である: 共有経路は履歴を軽量化せずに送るので、ガードも軽量化の
    // 見積もりコストを払ってはならない。
    if (!onMainRoute(effectiveCompactionModel)) {
      // getCompactionModel() may carry the picker's endpoint pin as
      // `authType:id\0<declaredBaseUrl>` (#12760); measure the window of the
      // entry the request is actually routed to, not the first same-id row.
      // The suffix is the *declared* baseUrl, so compare `registryBaseUrl`,
      // not the effective `baseUrl` the registry fills with a default.
      // getCompactionModel() はピッカーのエンドポイント固定を `authType:id\0<宣言された baseUrl>` の形で持つことがある
      // （#12760）。同じ ID の最初の行ではなく、リクエストが実際に送られるエントリーのウィンドウを測る。
      // 接尾辞は*宣言された* baseUrl なので、レジストリが既定値で埋める実効の `baseUrl` ではなく `registryBaseUrl` と比較する。
      const [compactionSelector, compactionEndpoint] =
        effectiveCompactionModel.split('\0');
      const resolved = resolveModelId(compactionSelector);
      if (resolved) {
        const models = resolved.authType
          ? config.getAllConfiguredModels([resolved.authType])
          : config.getAllConfiguredModels();
        const sameId = models.filter((m) => m.id === resolved.modelId);
        const entry =
          (compactionEndpoint
            ? sameId.find((m) => m.registryBaseUrl === compactionEndpoint)
            : undefined) ?? sameId[0];
        const window = entry?.contextWindowSize;
        // Include the system prompt and the output reserve: providers check
        // prompt + max_tokens <= window, so all three terms count.
        // システムプロンプトと出力予約も含める: プロバイダーは prompt + max_tokens <= window を確認するので、3 項すべてが効く。
        const slimmedTokenEstimate =
          getColdInputEstimate() + COMPACT_MAX_OUTPUT_TOKENS;
        if (window && window > 0 && slimmedTokenEstimate > window) {
          compactionWarning =
            `Compaction model "${resolved.modelId}" context window ` +
            `(${window.toLocaleString()} tokens) is too small for the current ` +
            `payload (~${slimmedTokenEstimate.toLocaleString()} tokens); ` +
            `using the main model for this compression.`;
          config
            .getDebugLogger()
            .warn(`[chat-compression] ${compactionWarning}`);
          effectiveCompactionModel = config.getModel();
        } else if (window && window > 0) {
          compactionModelWindow = window;
        }
      }
    }

    // Re-read after the guard so a window-forced downgrade to the main model
    // counts as the main route.
    // ウィンドウ不足によるメインモデルへの格下げもメイン経路として数えるよう、ガードの後で読み直す。
    const sideQueryOnMainRoute = onMainRoute(effectiveCompactionModel);
    // The provider the side-query is sent on, whose convention says whether
    // its output count already holds the reasoning. A selector that names no
    // provider resolves within the main one.
    // サイドクエリの送信先プロバイダー。出力トークン数に推論（reasoning）分がすでに含まれるかどうかは、
    // そのプロバイダーの慣例で決まる。プロバイダーを指定しないセレクターはメインのプロバイダー内で解決される。
    const compactionAuthType = sideQueryOnMainRoute
      ? contentGeneratorConfig.authType
      : (resolveModelId(
          effectiveCompactionModel.split('\0')[0],
          buildModelIdContext(config),
        )?.authType ?? contentGeneratorConfig.authType);
    // The server-reported ceiling is scoped to the route that reported it
    // (#13876): it is evidence about the endpoint and model the rejected
    // request targeted, and nothing more. A per-turn model override, or a
    // distinct compaction model, sends the side-query somewhere that number
    // never described, and clamping there floors the output budget at 1 —
    // which the truncation guard below then drops on every send, with `force`
    // bypassing the failure breaker, so the session can never compact.
    // `contextLimit` is inferred from the model id, precisely the number such
    // an error contradicts, so when the routes do match the lower of the two
    // governs reactive sizing (#13432). Scoped to the reactive sites only
    // (`budgetWindow`, `sharedRequestFits`); the proactive threshold gate above
    // kept running against the full inferred window. Only a bound the server
    // stated on the window may size one: its input-bound wording holds the
    // prompt to a limit `prompt + max_tokens` is allowed to exceed, and
    // applying it here floors the output budget at 1 for every slimmed
    // estimate that sits just under it, dropping the summary on every send
    // (#13876).
    //
    // 日本語
    // サーバーが報告した上限は、それを報告した経路に限定される（#13876）: それは拒否されたリクエストが対象とした
    // エンドポイントとモデルについての証拠であり、それ以上のものではない。ターン単位のモデル上書きや別の圧縮モデルは、
    // その数値が一度も表していない場所へサイドクエリを送る。そこで頭打ちにすると出力予算が 1 に張り付き、下の
    // 切り詰めガードが送信のたびにそれを破棄し、しかも `force` が失敗ブレーカーを迂回するので、セッションは永遠に
    // 圧縮できなくなる。`contextLimit` はモデル ID から推定された、まさにそのエラーが否定する数値なので、経路が一致する
    // 場合は両者の小さい方が反応的なサイズ決めを支配する（#13432）。適用範囲は反応的な箇所（`budgetWindow`、
    // `sharedRequestFits`）だけで、上の事前のしきい値判定は推定ウィンドウ全体に対して動き続ける。サイズ決めに使えるのは
    // サーバーがウィンドウについて述べた上限だけ: 入力側の上限という文言は、`prompt + max_tokens` が超えてよい制限を
    // プロンプトに課すものであり、ここで適用すると、そのすぐ下に位置するすべての軽量化済み見積もりで出力予算が 1 に
    // 張り付き、送信のたびに要約が破棄されてしまう（#13876）。
    const reactiveContextCeiling =
      opts.observedServerCeiling &&
      opts.observedServerCeilingKind !== 'input' &&
      sideQueryOnMainRoute &&
      (opts.requestRouteKey === undefined ||
        opts.requestRouteKey === config.getModelRouteIdentity())
        ? Math.min(contextLimit, opts.observedServerCeiling)
        : contextLimit;
    // Window the output budget clamps against: on the main route it is the
    // main model's window, capped at any server-reported ceiling (#13432) — a
    // registry entry resolved for that same model on that same route is the
    // same window. When the side-query is routed elsewhere, the receiving
    // model's own window governs (#7960).
    // 出力予算を頭打ちにする基準のウィンドウ: メイン経路ではメインモデルのウィンドウを、サーバー報告の上限があれば
    // それで制限したもの（#13432）— 同じ経路・同じモデルについて解決したレジストリのエントリーは同じウィンドウである。
    // サイドクエリが別の経路に送られる場合は、受け取るモデル自身のウィンドウが支配する（#7960）。
    const budgetWindow = sideQueryOnMainRoute
      ? reactiveContextCeiling
      : (compactionModelWindow ?? contextLimit);

    // 【補足】signal が無い場合は、決して中断されないダミーの AbortController のシグナルを使う。
    const abortSignal = signal ?? new AbortController().signal;
    abortSignal.throwIfAborted();
    // The output budget runColdCompression requests: the fixed ceiling
    // clamped to the receiving model's remaining window (issue #7960).
    // Hoisted because the truncation guard below compares the reported
    // output count against it.
    // runColdCompression が要求する出力予算: 固定の上限を、受け取るモデルの残りウィンドウで頭打ちにしたもの（issue #7960）。
    // 下の切り詰めガードが報告された出力数とこれを比較するので、外側のスコープに置いている。
    let coldOutputBudget = COMPACT_MAX_OUTPUT_TOKENS;
    // The window that request was sized against, which the snapshot check
    // below compares its reported usage with.
    // そのリクエストのサイズ決めに使ったウィンドウ。下のスナップショットのチェックが、報告された使用量とこれを比較する。
    let coldWindow = budgetWindow;
    // Set once the cold request is reduced to fit: its usage then no longer
    // describes the history it replaces.
    // cold リクエストを収まるよう縮小したら true にする: その場合の使用量は、置き換え対象の履歴をもう表さない。
    let coldInputReduced = false;
    const fixedColdTokens =
      Math.ceil(systemInstruction.length / CHARS_PER_TOKEN) +
      Math.ceil(COMPRESSION_REQUEST_DIRECTIVE.length / CHARS_PER_TOKEN);
    const estimateColdRequest = (history: Content[]) =>
      estimateContentTokens(history, slimmingConfig.imageTokenEstimate) +
      fixedColdTokens;
    // Clamp the output budget to the receiving model's remaining window so
    // `prompt + max_tokens <= window` holds even on small-window
    // deployments (issue #7960). A retry carries the budget it was sized with.
    // ウィンドウの小さい環境でも `prompt + max_tokens <= window` が成り立つよう、出力予算を受け取るモデルの
    // 残りウィンドウで頭打ちにする（issue #7960）。リトライでは、サイズ決め時の予算をそのまま引き継ぐ。
    const initialSizing: ColdRequestSizing = { window: budgetWindow };
    const coldBudgetFor = (
      history: Content[],
      sizing: ColdRequestSizing = initialSizing,
    ) =>
      sizing.outputTokens ??
      computeCompactionOutputBudget(
        estimateColdRequest(history),
        sizing.window,
      );
    // The request reduced to fit (#9455): every text part, tool output,
    // tool-call argument and message alike, is cut to the payload-overflow
    // cap (#10380), and no turn is dropped.
    // 収まるよう縮小したリクエスト（#9455）: テキスト part、ツール出力、ツール呼び出しの引数、メッセージのいずれも
    // ペイロード超過時の上限（#10380）に切り詰め、ターンは 1 つも削除しない。
    const reduceColdInput = (): Content[] =>
      opts.requestPayloadTooLarge
        ? getColdInput().slimmedHistory
        : slimCompactionInput(sideQueryHistory, undefined, {
            maxTextChars: PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP,
            stripUnsignedThoughts: true,
          }).slimmedHistory;
    // A context-length rejection means the estimate ran low for this request.
    // The one retry is sized from the local estimate alone. The rejection's
    // prose is read only for a window it states, which can only make the
    // retry smaller: a self-hosted server's window can be below the one
    // configured. A provider's count of the rejected prompt is not read: its
    // wordings differ by provider, one error can carry several attempts, and
    // a misread count sized the retry wrongly (#15936 round 5). The retry is
    // the reduced request, or the rejected one when the reduction cuts
    // nothing, with an output budget held to the reserve, since the estimate
    // that sized the rejected request has just run low. It is sent when it
    // asks for less than the rejected request and its estimate leaves room
    // in the window, the test the first send passes.
    //
    // 日本語
    // コンテキスト長による拒否は、このリクエストについて見積もりが少なすぎたことを意味する。1 回だけのリトライは
    // ローカルの見積もりだけでサイズを決める。拒否メッセージの文章からは、そこに記されたウィンドウだけを読む。
    // それはリトライを小さくする方向にしか働かない: セルフホストのサーバーのウィンドウは設定値より小さいことがある。
    // 拒否されたプロンプトについてプロバイダーが報告した数は読まない: 文言はプロバイダーごとに異なり、1 つのエラーが
    // 複数の試行を含むこともあり、読み違えた数でリトライのサイズを誤ったことがある（#15936 round 5）。
    // リトライするのは縮小したリクエスト（縮小で何も削れなければ拒否されたもの）で、出力予算は予約分までに抑える。
    // 拒否されたリクエストのサイズを決めた見積もりはちょうど足りなかったばかりだからである。リトライは、拒否された
    // リクエストより要求が小さく、かつ見積もりでウィンドウに余地がある場合（最初の送信が通過した条件）に送信する。
    const shrinkAfterOverflow = (
      error: unknown,
      rejected: Content[],
    ): OverflowRetry => {
      if (!isContextLengthExceededError(error)) return { kind: 'none' };
      const window = Math.min(budgetWindow, ...statedContextWindows(error));
      const reduced = reduceColdInput();
      const inputShrinks =
        estimateColdRequest(reduced) < estimateColdRequest(rejected);
      const history = inputShrinks ? reduced : rejected;
      const room =
        window - estimateColdRequest(history) - COMPACTION_BUDGET_SAFETY_MARGIN;
      const outputTokens = Math.min(compactionOutputReserve(window), room);
      if (room < 1 || (!inputShrinks && outputTokens >= coldOutputBudget)) {
        return { kind: 'too-large' };
      }
      return { kind: 'retry', history, sizing: { window, outputTokens } };
    };
    // 【補足】cold 経路の要約サイドクエリを実行する（Promise を返す）。メインチャットとは独立したリクエストとして、
    // 要約用システムプロンプト＋（軽量化した）履歴＋指示文を送る。
    const runColdCompression = (
      history: Content[],
      sizing: ColdRequestSizing,
    ) => {
      coldOutputBudget = coldBudgetFor(history, sizing);
      coldWindow = sizing.window;
      if (coldOutputBudget < COMPACT_MAX_OUTPUT_TOKENS) {
        config
          .getDebugLogger()
          .debug(
            `[chat-compression] output budget clamped to ${coldOutputBudget} ` +
              `(estimated input ${estimateColdRequest(history)}, ` +
              `effectiveWindow ${sizing.window}, ` +
              `ceiling ${opts.observedServerCeiling ?? 'none'})`,
          );
      }
      return runSideQuery(config, {
        purpose: 'chat-compression',
        skipOutputLanguagePreference: true,
        model: effectiveCompactionModel,
        // Compression uses the compaction model (config.getCompactionModel?.()) to reduce cost.
        // Falls back to the main model if not set or if the payload exceeds the
        // compaction model's context window.
        // See https://github.com/QwenLM/qwen-code/issues/5956
        // Stream so a slow compression inference keeps the HTTP connection alive.
        // Non-streaming returns no bytes until the whole summary is generated, so
        // behind a BFF gateway with a short `proxy_read_timeout` a long inference
        // is killed with a 504 (surfaced as a 422) mid-compression, breaking the
        // session. See https://github.com/QwenLM/qwen-code/issues/5861.
        // 圧縮はコスト削減のため圧縮用モデル（config.getCompactionModel?.()）を使う。未設定の場合や、ペイロードが
        // 圧縮用モデルのコンテキストウィンドウを超える場合はメインモデルにフォールバックする。
        // https://github.com/QwenLM/qwen-code/issues/5956 参照。
        // 遅い圧縮推論でも HTTP 接続が保たれるようストリーミングする。非ストリーミングでは要約全体が生成されるまで
        // 1 バイトも返らないので、`proxy_read_timeout` が短い BFF ゲートウェイの背後では、長い推論が圧縮の途中で
        // 504（422 として表面化）により打ち切られ、セッションが壊れる。https://github.com/QwenLM/qwen-code/issues/5861 参照。
        stream: true,
        // Best-effort: failures fall back to NOOP and the next turn re-triggers
        // compression anyway, so don't burn 7 retries blocking the user mid-turn.
        // ベストエフォート: 失敗しても NOOP にフォールバックし、どのみち次のターンで圧縮が再発動するので、
        // ターンの途中でユーザーを待たせて 7 回もリトライを浪費しない。
        maxAttempts: 1,
        systemInstruction,
        contents: [
          ...history,
          {
            role: 'user',
            parts: [
              {
                text: COMPRESSION_REQUEST_DIRECTIVE,
              },
            ],
          },
        ],
        // Compression output is bounded by the window-clamped budget to
        // guarantee a predictable reserve across providers and keep
        // `prompt + max_tokens <= window` valid on small-window deployments
        // (see docs/design/auto-compaction-threshold-redesign.md, issue
        // #7960). Thinking is disabled because per-provider thinking-budget
        // semantics are inconsistent (Anthropic/OpenAI count it separately,
        // Gemini varies by model).
        // 圧縮の出力は、ウィンドウで頭打ちにした予算で制限する。これによりプロバイダーをまたいで予測可能な予約量を
        // 保証し、ウィンドウの小さい環境でも `prompt + max_tokens <= window` を有効に保つ
        // （docs/design/auto-compaction-threshold-redesign.md、issue #7960 参照）。thinking は無効にする。
        // プロバイダーごとの thinking 予算の意味が一貫していないため（Anthropic/OpenAI は別枠で数え、Gemini はモデルにより異なる）。
        config: {
          thinkingConfig: { includeThoughts: false },
          maxOutputTokens: coldOutputBudget,
        },
        abortSignal,
        promptId,
      });
    };

    // 【補足】ここからキャッシュ共有経路の判定と実行。共有リクエストは「メインチャットと同じシステムプロンプト・
    // 生成設定・（軽量化していない）履歴」の末尾に要約指示を付けた形で送り、メインが温めたプレフィックスキャッシュを
    // 再利用する。使えない／失敗した場合は cold 経路にフォールバックする。
    let summaryResult: GenerateTextResult | undefined;
    let usedCacheSharing = false;
    const sharedRequestText =
      `${systemInstruction}\n\n` +
      'Do not call tools; tool execution is disabled for this request. ' +
      COMPRESSION_REQUEST_DIRECTIVE;
    const sharedPromptTokenCount =
      opts.precomputedEffectiveTokens ??
      originalTokenCount + (chat.getLastOutputTokenCount?.() ?? 0);
    const sharedDirectiveTokenCount = Math.ceil(
      sharedRequestText.length / CHARS_PER_TOKEN,
    );
    const providerSupportsCacheSharing =
      supportsCompressionCacheSharing(config);
    // The anchor must be provider-reported, not merely non-zero: an
    // estimate-derived count misses the ~15-20K system/tools overhead the
    // shared request actually carries, so `sharedRequestFits` could approve
    // a request that overflows the window. Estimate-only sessions stay on
    // the cold path until provider usage arrives.
    // 基準値は単に 0 でないだけでなく、プロバイダーが報告したものでなければならない: 見積もりから導いた数は、
    // 共有リクエストが実際に運ぶ約 15〜20K のシステム／ツール定義のオーバーヘッドを含まないので、`sharedRequestFits` が
    // ウィンドウを超えるリクエストを承認してしまいかねない。見積もりしかないセッションは、プロバイダーの使用量が
    // 届くまで cold 経路に留まる。
    const hasProviderTokenCount =
      (chat.getLastPromptTokenCount?.() ?? 0) > 0 &&
      chat.isLastPromptTokenCountEstimated?.() !== true;
    // Sized against the server-reported ceiling when there is one: the shared
    // request re-posts the UNSLIMMED history to the endpoint that just
    // rejected it, so the inferred window is not the limit that matters
    // (#13432).
    // サーバー報告の上限があれば、それに対してサイズを判定する: 共有リクエストは、直前に拒否したばかりの
    // エンドポイントへ*軽量化していない*履歴を再送するので、推定ウィンドウは意味のある上限ではない（#13432）。
    const sharedRequestFits =
      sharedPromptTokenCount +
        sharedDirectiveTokenCount +
        COMPACT_MAX_OUTPUT_TOKENS <=
      reactiveContextCeiling;
    const canShareCache =
      sideQueryOnMainRoute &&
      providerSupportsCacheSharing &&
      hasProviderTokenCount &&
      sharedRequestFits &&
      // Removing the previous hint also changes this request's warmed prefix.
      // 以前のヒントを取り除くと、このリクエストの温まったプレフィックスも変わってしまう（キャッシュが効かない）。
      !summaryHistoryChanged &&
      // The shared request is built from the UNSLIMMED history. A
      // payload-overflow compaction exists because that exact payload was
      // just rejected at the gateway's byte limit — re-uploading it would
      // 413 again (logging a misleading cache-sharing failure) before the
      // slimmed cold path recovers anyway. Keep 413 recoveries on the
      // slimmed cold path exclusively (#10380).
      // 共有リクエストは*軽量化していない*履歴から作られる。ペイロード超過による圧縮は、まさにそのペイロードが
      // ゲートウェイのバイト上限で拒否されたばかりだから起きている — 再アップロードすれば再び 413 になり（誤解を招く
      // キャッシュ共有失敗のログを残し）、結局は軽量化した cold 経路で回復することになる。413 からの回復は
      // 軽量化した cold 経路だけで行う（#10380）。
      !opts.requestPayloadTooLarge;
    if (!canShareCache) {
      const reason = !sideQueryOnMainRoute
        ? 'distinct compaction model'
        : !providerSupportsCacheSharing
          ? 'provider does not support cache sharing'
          : !hasProviderTokenCount
            ? 'no provider-reported token-count anchor'
            : !sharedRequestFits
              ? `shared request exceeds the effective context limit: ` +
                `prompt=${sharedPromptTokenCount}, ` +
                `directive=${sharedDirectiveTokenCount}, reserve=${COMPACT_MAX_OUTPUT_TOKENS}, ` +
                `effectiveLimit=${reactiveContextCeiling}, window=${contextLimit}, ` +
                `ceiling=${opts.observedServerCeiling ?? 'none'}`
              : summaryHistoryChanged
                ? 'removed a prior transcript hint from the warmed prefix'
                : 'payload-overflow recovery ships the slimmed cold path only';
      debugLogger.debug(`[compaction] skipping cache sharing: ${reason}`);
    }
    if (canShareCache) {
      try {
        const generationConfig = {
          ...chat.getGenerationConfig(),
          ...opts.requestGenerationConfig,
        };
        const mainSystemInstruction = generationConfig.systemInstruction;
        delete generationConfig.systemInstruction;
        delete generationConfig.abortSignal;
        const authType = config.getContentGeneratorConfig().authType;
        const sharedResult = await config.getBaseLlmClient().generateText({
          contents: [
            // A copy, reordered the same way the main request reorders its
            // entries: the shared payload exists to reuse the prefix the main
            // request just warmed. The cold path and the post-compact image
            // restore keep reading the stored order of `sideQueryHistory`.
            // メインのリクエストがエントリーを並べ替えるのと同じ方法で並べ替えたコピー: 共有ペイロードは、メインの
            // リクエストが温めたばかりのプレフィックスを再利用するために存在する。cold 経路と圧縮後の画像復元は、
            // `sideQueryHistory` の保存順のまま読み続ける。
            ...movePromptContextAheadOfUserText(sideQueryHistory),
            {
              role: 'user',
              parts: [
                {
                  text: sharedRequestText,
                },
              ],
            },
          ],
          model: effectiveCompactionModel,
          systemInstruction: mainSystemInstruction,
          config: {
            ...generationConfig,
            ...(authType === AuthType.USE_ANTHROPIC
              ? {
                  thinkingConfig: {
                    ...generationConfig.thinkingConfig,
                    // Manual Anthropic thinking requires budget_tokens to be
                    // strictly below max_tokens. Preserve thinking for cache
                    // compatibility while keeping this bounded request valid.
                    // Anthropic の手動 thinking では budget_tokens が max_tokens より厳密に小さくなければならない。
                    // キャッシュ互換性のため thinking は維持しつつ、この上限付きリクエストを有効に保つ。
                    thinkingBudget: COMPACT_MAX_OUTPUT_TOKENS - 1,
                  },
                }
              : authType === AuthType.USE_GEMINI ||
                  authType === AuthType.USE_VERTEX_AI
                ? {
                    thinkingConfig: {
                      ...generationConfig.thinkingConfig,
                      includeThoughts: false,
                    },
                  }
                : {}),
            maxOutputTokens: COMPACT_MAX_OUTPUT_TOKENS,
          },
          abortSignal,
          promptId,
          stream: true,
          maxAttempts: 1,
          promptCacheSharing: true,
        });
        // 【補足】共有リクエストはメインと同じツール定義を持つため、モデルがツールを呼んでしまうことがある。
        // ツール呼び出しが無く、かつ有効な <state_snapshot> がある場合だけ採用する。
        if (!sharedResult.hadToolCall && hasStateSnapshot(sharedResult.text)) {
          summaryResult = sharedResult;
          usedCacheSharing = true;
          config
            .getDebugLogger()
            .debug(
              `[chat-compression] cache-sharing request succeeded; ` +
                `cachedContentTokenCount=` +
                `${sharedResult.usage?.cachedContentTokenCount ?? 0}`,
            );
        } else {
          config
            .getDebugLogger()
            .warn(
              `[chat-compression] cache-sharing response was unusable ` +
                `(${sharedResult.hadToolCall ? 'tool call' : 'invalid state snapshot'}); ` +
                `falling back to the dedicated summarizer.`,
            );
        }
      } catch (error) {
        if (abortSignal.aborted) throw error;
        config
          .getDebugLogger()
          .warn(
            `[chat-compression] cache-sharing request failed; falling back ` +
              `to the dedicated summarizer: ${String(error)}`,
          );
      }
    }

    // 【補足】プロバイダーが報告した usage から「実際に消費した出力トークン数（思考を含む）」を求める。
    // プロバイダーにより candidatesTokenCount に思考分が含まれるかどうかが異なるため、gen-ai-usage.ts の
    // outputTokenCount / outputIncludesThoughts で差を吸収する。判定できなければ undefined。
    const computeReportedOutputSpent = (
      usage:
        | {
            promptTokenCount?: number;
            candidatesTokenCount?: number;
            thoughtsTokenCount?: number;
            totalTokenCount?: number;
          }
        | undefined,
    ): number | undefined => {
      const prompt = usage?.promptTokenCount;
      const reportedCandidates = usage?.candidatesTokenCount;
      const thoughts = Math.max(0, usage?.thoughtsTokenCount ?? 0);
      if (
        typeof reportedCandidates === 'number' &&
        typeof prompt === 'number'
      ) {
        return Math.max(
          outputTokenCount(
            {
              input: prompt,
              output: reportedCandidates,
              thoughts,
              total: usage?.totalTokenCount ?? 0,
            },
            compactionAuthType,
          ),
          thoughts,
        );
      }
      if (
        typeof usage?.totalTokenCount === 'number' &&
        typeof prompt === 'number'
      ) {
        return Math.max(0, usage.totalTokenCount - prompt);
      }
      if (typeof reportedCandidates === 'number') {
        return outputIncludesThoughts(compactionAuthType)
          ? Math.max(reportedCandidates, thoughts)
          : reportedCandidates + thoughts;
      }
      if (typeof usage?.thoughtsTokenCount === 'number') {
        return thoughts;
      }
      return undefined;
    };

    // 【補足】キャッシュ共有経路で要約が得られなかった場合の cold 経路。
    if (!summaryResult) {
      abortSignal.throwIfAborted();
      const slim = getColdInput();
      if (
        slim.stats.imagesStripped > 0 ||
        slim.stats.documentsStripped > 0 ||
        slim.stats.textPartsTruncated > 0 ||
        slim.stats.thoughtsStripped > 0
      ) {
        config
          .getDebugLogger()
          .debug(
            `[chat-compression] slimmed ${slim.stats.imagesStripped} image(s), ` +
              `${slim.stats.documentsStripped} document(s), stripped ` +
              `${slim.stats.thoughtsStripped} unsigned thought part(s), and ` +
              `truncated ${slim.stats.textPartsTruncated} text part(s) in ` +
              `side-query payload`,
          );
      }
      if (slim.stats.thoughtsStripped > 0) {
        coldInputReduced = true;
      }
      let coldTextReduced = Boolean(opts.requestPayloadTooLarge);
      let coldHistory = slim.slimmedHistory;
      let coldSizing = initialSizing;
      // A request that leaves its summary less than the minimum is reduced
      // first. Only one whose input then leaves no output room at all is not
      // sent: one that fits is sent with the room left, as before the
      // minimum, and a summary cut off for lack of room is dropped by the
      // truncation checks below (#15936 R3-7). When no part is long enough
      // to cut, the reduction changes nothing and the usage still describes
      // the history it replaces.
      // 要約のための余地が最小値に満たないリクエストは、まず縮小する。縮小後もその入力で出力の余地がまったく
      // 残らないものだけは送信しない: 収まるものは（最小値導入前と同様に）残った余地で送信し、余地不足で途中で
      // 切れた要約は下の切り詰めチェックで破棄される（#15936 R3-7）。切り詰められるほど長い part が無ければ、
      // 縮小しても何も変わらず、使用量は引き続き置き換え対象の履歴を表す。
      if (
        coldBudgetFor(coldHistory) < minCompactionOutputTokens(budgetWindow)
      ) {
        const reduced = reduceColdInput();
        coldTextReduced = true;
        if (estimateColdRequest(reduced) < estimateColdRequest(coldHistory)) {
          coldInputReduced = true;
          coldHistory = reduced;
        }
        if (
          budgetWindow -
            estimateColdRequest(coldHistory) -
            COMPACTION_BUDGET_SAFETY_MARGIN <
          1
        ) {
          config
            .getDebugLogger()
            .warn(
              `[chat-compression] compression request does not fit the ` +
                `context window even after reduction (estimated input ` +
                `${estimateColdRequest(coldHistory)}, effectiveWindow ` +
                `${budgetWindow}); not sending it.`,
            );
          return {
            newHistory: null,
            info: {
              originalTokenCount: originalHistoryTokenCount,
              newTokenCount: originalHistoryTokenCount,
              compressionStatus:
                CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
            },
          };
        }
      }
      // 【補足】要約が得られるまでのループ。1 回目がコンテキスト超過で失敗したら shrinkAfterOverflow で縮小して
      // 1 回だけリトライ。2 回目以降の超過は too-large、その他のエラーは API エラーとして失敗を返す。
      // 成功しても出力予算を使い切っていた（途中切れの疑い）場合は、入力を縮小して 1 回だけやり直す
      // （summaryResult を undefined に戻してループを継続）。
      for (let attempt = 0; summaryResult === undefined; attempt++) {
        try {
          summaryResult = await runColdCompression(coldHistory, coldSizing);
        } catch (error) {
          if (abortSignal.aborted) throw error;
          const retry: OverflowRetry =
            attempt === 0
              ? shrinkAfterOverflow(error, coldHistory)
              : isContextLengthExceededError(error)
                ? { kind: 'too-large' }
                : { kind: 'none' };
          if (retry.kind !== 'retry') {
            const tooLarge = retry.kind === 'too-large';
            config
              .getDebugLogger()
              .warn(
                tooLarge
                  ? `[chat-compression] compression side-query exceeded the ` +
                      `context window and no smaller request fits it; not ` +
                      `retrying: ${String(error)}`
                  : `[chat-compression] compression side-query failed: ${String(error)}`,
              );
            return {
              newHistory: null,
              info: {
                originalTokenCount: originalHistoryTokenCount,
                newTokenCount: originalHistoryTokenCount,
                compressionStatus: tooLarge
                  ? CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE
                  : CompressionStatus.COMPRESSION_FAILED_API_ERROR,
              },
            };
          }
          const sameInput = retry.history === coldHistory;
          config
            .getDebugLogger()
            .warn(
              `[chat-compression] compression side-query exceeded the ` +
                `context window; retrying once with a smaller ` +
                `${sameInput ? 'output budget' : 'request'}: ${String(error)}`,
            );
          if (!sameInput) coldInputReduced = true;
          coldHistory = retry.history;
          coldSizing = retry.sizing;
          continue;
        }
        // When a clamped output budget was exhausted, the truncation guard
        // below drops the summary regardless of its visible shape (it keys off
        // the same reported spend >= budget). Retrying once with the reduced
        // input frees headroom up to the full output reserve instead of
        // deadlocking at the same clamped cap on every /compress attempt —
        // whether the cut landed in thinking, an unclosed <analysis>, a
        // started <state_snapshot>, or plain prose. `coldTextReduced` is set
        // when this fires, so it runs at most once; the budget-growth guard
        // below also blocks it after a same-input overflow retry, whose
        // smaller window leaves no extra room to free.
        // 頭打ちにした出力予算を使い切った場合、下の切り詰めガードは要約の見た目に関係なくそれを破棄する
        // （同じ「報告された消費量 >= 予算」で判定するため）。縮小した入力で 1 回だけリトライすれば、出力予約の上限まで
        // 余地を空けられ、/compress を試みるたびに同じ頭打ちの上限で行き詰まることがない — 切れた場所が thinking 内でも、
        // 閉じていない <analysis> 内でも、書き始めた <state_snapshot> 内でも、普通の文章でも同様。これが発動すると
        // `coldTextReduced` が立つので、実行は最大 1 回。下の予算増加ガードも、同じ入力での超過リトライの後には
        // （ウィンドウが小さくなって空けられる余地が無いため）これを阻止する。
        if (
          !coldTextReduced &&
          coldOutputBudget < compactionOutputReserve(coldWindow)
        ) {
          const spent = computeReportedOutputSpent(summaryResult.usage);
          if (typeof spent === 'number' && spent >= coldOutputBudget) {
            const reduced = reduceColdInput();
            coldTextReduced = true;
            const reducedBudget = computeCompactionOutputBudget(
              estimateColdRequest(reduced),
              coldWindow,
            );
            if (
              estimateColdRequest(reduced) < estimateColdRequest(coldHistory) &&
              reducedBudget > coldOutputBudget
            ) {
              config
                .getDebugLogger()
                .warn(
                  `[chat-compression] clamped output budget (${coldOutputBudget}) ` +
                    `was exhausted before producing a summary; retrying once ` +
                    `with reduced input (budget ${reducedBudget}).`,
                );
              coldInputReduced = true;
              coldHistory = reduced;
              coldSizing = { window: coldWindow };
              summaryResult = undefined;
            }
          }
        }
      }
    }
    const summary = stripCompactionTranscriptHint(summaryResult.text ?? '');
    // Check the PROCESSED summary: postProcessSummary strips <analysis>
    // blocks, so a response that is ONLY <analysis>...</analysis> (no
    // <state_snapshot>) has a non-empty RAW body but strips to nothing. If
    // we gated on the raw body, compaction would "succeed" and the agent
    // would resume with `[Summary unavailable]` as its only context — total
    // amnesia with green metrics. Treat strip-to-empty as an empty summary
    // so it takes the COMPRESSION_FAILED_EMPTY_SUMMARY path (NOOP) instead.
    // *処理後の*要約を確認する: postProcessSummary は <analysis> ブロックを取り除くので、<analysis>...</analysis> だけ
    // （<state_snapshot> 無し）の応答は、生の本文は空でなくても除去後は何も残らない。生の本文で判定すると圧縮は
    // 「成功」し、エージェントは `[Summary unavailable]` だけを文脈として再開することになる — 指標は正常なのに
    // 完全な記憶喪失である。除去後に空になるものは空の要約として扱い、代わりに COMPRESSION_FAILED_EMPTY_SUMMARY
    // （NOOP）の経路に進ませる。
    const isSummaryEmpty =
      !summary || stripAnalysisBlock(summary).trim().length === 0;
    const compressionUsageMetadata = summaryResult.usage;
    const compressionInputTokenCount =
      compressionUsageMetadata?.promptTokenCount;
    let compressionOutputTokenCount =
      compressionUsageMetadata?.candidatesTokenCount;
    // Local fallback estimates are NOT bounded by the requested budget (only
    // provider-reported counts are), so the guard below keys its threshold
    // to the count's provenance.
    // ローカルでの代替見積もりは、要求した予算で上限が保証されない（保証されるのはプロバイダー報告の数だけ）ので、
    // 下のガードは数の出所に応じてしきい値を変える。
    let outputCountIsEstimated = false;
    if (
      compressionOutputTokenCount === undefined &&
      typeof compressionUsageMetadata?.totalTokenCount === 'number' &&
      typeof compressionInputTokenCount === 'number'
    ) {
      compressionOutputTokenCount = Math.max(
        0,
        compressionUsageMetadata.totalTokenCount - compressionInputTokenCount,
      );
    }
    if (compressionOutputTokenCount === undefined && !isSummaryEmpty) {
      outputCountIsEstimated = true;
      compressionOutputTokenCount = estimateSummaryOutputTokens(
        summary,
        slimmingConfig.imageTokenEstimate,
      );
      config
        .getDebugLogger()
        .warn(
          `[chat-compression] compression side-query omitted usage metadata; ` +
            `using local estimate for summary output token count ` +
            `(${compressionOutputTokenCount}).`,
        );
    }

    // Defensive guard: if the dedicated side-query hit the output budget it
    // actually requested, the summary is likely truncated mid-content and
    // unsafe to persist. Drop it and surface as a failure so the
    // consecutive-failure breaker counts it —
    // if the model consistently produces max-length summaries we want to stop
    // trying after MAX_CONSECUTIVE_FAILURES strikes rather than burn an API
    // call on every send. Reactive overflow still catches the catastrophic
    // case. See docs/design/auto-compaction-threshold-redesign.md risk #2.
    //
    // Provider-reported counts compare against coldOutputBudget, not the
    // fixed ceiling: since issue #7960's clamp the requested budget can sit
    // below COMPACT_MAX_OUTPUT_TOKENS, and output can never exceed what was
    // requested — comparing against the fixed ceiling would make this guard
    // unreachable on every clamped request.
    //
    // Local estimates instead keep the pre-clamp fixed-ceiling threshold:
    // unlike provider counts they can overshoot the budget purely from
    // estimator error (the ±30% variance the margin documents), so comparing
    // them against a clamped budget would convert that error into false
    // truncation verdicts for complete summaries. The fixed ceiling
    // preserves the pre-#7960 semantics for the usage-missing path. A
    // request can be sent with a budget below minCompactionOutputTokens when
    // the reduced input leaves only that much room (#15936 R3-7). A summary
    // cut short by it is still dropped: a provider count reaches the clamped
    // budget here, and a local estimate leaves the snapshot unclosed or
    // missing, which the well-formedness check below drops.
    //
    // TODO(finish_reason): the current `>= budget` check is a heuristic that
    // false-positives on legitimate summaries that happen to land exactly at
    // the budget. The proper signal is `finish_reason === 'length'` (OpenAI) /
    // `MAX_TOKENS` (Gemini), but `runSideQuery` doesn't surface it today.
    // Plumb it through and tighten this guard when that's available.
    //
    // Reasoning is spent from the same output budget. A provider that
    // reports it apart from the output count (Gemini) would otherwise show a
    // budget with room left after spending it on thinking, so it is counted,
    // once: where the output count already holds it, it is not added again.
    // This check and the room check below read the same count (#15936 R8-2,
    // R11-2).
    //
    // 日本語
    // 防御的なガード: 専用のサイドクエリが自ら要求した出力予算に達した場合、要約は内容の途中で切れている可能性が高く、
    // 保存するのは危険である。それを捨てて失敗として表面化させ、連続失敗ブレーカーに数えさせる — モデルが常に
    // 最大長の要約を出すなら、送信のたびに API 呼び出しを浪費するのではなく、MAX_CONSECUTIVE_FAILURES 回で
    // 試行をやめたい。破滅的なケースは引き続き反応的な超過処理が捕捉する。
    // docs/design/auto-compaction-threshold-redesign.md のリスク #2 参照。
    //
    // プロバイダー報告の数は固定の上限ではなく coldOutputBudget と比較する: issue #7960 の頭打ち導入以降、要求した予算は
    // COMPACT_MAX_OUTPUT_TOKENS を下回り得て、出力が要求量を超えることは決してない — 固定の上限と比較すると、
    // 頭打ちにしたすべてのリクエストでこのガードが到達不能になってしまう。
    //
    // 一方ローカルの見積もりは、頭打ち導入前の固定上限のしきい値を維持する: プロバイダーの数と違い、見積もり誤差
    // （マージンの説明にある ±30% のばらつき）だけで予算を超え得るので、頭打ちにした予算と比較すると、その誤差が
    // 完全な要約に対する誤った「途中切れ」判定に変わってしまう。固定の上限は、使用量が欠けた経路について
    // #7960 以前の意味を保つ。縮小した入力がそれだけの余地しか残さない場合、minCompactionOutputTokens 未満の予算で
    // リクエストを送ることがある（#15936 R3-7）。それで短く切れた要約も捨てられる: プロバイダーの数ならここで
    // 頭打ちの予算に達し、ローカルの見積もりならスナップショットが閉じていないか欠けているので、下の整形チェックが捨てる。
    //
    // TODO(finish_reason): 現在の `>= budget` のチェックは経験則であり、たまたまちょうど予算に達した正当な要約を
    // 誤検知する。本来の判定材料は `finish_reason === 'length'`（OpenAI）／`MAX_TOKENS`（Gemini）だが、
    // `runSideQuery` は現状それを表に出さない。それが利用可能になったら引き回して、このガードを厳密にすること。
    //
    // 推論（reasoning）も同じ出力予算から消費される。出力数とは別に報告するプロバイダー（Gemini）だと、thinking に
    // 使い切った後でも予算に余地があるように見えてしまうので、推論分も数える — ただし 1 回だけ: 出力数にすでに
    // 含まれている場合は再度足さない。このチェックと下の余地チェックは同じ数を読む（#15936 R8-2, R11-2）。
    const reportedOutputSpent = computeReportedOutputSpent(
      compressionUsageMetadata,
    );
    const reportedOutputExhausted =
      typeof reportedOutputSpent === 'number' &&
      reportedOutputSpent >= coldOutputBudget;
    const outputSpentTokenCount = outputCountIsEstimated
      ? compressionOutputTokenCount
      : reportedOutputSpent;
    const truncationThreshold = outputCountIsEstimated
      ? COMPACT_MAX_OUTPUT_TOKENS
      : coldOutputBudget;
    if (
      !usedCacheSharing &&
      (reportedOutputExhausted ||
        (!isSummaryEmpty &&
          typeof outputSpentTokenCount === 'number' &&
          outputSpentTokenCount >= truncationThreshold))
    ) {
      const hitThreshold = reportedOutputExhausted
        ? coldOutputBudget
        : truncationThreshold;
      config
        .getDebugLogger()
        .warn(
          `[chat-compression] summary output reached the truncation ` +
            `threshold (${hitThreshold}); ` +
            `dropping potentially-truncated result. This counts as a ` +
            `compression failure for the per-chat circuit breaker.`,
        );
      return {
        newHistory: null,
        info: {
          originalTokenCount: originalHistoryTokenCount,
          newTokenCount: originalHistoryTokenCount,
          // Distinct from EMPTY_SUMMARY so telemetry / logs can tell a
          // prompt-quality failure (empty summary → tune prompt / splitter)
          // apart from a capacity failure (output cap hit → raise cap or
          // shrink splitter input). isCompressionFailureStatus() treats both
          // as failures so the persistence behaviour is unchanged. (R5.2)
          // EMPTY_SUMMARY とは区別し、テレメトリ／ログでプロンプト品質の失敗（空の要約 → プロンプトや分割処理を調整）と
          // 容量の失敗（出力上限に到達 → 上限を上げるか分割処理の入力を減らす）を見分けられるようにする。
          // isCompressionFailureStatus() は両方を失敗として扱うので、永続化の挙動は変わらない（R5.2）。
          compressionStatus:
            CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
        },
      };
    }
    // The threshold comparison above cannot detect every cap-hit, so gate on
    // snapshot well-formedness too: a complete summary closes the
    // <state_snapshot> the directive asks for (the cache-sharing path gates
    // on the same check).
    // - A summary that opens <state_snapshot> and never closes it is kept
    //   only when the server's own prompt and output counts show the window
    //   had room left: then nothing cut it, a model can end without closing
    //   the tag, and dropping it would only trip the failure breaker.
    //   Otherwise it is dropped. A server can stop the output where its
    //   window ends instead of rejecting `prompt + max_tokens > window`
    //   (llama.cpp's server does); the count it reports then stays below the
    //   budget requested, out of the threshold's reach. When a count is
    //   missing (a reported prompt alone leaves the output a local
    //   estimate), nothing shows the window was not filled (#15936 R4-8).
    //   A summary without the tags is left alone here.
    // - When the budget was clamped and the count is a local estimate, output
    //   never exceeds the requested budget and the estimator tops out at
    //   ~1.5x actual tokens, so below ~2/3 of the ceiling the estimate can
    //   never reach the fixed threshold. That path also drops a summary
    //   without a closed snapshot.
    //   The room check reads the output count the threshold above read,
    //   reasoning included (#15936 R8-2).
    // - A summary that ends inside a tag was cut, whatever the usage says.
    //
    // 日本語
    // 上のしきい値比較ではすべての上限到達を検出できないので、スナップショットの整形状態でも判定する: 完全な要約は、
    // 指示文が求める <state_snapshot> を閉じている（キャッシュ共有経路も同じチェックで判定する）。
    // - <state_snapshot> を開いたまま閉じていない要約は、サーバー自身のプロンプト数と出力数がウィンドウに余地が
    //   残っていたことを示す場合にだけ残す: その場合は何も切っておらず、モデルはタグを閉じずに終わることもあり、
    //   捨てても失敗ブレーカーを作動させるだけだからである。それ以外は捨てる。サーバーは `prompt + max_tokens > window`
    //   を拒否する代わりに、ウィンドウの終わりで出力を止めることがある（llama.cpp のサーバーがそうする）。その場合
    //   報告される数は要求した予算を下回ったままで、しきい値では捉えられない。数が欠けている場合（報告された
    //   プロンプト数しかなく、出力はローカルの見積もり）は、ウィンドウが埋まらなかったことを示すものが何も無い（#15936 R4-8）。
    //   タグの無い要約はここでは何もしない。
    // - 予算が頭打ちにされ、数がローカルの見積もりである場合、出力は要求した予算を決して超えず、見積もりは実際の
    //   トークン数の最大約 1.5 倍なので、上限の約 2/3 未満では見積もりが固定のしきい値に届くことはない。その経路でも、
    //   閉じたスナップショットの無い要約は捨てる。
    //   余地チェックは、上のしきい値が読んだのと同じ（推論込みの）出力数を読む（#15936 R8-2）。
    // - タグの途中で終わっている要約は、使用量が何と言おうと途中で切られている。
    const usageShowsRoom =
      !outputCountIsEstimated &&
      typeof compressionInputTokenCount === 'number' &&
      typeof outputSpentTokenCount === 'number' &&
      compressionInputTokenCount + outputSpentTokenCount <
        coldWindow - COMPACTION_BUDGET_SAFETY_MARGIN;
    const cutMidSnapshot =
      (!usageShowsRoom && hasUnclosedStateSnapshot(summary)) ||
      endsInsideSnapshotOpening(summary) ||
      endsInsideTag(summary);
    if (
      !usedCacheSharing &&
      !isSummaryEmpty &&
      (cutMidSnapshot ||
        (outputCountIsEstimated &&
          coldOutputBudget < COMPACT_MAX_OUTPUT_TOKENS &&
          !hasStateSnapshot(summary)))
    ) {
      config
        .getDebugLogger()
        .warn(
          cutMidSnapshot
            ? `[chat-compression] summary ends inside a tag, or opens ` +
                `<state_snapshot> without closing it while the reported ` +
                `usage does not show room left in the window; dropping ` +
                `truncated result. This counts as a ` +
                `compression failure for the per-chat circuit breaker.`
            : `[chat-compression] summary lacks a closed <state_snapshot> ` +
                `while the output budget was clamped (${coldOutputBudget}) ` +
                `and the output count is a local estimate; dropping ` +
                `potentially-truncated result. This counts as a compression ` +
                `failure for the per-chat circuit breaker.`,
        );
      return {
        newHistory: null,
        info: {
          originalTokenCount: originalHistoryTokenCount,
          newTokenCount: originalHistoryTokenCount,
          compressionStatus:
            CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED,
        },
      };
    }

    // 【補足】ここから圧縮後の履歴（extraHistory）の組み立てと、圧縮後トークン数（newTokenCount）の計算。
    // extraHistory の形: [user: 要約(+ヒント+トレーラー+リマインダー), model: 'Got it...', (復元ブロック...), (保持した末尾...)]
    let newTokenCount = originalHistoryTokenCount;
    let extraHistory: Content[] = [];
    let canCalculateNewTokenCount = false;
    let restorationTokenCount = 0;

    if (!isSummaryEmpty) {
      const transcriptPath = await opts.getExistingTranscriptPath?.();
      const transcriptHint = transcriptPath
        ? buildCompactionTranscriptHint(transcriptPath)
        : undefined;
      // Manual /compress has no pending functionResponse, so a trailing
      // model+functionCall is an ORPHAN (e.g. an interrupted/cancelled tool
      // call). Preserving it emits model[functionCall] immediately followed
      // by the next user TEXT turn, which the API rejects (a functionCall
      // must be followed by its functionResponse). Strip it for manual;
      // auto-compaction keeps it because the pending functionResponse pairs
      // with it (trailingFunctionCallContent).
      // 手動の /compress には保留中の functionResponse が無いので、末尾の model+functionCall は*孤立*している
      // （中断／キャンセルされたツール呼び出しなど）。それを残すと model[functionCall] の直後に次のユーザーの
      // テキストターンが続き、API に拒否される（functionCall の後にはその functionResponse が続かなければならない）。
      // 手動の場合は取り除く。自動圧縮では保留中の functionResponse と対になるので残す（trailingFunctionCallContent）。
      const lastCurated = curatedHistory[curatedHistory.length - 1];
      const historyForCompose =
        retainedTail.length > 0
          ? sideQueryHistory
          : compactTrigger === 'manual' &&
              lastCurated?.role === 'model' &&
              lastCurated.parts?.some((p) => !!p.functionCall)
            ? curatedHistory.slice(0, -1)
            : curatedHistory;

      // Restore older context; the retained operation is appended below.
      // 古いコンテキストを復元する。保持した操作（末尾）は下で付け足す。
      // 【補足】composePostCompactHistory（postCompactAttachments.ts）は要約メッセージ・最近読んだファイル・画像・
      // プランモードのリマインダー・実行中サブエージェントの一覧などを組み合わせて圧縮後の履歴を作る。
      try {
        extraHistory = await composePostCompactHistory(
          historyForCompose,
          summary,
          {
            workspaceRoot: config.getTargetDir(),
            transcriptHint,
            signal,
            // A payload-overflow compaction (#10380) exists because the
            // serialized request exceeded the gateway's BYTE limit while
            // staying under the token threshold. Restoration re-embeds
            // full-size image payloads and ~20KB file blocks that the
            // slimmed side-query never carried — re-inflating the rebuilt
            // retry request straight back over the same limit and defeating
            // the recovery. Suppress restoration attachments on this path;
            // the summary that just fit dominates the retried request.
            // ペイロード超過による圧縮（#10380）は、シリアライズしたリクエストがトークンしきい値未満のまま
            // ゲートウェイの*バイト*上限を超えたために起きている。復元処理は、軽量化したサイドクエリが一度も
            // 運ばなかったフルサイズの画像ペイロードや約 20KB のファイルブロックを埋め込み直すので、作り直した
            // リトライリクエストがそのまま同じ上限を超えて膨らみ、回復を台無しにしてしまう。この経路では復元用の添付を
            // 抑止する。リトライされるリクエストでは、収まったばかりの要約が中心となる。
            maxFiles:
              opts.requestPayloadTooLarge || opts.restoreRecentFiles === false
                ? 0
                : tuning.maxRecentFiles,
            maxImages: opts.requestPayloadTooLarge
              ? 0
              : Math.max(
                  0,
                  tuning.maxRecentImages -
                    countToolResponseImages(retainedTail),
                ),
            // Restore plan-mode reminder + running-subagent snapshot so the
            // post-compact agent does not lose either piece of mid-session
            // state. Both reduce to no-ops when the corresponding source is
            // empty.
            // プランモードのリマインダーと実行中サブエージェントのスナップショットを復元し、圧縮後のエージェントが
            // セッション途中のこれらの状態を失わないようにする。対応する情報源が空なら、どちらも何もしない。
            planModeActive: config.getApprovalMode?.() === ApprovalMode.PLAN,
            runningSubagents: collectActiveSubagents(config),
          },
        );
      } catch (err) {
        // The summary side-query already succeeded; only restoration
        // assembly (disk I/O, history walking) failed. Degrade to
        // summary + ack rather than letting the throw escape to
        // sendMessageStream — an uncaught error there crashes the active
        // turn AND bypasses the COMPRESSION_FAILED breaker. The summary
        // still reduces context, so this is a degraded success, not a
        // compression failure.
        // 要約のサイドクエリ自体はすでに成功しており、失敗したのは復元の組み立て（ディスク I/O、履歴の走査）だけである。
        // 例外を sendMessageStream まで漏らすのではなく、要約＋応答確認（ack）だけの形に格下げする — そこで捕捉されない
        // エラーはアクティブなターンをクラッシュさせ、*しかも* COMPRESSION_FAILED のブレーカーを迂回してしまう。
        // 要約によってコンテキストは減っているので、これは圧縮の失敗ではなく、格下げされた成功である。
        config
          .getDebugLogger()
          .warn(`[chat-compression] composePostCompactHistory failed: ${err}`);
        // Fold a trailing model+functionCall into the ack so a pending
        // functionResponse (auto-compaction mid-tool-loop) keeps its matching
        // call — otherwise the next request has an orphaned functionResponse
        // → 400. (Manual orphans were already stripped above.) Folding into
        // the ack avoids a model→model adjacency.
        // 末尾の model+functionCall を応答確認（ack）の中に畳み込み、保留中の functionResponse（ツールループ途中の
        // 自動圧縮）が対応する呼び出しを保てるようにする — さもないと次のリクエストに孤立した functionResponse が
        // 含まれ 400 になる（手動時の孤立した呼び出しは上ですでに除去済み）。ack に畳み込むことで model→model の
        // 隣接も避けられる。
        const trailingFc = historyForCompose[historyForCompose.length - 1];
        const fcParts =
          trailingFc?.role === 'model'
            ? (trailingFc.parts ?? []).filter((p) => !!p.functionCall)
            : [];
        // Re-apply the SAME plan-mode + subagent reminders the normal path
        // injects. These builders are pure (no disk I/O / history walking),
        // so the failure that took out composePostCompactHistory can't take
        // them out too — and dropping them here would silently lose plan-mode
        // enforcement and the subagent roster on the degraded path.
        // 通常の経路が注入するのと*同じ*プランモード＋サブエージェントのリマインダーを再適用する。これらのビルダーは
        // 純粋（ディスク I/O も履歴走査も無い）なので、composePostCompactHistory を失敗させた原因でこれらまで
        // 失敗することはない — ここで省くと、格下げ経路でプランモードの強制とサブエージェントの一覧が黙って失われる。
        const reminderParts = buildStateReminderParts({
          planModeActive: config.getApprovalMode?.() === ApprovalMode.PLAN,
          runningSubagents: collectActiveSubagents(config),
        });
        extraHistory = [
          {
            role: 'user',
            parts: [
              { text: postProcessSummary(summary, transcriptHint) },
              ...reminderParts,
            ],
          },
          {
            role: 'model',
            parts: [
              { text: 'Got it. Thanks for the additional context!' },
              ...fcParts,
            ],
          },
        ];
      }

      restorationTokenCount = estimateContentTokens(
        extraHistory.slice(2),
        slimmingConfig.imageTokenEstimate,
      );
      if (transcriptHint) {
        restorationTokenCount += Math.ceil(
          (transcriptHint.length + 2) / CHARS_PER_TOKEN,
        );
      }
      if (retainedTail.length > 0) {
        const temporalReminder = RETAINED_COMPACTION_TAIL_REMINDER;
        restorationTokenCount += Math.ceil(
          temporalReminder.length / CHARS_PER_TOKEN,
        );
        // Keep the canonical summary/ack prefix for rewind and restoration.
        // A user bridge separates the ack from the original model response.
        // 巻き戻し（rewind）と復元のために、正規の「要約／ack」の先頭部分は保つ。ack と元の model 応答の間には
        // user の橋渡しエントリーを挟む（role が model→model と連続しないようにするため）。
        // 【補足】復元ブロック（index 2 以降の user parts）と時間的リマインダーを 1 つの user エントリーにまとめ、
        // その後ろに保持した末尾を続ける。markCompressedHistory で先頭 3 件が圧縮由来であることを印付けする。
        extraHistory = [
          extraHistory[0],
          extraHistory[1],
          {
            role: 'user',
            parts: [
              ...extraHistory
                .slice(2)
                .flatMap((entry) =>
                  entry.role === 'user' ? (entry.parts ?? []) : [],
                ),
              { text: temporalReminder },
            ],
          },
          ...retainedTail,
        ];
        markCompressedHistory(extraHistory, 3);
      }

      // Best-effort token math using model-reported token counts when
      // available. Some OpenAI-compatible providers omit usage for the
      // compression side-query; in that case, fall back to the same local
      // content estimator used by the auto-compaction gate so a valid summary
      // can still shrink the history instead of failing with a token-count
      // error.
      //
      // The cache-sharing request also includes the main system and tools, so
      // its input count cannot isolate visible history with a fixed subtraction;
      // that path uses the local visible-history delta below. On the cold path,
      // compressionInputTokenCount includes the entire compression
      // system prompt (the <state_snapshot> instructions, ~900 tokens) PLUS
      // the short kick-off user turn ("First, reason in your <analysis>
      // block. Then, produce the <state_snapshot> XML.", ~20 tokens) — the
      // "approx. 1000 tokens" subtracted below is for that combined fixed
      // overhead, not for any single instruction.
      // compressionOutputTokenCount reflects the raw model response (i.e.
      // <analysis> + <state_snapshot>); the <analysis> block is stripped
      // by postProcessSummary before the summary enters history, so the
      // real cost in newHistory is slightly lower than this count
      // suggests. We accept that inaccuracy in favor of avoiding local
      // token estimation.
      //
      // 日本語
      // 可能な場合はモデルが報告したトークン数を使った、ベストエフォートのトークン計算。OpenAI 互換のプロバイダーの
      // 中には圧縮サイドクエリの usage を省略するものがある。その場合は自動圧縮の判定と同じローカルの内容見積もりに
      // フォールバックし、有効な要約がトークン数エラーで失敗せずに履歴を縮められるようにする。
      //
      // キャッシュ共有リクエストはメインのシステムプロンプトとツール定義も含むので、固定値の減算では入力数から
      // 見えている履歴の分を切り出せない。その経路では下のローカルな「見えている履歴」の差分を使う。cold 経路では、
      // compressionInputTokenCount は圧縮用システムプロンプト全体（<state_snapshot> の指示、約 900 トークン）*に加えて*
      // 短い開始用ユーザーターン（"First, reason in your <analysis> block. Then, produce the <state_snapshot> XML."、
      // 約 20 トークン）を含む — 下で差し引く「約 1000 トークン」はこの合計の固定オーバーヘッドの分であり、
      // 個々の指示の分ではない。compressionOutputTokenCount はモデルの生の応答（<analysis> + <state_snapshot>）を
      // 反映しており、<analysis> ブロックは要約が履歴に入る前に postProcessSummary で取り除かれるので、newHistory での
      // 実際のコストはこの数が示すより少し少ない。ローカルのトークン見積もりを避ける代わりに、この不正確さは受け入れる。
      // 【補足】計算式: 新トークン数 = 元のトークン数 − (要約対象の履歴分 = 入力数 − 1000 − 保留中ツール結果分)
      //   + 要約の出力数 + 復元ブロック等の見積もり。
      if (
        !usedCacheSharing &&
        !opts.requestPayloadTooLarge &&
        !coldInputReduced &&
        typeof compressionInputTokenCount === 'number' &&
        compressionInputTokenCount > 0 &&
        typeof compressionOutputTokenCount === 'number' &&
        compressionOutputTokenCount > 0
      ) {
        canCalculateNewTokenCount = true;
        const compressedHistoryTokenCount = Math.max(
          0,
          compressionInputTokenCount -
            1000 -
            (retainedTail.length > 0 ? 0 : pendingToolResultTokenCount),
        );
        newTokenCount = Math.max(
          0,
          originalHistoryTokenCount -
            compressedHistoryTokenCount +
            compressionOutputTokenCount,
        );
        if (summaryHistoryChanged) {
          // Provider usage excludes the old hint stripped from the side
          // query. It still lived in the original prompt token count.
          // プロバイダーの使用量には、サイドクエリから取り除いた古いヒントが含まれない。しかしそれは元のプロンプトの
          // トークン数には含まれていた（その差分を差し引く）。
          newTokenCount = Math.max(
            0,
            newTokenCount -
              (estimateContentTokens(
                historyToSummarize.slice(0, 2),
                slimmingConfig.imageTokenEstimate,
              ) -
                estimateContentTokens(
                  sideQueryHistory.slice(0, 2),
                  slimmingConfig.imageTokenEstimate,
                )),
          );
        }
        // The composer injects file-restoration blocks (up to
        // maxRecentFiles × 5K tokens) and an image-restoration block (up to
        // maxRecentImages images) that are NOT in
        // compressionOutputTokenCount. Estimate their cost locally so the
        // inflation guard below fires when attachments dominate the
        // post-compact size.
        // Only the summarized prefix was subtracted above. A prompt-only
        // anchor needs its latest model output added explicitly. Count new
        // restoration/temporal context, not the retained tail, a second time.
        // 構成処理はファイル復元ブロック（最大 maxRecentFiles × 5K トークン）と画像復元ブロック（最大 maxRecentImages 枚）
        // を注入するが、これらは compressionOutputTokenCount に*含まれない*。ローカルでそのコストを見積もり、
        // 添付が圧縮後のサイズの大半を占める場合に下の膨張ガードが発動するようにする。
        // 上で差し引いたのは要約した先頭部分だけである。プロンプトのみの基準値では、直近のモデル出力を明示的に
        // 加える必要がある。新たな復元／時間的コンテキストは数えるが、保持した末尾を二重には数えない。
        newTokenCount += restorationTokenCount;
      } else {
        const estimatedOriginalVisibleTokenCount = estimateContentTokens(
          curatedHistory,
          slimmingConfig.imageTokenEstimate,
        );
        const estimatedNewVisibleTokenCount = estimateContentTokens(
          extraHistory,
          slimmingConfig.imageTokenEstimate,
        );
        if (
          estimatedOriginalVisibleTokenCount > 0 &&
          estimatedNewVisibleTokenCount > 0
        ) {
          const estimatedNonVisibleTokenCount = Math.max(
            0,
            originalHistoryTokenCount - estimatedOriginalVisibleTokenCount,
          );
          // Keep the API-reported system/tool/prompt remainder intact. The
          // local estimator is only used for the visible conversation delta, so
          // missing usage metadata cannot replace the authoritative total with
          // a much smaller visible-history-only estimate.
          // API が報告したシステム／ツール／プロンプトの残り部分はそのまま保つ。ローカルの見積もりは見えている会話の
          // 差分にだけ使うので、usage メタデータが欠けていても、権威ある合計値がずっと小さい「見えている履歴だけ」の
          // 見積もりで置き換えられることはない。
          newTokenCount =
            estimatedNonVisibleTokenCount + estimatedNewVisibleTokenCount;
          canCalculateNewTokenCount = true;
          config
            .getDebugLogger()
            .debug(
              `[chat-compression] ${
                usedCacheSharing
                  ? 'cache-sharing token accounting'
                  : coldInputReduced
                    ? 'reduced compression request'
                    : 'usage metadata missing'
              }; estimated ` +
                `post-compression token count by preserving the ` +
                `API-reported non-visible remainder ` +
                `(${estimatedNonVisibleTokenCount}) and replacing the ` +
                `visible-history estimate (${estimatedOriginalVisibleTokenCount} -> ` +
                `${estimatedNewVisibleTokenCount}).`,
            );
        }
      }
    }

    logChatCompression(
      config,
      makeChatCompressionEvent({
        tokens_before: originalHistoryTokenCount,
        tokens_after: newTokenCount,
        compression_input_token_count: compressionInputTokenCount,
        compression_output_token_count: compressionOutputTokenCount,
        cache_sharing_attempted: canShareCache,
        cache_sharing_used: usedCacheSharing,
      }),
    );

    // 【補足】結果の判定: 要約が空 → EMPTY_SUMMARY、トークン数を計算できない → TOKEN_COUNT_ERROR、
    // 圧縮後の方が大きい → INFLATED_TOKEN_COUNT（いずれも newHistory: null で履歴は変更されない）。
    // それ以外が成功（COMPRESSED）。
    if (isSummaryEmpty) {
      return {
        newHistory: null,
        info: {
          originalTokenCount: originalHistoryTokenCount,
          newTokenCount: originalHistoryTokenCount,
          compressionStatus: CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
        },
      };
    } else if (!canCalculateNewTokenCount) {
      return {
        newHistory: null,
        info: {
          originalTokenCount: originalHistoryTokenCount,
          newTokenCount: originalHistoryTokenCount,
          compressionStatus:
            CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR,
        },
      };
    } else if (newTokenCount > originalHistoryTokenCount) {
      return {
        newHistory: null,
        info: {
          originalTokenCount: originalHistoryTokenCount,
          newTokenCount,
          compressionStatus:
            CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
        },
      };
    } else {
      const candidate: ChatCompressionCandidate = {
        newHistory: extraHistory,
        // Hook consumers see the same summary that lands in history, without
        // the side-query's analysis scratchpad or the resume trailer.
        // フックの利用者には、履歴に入るのと同じ要約を見せる。サイドクエリの分析用メモ（<analysis>）や再開用トレーラーは含めない。
        summary: stripAnalysisBlock(summary),
        info: {
          originalTokenCount: originalHistoryTokenCount,
          newTokenCount,
          newTokenCountIsEstimated: true,
          compressionStatus: CompressionStatus.COMPRESSED,
          summaryPrefixLength:
            retainedTail.length > 0 ? 3 : extraHistory.length,
          triggerReason,
          ...(compactionWarning && { warning: compactionWarning }),
        },
      };
      // A hosted caller saves this before any PostCompact side effect, so a
      // takeover resumes that exact summary instead of generating another one.
      // ホスト型の呼び出し元は、PostCompact の副作用より前にこれを保存する。そうすれば引き継ぎ（takeover）時に
      // 別の要約を生成し直すのではなく、まさにこの要約で再開できる。
      await opts.onPreparedCompaction?.(candidate);
      await firePostCompact(config, candidate, signal, compactTrigger);

      // #13004: this shrink lands below whatever a parked cadence snapshot
      // holds, and a turn that ends without reaching scheduleExtract (e.g.
      // cancelled) lets no shrink guard observe it — the flush would replay
      // the stale snapshot into a cursor no live history matches. Drop it
      // here, at the point the shrink is decided.
      // Only the session's own chat may: `compress()` runs per chat, while a
      // forked chat shares this Config instance and a subagent's derived
      // Config shares the session id and manager — neither history is the one
      // the parked snapshot was cut from.
      // #13004: この縮小は、保留中のメモリ抽出頻度スナップショットが持つ位置より下に着地する。また scheduleExtract に
      // 到達せずに終わるターン（キャンセルなど）では、どの縮小ガードもそれを観測しない — flush すると、古い
      // スナップショットを、もはやどの生きている履歴とも一致しないカーソルへ再生してしまう。縮小が確定したこの時点で破棄する。
      // それができるのはセッション自身のチャットだけ: `compress()` はチャットごとに走るが、フォークしたチャットは
      // この Config インスタンスを共有し、サブエージェントの派生 Config はセッション ID とマネージャーを共有する —
      // どちらの履歴も、保留中のスナップショットの切り出し元ではない。
      if (!chat.isForkedChat) {
        config
          .getMemoryManager?.()
          ?.invalidatePendingExtract(config.getSessionId(), config);
      }

      return { newHistory: candidate.newHistory, info: candidate.info };
    }
  }
}
