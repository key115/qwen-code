/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: VS Code のエディタタブ（WebviewPanel.title）に表示するセッションタイトルを
// 適切な長さに切り詰めるユーティリティ。
// 主な呼び出し元: webview/providers/WebViewProvider.ts（panel.title の設定時）、
// services/qwenSessionReader.ts（セッションの先頭メッセージからタイトルを作るとき）。

/**
 * Maximum number of Unicode code points shown before truncation in VS Code panel tab titles.
 * Titles longer than this are shown as the first MAX_PANEL_TITLE_LENGTH code points + "…".
 * Prevents a long session title from stretching the editor tab bar.
 * Note: VS Code measures tab width in rendered pixels, not character count, so this is
 * a reasonable approximation rather than a precise pixel limit.
 *
 * 日本語
 * VS Code パネルのタブタイトルで、省略せずに表示する Unicode コードポイント（code point）の最大数。
 * これより長いタイトルは、先頭 MAX_PANEL_TITLE_LENGTH コードポイント + "…" で表示する。
 * 長いセッションタイトルでエディタのタブバーが横に伸びるのを防ぐ。
 * 注: VS Code はタブ幅を文字数ではなく描画ピクセルで測るので、これは厳密なピクセル上限ではなく
 * 妥当な近似値である（全角文字は半角より幅を取る、など）。
 */
export const MAX_PANEL_TITLE_LENGTH = 50;

/**
 * Truncate a title to fit within the VS Code editor tab, appending "…" if needed.
 * Operates on Unicode code points (not UTF-16 code units) to avoid splitting surrogate pairs,
 * e.g. emoji that are encoded as two UTF-16 code units.
 * If truncated, the result is MAX_PANEL_TITLE_LENGTH content code points + "…".
 *
 * 日本語
 * タイトルを VS Code のエディタタブに収まるよう切り詰め、必要なら "…" を付ける。
 * UTF-16 のコードユニット（code unit）ではなく Unicode コードポイント単位で処理するので、
 * 2 つのコードユニットで表現される絵文字などのサロゲートペア（surrogate pair）を途中で分断しない。
 * 切り詰めた場合、結果は本文 MAX_PANEL_TITLE_LENGTH コードポイント + "…" になる。
 * 【補足】JavaScript の string は Java の String と同じく UTF-16 なので、title.length や
 * title.slice() はコードユニット単位で数える。スプレッド構文 `[...title]` は文字列のイテレータを使い、
 * コードポイント単位の配列（Java の title.codePoints() に相当）を作る。
 * 例: 絵文字 "😀" は length が 2 だが `[...'😀']` は要素 1 個。
 */
export function truncatePanelTitle(title: string): string {
  const codePoints = [...title];
  if (codePoints.length <= MAX_PANEL_TITLE_LENGTH) {
    return title;
  }
  return codePoints.slice(0, MAX_PANEL_TITLE_LENGTH).join('') + '…';
}
