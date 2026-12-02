/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import {
  DEFAULT_IMAGE_TOKEN_ESTIMATE,
  estimatePartChars,
} from '../services/compactionInputSlimming.js';
import {
  COMBINED_PASS_TOLERANCE_FACTOR,
  TOOL_OUTPUT_TRUNCATED_PREFIX,
  TRUNCATION_FALLBACK_ENVELOPE_SLACK,
} from './truncation.js';

export { COMBINED_PASS_TOLERANCE_FACTOR } from './truncation.js';

// 【補足】このファイルの役割: 会話履歴に残っているツール結果（functionResponse）の
// 件数・合計サイズ・最大サイズ・「予算を大きく超えて残っている件数」を集計する診断用関数を提供する。
// 主な呼び出し元は packages/cli/src/ui/commands/doctorCommand.ts（/doctor コマンド）で、
// ツール出力の切り詰めがどこかで素通りされていないかを確認する目的で使われる。
// 内容は一切返さずサイズと件数だけを返すので、バグ報告にそのまま貼れる。

// Fallback oversized budget for tool results whose producing tool declares no
// `maxOutputChars` (or when no budget resolver is supplied). Callers should
// pass the configured global truncation threshold instead; this constant only
// keeps a sane default for direct API use. Tools with wider budgets (agent
// 32k, web-search 102k, MCP 500k) are resolved per-tool via
// `resolveToolBudgetChars`, and self-managed tools declare `Infinity`.
//
// 日本語
// 生成元のツールが `maxOutputChars` を宣言していない（または予算解決関数が渡されない）
// ツール結果に使う、フォールバックの「過大」判定予算。呼び出し側は代わりに設定済みの
// グローバル切り詰め閾値を渡すべきで、この定数は API を直接使う場合の妥当な既定値に過ぎない。
// より広い予算を持つツール（agent 32k、web-search 102k、MCP 500k）は `resolveToolBudgetChars`
// でツールごとに解決され、出力を自前で管理するツールは `Infinity` を宣言する。
export const OVERSIZED_TOOL_RESULT_THRESHOLD_CHARS = 30_000;

export interface ToolResultRetentionStats {
  /** Number of function-response (tool result) parts retained in history. （履歴に残っている function-response（ツール結果）Part の数。） */
  toolResultCount: number;
  /** Total characters retained across all tool results. （全ツール結果にわたって残っている合計文字数。） */
  totalChars: number;
  /** Character size of the single largest retained tool result. （残っているツール結果のうち最大の 1 件の文字数。） */
  largestResultChars: number;
  /**
   * Tool results retained far above their producing tool's output budget:
   * not already truncated (no sentinel prefix) and measured above 2x budget.
   *
   * 日本語
   * 生成元ツールの出力予算を大きく上回ったまま残っているツール結果の数:
   * まだ切り詰められておらず（目印のプレフィックスが無い）、予算の 2 倍を超えると測定されたもの。
   * 【補足】実際の判定は「予算 × COMBINED_PASS_TOLERANCE_FACTOR（=2）+
   * TRUNCATION_FALLBACK_ENVELOPE_SLACK（=500）」を超えるかどうか。
   */
  oversizedResultCount: number;
  /** Fallback budget applied when a tool declares none. （ツールが予算を宣言していないときに適用するフォールバック予算。） */
  oversizedThresholdChars: number;
}

export interface AnalyzeToolResultRetentionOptions {
  /**
   * Fallback budget for tools that declare no `maxOutputChars`. Production
   * callers pass the configured global truncation threshold — the bound the
   * scheduler actually applies to such results.
   *
   * 日本語
   * `maxOutputChars` を宣言していないツール用のフォールバック予算。本番の呼び出し側は
   * 設定済みのグローバル切り詰め閾値 — スケジューラーがそうした結果に実際に適用する上限 — を渡す。
   */
  thresholdChars?: number;
  /**
   * Resolves the declared output budget of the tool that produced a result
   * (by its `functionResponse.name`), mirroring the scheduler's per-tool
   * limits. A result is oversized only if it exceeds its own tool's budget,
   * so compliant results from high-budget tools (e.g. MCP) are never flagged.
   *
   * Caveat: if the tool has been removed from the registry (e.g. an MCP
   * server disconnected mid-session), the resolver misses and the fallback
   * threshold applies, which may over-flag formerly high-budget results.
   *
   * 日本語
   * 結果を生成したツールの宣言済み出力予算を（その `functionResponse.name` から）解決する関数で、
   * スケジューラーのツールごとの上限を写し取ったもの。結果が「過大」とされるのは自分のツールの
   * 予算を超えた場合だけなので、高予算のツール（例: MCP）の規定内の結果が誤って検出されることはない。
   *
   * 注意: ツールがレジストリから削除されている場合（例: セッション途中で MCP サーバーが切断された）、
   * 解決関数は見つけられずフォールバック閾値が適用されるため、以前は高予算だった結果を
   * 過剰に検出する可能性がある。
   */
  resolveToolBudgetChars?: (toolName: string) => number | undefined;
  /**
   * Image token estimate for billing nested media parts, mirroring the
   * compression pipeline's `resolveSlimmingConfig`. Defaults to
   * `DEFAULT_IMAGE_TOKEN_ESTIMATE`; production callers should pass the
   * resolved value so both diagnostics and compression agree about the
   * same history.
   *
   * 日本語
   * 入れ子のメディア Part を計上するための画像 1 枚あたりの推定トークン数で、
   * 圧縮パイプラインの `resolveSlimmingConfig` を写し取ったもの。既定値は
   * `DEFAULT_IMAGE_TOKEN_ESTIMATE`。本番の呼び出し側は解決済みの値を渡し、
   * 診断と圧縮が同じ履歴について同じ見解を持つようにすべき。
   */
  imageTokenEstimate?: number;
}

