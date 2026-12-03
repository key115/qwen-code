/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { createRef } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render } from 'ink-testing-library';
import { act } from '@testing-library/react';
import { Text } from 'ink';
import { ScrollableList, type ScrollableListRef } from './ScrollableList.js';
import { SCROLL_TO_ITEM_END } from './VirtualizedList.js';
import { KeypressProvider } from '../../contexts/KeypressContext.js';

// 【補足】このファイルの役割: ScrollableList（VirtualizedList を土台に、マウスのホイール/スクロールバー
// ドラッグやキーボード（Shift+↑↓、PageUp/Down、Ctrl+Home/End）でスクロールできるリスト。
// 会話履歴（トランスクリプト）表示などで使われる）のテスト。
// stdin に端末が送るのと同じエスケープシーケンス（SGR マウス形式や CSI キー）を書き込み、
// 実際の入力パイプライン（KeypressProvider → useMouseEvents/useKeypress → スクロール処理）を通して
// 表示範囲（どの item が画面に入っているか）や scrollTop を検証する。
// 【補足】要素の画面上の位置は Ink 外部では測れないため、常に (0,0)・幅 40・高さ 5 を返すようモックする。
vi.mock('../../utils/measure-element-position.js', () => ({
  measureElementPosition: () => ({ x: 0, y: 0, width: 40, height: 5 }),
}));

// ink-testing-library's fake stdout has no `isTTY`, but `useMouseEvents` now
// gates SGR mouse mode on `stdout.isTTY` (so it never leaks escapes into piped
// output). Report a TTY here so the scrollbar/wheel pipeline arms as it does in
// a real terminal; without this the mouse-scroll assertions never receive
// events. Preserve every other ink export.
//
// 日本語
// ink-testing-library の偽の stdout には `isTTY` がない。一方 `useMouseEvents` は現在、
// SGR マウスモードを `stdout.isTTY` で制限している（パイプ出力にエスケープシーケンスを漏らさないため）。
// そこでここでは TTY（端末）であると報告し、本物の端末と同じようにスクロールバー/ホイールの
// 処理経路が有効になるようにする。これがないとマウススクロールの検証にイベントが届かない。
// ink の他のエクスポートはすべてそのまま残す。
vi.mock('ink', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ink')>();
  return {
    ...actual,
    useStdout: () => ({
      stdout: { write: vi.fn(), isTTY: true },
      writeToStdout: vi.fn(),
    }),
  };
});

type Item = { id: number; label: string };

// `useKeypress` (called unconditionally inside ScrollableList) requires a
// KeypressProvider ancestor or it throws. Wrap every test render in one.
//
// 日本語
// `useKeypress`（ScrollableList 内で無条件に呼ばれる）は祖先に KeypressProvider がないと例外を投げる。
// そのため、すべてのテスト描画をこれで包む。
const withKeypress = (children: React.ReactNode) => (
  <KeypressProvider kittyProtocolEnabled={false}>{children}</KeypressProvider>
);

const makeItems = (n: number): Item[] =>
  Array.from({ length: n }, (_, i) => ({ id: i, label: `item-${i}` }));

// Mouse wheel/drag scrolling is coalesced to one viewport update per ~16ms
// frame (useFrameCoalescedFlush). Wait past that window so the real timer
// fires before asserting — this exercises the production batching path.
//
// 日本語
// マウスのホイール/ドラッグによるスクロールは、約 16ms のフレームごとに 1 回のビューポート更新へ
// まとめられる（useFrameCoalescedFlush）。検証前にその時間を超えて待ち、本物のタイマーを発火させる。
// これにより本番と同じまとめ処理（バッチ処理）の経路をテストできる。
// 【補足】ホイールイベントは短時間に大量に届くため、1 件ごとに再描画すると重くなる。そのための間引き。
const flushScrollFrame = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });

const keyExtractor = (item: Item) => `k-${item.id}`;
const estimatedItemHeight = () => 1;

