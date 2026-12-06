/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./layoutUtils.ts のテスト。端末サイズ（列数・行数）から入力欄の幅、
// ダイアログの最大高さ、/btw（横道の質問への回答欄）の行数などを計算する純粋関数を検証する。
// AppContainer.tsx・DialogManager.tsx・opentui-app-shell.tsx など、ink 版と OpenTUI 版の
// 両方のレンダラーが同じ値を使うため、ここで数値を固定しておくことが重要。
import { describe, expect, it } from 'vitest';
import {
  calculatePromptWidths,
  clampDialogHeight,
  getBtwAnswerMaxRows,
  getDialogMaxHeight,
  MIN_BTW_ANSWER_ROWS,
  STATIC_EXTRA_HEIGHT,
} from './layoutUtils.js';

describe('layoutUtils', () => {
  // 【補足】端末幅 100 の例: コンテナは 90%（90）、そこから枠と前置記号 6 を引いた 84 が入力幅。
  it('calculates prompt widths', () => {
    expect(calculatePromptWidths(100)).toEqual({
      inputWidth: 84,
      containerWidth: 90,
      suggestionsWidth: 100,
      frameOverhead: 6,
    });
  });

  // 【補足】端末高さ 24 から固定の付帯部分（STATIC_EXTRA_HEIGHT=3）と下端の余白を引いた 19 行。
  it('reserves static chrome and a bottom safety margin for dialog height', () => {
    expect(getDialogMaxHeight(24, STATIC_EXTRA_HEIGHT)).toBe(19);
  });

  it('gives both renderers the same popup budget from one constant', () => {
    // The shared value and the formula only. Each leg's consumption is witnessed
    // where it happens: opentui-app-shell.test.tsx asserts the popup region
    // renders at getDialogMaxHeight(rows, STATIC_EXTRA_HEIGHT), and
    // AppContainer.test.tsx asserts ink's uiState carries this same constant
    // into DialogManager's dialogMaxHeight.
    //
    // 日本語
    // ここで固定するのは共有の値と計算式だけ。各レンダラー側での使われ方はそれぞれの場所で確認している:
    // opentui-app-shell.test.tsx はポップアップ領域が getDialogMaxHeight(rows, STATIC_EXTRA_HEIGHT) で
    // 描画されることを、AppContainer.test.tsx は ink の uiState がこの同じ定数を DialogManager の
    // dialogMaxHeight へ渡すことを検証している。
    expect(STATIC_EXTRA_HEIGHT).toBe(3);
    expect(getDialogMaxHeight(40, STATIC_EXTRA_HEIGHT)).toBe(35);
  });

  // 【補足】端末が極端に小さくても高さは最低 1 行（0 以下だと描画が壊れるため）。
  it('keeps at least one row for dialog height', () => {
    expect(getDialogMaxHeight(4, 10)).toBe(1);
  });

  // 【補足】未指定はそのまま undefined、小数は切り捨て、0 以下は 1 に丸める。
  it('clamps optional dialog heights to whole positive rows', () => {
    expect(clampDialogHeight(undefined)).toBeUndefined();
    expect(clampDialogHeight(12.8)).toBe(12);
    expect(clampDialogHeight(0)).toBe(1);
    expect(clampDialogHeight(-4)).toBe(1);
  });

  // 【補足】/btw の回答欄は入力欄などと下部領域を共有するので、端末の半分までに制限する。
  it('caps the /btw answer viewport at half the terminal', () => {
    expect(getBtwAnswerMaxRows(24)).toBe(12);
    expect(getBtwAnswerMaxRows(40)).toBe(20);
  });

  it('keeps the /btw answer viewport small on short terminals', () => {
    // Half of 12 is 6, but the composer needs the other rows.
    // 12 の半分は 6 だが、入力欄（composer）が残りの行を必要とする。
    // 【補足】計算式は max(MIN, min(高さ/2, 高さ−8))。NaN や 0 のような不正値は最小値 MIN_BTW_ANSWER_ROWS。
    expect(getBtwAnswerMaxRows(12)).toBe(4);
    expect(getBtwAnswerMaxRows(9)).toBe(MIN_BTW_ANSWER_ROWS);
    expect(getBtwAnswerMaxRows(0)).toBe(MIN_BTW_ANSWER_ROWS);
    expect(getBtwAnswerMaxRows(Number.NaN)).toBe(MIN_BTW_ANSWER_ROWS);
  });
});
