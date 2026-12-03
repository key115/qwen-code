/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { useEffect, type MutableRefObject } from 'react';
import { type DOMElement } from 'ink';
import { act, render } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RowMouseController } from './RowMouseController.js';
import { useMouseEvents } from '../../hooks/useMouseEvents.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import {
  ContextMenuProvider,
  useContextMenu,
} from '../../context-menu/ContextMenuContext.js';
import {
  measureElementPosition,
  layoutRowForEvent,
} from '../../utils/measure-element-position.js';
import { type MouseEvent } from '../../utils/mouse.js';

// 【補足】このファイルの役割: RowMouseController（選択リストの各行にマウスのホバー/クリックを
// 対応付ける見えないコンポーネント。BaseSelectionList.tsx が VP＋mouseTracking 有効時にマウントする）のテスト。
// 端末のマウスイベントは「画面上の行・列（1 始まり）」で届くため、
//   1) layoutRowForEvent で画面行 → レイアウト上の行（0 始まり）に変換し、
//   2) measureElementPosition で測った各行要素の y 座標と照合して何番目の項目かを求め、
//   3) scrollOffset を足して実際の項目インデックスにする、という手順を踏む。
// テストでは座標計算に関わる useMouseEvents/useTerminalSize/measureElementPosition をすべてモックし、
// 登録されたイベントハンドラを直接呼んで onHoverIndex/onSelectIndex への通知を検証する。
// 先頭の @vitest-environment jsdom は、@testing-library/react の render に DOM 環境が必要なため。
vi.mock('../../hooks/useMouseEvents.js', () => ({ useMouseEvents: vi.fn() }));
vi.mock('../../hooks/useTerminalSize.js', () => ({ useTerminalSize: vi.fn() }));
vi.mock('../../utils/measure-element-position.js', () => ({
  measureElementPosition: vi.fn(),
  layoutRowForEvent: vi.fn(),
}));

// Stand-in for the real layoutRowForEvent: apply the frame-anchor correction
// for a given frame height (anchor = min(0, terminalHeight - frameHeight)).
//
// 日本語
// 本物の layoutRowForEvent の代役。指定したフレーム高さに対してフレームのアンカー補正を行う
// （anchor = min(0, 端末の高さ - フレームの高さ)）。
// 【補足】描画フレームが端末より高いと上部が画面外にスクロールアウトするため、その分（負の anchor）を
// 差し引いて補正する。例: 端末 8 行・フレーム 12 行なら anchor = -4 で、画面 1 行目はレイアウト 4 行目にあたる。
const mockLayoutRowForEvent = (frameHeight: number) =>
  vi
    .mocked(layoutRowForEvent)
    .mockImplementation((_node, terminalRow1Based, terminalHeight) => {
      const anchor = Math.min(0, terminalHeight - frameHeight);
      return terminalRow1Based - 1 - anchor;
    });

// 【補足】React の ref オブジェクト（{ current }）を手作りするヘルパー。`<T,>` の末尾カンマは
// .tsx ファイルでジェネリクスを JSX タグと誤認させないための書き方。
const ref = <T,>(current: T): MutableRefObject<T> => ({ current });

// 【補足】既定値（col 5, row 1, 左ボタン、修飾キーなし）を持つマウスイベントを作り、name など必要な項目だけ上書きする。
// `Partial<MouseEvent> & Pick<MouseEvent, 'name'>` は「全項目省略可。ただし name だけは必須」を表す交差型。
function makeEvent(
  partial: Partial<MouseEvent> & Pick<MouseEvent, 'name'>,
): MouseEvent {
  return {
    col: 5,
    row: 1,
    shift: false,
    meta: false,
    ctrl: false,
    button: 'left',
    ...partial,
  } as MouseEvent;
}

