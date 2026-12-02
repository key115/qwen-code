/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Shared layout calculation utilities for the terminal UI.
 *
 * 日本語
 * 端末 UI で共有するレイアウト計算のユーティリティ。
 */

// 【補足】このファイルの役割: 入力欄の幅、ダイアログの最大高さ、/btw の回答欄の行数など、
// 端末サイズから UI 各部の寸法を計算する純粋関数と定数を集めたもの。
// 呼び出し元: packages/cli/src/ui/AppContainer.tsx、ui/components/DialogManager.tsx、
// ui/layouts/DefaultAppLayout.tsx、ui/opentui/opentui-app-shell.tsx など。

/**
 * Calculate the widths for the input prompt area based on terminal width.
 *
 * Returns the content width (for the text buffer), the total container width
 * (including border + padding + prefix), the suggestions dropdown width,
 * and the frame overhead constant.
 *
 * 日本語
 * 端末幅から入力プロンプト領域の各幅を計算する。
 *
 * 内容の幅（テキストバッファ用）、コンテナ全体の幅（枠線 + 余白 + 前置記号を含む）、
 * 候補ドロップダウンの幅、枠の付帯幅（定数）を返す。
 * 【補足】例: 端末幅 100 → 100×0.9=90 から枠 4 と前置 2 を引いて inputWidth=84、containerWidth=90。
 * `as const` で戻り値のプロパティを readonly のリテラル型として固定している。
 */
export const calculatePromptWidths = (terminalWidth: number) => {
  const widthFraction = 0.9;
  const FRAME_PADDING_AND_BORDER = 4; // Border (2) + padding (2) （枠線 2 と余白 2 の合計）
  const PROMPT_PREFIX_WIDTH = 2; // '> ' or '! ' （前置記号 '> ' またはシェルモードの '! '）
  const MIN_CONTENT_WIDTH = 2;

  const innerContentWidth =
    Math.floor(terminalWidth * widthFraction) -
    FRAME_PADDING_AND_BORDER -
    PROMPT_PREFIX_WIDTH;

  const inputWidth = Math.max(MIN_CONTENT_WIDTH, innerContentWidth);
  const FRAME_OVERHEAD = FRAME_PADDING_AND_BORDER + PROMPT_PREFIX_WIDTH;
  const containerWidth = inputWidth + FRAME_OVERHEAD;
  const suggestionsWidth = Math.max(20, Math.floor(terminalWidth * 1.0));

  return {
    inputWidth,
    containerWidth,
    suggestionsWidth,
    frameOverhead: FRAME_OVERHEAD,
  } as const;
};

// 【補足】メインコンテンツ領域の高さから予約（差し引き）しておく行数。getDialogMaxHeight() でも同じ値を使う。
export const MAIN_CONTENT_HEIGHT_RESERVATION = 2;

/**
 * The static-chrome rows AppContainer subtracts from the terminal height when
 * it budgets a dialog — the `staticExtraHeight` half of that budget. Exported
 * so the OpenTUI popup region derives the same number rather than carrying a
 * second copy that could drift.
 *
 * Three read sites, only two of them dialogs: ink's dialog manager, the
 * OpenTUI popup region, and AppContainer's `mainContentHeightReservation`.
 * The third is legacy-mode only — VP mode reserves nothing there — but it
 * feeds `availableTerminalHeight`, and through it the shell tool's terminal
 * height and the stream's viewport rows, so raising this constant takes a row
 * from every popup and shortens every embedded shell result by one.
 *
 * 日本語
 * AppContainer がダイアログの行数予算を決めるとき、端末の高さから差し引く固定 UI 部分（static chrome）の行数
 * — 予算のうち `staticExtraHeight` の部分。OpenTUI のポップアップ領域が、ずれ得る別のコピーを持たずに
 * 同じ値を導けるよう export している。
 *
 * 参照箇所は 3 つで、うちダイアログ用は 2 つ: Ink のダイアログマネージャー、OpenTUI のポップアップ領域、
 * そして AppContainer の `mainContentHeightReservation`。3 つ目はレガシーモード専用 — VP モードではそこで
 * 何も予約しない — だが `availableTerminalHeight` に流れ込み、それを通じてシェルツールの端末の高さや
 * ストリームのビューポート行数にも影響する。そのためこの定数を増やすと、すべてのポップアップから 1 行奪い、
 * 埋め込みシェル結果もすべて 1 行短くなる。
 */
export const STATIC_EXTRA_HEIGHT = 3;

// 【補足】ダイアログの高さを 1 以上の整数に丸める（undefined はそのまま返す＝高さ制限なし）。
export const clampDialogHeight = (
  height: number | undefined,
): number | undefined =>
  height === undefined ? undefined : Math.max(1, Math.floor(height));

/**
 * Returns the max row budget for dialogs rendered in the input/control area.
 *
 * The row reservation matches AppContainer's main-content height
 * reservation. Keeping the same buffer here prevents a newly opened dialog from
 * painting into the terminal's bottom rows before control-height measurement
 * settles.
 *
 * 日本語
 * 入力/操作領域に描画するダイアログの最大行数を返す。
 *
 * 予約する行数は AppContainer のメインコンテンツの高さ予約と一致させている。ここで同じ余裕を
 * 取っておくことで、開いたばかりのダイアログが、操作領域の高さの計測が落ち着く前に端末の最下行に
 * はみ出して描画されるのを防ぐ。
 * 【補足】端末の高さ − 固定 UI 行数 − 予約行数（最低 1 行）。
 */
export const getDialogMaxHeight = (
  terminalHeight: number,
  staticExtraHeight: number,
): number =>
  Math.max(
    1,
    terminalHeight - staticExtraHeight - MAIN_CONTENT_HEIGHT_RESERVATION,
  );

/** Minimum rows the `/btw` answer viewport keeps even on a tiny terminal. （非常に小さな端末でも `/btw` の回答表示欄が確保する最小行数） */
export const MIN_BTW_ANSWER_ROWS = 3;

/**
 * The `/btw` side answer shares the bottom controls region with the composer
 * and the live-agent panel, so unlike a dialog it cannot take the whole
 * screen. It is capped at half the terminal, and never so tall that the
 * composer would be pushed off a short one.
 *
 * 日本語
 * `/btw`（本筋とは別の質問）の回答は、入力欄（composer）やライブエージェントパネルと下部の操作領域を
 * 共有するので、ダイアログと違って画面全体を使えない。端末の半分を上限とし、背の低い端末で
 * 入力欄が画面外に押し出されるほど高くはしない。
 * 【補足】min(高さ/2, 高さ−8) と MIN_BTW_ANSWER_ROWS の大きい方。高さが不正値（NaN/0 以下）なら最小値。
 */
export const getBtwAnswerMaxRows = (terminalHeight: number): number => {
  if (!Number.isFinite(terminalHeight) || terminalHeight <= 0) {
    return MIN_BTW_ANSWER_ROWS;
  }
  return Math.max(
    MIN_BTW_ANSWER_ROWS,
    Math.min(Math.floor(terminalHeight / 2), terminalHeight - 8),
  );
};
