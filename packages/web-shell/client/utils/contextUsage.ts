/**
 * Shared severity thresholds for context-window occupancy, used by the
 * composer ring and the /context panel so the two surfaces never disagree
 * about when usage turns warning or error.
 *
 * 日本語
 * コンテキストウィンドウ（LLM に一度に渡せるトークン量の上限）の使用率に対する
 * 警告レベルのしきい値を共通化したもの。入力欄（composer）のリング表示と
 * /context パネルの両方がこれを使うので、「どこから警告・エラー扱いか」が画面ごとに食い違わない。
 * 【補足】主な呼び出し元: components/ChatEditor.tsx、components/ContextUsagePopover.tsx、
 * components/messages/ContextUsageMessage.tsx。
 */
export const CONTEXT_USAGE_WARNING_PCT = 60;
export const CONTEXT_USAGE_ERROR_PCT = 80;

export type ContextUsageLevel = 'normal' | 'warning' | 'error';

// 【補足】使用率（パーセント）からレベルを返す。境界値はちょうど 60% なら normal、
// 60% 超で warning、80% 超で error（`>` 比較なので境界値は低い側に入る）。
export function getContextUsageLevel(pct: number): ContextUsageLevel {
  if (pct > CONTEXT_USAGE_ERROR_PCT) return 'error';
  if (pct > CONTEXT_USAGE_WARNING_PCT) return 'warning';
  return 'normal';
}
