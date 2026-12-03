// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 右クリックメニューの状態管理（ContextMenuContext.tsx）のテスト。
// - contextMenuSize(): 項目のラベルからメニュー箱の幅・高さを計算する純粋関数
// - clampMenuPosition(): メニューが端末の右端・下端からはみ出さないよう表示位置を補正する純粋関数
// - ContextMenuProvider / useContextMenu(): メニューの開閉・選択行・項目実行の状態を React Context で配る
// の 3 つを検証する。特に「1 回のキー入力チャンクで closeMenu と executeIndex が続けて呼ばれても
// 項目を誤って実行しない」という、再描画を待たない同期的なガードを重点的に確認している。

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ContextMenuProvider,
  useContextMenu,
  contextMenuSize,
  clampMenuPosition,
  type ContextMenuItem,
  type ContextMenuContextValue,
} from './ContextMenuContext.js';

describe('contextMenuSize', () => {
  it('accounts for border (2) and one space of padding each side (2)', () => {
    const items: ContextMenuItem[] = [
      { id: 'a', label: 'Open Link', onSelect: vi.fn() },
    ];
    // 'Open Link' is 9 chars → width 9 + 4 = 13; 1 item + 2 border rows = 3.
    // 'Open Link' は 9 文字 → 幅は 9 + 4 = 13。高さは項目 1 行 + 枠の上下 2 行 = 3。
    expect(contextMenuSize(items)).toEqual({ width: 13, height: 3 });
  });

  it('uses the longest label for width', () => {
    const items: ContextMenuItem[] = [
      { id: 'a', label: 'Copy Link Address', onSelect: vi.fn() },
      { id: 'b', label: 'Open', onSelect: vi.fn() },
    ];
    expect(contextMenuSize(items).width).toBe('Copy Link Address'.length + 4);
    expect(contextMenuSize(items).height).toBe(4);
  });
});

// 【補足】メニュー位置の補正。引数は (希望位置, メニューの大きさ, 端末の幅, 端末の高さ)。
describe('clampMenuPosition', () => {
  const size = { width: 13, height: 3 };

  it('keeps the desired position when it fits', () => {
    expect(clampMenuPosition({ x: 5, y: 5 }, size, 80, 24)).toEqual({
      x: 5,
      y: 5,
    });
  });

  // 【補足】右端からはみ出す場合は左にずらす（x = 端末幅 - メニュー幅）。
  it('flips left near the right edge', () => {
    expect(clampMenuPosition({ x: 78, y: 5 }, size, 80, 24)).toEqual({
      x: 80 - 13,
      y: 5,
    });
  });

  // 【補足】下端からはみ出す場合は上にずらす（y = 端末高さ - メニュー高さ）。
  it('flips up near the bottom edge', () => {
    expect(clampMenuPosition({ x: 5, y: 23 }, size, 80, 24)).toEqual({
      x: 5,
      y: 24 - 3,
    });
  });

  // 【補足】メニューが端末より大きくても座標が負にならないこと。
  it('never goes negative even for oversized menus', () => {
    expect(
      clampMenuPosition({ x: 0, y: 0 }, { width: 100, height: 50 }, 80, 24),
    ).toEqual({ x: 0, y: 0 });
  });
});