describe('RowMouseController', () => {
  const containerNode = { tag: 'container' } as unknown as DOMElement;
  const itemNodes = [
    { tag: 'i0' },
    { tag: 'i1' },
    { tag: 'i2' },
  ] as unknown as DOMElement[];

  let onHoverIndex: ReturnType<typeof vi.fn>;
  let onSelectIndex: ReturnType<typeof vi.fn>;

  // Frame exactly fills the terminal here → anchor 0 → layoutRow = event.row - 1.
  // Each item is one row tall, stacked from the top, so item i sits at row i.
  //
  // 日本語
  // ここではフレームがちょうど端末いっぱい → anchor は 0 → layoutRow = event.row - 1 となる。
  // 各項目は高さ 1 行で上から積まれているので、項目 i はレイアウト行 i にある。
  beforeEach(() => {
    vi.clearAllMocks();
    onHoverIndex = vi.fn();
    onSelectIndex = vi.fn();

    vi.mocked(useTerminalSize).mockReturnValue({ rows: 40, columns: 80 });
    mockLayoutRowForEvent(40); // frame fills the terminal → anchor 0 （フレームが端末いっぱい → anchor 0）
    vi.mocked(measureElementPosition).mockImplementation((node) => {
      if (node === containerNode) {
        return { x: 0, y: 0, width: 20, height: itemNodes.length };
      }
      const index = itemNodes.indexOf(node);
      return { x: 0, y: index, width: 20, height: 1 };
    });
  });

  // 【補足】RowMouseController を描画し、useMouseEvents に登録されたハンドラ（第 1 引数）を取り出す。
  // 第 2 引数のオプションが「有効かつ 'any' 追跡」であることもここで確認している。
  function mountAndGetHandler(opts?: {
    scrollOffset?: number;
    isDisabled?: (index: number) => boolean;
  }): (event: MouseEvent) => void {
    render(
      <RowMouseController
        containerRef={ref(containerNode)}
        itemRefs={ref(itemNodes)}
        scrollOffset={opts?.scrollOffset ?? 0}
        isDisabled={opts?.isDisabled}
        onHoverIndex={onHoverIndex}
        onSelectIndex={onSelectIndex}
      />,
    );
    const call = vi.mocked(useMouseEvents).mock.calls.at(-1)!;
    // Subscribes at the 'any' level so bare hover is reported.
    // ボタンを押さないホバー（移動）も通知されるよう、'any' レベルで購読する。
    expect(call[1]).toMatchObject({ isActive: true, tracking: 'any' });
    return call[0];
  }

  it('highlights the row under the pointer on move', () => {
    const handler = mountAndGetHandler();
    handler(makeEvent({ name: 'move', row: 3 })); // layout row 2 → item 2 （レイアウト行 2 → 項目 2）
    expect(onHoverIndex).toHaveBeenCalledWith(2);
    expect(onSelectIndex).not.toHaveBeenCalled();
  });

  it('selects the row under the pointer on left-press', () => {
    const handler = mountAndGetHandler();
    handler(makeEvent({ name: 'left-press', row: 1 })); // layout row 0 → item 0 （レイアウト行 0 → 項目 0）
    expect(onSelectIndex).toHaveBeenCalledWith(0);
    expect(onHoverIndex).not.toHaveBeenCalled();
  });

  it('ignores disabled rows for both hover and click', () => {
    const handler = mountAndGetHandler({ isDisabled: (i) => i === 1 });
    handler(makeEvent({ name: 'move', row: 2 })); // item 1 (disabled) （項目 1・無効）
    handler(makeEvent({ name: 'left-press', row: 2 }));
    expect(onHoverIndex).not.toHaveBeenCalled();
    expect(onSelectIndex).not.toHaveBeenCalled();
  });

  it('maps through the scroll offset', () => {
    const handler = mountAndGetHandler({ scrollOffset: 5 });
    handler(makeEvent({ name: 'move', row: 1 })); // visible pos 0 → index 5 （表示位置 0 → インデックス 5）
    expect(onHoverIndex).toHaveBeenCalledWith(5);
  });

  it('applies a negative anchor when the frame overflows the screen', () => {
    // Frame 4 rows taller than the terminal → top 4 rows scrolled off →
    // anchor -4, i.e. a +4-row correction. Items live near the bottom (high y).
    //
    // 日本語
    // フレームが端末より 4 行高い → 上の 4 行が画面外へスクロールアウト → anchor は -4、
    // つまり +4 行の補正になる。項目はフレームの下の方（y が大きい位置）にある。
    vi.mocked(useTerminalSize).mockReturnValue({ rows: 8, columns: 80 });
    mockLayoutRowForEvent(12); // frame 12 rows, terminal 8 → anchor -4 （フレーム 12 行・端末 8 行 → anchor -4）
    vi.mocked(measureElementPosition).mockImplementation((node) => {
      if (node === containerNode) {
        return { x: 0, y: 10, width: 20, height: 3 };
      }
      const index = itemNodes.indexOf(node);
      return { x: 0, y: 10 + index, width: 20, height: 1 };
    });
    const handler = mountAndGetHandler();
    // event.row 7 → layoutRow = 7 - 1 - (-4) = 10 → item at y=10 → index 0.
    // 画面 7 行目 → レイアウト行 10 → y=10 にある項目 → インデックス 0。
    handler(makeEvent({ name: 'move', row: 7 }));
    expect(onHoverIndex).toHaveBeenCalledWith(0);
  });

  it('ignores rows below the last item', () => {
    const handler = mountAndGetHandler();
    handler(makeEvent({ name: 'move', row: 10 }));
    expect(onHoverIndex).not.toHaveBeenCalled();
  });

  it('ignores interactions outside the list columns', () => {
    const handler = mountAndGetHandler();
    handler(makeEvent({ name: 'left-press', row: 1, col: 30 })); // col0 29 >= width 20 （0 始まりの列 29 が幅 20 以上なのでリスト外）
    expect(onSelectIndex).not.toHaveBeenCalled();
  });

  it('ignores scroll and release events', () => {
    const handler = mountAndGetHandler();
    handler(makeEvent({ name: 'scroll-down', row: 1 }));
    handler(makeEvent({ name: 'left-release', row: 1 }));
    expect(onHoverIndex).not.toHaveBeenCalled();
    expect(onSelectIndex).not.toHaveBeenCalled();
  });

  // 【補足】右クリック等のコンテキストメニューが開いている間は isActive=false になり、行への反応を止める。
  // MenuProbe は ContextMenuProvider 配下でメニューを開き、closeMenu を外へ取り出すためのテスト用部品。
  it('quiets while the context menu is open and resumes after it closes', () => {
    let closeMenu: (() => void) | undefined;
    const MenuProbe = () => {
      const menuContext = useContextMenu();
      closeMenu = menuContext.closeMenu;
      const { openMenu } = menuContext;
      useEffect(() => {
        openMenu([{ id: 'x', label: 'X', onSelect: () => {} }], { x: 0, y: 0 });
      }, [openMenu]);
      return null;
    };
    render(
      <ContextMenuProvider>
        <RowMouseController
          containerRef={ref(containerNode)}
          itemRefs={ref(itemNodes)}
          scrollOffset={0}
          onHoverIndex={onHoverIndex}
          onSelectIndex={onSelectIndex}
        />
        <MenuProbe />
      </ContextMenuProvider>,
    );
    // Menu open: the isActive gate is the only defense against a click on
    // the overlay also selecting the row underneath it.
    //
    // 日本語
    // メニュー表示中: メニュー（オーバーレイ）上のクリックが、その下にあるリスト行まで選択して
    // しまうのを防ぐ手段は、この isActive ゲートしかない。
    expect(vi.mocked(useMouseEvents).mock.calls.at(-1)![1]).toMatchObject({
      isActive: false,
      tracking: 'any',
    });

    act(() => closeMenu!());
    expect(vi.mocked(useMouseEvents).mock.calls.at(-1)![1]).toMatchObject({
      isActive: true,
    });
  });
});
