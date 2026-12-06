/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { type DOMElement } from 'ink';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { findElementAtMouseEvent } from './mouse-hit.js';
import {
  layoutRowForEvent,
  measureElementPosition,
} from './measure-element-position.js';

// 【補足】このファイルの役割: mouse-hit.ts の findElementAtMouseEvent の単体テスト。
// この関数はマウスイベント（端末の 1 始まりの col/row）が、コンテナ内のどの子要素に当たったかを
// インデックスで返す（当たらなければ null）。呼び出し元は components/shared/RowMouseController.tsx や
// components/CompletionCategoryMouseController.tsx など、クリック可能なリストやタブ。
// mode は 'rect'（子の矩形全体で判定。タブ向け）と 'row'（行だけで判定。リスト向け）の 2 種類。
//
// 【補足】モックの意図: 実際の Ink 描画をせずに座標計算だけを検証するため、
// measure-element-position.js の 2 関数をモック化する。vi.mock はファイル先頭へ巻き上げ（hoist）られ、
// import より前に適用される。各テストは beforeEach で次の固定レイアウトを与える:
//   - layoutRowForEvent: 常にレイアウト行 4 を返す
//   - container: x=2, y=4, 幅 16, 高さ 2（列 2〜17）
//   - first:     x=2, y=4, 幅 6（列 2〜7）
//   - second:    x=10, y=4, 幅 6（列 10〜15）
vi.mock('./measure-element-position.js', () => ({
  layoutRowForEvent: vi.fn(),
  measureElementPosition: vi.fn(),
}));

describe('findElementAtMouseEvent', () => {
  const container = { tag: 'container' } as unknown as DOMElement;
  const first = { tag: 'first' } as unknown as DOMElement;
  const second = { tag: 'second' } as unknown as DOMElement;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(layoutRowForEvent).mockReturnValue(4);
    vi.mocked(measureElementPosition).mockImplementation((node) => {
      if (node === container) return { x: 2, y: 4, width: 16, height: 2 };
      if (node === first) return { x: 2, y: 4, width: 6, height: 1 };
      return { x: 10, y: 4, width: 6, height: 1 };
    });
  });

  // 【補足】SGR マウスイベントの列は 1 始まりなので x = col - 1 に変換される。
  // col 10 → x=9 は first（2〜7）と second（10〜15）の隙間なので null、col 11 → x=10 は second（1）。
  it('maps 1-based SGR columns and uses full child rectangles for tabs', () => {
    expect(
      findElementAtMouseEvent(
        container,
        [first, second],
        { col: 10, row: 5 },
        40,
        'rect',
      ),
    ).toBeNull();
    expect(
      findElementAtMouseEvent(
        container,
        [first, second],
        { col: 11, row: 5 },
        40,
        'rect',
      ),
    ).toBe(1);
  });

  // 【補足】矩形の右端・下端は範囲に含まない（半開区間 [x, x+width)）。
  // col 9 → x=8 は first の右端（2+6=8）なので外れ。レイアウト行 5 は高さ 1 の first（y=4）の下端なので外れ。
  it('keeps the right and bottom rectangle edges exclusive', () => {
    expect(
      findElementAtMouseEvent(
        container,
        [first, second],
        { col: 9, row: 5 },
        40,
        'rect',
      ),
    ).toBeNull();

    vi.mocked(layoutRowForEvent).mockReturnValue(5);
    expect(
      findElementAtMouseEvent(
        container,
        [first, second],
        { col: 3, row: 6 },
        40,
        'rect',
      ),
    ).toBeNull();
  });

  // 【補足】初回描画前は React の ref がまだ null。その場合は計測関数を呼ばずに null を返すこと。
  it('ignores mouse events before the container ref is attached', () => {
    expect(
      findElementAtMouseEvent(null, [first], { col: 3, row: 5 }, 40, 'row'),
    ).toBeNull();
    expect(layoutRowForEvent).not.toHaveBeenCalled();
  });

  // 【補足】端末の高さ（40）が layoutRowForEvent にそのまま渡り、フレームのはみ出し補正に使われること。
  it('passes terminal height into the shared layout mapping', () => {
    findElementAtMouseEvent(container, [first], { col: 3, row: 5 }, 40, 'row');

    expect(layoutRowForEvent).toHaveBeenCalledWith(container, 5, 40);
  });

  // 【補足】'row' モードでは、まずコンテナの列範囲（2〜17）で絞り込み、その後は行だけで判定する。
  // col 9 → x=8 は first の幅の外だが同じ行なので 0。col 19 → x=18 はコンテナの外なので null。
  it('uses child rows after the container column bound for list rows', () => {
    expect(
      findElementAtMouseEvent(
        container,
        [first, second],
        { col: 9, row: 5 },
        40,
        'row',
      ),
    ).toBe(0);
    expect(
      findElementAtMouseEvent(
        container,
        [first, second],
        { col: 19, row: 5 },
        40,
        'row',
      ),
    ).toBeNull();
  });

  // 【補足】仮想スクロールで表示中の一部（スライス）だけを渡す場合、第 6 引数 indexOffset（7）を足して
  // リスト全体でのインデックスを返すこと。
  it('returns full-list indices for a visible row slice', () => {
    expect(
      findElementAtMouseEvent(
        container,
        [first, second],
        { col: 3, row: 5 },
        40,
        'row',
        7,
      ),
    ).toBe(7);
  });

  // 【補足】'row' モードでは子の幅が 0 でも（高さがあれば）コンテナ幅の範囲で当たり判定できること。
  it('keeps zero-width list rows hittable through their container width', () => {
    vi.mocked(measureElementPosition).mockImplementation((node) =>
      node === container
        ? { x: 2, y: 4, width: 16, height: 1 }
        : { x: 2, y: 4, width: 0, height: 1 },
    );

    expect(
      findElementAtMouseEvent(
        container,
        [first],
        { col: 9, row: 5 },
        40,
        'row',
      ),
    ).toBe(0);
  });

  // 【補足】null の子（ref 未設定）は計測すらせずスキップし（計測されたら throw で失敗させる）、
  // 'rect' モードで幅 0 の退化した矩形はヒット対象にしないこと。
  it('ignores missing and degenerate child elements', () => {
    vi.mocked(measureElementPosition).mockImplementation((node) => {
      if (node === null) {
        throw new Error('null children must not be measured');
      }
      return node === container
        ? { x: 0, y: 0, width: 20, height: 2 }
        : { x: 0, y: 4, width: 0, height: 1 };
    });

    expect(
      findElementAtMouseEvent(
        container,
        [null, first],
        { col: 1, row: 5 },
        40,
        'rect',
      ),
    ).toBeNull();
  });
});
