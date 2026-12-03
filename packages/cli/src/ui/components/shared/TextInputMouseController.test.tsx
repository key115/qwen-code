/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { type MutableRefObject } from 'react';
import { type DOMElement } from 'ink';
import { render } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TextInputMouseController } from './TextInputMouseController.js';
import { useMouseEvents } from '../../hooks/useMouseEvents.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import {
  measureElementPosition,
  layoutRowForEvent,
} from '../../utils/measure-element-position.js';
import { type MouseEvent } from '../../utils/mouse.js';

// 【補足】このファイルの役割: TextInputMouseController（テキスト入力欄をクリックした位置へカーソルを
// 移動させる見えないコンポーネント）のテスト。端末上のクリック位置（画面の行・列、1 始まり）を
//   1) layoutRowForEvent でレイアウト行に変換し、入力行コンテナの位置（measureElementPosition）を引いて
//      「何番目の表示行（visual row）か」「行内の何列目か」を求め、
//   2) visualScrollRow（入力欄内のスクロール量）を足し、visualToLogicalMap で論理行・列に変換し、
//   3) テキスト全体の文字オフセットにして buffer.moveToOffset() を呼ぶ、という流れを検証する。
// 座標系の依存（マウス購読・端末サイズ・要素位置）はすべてモックしている。
vi.mock('../../hooks/useMouseEvents.js', () => ({ useMouseEvents: vi.fn() }));
vi.mock('../../hooks/useTerminalSize.js', () => ({ useTerminalSize: vi.fn() }));
vi.mock('../../utils/measure-element-position.js', () => ({
  measureElementPosition: vi.fn(),
  layoutRowForEvent: vi.fn(),
}));

// 【補足】{ current } 形式の ref を手作りするヘルパー（`<T,>` は .tsx でジェネリクスを JSX と区別するための記法）。
const ref = <T,>(current: T): MutableRefObject<T> => ({ current });

function makeEvent(
  partial: Partial<MouseEvent> & Pick<MouseEvent, 'name'>,
): MouseEvent {
  return {
    col: 1,
    row: 1,
    shift: false,
    meta: false,
    ctrl: false,
    button: 'left',
    ...partial,
  } as MouseEvent;
}

