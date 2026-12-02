/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 実際のトークナイザーを使わずに、文字数からトークン数を
// 概算するヘルパー群。コンテキストウィンドウ（context window）の使用量見積りに使う。
// - estimatePromptTokens(): 次に送るプロンプトのトークン数見積り。自動圧縮（auto-compaction）の
//   判定用に packages/core/src/core/llm-chat.ts や chatCompressionService.ts から呼ばれる。
// - estimateContextTextTokens(): /context コマンドの表示用（packages/cli/src/ui/commands/contextCommand.ts）。
// - getUsageOutputTokenCountForPromptEstimate(): API の usage メタデータから出力トークン数を求める
//   （session-resume-token-counts.ts など）。
// 方針: 見積りは「少なめに出がち」な前提で、圧縮を早めに起動する判断にだけ使う（スキップ判断には使わない）。
import type {
  Content,
  GenerateContentResponseUsageMetadata,
} from '@google/genai';
import {
  DEFAULT_IMAGE_TOKEN_ESTIMATE,
  TOKEN_TO_CHAR_RATIO,
  estimateContentChars,
} from './compactionInputSlimming.js';

/**
 * Average characters-per-token for char-based token estimation. The inputs
 * are character counts from `estimateContentChars` (i.e. `string.length`),
 * not byte counts — for CJK / multi-byte text the byte/char ratio differs
 * from 1, so a "bytes" name would mislead. Programmatically aliased to
 * compactionInputSlimming.ts's TOKEN_TO_CHAR_RATIO so the auto-compaction
 * trigger and the compression size estimator can never drift on this constant.
 * Matches claude-code's roughTokenCountEstimation default. (review #4168 R3.1)
 *
 * 日本語
 * 文字数ベースのトークン概算で使う「1 トークンあたりの平均文字数」。入力は
 * `estimateContentChars` が返す文字数（つまり `string.length`）でありバイト数ではない。
 * CJK などマルチバイト文字ではバイト数/文字数の比が 1 にならないため、"bytes" という名前は誤解を招く。
 * compactionInputSlimming.ts の TOKEN_TO_CHAR_RATIO をそのまま別名として参照しており、
 * 自動圧縮のトリガー判定と圧縮サイズ見積りでこの定数が食い違うことがないようにしている。
 * claude-code の roughTokenCountEstimation の既定値と同じ（レビュー #4168 R3.1）。
 * 【補足】値は 4（1 トークン ≒ 4 文字）。
 */
export const CHARS_PER_TOKEN = TOKEN_TO_CHAR_RATIO;

/**
 * Estimate text tokens for context-usage reporting. This intentionally keeps
 * the CJK-aware `/context` heuristic separate from the conservative
 * compaction estimator below.
 *
 * 日本語
 * コンテキスト使用量の表示用にテキストのトークン数を見積もる。CJK を考慮した `/context` 用の
 * 経験則を、下にある保守的な圧縮用見積り関数とは意図的に分けている。
 * 【補足】ASCII 文字は 4 文字で 1 トークン、非 ASCII 文字（日本語など）は 1 文字 1.5 トークンとして
 * 合計し、切り上げる。例: "abcd" + "日本" → 4/4 + 2*1.5 = 4 トークン。
 */
export function estimateContextTextTokens(text: string): number {
  if (!text) return 0;

  let asciiChars = 0;
  let nonAsciiChars = 0;
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) < 128) {
      asciiChars++;
    } else {
      nonAsciiChars++;
    }
  }

  return Math.ceil(asciiChars / 4 + nonAsciiChars * 1.5);
}

/**
 * Estimate the token count of a list of Content objects via char/4.
 *
 * Reuses `estimateContentChars` so that inlineData / functionCall /
 * functionResponse get the same treatment they receive when computing
 * compression size estimates — keeping the two estimators in sync prevents
 * the auto-compaction trigger and the compressor from disagreeing on size.
 *
 * Intended for the pre-send threshold gate only. char/4 is a conservative
 * lower bound (real tokenizers vary ±30%); using it to TRIGGER compaction
 * earlier is safe (false-positive), using it to SKIP compaction is not.
 *
 * 日本語
 * Content オブジェクト（会話履歴の 1 メッセージ）の配列のトークン数を「文字数 / 4」で見積もる。
 *
 * `estimateContentChars` を再利用するので、inlineData（画像等）/ functionCall / functionResponse が
 * 圧縮サイズ見積りのときと同じ扱いになる。2 つの見積りを揃えることで、自動圧縮のトリガーと
 * 圧縮処理本体がサイズについて異なる判断をするのを防ぐ。
 *
 * 送信前のしきい値判定専用。文字数/4 は保守的な下限値（実際のトークナイザーとは ±30% 程度ずれる）。
 * これを使って圧縮を「早めに起動する」のは安全（誤検知で済む）だが、圧縮を「スキップする」判断に
 * 使うのは安全ではない。
 * 【補足】imageTokenEstimate は画像 1 枚あたりの仮トークン数（既定値は DEFAULT_IMAGE_TOKEN_ESTIMATE）。
 */
