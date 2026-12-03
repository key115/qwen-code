/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the OpenTUI theme dialog reproduces the original ink
 * ThemeDialog content: the Auto/built-in/custom item order, capitalized
 * type column, preview-pane sample content, and the height budget split.
 *
 * 日本語
 * OpenTUI 版のテーマ（theme）ダイアログが、元の Ink 版 ThemeDialog と同じ内容を再現しているかを検証する:
 * Auto → 組み込みテーマ → カスタムテーマの並び順、先頭を大文字にした種別（type）列、
 * プレビュー欄のサンプル内容、そして高さ予算（height budget）の配分。
 */

// 【補足】このファイルの役割: dialogs-theme.tsx のヘルパー関数（テーマ一覧の組み立て・プレビュー欄の高さ計算）を単体テストする。
// 後半の computeThemePreviewLayout のテストでは、dialogs-core.ts の regionListWindow（リストに何行割り当てるか）と
// layoutUtils.ts の clampDialogHeight（ダイアログに使える高さ）を組み合わせ、
// 「どの端末の高さでも、ダイアログの枠が与えられた領域（region）より高くならない」ことを総当たりで確認する。
import { describe, it, expect, vi } from 'vitest';

// 【補足】@opentui/core はネイティブ依存を含むため、import 時に参照される定数だけのスタブに置き換える。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

import {
  buildThemeItems,
  capitalizeThemeType,
  computeThemePreviewLayout,
  THEME_DIALOG_MAX_ITEMS_TO_SHOW,
  THEME_PREVIEW_CODE,
  THEME_PREVIEW_DIFF,
} from './dialogs-theme.js';
import { regionListWindow, wrappedRows } from './dialogs-core.js';
import { clampDialogHeight } from '../utils/layoutUtils.js';

describe('capitalizeThemeType', () => {
  it('capitalizes the first character only', () => {
    expect(capitalizeThemeType('dark')).toBe('Dark');
    expect(capitalizeThemeType('light')).toBe('Light');
  });
});

// 【補足】テーマ選択リストの項目生成。先頭は常に「Auto（端末のテーマを自動検出）」、次に組み込みテーマ、最後にカスタムテーマ。
describe('buildThemeItems', () => {
  const builtIn = [
    { name: 'Default', type: 'dark' },
    { name: 'DefaultLight', type: 'light' },
  ];

  it('puts Auto first with the original labels', () => {
    const items = buildThemeItems(builtIn, []);
    expect(items[0]).toEqual({
      label: 'Auto (detect terminal theme)',
      value: 'auto',
      themeNameDisplay: 'Auto',
      themeTypeDisplay: 'Auto',
      key: 'auto',
    });
  });

  it('lists built-in themes with a capitalized type column', () => {
    const items = buildThemeItems(builtIn, []);
    expect(items[1]).toMatchObject({
      label: 'Default',
      value: 'Default',
      themeNameDisplay: 'Default',
      themeTypeDisplay: 'Dark',
      key: 'Default',
    });
  });

  it('appends custom themes last, typed Custom', () => {
    const items = buildThemeItems(builtIn, ['my-theme']);
    expect(items.at(-1)).toEqual({
      label: 'my-theme',
      value: 'my-theme',
      themeNameDisplay: 'my-theme',
      themeTypeDisplay: 'Custom',
      key: 'my-theme',
    });
    expect(items).toHaveLength(4);
  });
});

// 【補足】プレビュー欄に表示するサンプル（Python コードと diff）が Ink 版と一致すること。
// diff サンプルのみ、ハンク見出し（@@ -1,1 +1,1 @@）の行数を正しい値に直している。
describe('preview pane content parity', () => {
  it('keeps the original python sample byte-for-byte', () => {
    expect(THEME_PREVIEW_CODE).toBe(
      [
        '# function',
        'def fibonacci(n):',
        '    a, b = 0, 1',
        '    for _ in range(n):',
        '        a, b = b, a + b',
        '    return a',
      ].join('\n'),
    );
  });

  it('keeps the ink diff sample with the hunk-header counts corrected', () => {
    expect(THEME_PREVIEW_DIFF).toBe(
      [
        '--- a/util.py',
        '+++ b/util.py',
        '@@ -1,1 +1,1 @@',
        '- print("Hello, " + name)',
        '+ print(f"Hello, {name}!")',
        '',
      ].join('\n'),
    );
  });

  it('uses the original 12-row window', () => {
    expect(THEME_DIALOG_MAX_ITEMS_TO_SHOW).toBe(12);
  });
});