describe('TextInputMouseController', () => {
  const linesNode = { tag: 'lines' } as unknown as DOMElement;
  let moveToOffset: ReturnType<typeof vi.fn>;

  // Lines container rendered at screen row 5, col 2, two visual lines tall.
  // 行コンテナはレイアウト上の行 5・列 2 に描画され、表示行 2 行分の高さを持つ（下の measureElementPosition の値）。
  // 【補足】makeBuffer はテキストバッファ（入力内容とカーソルを管理するオブジェクト）の最小限の代役。
  // 内容は 'abc\ndef'。visualToLogicalMap[i] = [論理行, その行内の開始列] で、表示行 → 論理位置を対応付ける。
  function makeBuffer(overrides?: Partial<{ visualScrollRow: number }>) {
    return {
      lines: ['abc', 'def'],
      allVisualLines: ['abc', 'def'],
      visualToLogicalMap: [
        [0, 0],
        [1, 0],
      ] as Array<[number, number]>,
      visualScrollRow: overrides?.visualScrollRow ?? 0,
      moveToOffset,
    };
  }

  // Frame fills the terminal here → anchor 0 → clickVisualRow = event.row-1-y.
  // ここではフレームが端末いっぱい → anchor 0 → クリックした表示行 = event.row - 1 - y。
  beforeEach(() => {
    vi.clearAllMocks();
    moveToOffset = vi.fn();
    vi.mocked(useTerminalSize).mockReturnValue({ rows: 40, columns: 80 });
    // Frame fills the terminal → anchor 0 → layout row = terminalRow - 1.
    // フレームが端末いっぱい → anchor 0 → レイアウト行 = 端末の行 - 1。
    vi.mocked(layoutRowForEvent).mockImplementation(
      (_node, terminalRow1Based) => terminalRow1Based - 1,
    );
    vi.mocked(measureElementPosition).mockReturnValue({
      x: 2,
      y: 5,
      width: 20,
      height: 2,
    });
  });

  function mountAndGetHandler(
    buffer = makeBuffer(),
    visibleLineCount = 2,
  ): (event: MouseEvent) => void {
    render(
      <TextInputMouseController
        linesRef={ref(linesNode)}
        buffer={buffer}
        visibleLineCount={visibleLineCount}
      />,
    );
    const call = vi.mocked(useMouseEvents).mock.calls.at(-1)!;
    // Input click needs no hover, so the cheaper 'button' level is used.
    // 入力欄のクリックにはホバー情報が不要なので、負荷の低い 'button' レベル（ボタン操作のみ通知）で購読する。
    expect(call[1]).toMatchObject({ isActive: true, tracking: 'button' });
    return call[0];
  }

  it('moves the cursor to the clicked offset on left-press', () => {
    const handler = mountAndGetHandler();
    // row 6 → visual row 0 ('abc'); col 4 → text col 1 → between 'a' and 'b'.
    // 画面 6 行目 → 表示行 0（'abc'）。列 4 → テキスト列 1 → 'a' と 'b' の間。
    handler(makeEvent({ name: 'left-press', row: 6, col: 4 }));
    expect(moveToOffset).toHaveBeenCalledWith(1);
  });

  it('maps a click on the second visual line through the newline', () => {
    const handler = mountAndGetHandler();
    // row 7 → visual row 1 ('def'); col 4 → text col 1 → logical (1,1) → offset 5.
    // 画面 7 行目 → 表示行 1（'def'）。列 4 → テキスト列 1 → 論理位置 (1,1) → オフセット 5（'abc' + 改行の 4 文字 + 1）。
    handler(makeEvent({ name: 'left-press', row: 7, col: 4 }));
    expect(moveToOffset).toHaveBeenCalledWith(5);
  });

  it('applies the visual scroll offset', () => {
    const handler = mountAndGetHandler(makeBuffer({ visualScrollRow: 1 }));
    // row 6 → visual row 0 + scroll 1 = absolute visual row 1 ('def').
    // 画面 6 行目 → 表示行 0 + スクロール 1 = 絶対表示行 1（'def'）。
    handler(makeEvent({ name: 'left-press', row: 6, col: 3 }));
    // col 3 → text col 0 → start of 'def' → offset 4.
    // 列 3 → テキスト列 0 → 'def' の先頭 → オフセット 4。
    expect(moveToOffset).toHaveBeenCalledWith(4);
  });

  it('applies a negative anchor when the frame overflows the screen', () => {
    // Frame 4 rows taller than the terminal → anchor -4 → +4-row correction.
    // フレームが端末より 4 行高い → anchor -4 → +4 行の補正（上部が画面外にスクロールアウトしているため）。
    vi.mocked(useTerminalSize).mockReturnValue({ rows: 8, columns: 80 });
    vi.mocked(layoutRowForEvent).mockImplementation(
      (_node, terminalRow1Based, terminalHeight) => {
        const anchor = Math.min(0, terminalHeight - 12); // frame height 12 （フレームの高さ 12）
        return terminalRow1Based - 1 - anchor;
      },
    );
    vi.mocked(measureElementPosition).mockReturnValue({
      x: 2,
      y: 9,
      width: 20,
      height: 2,
    });
    const handler = mountAndGetHandler();
    // row 6 → layoutRow = 6 - 1 - (-4) = 9; clickVisualRow = 9 - 9 = 0 ('abc');
    // col 4 → text col 1 → offset 1.
    //
    // 日本語
    // 画面 6 行目 → レイアウト行 = 6 - 1 - (-4) = 9。クリック表示行 = 9 - 9 = 0（'abc'）。
    // 列 4 → テキスト列 1 → オフセット 1。
    handler(makeEvent({ name: 'left-press', row: 6, col: 4 }));
    expect(moveToOffset).toHaveBeenCalledWith(1);
  });

  it('clamps a click in the prefix columns to the line start', () => {
    const handler = mountAndGetHandler();
    // col 1 < lines x (2) → clickVisualCol clamps to 0 → start of line → offset 0.
    // 列 1 は行コンテナの x（2）より左（プロンプト記号などの接頭辞部分）→ 列は 0 に丸められ → 行頭 → オフセット 0。
    handler(makeEvent({ name: 'left-press', row: 6, col: 1 }));
    expect(moveToOffset).toHaveBeenCalledWith(0);
  });

  it('ignores clicks above or below the rendered lines', () => {
    const handler = mountAndGetHandler();
    handler(makeEvent({ name: 'left-press', row: 5, col: 4 })); // row above lines (y=5 → visual -0? ) （行コンテナより上の行）
    handler(makeEvent({ name: 'left-press', row: 99, col: 4 })); // far below （はるか下）
    // row 5 → clickVisualRow = 5-1-5 = -1 (above) → ignored; row 99 → below → ignored.
    // 画面 5 行目 → 表示行 = 5-1-5 = -1（上にはみ出し）→ 無視。99 行目 → 下にはみ出し → 無視。
    expect(moveToOffset).not.toHaveBeenCalled();
  });

  it('ignores non-left-press events (hover, release, scroll)', () => {
    const handler = mountAndGetHandler();
    handler(makeEvent({ name: 'move', row: 6, col: 4 }));
    handler(makeEvent({ name: 'left-release', row: 6, col: 4 }));
    handler(makeEvent({ name: 'scroll-down', row: 6, col: 4 }));
    expect(moveToOffset).not.toHaveBeenCalled();
  });
});