export function estimateContentTokens(
  contents: Content[],
  imageTokenEstimate: number = DEFAULT_IMAGE_TOKEN_ESTIMATE,
): number {
  let totalChars = 0;
  for (const content of contents) {
    totalChars += estimateContentChars(content, imageTokenEstimate);
  }
  return Math.ceil(totalChars / CHARS_PER_TOKEN);
}

/**
 * Compute an effective prompt-token count for the auto-compaction gate.
 *
 * `lastPromptTokenCount` (from the previous turn's usage metadata) lacks
 * three things: the current user message, the previous model response that
 * was appended to local history after that prompt count was reported, and
 * any initial value on the very first send. This helper closes those gaps via
 * local estimation plus `lastOutputTokenCount` when available.
 *
 * WARNING: like estimateContentTokens, this is a conservative lower
 * bound. Use it to TRIGGER earlier, never to SKIP — the fallback path
 * (lastPromptTokenCount === 0) returns a pure estimate with no API-
 * authoritative anchor.
 *
 * 日本語
 * 自動圧縮の判定に使う「実効的なプロンプトトークン数」を計算する。
 *
 * `lastPromptTokenCount`（前ターンの usage メタデータ由来）には次の 3 つが含まれていない:
 * 今回のユーザーメッセージ、そのプロンプト数の報告後にローカル履歴へ追加された前回のモデル応答、
 * そして最初の送信時の初期値。このヘルパーはローカルでの見積りと、あれば `lastOutputTokenCount`
 * を加えてこれらの不足を埋める。
 *
 * 警告: estimateContentTokens と同様、これは保守的な下限値である。早めに起動する判断にだけ使い、
 * スキップの判断には使わないこと。フォールバック経路（lastPromptTokenCount === 0）は API による
 * 確かな基準値がない純粋な見積りを返す。
 * 【注意: 実装との差異】この JSDoc は estimatePromptTokens() の説明だが、直後に
 * CONSERVATIVE_NEW_CONTENT_SAFETY_FACTOR の JSDoc と定数宣言が挟まっているため、エディタ上では
 * estimatePromptTokens に紐付かない（コードの動作には影響しない）。
 */
/**
 * Multiplier applied to the char/4 estimate of NEWLY-added content when
 * `conservative` is set. char/4 is documented (see file header) as varying
 * ±30% against real tokenizers, but that band was measured against mixed
 * English-heavy content; two independent real production failures
 * (chatCompressionService's 400-overflow root cause doc and a main-turn
 * `prompt + max_tokens > window` overflow, both 2026-07-28) traced back to
 * char/4 under-counting CJK-dense tool output (design docs, large file
 * reads) by 39-54% — beyond the documented band. 1.5x covers both observed
 * cases with headroom without materially eating into the output budget for
 * ordinary (non-CJK-heavy) content, since it only scales the incremental
 * new-content term, not the API-authoritative running total.
 *
 * 日本語
 * `conservative` 指定時に、新しく追加されたコンテンツの「文字数/4」見積りへ掛ける倍率。
 * 文字数/4 は（ファイル冒頭の説明どおり）実トークナイザーと ±30% ずれるとされるが、その幅は
 * 英語中心の混在コンテンツで測ったもの。実運用で独立に起きた 2 件の失敗
 * （chatCompressionService の 400 オーバーフロー原因調査ドキュメントと、メインターンでの
 * `prompt + max_tokens > window` オーバーフロー。いずれも 2026-07-28）を調べると、CJK が多い
 * ツール出力（設計ドキュメント、大きなファイル読み込み）で文字数/4 が 39〜54% 少なく数えていた
 * （想定幅を超えていた）。1.5 倍なら両ケースを余裕をもってカバーでき、しかも掛かるのは差分の
 * 新規コンテンツ分だけで API が報告した累計には掛からないため、通常の（CJK が多くない）
 * コンテンツで出力トークン予算を大きく削ることもない。
 * 【補足】「ファイル冒頭」とあるが、実際に ±30% を記載しているのは上の estimateContentTokens の JSDoc。
 */
