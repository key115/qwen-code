// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 右クリックメニューを描画する ContextMenuOverlay.tsx のテスト。
// renderWithProviders（test-utils/render.js）で Ink の仮想端末に描画し、
// - メニューが閉じている間は何も描かない／開いたら項目を描く
// - Esc で閉じる、Enter で選択中の項目を実行する、下矢印で選択を移す（キー入力は stdin.write で送る）
// - メニューを通常の配置ではなく、保存された座標に絶対配置で重ねて描く
// ことを検証する。

import { useEffect, type ReactNode } from 'react';
import { Box, Text } from 'ink';
import { waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '../../test-utils/render.js';
import { ContextMenuOverlay } from './ContextMenuOverlay.js';
import {
  ContextMenuProvider,
  useContextMenu,
  type ContextMenuItem,
} from './ContextMenuContext.js';

// 【補足】キー入力の処理が一巡するのを待つための短い待機（20ms）。
const wait = () => new Promise((resolve) => setTimeout(resolve, 20));

// 【補足】「リンクを開く」「リンクをコピー」の 2 項目を作る。onSelect が呼ばれたかで実行された項目を判定する。
function makeItems(handlers: {
  open: () => void;
  copy: () => void;
}): ContextMenuItem[] {
  return [
    { id: 'open-link', label: 'Open Link', onSelect: handlers.open },
    { id: 'copy-link', label: 'Copy Link Address', onSelect: handlers.copy },
  ];
}

/** Opens a menu on mount so the overlay has something to render. （マウント時にメニューを開き、オーバーレイが描画するものを用意する） */
const ORIGIN = { x: 0, y: 0 };
// 【補足】useEffect でマウント直後に openMenu() を呼ぶだけのテスト用コンポーネント。
// 2 行上の JSDoc は ORIGIN ではなく、本来この MenuOpener の説明（間に ORIGIN の定義が挟まっている）。
// ORIGIN を関数の外で定数にしているのは、既定値の参照を毎回同じにして useEffect の依存配列を変えないため。
function MenuOpener({
  items,
  position = ORIGIN,
}: {
  items: ContextMenuItem[];
  position?: { x: number; y: number };
}) {
  const { openMenu } = useContextMenu();
  useEffect(() => {
    openMenu(items, position);
  }, [openMenu, items, position]);
  return null;
}

// The absolute overlay needs in-flow siblings to give the root a size (the
// transcript provides this in the real layout); replicate that here.
//
// 日本語
// 絶対配置のオーバーレイは、ルート要素に大きさを与えるため通常配置（in-flow）の兄弟要素を必要とする
// （実際の画面では会話の表示がその役を担う）。ここではそれを再現する。
function Scene({ children }: { children: ReactNode }) {
  return (
    <Box flexDirection="column">
      <Text>AAAAAAAAAA</Text>
      <Text>AAAAAAAAAA</Text>
      <Text>AAAAAAAAAA</Text>
      <Text>AAAAAAAAAA</Text>
      {children}
    </Box>
  );
}

// 【補足】各テストはメニュー（Provider）とオーバーレイを Scene の中に描画する。
describe('ContextMenuOverlay', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders nothing while the menu is closed', () => {
    const { lastFrame } = renderWithProviders(
      <Scene>
        <ContextMenuProvider>
          <ContextMenuOverlay />
        </ContextMenuProvider>
      </Scene>,
    );
    expect(lastFrame()).not.toContain('Open Link');
    expect(lastFrame()).toContain('AAAAAAAAAA');
  });

  it('renders the menu items when open', async () => {
    const handlers = { open: vi.fn(), copy: vi.fn() };
    const { lastFrame } = renderWithProviders(
      <Scene>
        <ContextMenuProvider>
          <MenuOpener items={makeItems(handlers)} />
          <ContextMenuOverlay />
        </ContextMenuProvider>
      </Scene>,
    );
    await waitFor(() => expect(lastFrame()).toContain('Open Link'));
    expect(lastFrame()).toContain('Copy Link Address');
  });

  it('Escape closes the menu', async () => {
    const handlers = { open: vi.fn(), copy: vi.fn() };
    const { lastFrame, stdin } = renderWithProviders(
      <Scene>
        <ContextMenuProvider>
          <MenuOpener items={makeItems(handlers)} />
          <ContextMenuOverlay />
        </ContextMenuProvider>
      </Scene>,
    );
    await waitFor(() => expect(lastFrame()).toContain('Open Link'));
    stdin.write('\u001b'); // Escape （Esc キー）
    await waitFor(() => expect(lastFrame()).not.toContain('Open Link'));
    expect(handlers.open).not.toHaveBeenCalled();
  });

  it('Enter executes the highlighted (first) item', async () => {
    const handlers = { open: vi.fn(), copy: vi.fn() };
    const { lastFrame, stdin } = renderWithProviders(
      <Scene>
        <ContextMenuProvider>
          <MenuOpener items={makeItems(handlers)} />
          <ContextMenuOverlay />
        </ContextMenuProvider>
      </Scene>,
    );
    await waitFor(() => expect(lastFrame()).toContain('Open Link'));
    stdin.write('\r'); // Enter （Enter キー）
    await waitFor(() => expect(handlers.open).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(lastFrame()).not.toContain('Open Link'));
  });

  it('ArrowDown + Enter executes the second item', async () => {
    const handlers = { open: vi.fn(), copy: vi.fn() };
    const { lastFrame, stdin } = renderWithProviders(
      <Scene>
        <ContextMenuProvider>
          <MenuOpener items={makeItems(handlers)} />
          <ContextMenuOverlay />
        </ContextMenuProvider>
      </Scene>,
    );
    await waitFor(() => expect(lastFrame()).toContain('Open Link'));
    stdin.write('\u001b[B'); // ArrowDown （下矢印キーのエスケープシーケンス）
    await wait();
    stdin.write('\r'); // Enter （Enter キー）
    await waitFor(() => expect(handlers.copy).toHaveBeenCalledTimes(1));
    expect(handlers.open).not.toHaveBeenCalled();
  });

  it('renders the box at the stored position, not in-flow', async () => {
    const handlers = { open: vi.fn(), copy: vi.fn() };
    const items = [
      { id: 'a', label: 'MMM', onSelect: handlers.open },
      { id: 'b', label: 'NNN', onSelect: handlers.copy },
    ];
    const { lastFrame } = renderWithProviders(
      <Scene>
        <ContextMenuProvider>
          <MenuOpener items={items} position={{ x: 2, y: 1 }} />
          <ContextMenuOverlay />
        </ContextMenuProvider>
      </Scene>,
    );
    await waitFor(() => expect(lastFrame()).toContain('MMM'));
    const lines = lastFrame()!.split('\n');
    // The border row lands on grid row 1 and the first label on row 2,
    // both offset two columns — an in-flow render would put them after the
    // four A rows (or flush left at the origin).
    //
    // 日本語
    // 枠の行はグリッドの行 1、最初のラベルは行 2 に来て、どちらも 2 列右にずれている。通常配置で
    // 描画されていたら、4 行の A の後ろ（または原点の左端）に来るはずである。
    expect(lines[1]).toContain('╭');
    expect(lines[2]).toContain('MMM');
    expect(lines[0]).not.toContain('╭');
    expect(lines[0]).not.toContain('MMM');
  });
});