/**
 * Computes aggregate size/count signals for tool results retained in a
 * conversation history. Deliberately reports sizes and counts only — never
 * content — so the output is safe to paste into bug reports.
 *
 * Sizes reuse `estimatePartChars`, the same model the compression pipeline
 * uses, so both agree about the same history (string outputs are measured as
 * raw chars — no JSON-escaping inflation — and nested media parts are billed
 * at the image token estimate instead of their base64 length).
 *
 * 日本語
 * 会話履歴に残っているツール結果について、サイズと件数の集計シグナルを計算する。
 * 意図的にサイズと件数だけを報告し — 内容は決して返さない — ので、出力はバグ報告に
 * 安全に貼り付けられる。
 *
 * サイズの計測には、圧縮パイプラインと同じモデルである `estimatePartChars` を再利用するので、
 * 両者は同じ履歴について見解が一致する（文字列出力は生の文字数で測り — JSON エスケープによる
 * 水増しは無い — 入れ子のメディア Part は base64 の長さではなく画像の推定トークン数で計上する）。
 *
 * 【補足】処理の流れ:
 * 1. 履歴の全 Content の全 Part を走査し、functionResponse を持つ Part だけを対象にする。
 * 2. estimatePartChars で文字数を見積もり、件数・合計・最大を更新する。
 * 3. ツール名から予算を解決（無ければ thresholdChars）し、未切り詰めの生文字列が
 *    許容範囲を超えていれば oversizedResultCount を増やす。
 * thresholdChars が Infinity などの非有限値なら、統計上の閾値は 0 として報告する。
 */
export function analyzeToolResultRetention(
  history: Content[],
  options: AnalyzeToolResultRetentionOptions = {},
): ToolResultRetentionStats {
  const thresholdChars =
    options.thresholdChars ?? OVERSIZED_TOOL_RESULT_THRESHOLD_CHARS;

  const imageTokenEstimate =
    options.imageTokenEstimate ?? DEFAULT_IMAGE_TOKEN_ESTIMATE;

  const stats: ToolResultRetentionStats = {
    toolResultCount: 0,
    totalChars: 0,
    largestResultChars: 0,
    oversizedResultCount: 0,
    oversizedThresholdChars: Number.isFinite(thresholdChars)
      ? thresholdChars
      : 0,
  };

  for (const content of history) {
    for (const part of content.parts ?? []) {
      if (!part.functionResponse) {
        continue;
      }

      const chars = estimatePartChars(part, imageTokenEstimate);
      stats.toolResultCount += 1;
      stats.totalChars += chars;
      if (chars > stats.largestResultChars) {
        stats.largestResultChars = chars;
      }

      const budget =
        options.resolveToolBudgetChars?.(part.functionResponse.name ?? '') ??
        thresholdChars;
      // Results already carrying the truncation sentinel were bounded by a
      // layer; only un-truncated results can signal a bypass. The slack
      // accounts for the token-aware fallback that returns the original
      // (sentinel-less) when the wrapped form would not be smaller.
      //
      // 日本語
      // すでに切り詰めの目印（sentinel）を持つ結果は、いずれかの層で上限がかけられている。
      // 切り詰めの素通り（bypass）を示しうるのは未切り詰めの結果だけ。スラック（余裕分）は、
      // 包んだ形の方が小さくならない場合に元の（目印の無い）出力を返す、トークンを考慮した
      // フォールバックの分を見込んだもの。
      // 【補足】`<persisted-output>` で始まるものは、完全な出力をファイルへ退避済みのスタブ。
      const output =
        part.functionResponse.response?.['output'] ??
        part.functionResponse.response?.['error'];
      const alreadyTruncated =
        typeof output === 'string' &&
        (output.startsWith(TOOL_OUTPUT_TRUNCATED_PREFIX) ||
          output.startsWith('<persisted-output>'));
      // Compare raw string length — not estimatePartChars (which adds a
      // wrapper floor) — to mirror the scheduler's content.length bound.
      // estimatePartChars（ラッパー分の下限を加える）ではなく生の文字列長で比較し、
      // スケジューラーの content.length による上限と揃える。
      const rawChars = typeof output === 'string' ? output.length : 0;
      if (
        !alreadyTruncated &&
        Number.isFinite(budget) &&
        rawChars >
          budget * COMBINED_PASS_TOLERANCE_FACTOR +
            TRUNCATION_FALLBACK_ENVELOPE_SLACK
      ) {
        stats.oversizedResultCount += 1;
      }
    }
  }

  return stats;
}