describe('ContextMenuProvider', () => {
  afterEach(cleanup);

  // 【補足】Provider の中に「値を覗くだけ」の Probe コンポーネントを描画し、Context の値を取り出すヘルパー。
  function mountProbe(): ContextMenuContextValue {
    // Always return the LATEST captured value; each state change re-renders
    // the probe and refresh `latest`.
    //
    // 日本語
    // 常に「最後に捕まえた値」を返す。状態が変わるたびに Probe が再描画され、`latest` が更新される。
    let latest: ContextMenuContextValue | undefined;
    const Probe = () => {
      latest = useContextMenu();
      return null;
    };
    render(
      <ContextMenuProvider>
        <Probe />
      </ContextMenuProvider>,
    );
    const value = latest!;
    // Hand back an accessor that always reads the newest snapshot.
    // 常に最新のスナップショットを読むアクセサーを返す。
    // 【補足】Proxy は「プロパティ参照を横取りする」JavaScript の仕組み（Java の動的プロキシ java.lang.reflect.Proxy に近い）。
    // menu.menu のように読むたびに、その時点の latest からプロパティを取り出すので、テスト側は再取得不要になる。
    return new Proxy(value, {
      get: (_target, prop) => latest![prop as keyof ContextMenuContextValue],
    });
  }

  it('starts closed', () => {
    const menu = mountProbe();
    expect(menu.menu).toBeNull();
    expect(menu.selectedIndex).toBe(0);
  });

  it('openMenu stores items and position; closeMenu clears', () => {
    const menu = mountProbe();
    const items: ContextMenuItem[] = [
      { id: 'a', label: 'Open Link', onSelect: vi.fn() },
    ];
    act(() => menu.openMenu(items, { x: 2, y: 3 }));
    expect(menu.menu).toEqual({ items, position: { x: 2, y: 3 } });
    expect(menu.selectedIndex).toBe(0);
    act(() => menu.closeMenu());
    expect(menu.menu).toBeNull();
  });

  // 【補足】項目が 0 件ならメニューを開かないこと（空の箱を出さない）。
  it('ignores openMenu with an empty item list', () => {
    const menu = mountProbe();
    act(() => menu.openMenu([], { x: 0, y: 0 }));
    expect(menu.menu).toBeNull();
  });

  // 【補足】範囲外の番号を実行しようとした場合は何も実行せずにメニューだけ閉じ、
  // 正しい番号なら項目の onSelect を 1 回呼んで閉じること。
  it('executeIndex runs the item and closes; out-of-bounds is a no-op close', () => {
    const menu = mountProbe();
    const onSelect = vi.fn();
    act(() =>
      menu.openMenu([{ id: 'a', label: 'Open Link', onSelect }], {
        x: 0,
        y: 0,
      }),
    );
    act(() => menu.executeIndex(5));
    expect(onSelect).not.toHaveBeenCalled();
    expect(menu.menu).toBeNull();

    act(() =>
      menu.openMenu([{ id: 'a', label: 'Open Link', onSelect }], {
        x: 0,
        y: 0,
      }),
    );
    act(() => menu.executeIndex(0));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(menu.menu).toBeNull();
  });

  it('executeIndex right after closeMenu in the same tick is a no-op', () => {
    const menu = mountProbe();
    const onSelect = vi.fn();
    act(() =>
      menu.openMenu([{ id: 'a', label: 'Open Link', onSelect }], {
        x: 0,
        y: 0,
      }),
    );
    // KeypressContext dispatches a whole stdin chunk with no render between,
    // so closeMenu must clear the ref mirror synchronously.
    //
    // 日本語
    // KeypressContext は stdin から届いたひとかたまりのデータを、間に再描画を挟まずにまとめて配信する。
    // そのため closeMenu は ref 上の写し（menuRef）を同期的にクリアしなければならない。
    // 【補足】React の state 更新は再描画まで反映されないので、state だけを見ていると閉じた直後の
    // executeIndex がまだ開いているメニューの項目を実行してしまう。
    act(() => {
      menu.closeMenu();
      menu.executeIndex(0);
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(menu.menu).toBeNull();
  });

  it('a double executeIndex in the same tick runs the item once', () => {
    const menu = mountProbe();
    const onSelect = vi.fn();
    act(() =>
      menu.openMenu([{ id: 'a', label: 'Open Link', onSelect }], {
        x: 0,
        y: 0,
      }),
    );
    // Two Enters dispatched with no render between (one stdin chunk): the
    // second must not re-run onSelect — executeIndex nulls the mirror
    // synchronously, same guard as closeMenu.
    //
    // 日本語
    // 再描画を挟まずに Enter が 2 回配信される（stdin の 1 かたまり）場合、2 回目で onSelect を再実行してはならない。
    // executeIndex は closeMenu と同じ防御として、写し（menuRef）を同期的に null にする。
    act(() => {
      menu.executeIndex(0);
      menu.executeIndex(0);
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(menu.menu).toBeNull();
  });

  // 【補足】メニューの開閉を親（AppContainer.tsx の handleContextMenuChange）へ通知するコールバックのテスト。
  // 初回描画時の false、開いたとき true、閉じたとき false が通知されること。
  it('notifies onMenuChange when the menu opens and closes', () => {
    const onMenuChange = vi.fn();
    let latest: ContextMenuContextValue | undefined;
    const Probe = () => {
      latest = useContextMenu();
      return null;
    };
    render(
      <ContextMenuProvider onMenuChange={onMenuChange}>
        <Probe />
      </ContextMenuProvider>,
    );
    expect(onMenuChange).toHaveBeenLastCalledWith(false);
    act(() =>
      latest!.openMenu([{ id: 'a', label: 'Open Link', onSelect: vi.fn() }], {
        x: 0,
        y: 0,
      }),
    );
    expect(onMenuChange).toHaveBeenLastCalledWith(true);
    act(() => latest!.closeMenu());
    expect(onMenuChange).toHaveBeenLastCalledWith(false);
  });

  // 【補足】マウスホバーや矢印キーで選択行（ハイライト）を変えられること。
  it('setSelectedIndex updates the highlighted row', () => {
    const menu = mountProbe();
    act(() =>
      menu.openMenu(
        [
          { id: 'a', label: 'One', onSelect: vi.fn() },
          { id: 'b', label: 'Two', onSelect: vi.fn() },
        ],
        { x: 0, y: 0 },
      ),
    );
    act(() => menu.setSelectedIndex(1));
    expect(menu.selectedIndex).toBe(1);
  });
});