// 【補足】プレビュー欄のレイアウト計算 computeThemePreviewLayout(領域の高さ, フッターの行数) の検証。
// 戻り値: includePadding（余白を入れるか）・showPreview（プレビューを表示するか）・codeBlockHeight / diffHeight（各ペインの高さ）。
describe('computeThemePreviewLayout', () => {
  it('keeps padding when the region pays for it', () => {
    const layout = computeThemePreviewLayout(40, 1);
    expect(layout.includePadding).toBe(true);
    expect(layout.codeBlockHeight).toBeGreaterThan(0);
    expect(layout.diffHeight).toBeGreaterThan(0);
  });

  it('drops padding when the region cannot pay for it', () => {
    const layout = computeThemePreviewLayout(14, 1);
    expect(layout.includePadding).toBe(false);
    expect(layout.showPreview).toBe(true);
  });

  it('splits the remaining space 60/40 between code and diff', () => {
    const layout = computeThemePreviewLayout(60, 1);
    expect(layout.codeBlockHeight).toBeGreaterThanOrEqual(layout.diffHeight);
  });

  it('pins the 60/40 split to the exact pair, not just the inequality', () => {
    // Region 40 leaves the columns 34 rows; the pane chrome pays five and
    // the padding two, so the panes split 27 rows as ceil(27 * 0.6) = 17
    // code and the remaining 10 diff. A `>=` pin alone cannot tell the diff
    // pane shrinking to zero from the intended ratio.
    // 日本語
    // 領域 40 では列に 34 行が残る。ペインの枠部分が 5 行、余白が 2 行を使うので、残り 27 行を
    // ceil(27 * 0.6) = 17 行をコード、残り 10 行を diff に分ける。`>=` の比較だけでは、
    // diff ペインが 0 行に縮んでしまった場合と意図どおりの比率とを区別できないため、正確な値で固定する。
    const layout = computeThemePreviewLayout(40, 1);
    expect(layout.includePadding).toBe(true);
    expect(layout.codeBlockHeight).toBe(17);
    expect(layout.diffHeight).toBe(10);
  });

  it('stops painting the pane when even its one-row-per-pane minimum does not fit', () => {
    // Region 12 leaves the columns 6 rows; the pane chrome pays 5, so one
    // row is left — less than the code+diff minimum of two.
    // 日本語: 領域 12 では列に 6 行が残り、ペインの枠部分が 5 行使うので残りは 1 行。コード＋diff の最小 2 行に満たない。
    const layout = computeThemePreviewLayout(12, 1);
    expect(layout.showPreview).toBe(false);
  });

  it('keeps the frame no taller than the region at every budget', () => {
    // The windowed left column plus the preview column share the frame: the
    // frame (4) and the footer hint (2) come off the region, and whichever
    // column is taller must fit what is left. With 16 theme items (15
    // built-in + Auto) this is red at every region of 18 rows or fewer when
    // the pane sizes from the unwindowed item count instead of the region.
    // 日本語
    // ウィンドウ化された左列（テーマ一覧）とプレビュー列は同じ枠を共有する。領域から枠（4）とフッターのヒント（2）を引き、
    // 高い方の列が残りに収まらなければならない。テーマ 16 個（組み込み 15 ＋ Auto）の場合、ペインの高さを
    // 「領域」ではなく「ウィンドウ化前の項目数」から決めてしまうと、高さ 18 行以下のすべての領域で失敗する。
    // 【補足】高さ 10〜24 を総当たりし、左列とプレビュー列の行数を独立に計算して「6 ＋ 高い方 ≦ 領域」を確認している。
    const ITEM_COUNT = 16;
    for (let height = 10; height <= 24; height++) {
      const region = clampDialogHeight(height)!;
      const window = regionListWindow(
        region,
        // The frame (4), the title row and its margin (2) and the footer
        // hint (2) — both runs fit their one row at any width this pure
        // arithmetic walk uses.
        // 日本語
        // 枠（4）、タイトル行とその余白（2）、フッターのヒント（2）。この純粋な算術の検証で使う幅なら、
        // どちらの文字列も 1 行に収まる。
        { fixed: 8 },
        ITEM_COUNT,
        THEME_DIALOG_MAX_ITEMS_TO_SHOW,
      );
      const leftRows =
        2 + window.maxItemsToShow + (window.showScrollArrows ? 2 : 0);
      const layout = computeThemePreviewLayout(region, 1);
      const previewRows = layout.showPreview
        ? 5 +
          (layout.includePadding ? 2 : 0) +
          layout.codeBlockHeight +
          layout.diffHeight
        : 0;
      expect(6 + Math.max(leftRows, previewRows)).toBeLessThanOrEqual(region);
    }
  });

  it('keeps the frame inside the region when the footer hint wraps', () => {
    // At a 50-column terminal the frame's content is 42 columns and the
    // 45-column footer hint wraps into two rows. The list window charges
    // those rows; a pane column that charges a flat footer leaves the
    // unshrinkable frame one row taller than the region clips.
    // 日本語
    // 50 桁の端末では枠の内側が 42 桁になり、45 桁のフッターのヒントは 2 行に折り返す。リストのウィンドウは
    // その 2 行を計上しているが、プレビュー列がフッターを固定 1 行として計算すると、縮められない枠が
    // 領域のクリップ範囲より 1 行高くなってしまう。
    const ITEM_COUNT = 16;
    const CONTENT_WIDTH = 42;
    const FOOTER = '(Use Enter to select, Tab to configure scope)';
    const footerRows = wrappedRows(FOOTER, CONTENT_WIDTH);
    expect(footerRows).toBe(2);
    for (let height = 10; height <= 24; height++) {
      const region = clampDialogHeight(height)!;
      const window = regionListWindow(
        region,
        {
          fixed: 6,
          runs: [
            { text: '> Select Theme ', width: CONTENT_WIDTH },
            { text: FOOTER, width: CONTENT_WIDTH },
          ],
        },
        ITEM_COUNT,
        THEME_DIALOG_MAX_ITEMS_TO_SHOW,
      );
      const leftRows =
        2 + window.maxItemsToShow + (window.showScrollArrows ? 2 : 0);
      const layout = computeThemePreviewLayout(region, footerRows);
      const previewRows = layout.showPreview
        ? 5 +
          (layout.includePadding ? 2 : 0) +
          layout.codeBlockHeight +
          layout.diffHeight
        : 0;
      // Frame border and padding (4), the footer's margin (1) and the rows
      // the footer itself paints.
      // 日本語: 枠線と余白（4）、フッターの上余白（1）、そしてフッター自身が描画する行数。
      expect(
        5 + footerRows + Math.max(leftRows, previewRows),
      ).toBeLessThanOrEqual(region);
    }
  });
});