// 【補足】SGR 形式のマウスイベント（端末が送るエスケープシーケンス）を生成するヘルパー群。
// 書式は ESC[<ボタン番号;列;行 の後に M（押下・移動）または m（解放）。列・行は 1 始まり。
// ボタン番号: 0=左押下、32=左ボタンを押したままの移動（ドラッグ）、64=ホイール上、65=ホイール下。
const ESC = '\x1b';
const wheelUp = (col = 1, row = 1) => `${ESC}[<64;${col};${row}M`;
const wheelDown = (col = 1, row = 1) => `${ESC}[<65;${col};${row}M`;
const leftPress = (col: number, row: number) => `${ESC}[<0;${col};${row}M`;
const leftDrag = (col: number, row: number) => `${ESC}[<32;${col};${row}M`;
const leftRelease = (col: number, row: number) => `${ESC}[<0;${col};${row}m`;

describe('<ScrollableList /> mouse scrolling', () => {
  it('routes wheel SGR events to viewport scroll (window shifts)', async () => {
    // When scrolled to top, item-0 is in the visible window; after enough
    // wheel-down events it should be scrolled out; wheel-up brings it back.
    //
    // 日本語
    // 先頭までスクロールした状態では item-0 が表示範囲にある。十分な回数ホイールを下に回すと
    // item-0 は範囲外に出て、ホイールを上に回すと戻ってくる。
    // 【補足】初回描画直後に rerender するのは、測定値（高さなど）を反映した 2 回目の描画を確実に行わせるため【推測】。
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;

    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    // Initially scrolled to top: item-0 .. item-4 visible.
    // 初期状態は先頭: item-0〜item-4 が見える。
    expect(lastFrame()).toContain('item-0');

    // Feed several wheel-down events.
    // ホイール下イベントを数回送る。
    await act(async () => {
      for (let i = 0; i < 5; i++) stdin.write(wheelDown(5, 5));
    });
    await flushScrollFrame();
    // After scrolling down, item-0 should no longer be in the window.
    // 下へスクロールした後は、item-0 は表示範囲にないはず。
    expect(lastFrame()).not.toContain('item-0');

    // Wheel back up to bring item-0 back into view.
    // ホイールを上に戻して item-0 を再び表示させる。
    await act(async () => {
      for (let i = 0; i < 10; i++) stdin.write(wheelUp(5, 5));
    });
    await flushScrollFrame();
    expect(lastFrame()).toContain('item-0');
  });

  // 【補足】1 フレーム内にまとめられた大量のホイールイベントでも、移動量が欠けずに全部反映されること。
  // 200 件・高さ 5 の末尾（scrollTop=195）から 30 回ホイール上 → 195 - 90 = 105。
  // つまりホイール 1 刻みで 3 行スクロールする計算になる。
  it('preserves the full delta of a coalesced wheel burst', async () => {
    const listRef = createRef<ScrollableListRef<Item>>();
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;
    const Wrapper = () => (
      <ScrollableList<Item>
        ref={listRef}
        hasFocus
        data={makeItems(200)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={SCROLL_TO_ITEM_END}
        initialScrollOffsetInIndex={SCROLL_TO_ITEM_END}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(listRef.current?.getScrollState().scrollTop).toBe(195);

    await act(async () => {
      for (let i = 0; i < 30; i++) stdin.write(wheelUp(5, 5));
    });
    await flushScrollFrame();

    expect(listRef.current?.getScrollState().scrollTop).toBe(105);
  });

  it('does not crash when hasFocus is false (mouse pipeline inactive)', () => {
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus={false}
        data={makeItems(10)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    expect(() => {
      stdin.write(wheelUp());
    }).not.toThrow();
  });

  // 【補足】リスト本体（スクロールバー以外）でのクリックやドラッグは、テキスト選択などに使われるので
  // 表示位置を動かしてはならない。
  it('does not move the rendered window on content-area clicks', async () => {
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(20)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={SCROLL_TO_ITEM_END}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    const before = lastFrame();

    await act(async () => {
      stdin.write(leftPress(5, 5));
      stdin.write(leftDrag(5, 6));
      stdin.write(leftRelease(5, 6));
    });
    await flushScrollFrame();
    expect(lastFrame()).toBe(before);
  });

  // 【補足】スクロールバーは右端の列（幅 40 なので列 40）にある。1 行目を押して 5 行目（最下部）まで
  // ドラッグすると、末尾（item-49）まで移動する。
  it('drags the scrollbar to scroll the viewport', async () => {
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');

    await act(async () => {
      stdin.write(leftPress(40, 1));
      stdin.write(leftDrag(40, 5));
      stdin.write(leftRelease(40, 5));
    });
    await flushScrollFrame();

    expect(lastFrame()).not.toContain('item-0');
    expect(lastFrame()).toContain('item-49');
  });

  // 【補足】途中の行（3 行目＝高さ 5 の中央付近）までドラッグすると、全体の中ほど（item-23 付近）が表示される。
  it('drags the scrollbar to an intermediate viewport position', async () => {
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');

    await act(async () => {
      stdin.write(leftPress(40, 1));
      stdin.write(leftDrag(40, 3));
      stdin.write(leftRelease(40, 3));
    });
    await flushScrollFrame();

    expect(lastFrame()).not.toContain('item-0');
    expect(lastFrame()).toContain('item-23');
    expect(lastFrame()).not.toContain('item-49');
  });

  // 【補足】ドラッグ開始後にポインタがスクロールバーの列から外れても（列 35）、ドラッグは継続すること。
  // 人の手でまっすぐ縦に動かすのは難しいため、これがないと操作が途中で途切れてしまう。
  it('keeps dragging after the pointer leaves the scrollbar column', async () => {
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');

    await act(async () => {
      stdin.write(leftPress(40, 1));
      stdin.write(leftDrag(35, 5));
      stdin.write(leftRelease(35, 5));
    });
    await flushScrollFrame();

    expect(lastFrame()).not.toContain('item-0');
    expect(lastFrame()).toContain('item-49');
  });

  it('a scrollbar press cancels a still-pending wheel flush', async () => {
    // Regression: a wheel burst schedules a coalesced flush; clicking the
    // scrollbar within that window must drop the queued wheel delta so the
    // timer can't yank the view off the just-clicked row.
    //
    // 日本語
    // 回帰テスト: ホイールの連続入力はまとめ反映（flush）を予約する。その待ち時間内にスクロールバーを
    // クリックしたら、予約済みのホイール移動量を破棄しなければならない。そうしないと、タイマーが
    // 発火したときに、クリックしたばかりの位置から表示が勝手にずれてしまう。
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');

    // Wheel down (queues a flush), then immediately click the top of the
    // scrollbar — all before the frame timer fires.
    //
    // 日本語
    // ホイールを下に回し（flush が予約される）、直後にスクロールバーの最上部をクリックする。
    // すべてフレームタイマーが発火する前に行う。
    await act(async () => {
      stdin.write(wheelDown(5, 5));
      stdin.write(wheelDown(5, 5));
      stdin.write(leftPress(40, 1));
      stdin.write(leftRelease(40, 1));
    });
    await flushScrollFrame();

    // The press pinned the top; the canceled wheel must not have scrolled away.
    // クリックで先頭に固定された。取り消されたホイール入力によってスクロールしてはならない。
    expect(lastFrame()).toContain('item-0');
  });

  it('a focus loss cancels a still-pending wheel flush', async () => {
    // Regression: whoever takes focus may have just pulled the tail into view
    // (a pending approval dialog at the end of the transcript). A burst armed
    // before that flip must not land after it — with both subscribers now off,
    // it scrolls the answering surface out of the render window and nothing on
    // this list can bring it back.
    //
    // 日本語
    // 回帰テスト: フォーカスを奪った側は、ちょうど末尾を表示範囲に引き込んだところかもしれない
    // （例: トランスクリプト末尾に出た、ツール実行の承認待ちダイアログ）。フォーカスが切り替わる前に
    // 予約されたホイール移動が、切り替わった後に反映されてはならない。反映されると、両方の購読
    // （マウス・キー）がすでに無効なので、応答すべき画面が描画範囲外へスクロールされ、
    // このリストの操作では二度と戻せなくなる。
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;
    const Wrapper = ({ focused }: { focused: boolean }) => (
      <ScrollableList<Item>
        hasFocus={focused}
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, lastFrame, rerender } = render(
      withKeypress(<Wrapper focused />),
    );
    rerender(withKeypress(<Wrapper focused />));
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');

    // Queue a burst, then take focus away inside the same coalescing window.
    // 連続入力を予約し、同じまとめ反映の待ち時間内にフォーカスを外す。
    await act(async () => {
      stdin.write(wheelDown(5, 5));
      stdin.write(wheelDown(5, 5));
      rerender(withKeypress(<Wrapper focused={false} />));
    });
    await flushScrollFrame();

    expect(lastFrame()).toContain('item-0');
  });

  // 【補足】内容（3 件）が表示領域（高さ 5）に収まっていればスクロールする必要がないので、ドラッグを開始しない。
  it('does not start a scrollbar drag when content fits the viewport', async () => {
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(3)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    const before = lastFrame();

    await act(async () => {
      stdin.write(leftPress(40, 1));
      stdin.write(leftDrag(40, 5));
      stdin.write(leftRelease(40, 5));
    });
    await flushScrollFrame();

    expect(lastFrame()).toBe(before);
  });
});

// ANSI escape sequences for keyboard scroll commands.
// Modifier encoding: CSI code ; (1 + modifier_bits) char
// shift = bit 0 → modifier param = 2; ctrl = bit 2 → modifier param = 5
//
// 日本語
// キーボードによるスクロール操作の ANSI エスケープシーケンス。
// 修飾キーの符号化: CSI（ESC[）コード ; (1 + 修飾ビット) 文字
// shift はビット 0 → 修飾パラメータ 2、ctrl はビット 2 → 修飾パラメータ 5。
// 【補足】例: ESC[1;2A は Shift+↑、ESC[5~ は PageUp、ESC[1;5H は Ctrl+Home。
const SHIFT_UP = `${ESC}[1;2A`;
const SHIFT_DOWN = `${ESC}[1;2B`;
const PAGE_UP = `${ESC}[5~`;
const PAGE_DOWN = `${ESC}[6~`;
const CTRL_HOME = `${ESC}[1;5H`;
const CTRL_END = `${ESC}[1;5F`;

// 【補足】キーボードでのスクロール。キー入力は即時反映なので、マウスと違い flushScrollFrame での待機は不要。
describe('<ScrollableList /> keyboard scroll', () => {
  const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;

  it('Shift+Up scrolls up by 1 line', async () => {
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={10}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(lastFrame()).not.toContain('item-0');

    await act(async () => {
      for (let i = 0; i < 15; i++) stdin.write(SHIFT_UP);
    });
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');
  });

  it('Shift+Down scrolls down by 1 line', async () => {
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');

    await act(async () => {
      for (let i = 0; i < 5; i++) stdin.write(SHIFT_DOWN);
    });
    await act(async () => {});
    expect(lastFrame()).not.toContain('item-0');
  });

  it('PageUp scrolls up by one page (containerHeight lines)', async () => {
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={20}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(lastFrame()).not.toContain('item-0');

    // 4 PageUp with containerHeight=5 scrolls 20 lines → item-0 visible
    // containerHeight=5 で PageUp を 4 回押すと 20 行スクロール → item-0 が見える
    await act(async () => {
      for (let i = 0; i < 4; i++) stdin.write(PAGE_UP);
    });
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');
  });

  it('PageDown scrolls down by one page', async () => {
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');

    await act(async () => {
      stdin.write(PAGE_DOWN);
    });
    await act(async () => {});
    expect(lastFrame()).not.toContain('item-0');
  });

  it('Ctrl+Home scrolls to the very top', async () => {
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={SCROLL_TO_ITEM_END}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(lastFrame()).not.toContain('item-0');

    await act(async () => {
      stdin.write(CTRL_HOME);
    });
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');
  });

  it('Ctrl+End scrolls to the very bottom', async () => {
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');

    await act(async () => {
      stdin.write(CTRL_END);
    });
    await act(async () => {});
    expect(lastFrame()).toContain('item-49');
  });
});
