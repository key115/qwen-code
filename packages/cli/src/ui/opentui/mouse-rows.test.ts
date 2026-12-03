/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { dispatchRowMouseEvent } from './mouse-rows.js';
import type { ListHitGeometry } from './mouse-hit.js';

// 【補足】このファイルの役割: mouse-rows.ts の dispatchRowMouseEvent() のテスト。
// メニュー/ダイアログ/補完候補のリストで、マウス移動（move）→ホバー、左クリック（left-press）→選択
// に振り分けられること、無効行・範囲外・行間の隙間では何もしないことを検証する。
// Ink 版 RowMouseController と同じ挙動（parity）を保証するのが目的。

// 【補足】テスト用のリスト配置: 幅 30・高さ 4 のコンテナに 3 項目。
// y=0 が項目0、y=1〜2 が項目1（2 行にまたがる）、y=3 が項目2。
const geometry: ListHitGeometry = {
  container: { x: 0, y: 0, width: 30, height: 4 },
  items: [
    { index: 0, top: 0, height: 1 },
    { index: 1, top: 1, height: 2 }, // multi-line （複数行にまたがる項目）
    { index: 2, top: 3, height: 1 },
  ],
};

// 【補足】コールバックを vi.fn()（呼び出しを記録するモック関数）にして、
// どちらのコールバックが何の引数で呼ばれたかを検証できるようにする。
function makeProps(isDisabled?: (index: number) => boolean) {
  return {
    geometry,
    isDisabled,
    onHoverIndex: vi.fn(),
    onSelectIndex: vi.fn(),
  };
}

describe('mouse-rows: menu/dialog/completion hover + click (RowMouseController parity)', () => {
  it('move dispatches hover for the row under the pointer', () => {
    const props = makeProps();
    expect(
      dispatchRowMouseEvent({ name: 'move', point: { x: 5, y: 0 } }, props),
    ).toBe(0);
    expect(props.onHoverIndex).toHaveBeenCalledWith(0);
    expect(props.onSelectIndex).not.toHaveBeenCalled();
  });

  it('left-press dispatches select for the row under the pointer', () => {
    const props = makeProps();
    expect(
      dispatchRowMouseEvent(
        { name: 'left-press', point: { x: 5, y: 2 } },
        props,
      ),
    ).toBe(1);
    expect(props.onSelectIndex).toHaveBeenCalledWith(1);
    expect(props.onHoverIndex).not.toHaveBeenCalled();
  });

  // 【補足】2 行の項目は上の行（y=1）でも下の行（y=2）でも同じ index 1 に解決される。
  it('multi-line items resolve across their whole span', () => {
    const props = makeProps();
    expect(
      dispatchRowMouseEvent({ name: 'move', point: { x: 5, y: 1 } }, props),
    ).toBe(1);
    expect(
      dispatchRowMouseEvent({ name: 'move', point: { x: 5, y: 2 } }, props),
    ).toBe(1);
  });

  // 【補足】x=40 はコンテナ幅 30 の外。行の範囲内でもリスト外の列ならヒットしない。
  it('ignores interactions outside the container columns', () => {
    const props = makeProps();
    expect(
      dispatchRowMouseEvent({ name: 'move', point: { x: 40, y: 0 } }, props),
    ).toBeNull();
    expect(props.onHoverIndex).not.toHaveBeenCalled();
    expect(props.onSelectIndex).not.toHaveBeenCalled();
  });

  // 【補足】isDisabled が true を返す行（ここでは index 1）はホバーもしない＝null を返す。
  it('skips disabled rows', () => {
    const props = makeProps((index) => index === 1);
    expect(
      dispatchRowMouseEvent({ name: 'move', point: { x: 5, y: 2 } }, props),
    ).toBeNull();
    expect(props.onHoverIndex).not.toHaveBeenCalled();
  });

  // 【補足】項目0（y=0）と項目1（y=3）の間の y=1〜2 は隙間。隙間では何もディスパッチしない。
  it('returns null on a gap row (nothing dispatched)', () => {
    const gapped: ListHitGeometry = {
      container: geometry.container,
      items: [
        { index: 0, top: 0, height: 1 },
        { index: 1, top: 3, height: 1 },
      ],
    };
    const props = { ...makeProps(), geometry: gapped };
    expect(
      dispatchRowMouseEvent({ name: 'move', point: { x: 5, y: 2 } }, props),
    ).toBeNull();
  });
});
