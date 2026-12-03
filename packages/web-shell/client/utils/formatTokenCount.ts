// 【補足】このファイルの役割: トークン数（LLM が処理する文字片の数）を画面表示用に短く整形する関数群。
// 用途ごとに表記ルールが異なるため 3 種類ある。
// - formatTokenCount   : ツール出力などの簡易表示（例: 950 / 1.2k / 53k）
// - formatContextTokens: コンテキスト使用量カード（例: 53.6k / 1.0M）
// - formatMegaTokens   : 利用量ダッシュボード（常に M 単位、例: 810.7M）
// 主な呼び出し元: components/GoalStatusStrip.tsx、components/MessageList.tsx、
// components/dialogs/UsageDashboardTab.tsx、components/dialogs/TokenHeatmap.tsx。

// 【補足】1000 未満はそのまま、1 万未満は小数 1 桁の k、それ以上は小数切り捨ての k。
export function formatTokenCount(count: number): string {
  if (count < 1000) return `${count}`;
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  return `${Math.floor(count / 1000)}k`;
}

/**
 * Context-usage token count — k/M with one decimal (e.g. `53.6k`, `1.0M`),
 * used by context cards and usage summaries. The composer tooltip shows
 * exact locale-grouped counts instead.
 *
 * 日本語
 * コンテキスト使用量のトークン数表記。k / M 単位で小数 1 桁（例: `53.6k`、`1.0M`）。
 * コンテキストカードや使用量サマリーで使う。入力欄（composer）のツールチップは
 * 代わりにロケールの桁区切り付きの正確な数を表示する。
 */
export function formatContextTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
  return `${count}`;
}

/**
 * Token count in megatokens — always `M` with one decimal (e.g. `810.7M`,
 * `9382.8M`), the usage dashboard's convention where even billions read as M.
 * Sub-1M values render raw with locale grouping (e.g. `80`, `12,345`).
 *
 * 日本語
 * メガトークン単位の表記。常に `M` で小数 1 桁（例: `810.7M`、`9382.8M`）。
 * 利用量ダッシュボードの慣例で、10 億を超えても B ではなく M で表す。
 * 100 万未満はロケールの桁区切り付きでそのまま表示する（例: `80`、`12,345`）。
 */
export function formatMegaTokens(count: number): string {
  const n = Math.round(count);
  if (Math.abs(n) < 1_000_000) return n.toLocaleString();
  return `${(n / 1_000_000).toFixed(1)}M`;
}
