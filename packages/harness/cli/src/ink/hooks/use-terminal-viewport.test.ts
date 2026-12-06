/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { describe, expect, it } from 'vitest';
import type { DOMElement } from '../dom.js';
import { computeTerminalViewportVisibility } from './use-terminal-viewport.js';

// 【補足】このファイルの役割: use-terminal-viewport.ts の computeTerminalViewportVisibility() のテスト。
// この関数は「ink の要素が現在の端末の表示領域（viewport）に重なっているか」を返し、
// 画面外（スクロールバック側）に流れた要素の再描画を止める判断などに使われる。
// 計算の要点（ルート高さ H、端末行数 R の場合）:
//   - 要素の絶対位置 = 自分と祖先の Yoga の top の合計 − 祖先の scrollTop の合計
//   - H > R なら viewport の上端 = (H − R) + 1（カーソル復帰用の 1 行分さらに下にずれる）、下端 = 上端 + R
// 下の各テストの期待値は、H=20・R=10 なら上端 11・下端 21 という前提で読むとよい。

// 【補足】テスト用の DOMElement スタブ。Yoga（レイアウトエンジン）ノードの計算済み top/height と、
// 親ノード・scrollTop だけを持たせ、as unknown as で DOMElement 型として扱う。
type ElementOptions = {
  top: number;
  height: number;
  parent?: DOMElement;
  scrollTop?: number;
};

function createElement({
  top,
  height,
  parent,
  scrollTop,
}: ElementOptions): DOMElement {
  return {
    yogaNode: {
      getComputedTop: () => top,
      getComputedHeight: () => height,
    },
    parentNode: parent,
    scrollTop,
  } as unknown as DOMElement;
}

describe('computeTerminalViewportVisibility', () => {
  // 【補足】要素か端末サイズのどちらかが未取得なら、判定不能として null を返す（呼び出し側は前回値を使う）。
  it('returns null until both the element and terminal size are available', () => {
    expect(computeTerminalViewportVisibility(null, { columns: 80, rows: 24 })).toBe(
      null,
    );
    expect(
      computeTerminalViewportVisibility(
        createElement({ top: 0, height: 1 }),
        null,
      ),
    ).toBe(null);
  });

  // 【補足】画面全体（高さ 8）が端末（10 行）に収まる場合、viewport は先頭 0 から始まり、要素は見えている。
  it('detects an element intersecting a non-overflowing screen', () => {
    const root = createElement({ top: 0, height: 8 });
    const element = createElement({ top: 2, height: 3, parent: root });

    expect(
      computeTerminalViewportVisibility(element, { columns: 80, rows: 10 }),
    ).toBe(true);
  });

  // 【補足】高さ 20 > 10 行のとき viewport は 11〜20 行目。カーソル復帰の 1 行分を含めないと
  // 10 行目を「見えている」と誤判定してしまうため、10 行目は false、11 行目は true になることを確認する。
  it('includes the cursor-restore row in the overflow boundary', () => {
    const root = createElement({ top: 0, height: 20 });
    const lastScrollbackRow = createElement({
      top: 10,
      height: 1,
      parent: root,
    });
    const firstActiveRow = createElement({ top: 11, height: 1, parent: root });

    expect(
      computeTerminalViewportVisibility(lastScrollbackRow, {
        columns: 80,
        rows: 10,
      }),
    ).toBe(false);
    expect(
      computeTerminalViewportVisibility(firstActiveRow, {
        columns: 80,
        rows: 10,
      }),
    ).toBe(true);
  });

  // 【補足】8〜11 行目を占める要素は、11 行目だけでも viewport に入っていれば見えている扱い。
  it('keeps a multi-line element live while any row intersects the viewport', () => {
    const root = createElement({ top: 0, height: 20 });
    const element = createElement({ top: 8, height: 4, parent: root });

    expect(
      computeTerminalViewportVisibility(element, { columns: 80, rows: 10 }),
    ).toBe(true);
  });

  // 【補足】祖先がスクロール（scrollTop=5）していると、Yoga 上の top 15 は実際には 10 行目に表示される。
  // 10 行目は viewport（11〜）の外なので false。
  it('subtracts ancestor scroll offsets from the Yoga position', () => {
    const root = createElement({ top: 0, height: 20 });
    const scrollContainer = createElement({
      top: 0,
      height: 20,
      parent: root,
      scrollTop: 5,
    });
    const element = createElement({
      top: 15,
      height: 1,
      parent: scrollContainer,
    });

    expect(
      computeTerminalViewportVisibility(element, { columns: 80, rows: 10 }),
    ).toBe(false);
  });

  // 【補足】高さ 0 のノードは上端の 1 点として扱い、上端が [11, 21) に入るかで判定する（21 は範囲外）。
  it('treats a zero-height node as a point at its top edge', () => {
    const root = createElement({ top: 0, height: 20 });
    const atViewportTop = createElement({ top: 11, height: 0, parent: root });
    const atViewportBottom = createElement({ top: 21, height: 0, parent: root });

    expect(
      computeTerminalViewportVisibility(atViewportTop, {
        columns: 80,
        rows: 10,
      }),
    ).toBe(true);
    expect(
      computeTerminalViewportVisibility(atViewportBottom, {
        columns: 80,
        rows: 10,
      }),
    ).toBe(false);
  });
});
