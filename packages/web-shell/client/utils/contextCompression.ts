/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Structured companion to the English sentence `/compress` streams over ACP.
 *
 * The daemon ships on its own release cadence, so this is parsed defensively:
 * an unreadable payload falls back to rendering the sentence as before rather
 * than dropping the message.
 *
 * 日本語
 * `/compress`（会話履歴の圧縮）が ACP 経由で流す英語の文に付随する、構造化データ。
 *
 * デーモンは独自のリリース周期で出荷されるので、ここでは防御的に解析する。読めない
 * ペイロードは、メッセージを捨てるのではなく従来どおり英語の文をそのまま表示する方にフォールバックする。
 * 【補足】このファイルの役割: コンテキスト圧縮（長くなった会話を LLM に要約させてトークン数を減らす処理）の
 * 進捗・結果メタデータを解析し、UI で「12,345 → 3,210 トークン」のように多言語表示できるようにする。
 * 主な呼び出し元: components/messages/SystemMessage.tsx、adapters/transcriptToMessages.ts、
 * hooks/useContextCompressionReconcile.ts。
 * 各 IsEstimated フラグは、トークン数が API の実測値ではなくローカルの推定値であることを示す。
 */
export interface ContextCompressionResult {
  originalTokenCount: number;
  newTokenCount: number;
  originalTokenCountIsEstimated: boolean;
  newTokenCountIsEstimated: boolean;
  /** Server-authored advisory. Free-form text, not a translation key. （サーバーが書いた注意書き。自由記述の文で、翻訳キーではない） */
  warning?: string;
}

// 【補足】圧縮処理の段階: notice = 開始前の案内（指示文の文字数上限つき）、progress = 実行中、
// noop = 圧縮不要だった、done = 完了（結果つき）。
export type ContextCompressionMeta =
  | { phase: 'notice'; instructionsLimit: number }
  | { phase: 'progress' }
  | { phase: 'noop' }
  | { phase: 'done'; result: ContextCompressionResult };

// 【補足】unknown な値を検査して ContextCompressionMeta に変換する。形が合わなければ undefined を返し、
// 呼び出し側は英語文の表示にフォールバックする。
export function parseContextCompressionMeta(
  value: unknown,
): ContextCompressionMeta | undefined {
  if (!isRecord(value)) return undefined;
  if (value['phase'] === 'notice') {
    const instructionsLimit = toCount(value['instructionsLimit']);
    return instructionsLimit === undefined
      ? undefined
      : { phase: 'notice', instructionsLimit };
  }
  if (value['phase'] === 'progress') return { phase: 'progress' };
  if (value['phase'] === 'noop') return { phase: 'noop' };
  if (value['phase'] !== 'done') return undefined;
  const result = parseContextCompressionResult(value);
  return result ? { phase: 'done', result } : undefined;
}

function parseContextCompressionResult(
  value: unknown,
): ContextCompressionResult | undefined {
  if (!isRecord(value)) return undefined;
  const originalTokenCount = toCount(value['originalTokenCount']);
  const newTokenCount = toCount(value['newTokenCount']);
  if (originalTokenCount === undefined || newTokenCount === undefined) {
    return undefined;
  }
  const warning = value['warning'];
  return {
    originalTokenCount,
    newTokenCount,
    originalTokenCountIsEstimated:
      value['originalTokenCountIsEstimated'] === true,
    newTokenCountIsEstimated: value['newTokenCountIsEstimated'] === true,
    ...(typeof warning === 'string' && warning.length > 0 ? { warning } : {}),
  };
}

/**
 * Token count for a compression line, grouped for the UI language rather than
 * the browser's locale. `~` marks a locally estimated count, the same
 * convention the TUI banner uses (#9309).
 *
 * 日本語
 * 圧縮結果の行に表示するトークン数。桁区切りはブラウザのロケールではなく UI の表示言語に従う。
 * `~` はローカルで推定した数であることを示し、TUI のバナーと同じ表記規則（#9309）。
 */
export function formatCompressionTokens(
  count: number,
  isEstimated: boolean,
  language: string,
): string {
  return `${isEstimated ? '~' : ''}${count.toLocaleString(language)}`;
}

/** A finite, non-negative integer count — token totals and character limits. （有限で 0 以上の整数のカウント。トークン合計や文字数上限に使う。条件を満たさなければ undefined） */
function toCount(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
    ? value
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