export const CONSERVATIVE_NEW_CONTENT_SAFETY_FACTOR = 1.5;

// 【補足】計算手順:
// 1. lastPromptTokenCount > 0（前回 API から実数が得られている）なら
//    「前回プロンプト実数 + 前回出力トークン数 + 今回の新規メッセージの見積り（conservative なら ×1.5）」。
// 2. 初回送信など実数が無ければ、履歴全体 + 新規メッセージを丸ごと見積もる（下記コメントの通り過少になりがち）。
// 引数 userMessage は単一の Content でも配列でもよい（ユニオン型 Content | Content[]）。
export function estimatePromptTokens(
  history: Content[],
  userMessage: Content | Content[],
  lastPromptTokenCount: number,
  lastOutputTokenCount: number = 0,
  imageTokenEstimate: number = DEFAULT_IMAGE_TOKEN_ESTIMATE,
  conservative: boolean = false,
): number {
  const newContent = Array.isArray(userMessage) ? userMessage : [userMessage];
  if (lastPromptTokenCount > 0) {
    const newContentTokens = estimateContentTokens(
      newContent,
      imageTokenEstimate,
    );
    return (
      lastPromptTokenCount +
      lastOutputTokenCount +
      (conservative
        ? Math.ceil(newContentTokens * CONSERVATIVE_NEW_CONTENT_SAFETY_FACTOR)
        : newContentTokens)
    );
  }
  // First-send fallback (no API data yet): estimate from `history + userMessage`
  // only. This MISSES the system prompt (~8-15K), tool definitions (~5K),
  // skill content, and cache headers — typically ~15-20K of under-estimate.
  // The reactive overflow handler is the safety net if the hard-tier rescue
  // misses for that reason. See review #4168 R3.3.
  // 初回送信のフォールバック（まだ API の実数が無い）: `history + userMessage` だけから見積もる。
  // システムプロンプト（約 8〜15K）、ツール定義（約 5K）、スキル内容、キャッシュヘッダーが
  // 含まれないため、通常 15〜20K 程度少なく見積もる。それが原因でハード段階の救済が漏れた場合は、
  // 事後的なオーバーフロー処理（reactive overflow handler）が安全網になる。レビュー #4168 R3.3 参照。
  return estimateContentTokens([...history, ...newContent], imageTokenEstimate);
}

// 【補足】API の usage メタデータから「前回応答の出力トークン数」を求め、estimatePromptTokens() の
// lastOutputTokenCount に渡す値を作る。
// - promptTokenCount が無い → 0（基準が無いので加算しない）
// - totalTokenCount がある → total - prompt（思考トークン等を含む出力全体）
// - それ以外 → candidates と thoughts から推定（下記コメント参照）
export function getUsageOutputTokenCountForPromptEstimate(
  usage: GenerateContentResponseUsageMetadata | undefined,
): number {
  if (usage?.promptTokenCount === undefined) {
    return 0;
  }
  if (usage.totalTokenCount !== undefined) {
    return Math.max(0, usage.totalTokenCount - usage.promptTokenCount);
  }
  const candidates = Math.max(0, usage.candidatesTokenCount ?? 0);
  const thoughts = Math.max(0, usage.thoughtsTokenCount ?? 0);
  // Some OpenAI-compatible providers include reasoning tokens inside
  // candidatesTokenCount when totalTokenCount is unavailable. If candidates
  // strictly dominates thoughts, treat thoughts as potentially overlapping;
  // otherwise add the larger reasoning-only count so long-thinking responses
  // still advance the steady-state prompt estimate.
  // 一部の OpenAI 互換プロバイダーは、totalTokenCount が無いとき candidatesTokenCount に
  // 推論（reasoning）トークンを含めて返す。candidates が thoughts より厳密に大きければ
  // thoughts は重複している可能性があるとみなして candidates だけを使う。そうでなければ
  // 推論専用の多い方の数を加算し、長考する応答でも定常時のプロンプト見積りがきちんと増えるようにする。
  return candidates > thoughts ? candidates : candidates + thoughts;
}
