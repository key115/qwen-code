/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
} from 'react';
import type { RefObject } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render } from 'ink-testing-library';
import { act } from '@testing-library/react';
import { Box, Text } from 'ink';
import {
  VirtualizedList,
  type VirtualizedListRef,
  SCROLL_TO_ITEM_END,
} from './VirtualizedList.js';
import { HistoryItemDisplay } from '../HistoryItemDisplay.js';
import { buildThoughtHeadIdMap } from '../../utils/historyUtils.js';
import { SettingsContext } from '../../contexts/SettingsContext.js';
import { VirtualViewportContext } from '../../contexts/VirtualViewportContext.js';
import { KeypressProvider } from '../../contexts/KeypressContext.js';
import { ThoughtExpandedProvider } from '../../contexts/ThoughtExpandedContext.js';
import * as modRowHooks from '../../hooks/use-mod-row.js';
import type { LoadedSettings } from '../../../config/settings.js';
import type { HistoryItem } from '../../types.js';

// 【補足】このファイルの役割: 端末 UI 用の仮想化リスト VirtualizedList.tsx（同ディレクトリ）の単体テスト。
// ink-testing-library の render() で仮想端末に描画し、lastFrame()（最後に出力された画面文字列）や
// ref 経由の命令的 API（getScrollIndex / getScrollState / scrollBy など）で次を検証する:
//   - 空データ・renderStatic・初期スクロール位置（SCROLL_TO_ITEM_END / targetScrollIndex）
//   - 推定高さと実測高さのずれ（推定が大きすぎる・0 行に縮む等）があっても空白行が残らないこと
//   - 末尾追従（stick to bottom）とユーザースクロール、スクロールバー表示
//   - 実際の会話履歴コンポーネント HistoryItemDisplay と組み合わせた VP（仮想ビューポート）モードの挙動
// 【補足】Ink はレイアウト計測（measureElement）を描画後に行うため、多くのテストは
// rerender() や `await act(async () => {})` を挟んで「測定 → 再描画」のサイクルを進めてから検証する。

// 【補足】テスト用の最小アイテム型と共通ヘルパー。各アイテムは label を 1 行のテキストとして描画するので、
// 推定高さ estimatedItemHeight を 1 にすると「推定 = 実測」になり、計算が単純になる。
type Item = { id: number; label: string };

const makeItems = (n: number): Item[] =>
  Array.from({ length: n }, (_, i) => ({ id: i, label: `item-${i}` }));

const keyExtractor = (item: Item) => `k-${item.id}`;
const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;
const estimatedItemHeight = () => 1;

describe('<VirtualizedList />', () => {
  // 【補足】データが空でも例外を出さず、何も描画しないことを確認する（境界値テスト）。
  it('renders nothing visible when data is empty', () => {
    const { lastFrame } = render(
      <VirtualizedList<Item>
        data={[]}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        containerHeight={10}
        width={40}
        showScrollbar={false}
      />,
    );
    // No items, no crash. lastFrame may be empty string or whitespace.
    // アイテムなしでもクラッシュしない。lastFrame は空文字列または空白だけの場合がある。
    const frame = lastFrame() ?? '';
    expect(frame).not.toMatch(/item-/);
  });

  // 【補足】renderStatic=true は仮想化を無効にして全件を描画するモード（スクロールバック出力用）。
  // ビューポート外のアイテムも省略されないことを確認する。
  it('renders all items when renderStatic is true (full list, no virtualization)', () => {
    const { lastFrame } = render(
      <VirtualizedList<Item>
        data={makeItems(5)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        renderStatic
        containerHeight={20}
        width={40}
        showScrollbar={false}
      />,
    );
    const frame = lastFrame() ?? '';
    // All five items must render regardless of viewport size when renderStatic is on
    // renderStatic が有効なら、ビューポートの大きさに関係なく 5 件すべてが描画されなければならない
    for (let i = 0; i < 5; i++) {
      expect(frame).toContain(`item-${i}`);
    }
  });

  // 【補足】初期スクロール位置に番兵値 SCROLL_TO_ITEM_END を渡すと末尾（最後のアイテム）に
  // アンカーされることを、ref.getScrollIndex()（ビューポート先頭付近のアイテム番号）で確認する。
  it('with SCROLL_TO_ITEM_END as initialScrollIndex, anchors at the last item', () => {
    type RefShape = VirtualizedListRef<Item>;
    let listRef: RefShape | null = null;

    function Wrapper() {
      const ref = useRef<RefShape>(null);
      // Capture for assertions after render
      // 描画後のアサーションで使うために ref を外側の変数へ取り出しておく
      // 【補足】useRef の current は初回レンダー中はまだ null（コミット後に設定される）ため、
      // 2 回目のレンダーで初めて listRef に入る。下の rerender() はそのため。
      if (ref.current) listRef = ref.current;
      return (
        <VirtualizedList<Item>
          ref={ref}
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
    }

    const { rerender } = render(<Wrapper />);
    // Force commit so ref.current is populated
    // 再レンダーでコミットを確定させ、ref.current が設定された状態にする
    rerender(<Wrapper />);
    expect(listRef).not.toBeNull();
    expect(listRef!.getScrollIndex()).toBe(19);
  });

  // 【補足】推定高さ（4 行）が実測（1 行）より大きすぎる場合でも、末尾追従中のビューポートが
  // 実測値に縮み、20 件すべてが詰めて表示される（末尾に空白が残らない）ことを確認する。
  // ループで rerender + act を 2 回繰り返すのは、「測定 → 高さキャッシュ更新 → 再描画」を収束させるため。
  it('collapses bottom-stuck viewport to measured rows when estimates are too tall', async () => {
    const tallEstimate = () => 4;

    const { lastFrame, rerender } = render(
      <VirtualizedList<Item>
        data={makeItems(20)}
        renderItem={renderItem}
        estimatedItemHeight={tallEstimate}
        keyExtractor={keyExtractor}
        initialScrollIndex={SCROLL_TO_ITEM_END}
        containerHeight={20}
        width={40}
        showScrollbar={false}
      />,
    );

    for (let i = 0; i < 2; i++) {
      rerender(
        <VirtualizedList<Item>
          data={makeItems(20)}
          renderItem={renderItem}
          estimatedItemHeight={tallEstimate}
          keyExtractor={keyExtractor}
          initialScrollIndex={SCROLL_TO_ITEM_END}
          containerHeight={20}
          width={40}
          showScrollbar={false}
        />,
      );
      await act(async () => {});
    }

    const frame = lastFrame() ?? '';
    expect(frame).toContain('item-0');
    expect(frame).toContain('item-19');
    expect(frame.endsWith('item-19')).toBe(true);
  });

  // 【補足】stickToBottom=false（/btw のサイド回答のような上端固定の表示）では、
  // 測定後も先頭に留まり、末尾へ自動スクロールしないことを確認する。
  it('stays anchored to the first row when stickToBottom is false', async () => {
    const list = (
      <VirtualizedList<Item>
        data={makeItems(20)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        containerHeight={5}
        width={40}
        showScrollbar={false}
        stickToBottom={false}
      />
    );

    const { lastFrame, rerender } = render(list);
    rerender(list);
    await act(async () => {});

    // The transcript default would follow the tail after measurement; a
    // top-anchored viewport (the /btw side answer) must not.
    //
    // 日本語
    // 会話履歴（transcript）の既定動作では測定後に末尾を追いかけるが、
    // 上端に固定されたビューポート（/btw のサイド回答）ではそうなってはならない。
    const frame = lastFrame() ?? '';
    expect(frame).toContain('item-0');
    expect(frame).not.toContain('item-19');
  });

  // 【補足】アイテム数が少なくコンテナ高さ（20 行）に満たない場合、ビューポートは
  // 内容の高さ（5 行）まで縮み、上に空白行を詰めないことを確認する（出力行がちょうど 5 行）。
  it('collapses a short bottom-stuck list below the container height', async () => {
    const { lastFrame, rerender } = render(
      <VirtualizedList<Item>
        data={makeItems(5)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={SCROLL_TO_ITEM_END}
        containerHeight={20}
        width={40}
        showScrollbar={false}
      />,
    );

    rerender(
      <VirtualizedList<Item>
        data={makeItems(5)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={SCROLL_TO_ITEM_END}
        containerHeight={20}
        width={40}
        showScrollbar={false}
      />,
    );
    await act(async () => {});

    const frame = lastFrame() ?? '';
    expect(frame.split('\n')).toEqual([
      'item-0',
      'item-1',
      'item-2',
      'item-3',
      'item-4',
    ]);
  });

  it('reports zero-height shrink so collapsed items leave no blank gap', async () => {
    // Mirrors VP thought groups: the head renders a 1-line summary when
    // collapsed while continuations render nothing (zero height). The zero
    // height must be reported, otherwise the cached expanded height keeps
    // inflating totalHeight and the viewport shows a blank gap.
    //
    // 日本語
    // VP モードの思考（thought）グループを模している: 折りたたみ時、先頭（head）は 1 行の要約を描画し、
    // 続き（continuation）は何も描画しない（高さ 0）。この高さ 0 を報告しなければならない。
    // さもないと、キャッシュされた展開時の高さが totalHeight を膨らませ続け、ビューポートに空白が出る。
    // 【補足】ExpandedContext は「展開中かどうか」を配るテスト専用の React Context。
    const ExpandedContext = createContext({ expanded: true });

    const BodyWhenExpanded = () => {
      const { expanded } = useContext(ExpandedContext);
      if (!expanded) return null;
      return (
        <Box flexDirection="column">
          {Array.from({ length: 30 }, (_, i) => (
            <Text key={i}>{`thinking line ${i}`}</Text>
          ))}
        </Box>
      );
    };

    type ToggleItem = { id: number; kind: 'head' | 'body' };
    const items: ToggleItem[] = [
      { id: 0, kind: 'head' },
      { id: 1, kind: 'body' },
    ];

    // Ref-style capture: Wrapper assigns the real setter during render.
    // ref 風の取り出し: Wrapper がレンダー中に本物の setter（useState の更新関数）を代入する。
    // 【補足】これにより、テスト本体から act(() => setExpanded(false)) で状態を切り替えられる。
    let setExpanded: (v: boolean) => void = () => {};

    function Wrapper() {
      const [expanded, setState] = useState(true);
      setExpanded = setState;
      const renderItem = useCallback(
        ({ item }: { item: ToggleItem }) =>
          item.kind === 'head' ? (
            <Text>thought head</Text>
          ) : (
            <BodyWhenExpanded />
          ),
        [],
      );
      return (
        <ExpandedContext.Provider value={{ expanded }}>
          <Box flexDirection="column">
            <VirtualizedList<ToggleItem>
              data={items}
              renderItem={renderItem}
              estimatedItemHeight={() => 3}
              keyExtractor={(item) => `t-${item.id}`}
              initialScrollIndex={SCROLL_TO_ITEM_END}
              isStaticItem={() => true}
              containerHeight={40}
              width={40}
              showScrollbar={false}
            />
            <Text>FOOTER</Text>
          </Box>
        </ExpandedContext.Provider>
      );
    }

    const { lastFrame } = render(<Wrapper />);
    await act(async () => {});

    const expandedFrame = lastFrame() ?? '';
    expect(expandedFrame).toContain('thinking line 29');

    act(() => setExpanded(false));
    await act(async () => {});

    const lines = (lastFrame() ?? '').split('\n');
    const headIdx = lines.findIndex((l) => l.includes('thought head'));
    const footerIdx = lines.findIndex((l) => l.includes('FOOTER'));
    expect(headIdx).toBeGreaterThan(-1);
    // Exact adjacency, no slack: a mutant clamping reported heights to
    // >= 1 would still leave one blank row per zero-height item yet pass
    // any looser bound. A missing FOOTER (findIndex -1) fails it too.
    //
    // 日本語
    // 余裕を持たせず「ちょうど隣接」を要求する: 報告高さを 1 以上に丸める誤実装（mutant）では、
    // 高さ 0 のアイテムごとに空白行が 1 行残るが、緩い条件ではそれでも通ってしまうため。
    // FOOTER が見つからない場合（findIndex が -1）もこの条件で失敗する。
    expect(footerIdx - headIdx).toBe(1);

    // Round trip: re-expand must overwrite the cached 0 with the real
    // height so an item can never get stuck at zero height.
    //
    // 日本語
    // 往復の確認: 再展開時にはキャッシュされた 0 を実際の高さで上書きしなければならない。
    // そうでないと、アイテムが高さ 0 のまま戻らなくなる。
    act(() => setExpanded(true));
    await act(async () => {});
    expect(lastFrame() ?? '').toContain('thinking line 29');
  });

  // 【補足】measureAtFullHeight は「内容が変わったら一度だけビューポート全高で測り直す」オプション
  // （ツール実行の確認ダイアログのように内容の高さが変わる表示向け）。
  // 1 行 → 3 行に内容が変わったとき、途中フレームに古い 'confirm' 1 行だけの状態が出ず、
  // 最終的に 3 行ぴったりに縮むことを確認する。id=-1 は isStaticItem で非 static（ライブ）扱いになる。
  it('collapses after measuring changed content at full viewport height', async () => {
    const liveItems = [{ id: -1, label: 'live' }];

    const { frames, lastFrame, rerender } = render(
      <VirtualizedList<Item>
        data={liveItems}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={SCROLL_TO_ITEM_END}
        isStaticItem={(item) => item.id >= 0}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />,
    );

    const shortConfirmationItems = [{ id: -1, label: 'confirm' }];
    rerender(
      <VirtualizedList<Item>
        data={shortConfirmationItems}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={SCROLL_TO_ITEM_END}
        isStaticItem={(item) => item.id >= 0}
        containerHeight={5}
        measureAtFullHeight
        width={40}
        showScrollbar={false}
      />,
    );
    await act(async () => {});
    expect(lastFrame()?.split('\n')).toEqual(['confirm']);

    const longConfirmationItems = [
      { id: -1, label: ['confirm', 'line 2', 'line 3'].join('\n') },
    ];
    const frameCountBeforeLongContent = frames.length;
    rerender(
      <VirtualizedList<Item>
        data={longConfirmationItems}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={SCROLL_TO_ITEM_END}
        isStaticItem={(item) => item.id >= 0}
        containerHeight={5}
        measureAtFullHeight
        width={40}
        showScrollbar={false}
      />,
    );
    await act(async () => {});

    expect(
      frames.slice(frameCountBeforeLongContent).map((frame) => frame.trimEnd()),
    ).not.toContain('confirm');
    expect(lastFrame()?.split('\n')).toEqual(['confirm', 'line 2', 'line 3']);
  });

  // 【補足】targetScrollIndex を指定すると、最初に描画可能になった時点でそのアイテムに固定されることを確認する。
  it('targetScrollIndex anchors to that index on first usable render', () => {
    type RefShape = VirtualizedListRef<Item>;
    let listRef: RefShape | null = null;

    function Wrapper() {
      const ref = useRef<RefShape>(null);
      if (ref.current) listRef = ref.current;
      return (
        <VirtualizedList<Item>
          ref={ref}
          data={makeItems(10)}
          renderItem={renderItem}
          estimatedItemHeight={estimatedItemHeight}
          keyExtractor={keyExtractor}
          targetScrollIndex={5}
          containerHeight={4}
          width={40}
          showScrollbar={false}
        />
      );
    }

    const { rerender } = render(<Wrapper />);
    rerender(<Wrapper />);
    expect(listRef).not.toBeNull();
    expect(listRef!.getScrollIndex()).toBe(5);
  });

  // 【補足】範囲外の targetScrollIndex（SCROLL_TO_ITEM_END のような巨大値や負数）を渡しても、
  // 「ウォークバック」（同じオフセットを持つアイテム列の先頭まで遡る処理）が無限に近いループで
  // フリーズせず、有効範囲に丸められる（clamp）ことを確認する回帰テスト。
  // 【補足】ここでは useRef ではなく素の RefObject（{ current: null }）を使い、初回 render 直後から値を読む。
  it('clamps an out-of-range targetScrollIndex instead of freezing the walk-back', () => {
    const ref: RefObject<VirtualizedListRef<Item> | null> = { current: null };

    function Wrapper({ target }: { target: number }) {
      return (
        <VirtualizedList<Item>
          ref={ref}
          data={makeItems(10)}
          renderItem={renderItem}
          estimatedItemHeight={estimatedItemHeight}
          keyExtractor={keyExtractor}
          targetScrollIndex={target}
          containerHeight={4}
          width={40}
          showScrollbar={false}
        />
      );
    }

    const { rerender } = render(<Wrapper target={5} />);
    expect(ref.current).not.toBeNull();
    expect(ref.current!.getScrollIndex()).toBe(5);

    // SCROLL_TO_ITEM_END is Number.MAX_SAFE_INTEGER: unclamped, the
    // walk-back would compare undefined offsets ~9e15 times and freeze
    // the render phase instead of anchoring. Clamped to the last item,
    // its offset exceeds maxScroll, so the clamp effect re-anchors to the
    // bottom pixel — the same anchor scrollToIndex({ index: 9 }) resolves
    // to here.
    //
    // 日本語
    // SCROLL_TO_ITEM_END は Number.MAX_SAFE_INTEGER（約 9×10^15）。丸めなければ、ウォークバックが
    // 存在しないオフセット（undefined）との比較を約 9e15 回繰り返し、アンカーを決める前に
    // レンダーフェーズ（render phase）が固まってしまう。最後のアイテムに丸めると、そのオフセットは
    // maxScroll（最大スクロール量）を超えるので、clamp 用の effect が最下端にアンカーし直す。
    // これは scrollToIndex({ index: 9 }) がここで解決されるのと同じアンカーになる。
    // 【補足】10 件・高さ 4 行なので最下端表示時の先頭アイテムは 6（6〜9 が見える）。
    rerender(<Wrapper target={SCROLL_TO_ITEM_END} />);
    expect(ref.current!.getScrollIndex()).toBe(6);

    rerender(<Wrapper target={-5} />);
    expect(ref.current!.getScrollIndex()).toBe(0);
  });

  // 【補足】マウント時に与えた targetScrollIndex が高さ 0 の区間の途中なら、区間の先頭まで遡ることを確認する。
  it('walks a mount-time targetScrollIndex anchor back to the run start', () => {
    const ref: RefObject<VirtualizedListRef<Item> | null> = { current: null };
    // Items 2..5 estimate 0, so their offsets coincide and index 4 sits
    // mid-run; the run's first item is index 2.
    //
    // 日本語
    // アイテム 2〜5 は推定高さが 0 なので、オフセット（累積の上端位置）がすべて同じ値になり、
    // index 4 はその連続区間（run）の途中に位置する。区間の先頭アイテムは index 2。
    // 【補足】同じオフセットを持つ区間の途中を指定された場合、区間先頭まで遡って（walk back）
    // アンカーすべき、という仕様を確認している（そうしないと 2・3 が画面外に隠れてしまう）。
    const zeroRunEstimate = (i: number) => (i >= 2 && i <= 5 ? 0 : 2);

    function Wrapper() {
      return (
        <VirtualizedList<Item>
          ref={ref}
          data={makeItems(10)}
          renderItem={renderItem}
          estimatedItemHeight={zeroRunEstimate}
          keyExtractor={keyExtractor}
          targetScrollIndex={4}
          containerHeight={5}
          width={40}
          showScrollbar={false}
        />
      );
    }

    render(<Wrapper />);
    expect(ref.current).not.toBeNull();
    expect(ref.current!.getScrollIndex()).toBe(2);
  });

  // 【補足】ref の命令的 API scrollToEnd() を呼ぶと、先頭表示から最後のアイテムへ移動することを確認する。
  // act() は React の状態更新を同期的に反映させるためのラッパー。
  it('exposes scrollToEnd via imperative ref and snaps to the last item', () => {
    type RefShape = VirtualizedListRef<Item>;
    let listRef: RefShape | null = null;

    function Wrapper() {
      const ref = useRef<RefShape>(null);
      if (ref.current) listRef = ref.current;
      return (
        <VirtualizedList<Item>
          ref={ref}
          data={makeItems(30)}
          renderItem={renderItem}
          estimatedItemHeight={estimatedItemHeight}
          keyExtractor={keyExtractor}
          initialScrollIndex={0}
          containerHeight={5}
          width={40}
          showScrollbar={false}
        />
      );
    }

    const { rerender } = render(<Wrapper />);
    rerender(<Wrapper />);
    expect(listRef).not.toBeNull();
    expect(listRef!.getScrollIndex()).toBe(0);
    act(() => {
      listRef!.scrollToEnd();
    });
    rerender(<Wrapper />);
    expect(listRef!.getScrollIndex()).toBe(29);
  });

  // 【補足】scrollToIndex({ index }) で指定アイテムにアンカーが移ることを確認する。
  it('scrollToIndex moves scroll anchor to the requested index', () => {
    type RefShape = VirtualizedListRef<Item>;
    let listRef: RefShape | null = null;

    function Wrapper() {
      const ref = useRef<RefShape>(null);
      if (ref.current) listRef = ref.current;
      return (
        <VirtualizedList<Item>
          ref={ref}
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
    }

    const { rerender } = render(<Wrapper />);
    rerender(<Wrapper />);
    expect(listRef).not.toBeNull();
    act(() => {
      listRef!.scrollToIndex({ index: 12 });
    });
    rerender(<Wrapper />);
    expect(listRef!.getScrollIndex()).toBe(12);
  });

  // 【補足】1 件の renderItem が例外を投げても、リスト全体（ひいては CLI 全体）が落ちないことを確認する。
  // 実装側ではアイテムごとにエラーを隔離（ErrorBoundary 等でフォールバック表示）している。
  it('survives a renderItem that throws (isolates per-item errors)', () => {
    const data = makeItems(3);
    const renderWithBomb = ({ item }: { item: Item }) => {
      if (item.id === 1) {
        throw new Error('boom');
      }
      return <Text>{item.label}</Text>;
    };

    // Must not crash the test; a fallback row should be in the frame.
    // テストをクラッシュさせてはならない。画面にはフォールバック行が出るはず。
    // 【補足】実際のアサーションは「throw しない」ことのみで、フォールバック行の内容までは検証していない。
    expect(() =>
      render(
        <VirtualizedList<Item>
          data={data}
          renderItem={renderWithBomb}
          estimatedItemHeight={estimatedItemHeight}
          keyExtractor={keyExtractor}
          renderStatic
          containerHeight={5}
          width={40}
          showScrollbar={false}
        />,
      ),
    ).not.toThrow();
  });

  // 【補足】推定高さ関数が NaN や負数を返しても 0 に補正され、スクロール計算全体が
  // NaN に「汚染」されない（scrollHeight が有限の 0 以上の値になる）ことを確認する。
  // NaN は一度混ざると加算結果がすべて NaN になるため、防御が重要。
  it('estimator returning NaN/negative is coerced to 0 (no scroll-math poison)', () => {
    type RefShape = VirtualizedListRef<Item>;
    let listRef: RefShape | null = null;

    const badEstimator = (i: number) => {
      if (i === 1) return Number.NaN;
      if (i === 2) return -10;
      return 1;
    };

    function Wrapper() {
      const ref = useRef<RefShape>(null);
      if (ref.current) listRef = ref.current;
      return (
        <VirtualizedList<Item>
          ref={ref}
          data={makeItems(4)}
          renderItem={renderItem}
          estimatedItemHeight={badEstimator}
          keyExtractor={keyExtractor}
          containerHeight={5}
          width={40}
          showScrollbar={false}
        />
      );
    }

    expect(() => {
      const { rerender } = render(<Wrapper />);
      rerender(<Wrapper />);
    }).not.toThrow();

    // scrollHeight must be a finite, non-NaN number even with bad estimator
    // 不正な推定関数でも scrollHeight は NaN でない有限の数値でなければならない
    expect(listRef).not.toBeNull();
    const state = listRef!.getScrollState();
    expect(Number.isFinite(state.scrollHeight)).toBe(true);
    expect(state.scrollHeight).toBeGreaterThanOrEqual(0);
  });

  // 【補足】initialScrollIndex がデータ件数を超えていても、例外にならず有効範囲（0〜4）に収まることを確認する。
  it('handles initialScrollIndex pointing past the end gracefully', () => {
    type RefShape = VirtualizedListRef<Item>;
    let listRef: RefShape | null = null;

    function Wrapper() {
      const ref = useRef<RefShape>(null);
      if (ref.current) listRef = ref.current;
      return (
        <VirtualizedList<Item>
          ref={ref}
          data={makeItems(5)}
          renderItem={renderItem}
          estimatedItemHeight={estimatedItemHeight}
          keyExtractor={keyExtractor}
          initialScrollIndex={9999}
          containerHeight={5}
          width={40}
          showScrollbar={false}
        />
      );
    }

    const { rerender } = render(<Wrapper />);
    rerender(<Wrapper />);
    expect(listRef).not.toBeNull();
    // Clamped to the last valid index (4)
    // 最後の有効な添字（4）に丸められる
    expect(listRef!.getScrollIndex()).toBeLessThanOrEqual(4);
    expect(listRef!.getScrollIndex()).toBeGreaterThanOrEqual(0);
  });

  // 【補足】scrollBy(delta): 現在位置から相対的に delta 行スクロールする API の検証。
  // 正方向（下）、負方向（上、かつ末尾追従を解除）、末尾超え（末尾追従を再開）、先頭超え（0 に丸め）を確認する。
  // getScrollState() は { scrollTop: 現在の上端位置, scrollHeight: 全体の高さ, innerHeight: 表示領域の高さ } を返す。
  describe('scrollBy', () => {
    it('scrollBy positive moves the viewport down', () => {
      type RefShape = VirtualizedListRef<Item>;
      let listRef: RefShape | null = null;

      function Wrapper() {
        const ref = useRef<RefShape>(null);
        if (ref.current) listRef = ref.current;
        return (
          <VirtualizedList<Item>
            ref={ref}
            data={makeItems(30)}
            renderItem={renderItem}
            estimatedItemHeight={estimatedItemHeight}
            keyExtractor={keyExtractor}
            initialScrollIndex={0}
            containerHeight={5}
            width={40}
            showScrollbar={false}
          />
        );
      }

      const { rerender } = render(<Wrapper />);
      rerender(<Wrapper />);
      expect(listRef).not.toBeNull();
      expect(listRef!.getScrollState().scrollTop).toBe(0);

      act(() => {
        listRef!.scrollBy(3);
      });
      rerender(<Wrapper />);
      expect(listRef!.getScrollState().scrollTop).toBe(3);
    });

    it('scrollBy negative moves the viewport up and clears sticking-to-bottom', () => {
      type RefShape = VirtualizedListRef<Item>;
      let listRef: RefShape | null = null;

      function Wrapper() {
        const ref = useRef<RefShape>(null);
        if (ref.current) listRef = ref.current;
        return (
          <VirtualizedList<Item>
            ref={ref}
            data={makeItems(30)}
            renderItem={renderItem}
            estimatedItemHeight={estimatedItemHeight}
            keyExtractor={keyExtractor}
            initialScrollIndex={SCROLL_TO_ITEM_END}
            containerHeight={5}
            width={40}
            showScrollbar={false}
          />
        );
      }

      const { rerender } = render(<Wrapper />);
      rerender(<Wrapper />);
      expect(listRef).not.toBeNull();

      act(() => {
        listRef!.scrollBy(-5);
      });
      rerender(<Wrapper />);
      // After scrolling up, scrollTop should be less than maxScroll
      // 上にスクロールした後、scrollTop は maxScroll（= scrollHeight - innerHeight）より小さくなるはず
      // 【補足】ちょうど 5 行分小さいことまで検証している。
      const state = listRef!.getScrollState();
      expect(state.scrollTop).toBe(state.scrollHeight - state.innerHeight - 5);
    });

    it('scrollBy past bottom re-engages sticking-to-bottom with live end anchor', () => {
      type RefShape = VirtualizedListRef<Item>;
      let listRef: RefShape | null = null;

      function Wrapper() {
        const ref = useRef<RefShape>(null);
        if (ref.current) listRef = ref.current;
        return (
          <VirtualizedList<Item>
            ref={ref}
            data={makeItems(30)}
            renderItem={renderItem}
            estimatedItemHeight={estimatedItemHeight}
            keyExtractor={keyExtractor}
            initialScrollIndex={0}
            containerHeight={5}
            width={40}
            showScrollbar={false}
          />
        );
      }

      const { rerender } = render(<Wrapper />);
      rerender(<Wrapper />);
      expect(listRef).not.toBeNull();

      act(() => {
        listRef!.scrollBy(9999);
      });
      rerender(<Wrapper />);
      // Should be at the very end
      // 一番最後にいるはず
      expect(listRef!.getScrollIndex()).toBe(29);
      const state = listRef!.getScrollState();
      expect(state.scrollTop).toBe(state.scrollHeight - state.innerHeight);
    });

    it('scrollBy clamps to 0 when scrolling past the top', () => {
      type RefShape = VirtualizedListRef<Item>;
      let listRef: RefShape | null = null;

      function Wrapper() {
        const ref = useRef<RefShape>(null);
        if (ref.current) listRef = ref.current;
        return (
          <VirtualizedList<Item>
            ref={ref}
            data={makeItems(30)}
            renderItem={renderItem}
            estimatedItemHeight={estimatedItemHeight}
            keyExtractor={keyExtractor}
            initialScrollIndex={2}
            containerHeight={5}
            width={40}
            showScrollbar={false}
          />
        );
      }

      const { rerender } = render(<Wrapper />);
      rerender(<Wrapper />);
      expect(listRef).not.toBeNull();

      act(() => {
        listRef!.scrollBy(-9999);
      });
      rerender(<Wrapper />);
      expect(listRef!.getScrollState().scrollTop).toBe(0);
    });
  });

  // 【補足】scrollTo(offset): 絶対位置（上端からの行数）へスクロールする API の検証。
  // 範囲外の値は 0 〜 maxScroll に丸められ、maxScroll 以上なら末尾追従が再開することを確認する。
  describe('scrollTo', () => {
    it('scrollTo middle offset positions correctly', () => {
      type RefShape = VirtualizedListRef<Item>;
      let listRef: RefShape | null = null;

      function Wrapper() {
        const ref = useRef<RefShape>(null);
        if (ref.current) listRef = ref.current;
        return (
          <VirtualizedList<Item>
            ref={ref}
            data={makeItems(30)}
            renderItem={renderItem}
            estimatedItemHeight={estimatedItemHeight}
            keyExtractor={keyExtractor}
            initialScrollIndex={0}
            containerHeight={5}
            width={40}
            showScrollbar={false}
          />
        );
      }

      const { rerender } = render(<Wrapper />);
      rerender(<Wrapper />);
      expect(listRef).not.toBeNull();

      act(() => {
        listRef!.scrollTo(10);
      });
      rerender(<Wrapper />);
      expect(listRef!.getScrollState().scrollTop).toBe(10);
    });

    it('scrollTo 0 moves to the beginning', () => {
      type RefShape = VirtualizedListRef<Item>;
      let listRef: RefShape | null = null;

      function Wrapper() {
        const ref = useRef<RefShape>(null);
        if (ref.current) listRef = ref.current;
        return (
          <VirtualizedList<Item>
            ref={ref}
            data={makeItems(30)}
            renderItem={renderItem}
            estimatedItemHeight={estimatedItemHeight}
            keyExtractor={keyExtractor}
            initialScrollIndex={SCROLL_TO_ITEM_END}
            containerHeight={5}
            width={40}
            showScrollbar={false}
          />
        );
      }

      const { rerender } = render(<Wrapper />);
      rerender(<Wrapper />);
      expect(listRef).not.toBeNull();

      act(() => {
        listRef!.scrollTo(0);
      });
      rerender(<Wrapper />);
      expect(listRef!.getScrollState().scrollTop).toBe(0);
    });

    it('scrollTo past maxScroll re-engages sticking-to-bottom', () => {
      type RefShape = VirtualizedListRef<Item>;
      let listRef: RefShape | null = null;

      function Wrapper() {
        const ref = useRef<RefShape>(null);
        if (ref.current) listRef = ref.current;
        return (
          <VirtualizedList<Item>
            ref={ref}
            data={makeItems(30)}
            renderItem={renderItem}
            estimatedItemHeight={estimatedItemHeight}
            keyExtractor={keyExtractor}
            initialScrollIndex={0}
            containerHeight={5}
            width={40}
            showScrollbar={false}
          />
        );
      }

      const { rerender } = render(<Wrapper />);
      rerender(<Wrapper />);
      expect(listRef).not.toBeNull();

      act(() => {
        listRef!.scrollTo(9999);
      });
      rerender(<Wrapper />);
      expect(listRef!.getScrollIndex()).toBe(29);
      const state = listRef!.getScrollState();
      expect(state.scrollTop).toBe(state.scrollHeight - state.innerHeight);
    });

    it('scrollTo negative is clamped to 0', () => {
      type RefShape = VirtualizedListRef<Item>;
      let listRef: RefShape | null = null;

      function Wrapper() {
        const ref = useRef<RefShape>(null);
        if (ref.current) listRef = ref.current;
        return (
          <VirtualizedList<Item>
            ref={ref}
            data={makeItems(30)}
            renderItem={renderItem}
            estimatedItemHeight={estimatedItemHeight}
            keyExtractor={keyExtractor}
            initialScrollIndex={10}
            containerHeight={5}
            width={40}
            showScrollbar={false}
          />
        );
      }

      const { rerender } = render(<Wrapper />);
      rerender(<Wrapper />);
      expect(listRef).not.toBeNull();

      act(() => {
        listRef!.scrollTo(-100);
      });
      rerender(<Wrapper />);
      expect(listRef!.getScrollState().scrollTop).toBe(0);
    });
  });

  // 【補足】LLM の応答ストリーミング中は履歴アイテムが次々に追加される。
  // 末尾にいれば自動で追従し、ユーザーが上へスクロールして読んでいる間は勝手に動かない、
  // という会話 UI の基本動作を検証する。items 変数を書き換えて rerender することでデータ追加を模擬する。
  describe('auto-scroll during streaming', () => {
    it('auto-scrolls when at bottom and data grows', () => {
      type RefShape = VirtualizedListRef<Item>;
      let listRef: RefShape | null = null;
      let items = makeItems(10);

      function Wrapper() {
        const ref = useRef<RefShape>(null);
        if (ref.current) listRef = ref.current;
        return (
          <VirtualizedList<Item>
            ref={ref}
            data={items}
            renderItem={renderItem}
            estimatedItemHeight={estimatedItemHeight}
            keyExtractor={keyExtractor}
            initialScrollIndex={SCROLL_TO_ITEM_END}
            containerHeight={5}
            width={40}
            showScrollbar={false}
          />
        );
      }

      const { rerender } = render(<Wrapper />);
      rerender(<Wrapper />);
      expect(listRef).not.toBeNull();
      expect(listRef!.getScrollIndex()).toBe(9);

      // Simulate streaming: add new items
      // ストリーミングを模擬: 新しいアイテムを追加する
      items = makeItems(15);
      rerender(<Wrapper />);
      rerender(<Wrapper />);
      // Should auto-scroll to the new last item
      // 新しい最後のアイテムまで自動スクロールするはず
      expect(listRef!.getScrollIndex()).toBe(14);
    });

    it('does NOT auto-scroll when user has scrolled away from bottom', () => {
      type RefShape = VirtualizedListRef<Item>;
      let listRef: RefShape | null = null;
      let items = makeItems(20);

      function Wrapper() {
        const ref = useRef<RefShape>(null);
        if (ref.current) listRef = ref.current;
        return (
          <VirtualizedList<Item>
            ref={ref}
            data={items}
            renderItem={renderItem}
            estimatedItemHeight={estimatedItemHeight}
            keyExtractor={keyExtractor}
            initialScrollIndex={SCROLL_TO_ITEM_END}
            containerHeight={5}
            width={40}
            showScrollbar={false}
          />
        );
      }

      const { rerender } = render(<Wrapper />);
      rerender(<Wrapper />);
      expect(listRef).not.toBeNull();

      // User scrolls up
      // ユーザーが上へスクロールする
      act(() => {
        listRef!.scrollTo(0);
      });
      rerender(<Wrapper />);
      expect(listRef!.getScrollState().scrollTop).toBe(0);

      // New data arrives
      // 新しいデータが届く
      items = makeItems(25);
      rerender(<Wrapper />);
      rerender(<Wrapper />);
      // Should NOT auto-scroll — user explicitly scrolled away
      // 自動スクロールしてはならない — ユーザーが明示的に末尾から離れたため
      expect(listRef!.getScrollState().scrollTop).toBe(0);
    });

    // 【補足】一度上へスクロールしても、scrollToEnd() で末尾に戻れば自動追従が再開することを確認する。
    it('re-engages auto-scroll when user scrolls back to bottom', () => {
      type RefShape = VirtualizedListRef<Item>;
      let listRef: RefShape | null = null;
      let items = makeItems(20);

      function Wrapper() {
        const ref = useRef<RefShape>(null);
        if (ref.current) listRef = ref.current;
        return (
          <VirtualizedList<Item>
            ref={ref}
            data={items}
            renderItem={renderItem}
            estimatedItemHeight={estimatedItemHeight}
            keyExtractor={keyExtractor}
            initialScrollIndex={SCROLL_TO_ITEM_END}
            containerHeight={5}
            width={40}
            showScrollbar={false}
          />
        );
      }

      const { rerender } = render(<Wrapper />);
      rerender(<Wrapper />);
      expect(listRef).not.toBeNull();

      // User scrolls up
      // ユーザーが上へスクロールする
      act(() => {
        listRef!.scrollTo(0);
      });
      rerender(<Wrapper />);

      // User scrolls back to bottom
      // ユーザーが末尾までスクロールして戻る
      act(() => {
        listRef!.scrollToEnd();
      });
      rerender(<Wrapper />);
      expect(listRef!.getScrollIndex()).toBe(19);

      // New data arrives — should auto-scroll again
      // 新しいデータが届く — 再び自動スクロールするはず
      items = makeItems(25);
      rerender(<Wrapper />);
      rerender(<Wrapper />);
      expect(listRef!.getScrollIndex()).toBe(24);
    });
  });
});

// Hoisted to module scope so every harness rerender hands VirtualizedList
// the same element type and in-window items reconcile in place, matching
// production's stable `renderVirtualItem` over `memo(HistoryItemDisplay)`
// (MainContent). A component type rebuilt per evaluation would remount the
// whole window on every rerender and skip the persistent-mount path.
//
// 日本語
// モジュールのトップレベルに置いているのは、テストハーネスが再レンダーするたびに VirtualizedList へ
// 同じ要素型（コンポーネント関数）を渡し、表示窓内のアイテムがその場で差分更新（reconcile）されるようにするため。
// これは本番（MainContent）の安定した `renderVirtualItem` + `memo(HistoryItemDisplay)` と同じ形。
// 評価のたびにコンポーネント型を作り直すと、React は別コンポーネントとみなして毎回窓全体を
// アンマウント → 再マウントしてしまい、「マウントを維持したまま更新する」経路をテストできなくなる。
// 【補足】ThoughtItem は実際の会話履歴表示 HistoryItemDisplay をそのまま描画し、
// onRenderIndex で「どの index が描画されたか」をテストへ通知する。
const ThoughtItem = ({
  item,
  index,
  thoughtHeadId,
  onRenderIndex,
}: {
  item: HistoryItem;
  index: number;
  thoughtHeadId: number | undefined;
  onRenderIndex?: (index: number) => void;
}) => {
  onRenderIndex?.(index);
  return (
    <HistoryItemDisplay
      terminalWidth={80}
      mainAreaWidth={80}
      availableTerminalHeight={40}
      item={item}
      isPending={false}
      thoughtHeadId={thoughtHeadId}
    />
  );
};

// 【補足】VP（Virtual Viewport、端末バッファを使う仮想ビューポート）モードで、モデルの「思考（thought）」
// グループを折りたたみ/再展開したときの高さキャッシュの扱いを検証するテスト群。
// 思考グループは「head（gemini_thought）+ 続き（gemini_thought_content）× n」で構成され、
// 折りたたむと head は 1 行の要約（例: 'Thought for 1m 41s'）、続きは高さ 0 になる。
// このとき以下のような不具合が起きやすい:
//   - 展開時の高さがキャッシュに残り、空白の隙間が出る
//   - 高さ 0 の続きがキャッシュされたまま画面外にあり、再展開しても測り直されない（"cached-zero"）
//   - 高さ 0 のアイテムはオフセットが同じ値になる（coincident-offset run）ため、
//     アンカーが区間の途中や末尾に解決され、再展開時に内容がビューポートの上に押し出される
// 各テストは実際の HistoryItemDisplay と Context 群（Settings / VirtualViewport / Keypress /
// ThoughtExpanded）を組み合わせて本番に近い構成で再現する。
describe('<VirtualizedList /> VP collapsed thought groups', () => {
  // 【補足】最小限の設定モック。useTerminalBuffer=true で VP モード相当にする。
  // `as unknown as LoadedSettings` は必要なプロパティだけを持つオブジェクトを型だけ合わせるための二段キャスト。
  const settings = {
    merged: { ui: { useTerminalBuffer: true, mouseTracking: false } },
  } as unknown as LoadedSettings;

  // 【補足】body(seed, rows) は rows 行のテキストを生成する（各行 40 文字に '.' で埋める）。
  // thoughtHistory(rows, answerRows, continuations) はテスト用の会話履歴を組み立てる:
  //   [user 'hello', 思考 head（id=1）, 思考の続き × continuations, 最終回答（gemini）]
  // durationMs=101_000 は折りたたみ時の要約 'Thought for 1m 41s' になる。

  const line = (n: number) => `thought line ${n}`.padEnd(40, '.');
  const body = (seed: string, rows = 12) =>
    Array.from({ length: rows }, (_, i) => `${seed} ${line(i)}`).join('\n');

  const HEAD_ID = 1;
  const thoughtHistory = (
    rows: number,
    answerRows = 0,
    continuations = 3,
  ): HistoryItem[] => {
    const items: HistoryItem[] = [
      { id: 0, type: 'user', text: 'hello' },
      {
        id: HEAD_ID,
        type: 'gemini_thought',
        text: body('head', rows),
        durationMs: 101_000,
      } as HistoryItem,
    ];
    for (let i = 0; i < continuations; i++) {
      items.push({
        id: 2 + i,
        type: 'gemini_thought_content',
        text: body(`c${i + 1}`, rows),
      } as HistoryItem);
    }
    items.push({
      id: 2 + continuations,
      type: 'gemini',
      text: answerRows > 0 ? body('answer', answerRows) : 'final answer',
    });
    return items;
  };

  // Mirror production wiring (MainContent, AgentChatContent): derive the
  // group → head-id map from the fixture's own data instead of a
  // hardcoded lookup, so these tests validate the wiring production
  // actually produces.
  //
  // 日本語
  // 本番の配線（MainContent、AgentChatContent）を模している: 「グループ → head の id」の対応表を
  // ハードコードせず、テストデータ自身から（buildThoughtHeadIdMap で）導出する。
  // これにより、本番が実際に生成する配線をこのテストで検証できる。
  const renderThoughtItem = (
    data: HistoryItem[],
    onRenderIndex?: (index: number) => void,
  ) => {
    const headIdMap = buildThoughtHeadIdMap(data);
    const renderItem = ({
      item,
      index,
    }: {
      item: HistoryItem;
      index: number;
    }) => (
      <ThoughtItem
        item={item}
        index={index}
        thoughtHeadId={headIdMap.get(item)}
        onRenderIndex={onRenderIndex}
      />
    );
    return renderItem;
  };

  // 【補足】テスト対象のコンポーネントツリーを組み立てるヘルパー。
  // expandedHeadIds に含まれる head の思考グループだけが展開表示される（ThoughtExpandedProvider 経由）。
  // estimatedItemHeight は一律 3、isStaticItem は常に true（履歴は確定済みとして扱う）。
  const thoughtTree = (
    expandedHeadIds: ReadonlySet<number>,
    ref: RefObject<VirtualizedListRef<HistoryItem> | null>,
    data: HistoryItem[],
    initialScrollIndex?: number,
    onRenderIndex?: (index: number) => void,
    targetScrollIndex?: number,
  ) => (
    <SettingsContext.Provider value={settings}>
      <VirtualViewportContext.Provider value={true}>
        <KeypressProvider kittyProtocolEnabled={false}>
          <ThoughtExpandedProvider
            value={{ allExpanded: false, expandedHeadIds, toggle: () => {} }}
          >
            <VirtualizedList
              ref={ref}
              data={data}
              renderItem={renderThoughtItem(data, onRenderIndex)}
              estimatedItemHeight={() => 3}
              keyExtractor={(item) => `h-${item.id}`}
              isStaticItem={() => true}
              initialScrollIndex={initialScrollIndex}
              targetScrollIndex={targetScrollIndex}
              containerHeight={40}
              showScrollbar={false}
            />
          </ThoughtExpandedProvider>
        </KeypressProvider>
      </VirtualViewportContext.Provider>
    </SettingsContext.Provider>
  );

  // 【補足】イベントループを 1 周進めるヘルパー。Ink の測定 → 状態更新 → 再描画は非同期に進むので、
  // 必要な回数だけ await tick() を挟んで収束させる。setImmediate は Node.js の
  // 「現在の I/O フェーズの後に実行」するスケジューラ。
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

  // 【補足】Mods（拡張機能）への行の提供（useModRow）は、その行がビューポートに入ったとき（isInViewport）だけ
  // 行われることを確認する。useModRow を vi.spyOn で監視し、第 3 引数 input.component === 'Thinking' かつ
  // 第 4 引数 visible=true の呼び出しがあったかを調べる。
  // 手順: 1) 末尾表示（思考 head は画面外）では提供されない → 2) scrollTo(0) で head が見えたら提供される。
  // try/finally で spy を必ず元に戻し、他テストへの影響を防ぐ。
  it('offers an expanded thought to Mods only when it scrolls into view', async () => {
    const data = thoughtHistory(1, 12, 0).slice(1);
    const ref: RefObject<VirtualizedListRef<HistoryItem> | null> = {
      current: null,
    };
    const modRow = vi.spyOn(modRowHooks, 'useModRow');
    const tree = (fullDetail: boolean) => (
      <SettingsContext.Provider value={settings}>
        <KeypressProvider kittyProtocolEnabled={false}>
          <VirtualizedList
            ref={ref}
            data={data}
            renderItem={({ item, isInViewport }) => (
              <HistoryItemDisplay
                item={item}
                terminalWidth={80}
                isPending={false}
                fullDetail={fullDetail}
                modSessionId="session"
                isInViewport={isInViewport}
              />
            )}
            estimatedItemHeight={(index) => (index === 0 ? 2 : 13)}
            keyExtractor={(item) => `h-${item.id}`}
            isStaticItem={() => true}
            initialScrollIndex={SCROLL_TO_ITEM_END}
            containerHeight={10}
            showScrollbar={false}
          />
        </KeypressProvider>
      </SettingsContext.Provider>
    );
    const offeredThought = () =>
      modRow.mock.calls.some(
        ([, , input, visible]) => input?.component === 'Thinking' && visible,
      );
    try {
      const harness = render(tree(false));
      await tick();
      harness.rerender(tree(true));
      await tick();
      await tick();
      expect(harness.lastFrame()).toContain('answer thought line 11');
      expect(harness.lastFrame()).not.toContain('head thought line 0');
      expect(offeredThought()).toBe(false);

      ref.current?.scrollTo(0);
      await tick();
      await tick();
      expect(harness.lastFrame()).toContain('head thought line 0');
      expect(offeredThought()).toBe(true);
    } finally {
      modRow.mockRestore();
    }
  });

  // 【補足】展開中の思考グループを折りたたむと、予約されていた高さが解放され、
  // 画面が短く（空でない数行に）縮むことを確認する。
  it('releases reserved height when a thought group collapses', async () => {
    const data = thoughtHistory(12);
    const ref: RefObject<VirtualizedListRef<HistoryItem> | null> = {
      current: null,
    };
    const harness = render(
      thoughtTree(new Set([HEAD_ID]), ref, data, SCROLL_TO_ITEM_END),
    );
    await tick();
    await tick();
    expect((harness.lastFrame() ?? '').includes('c3 thought line 0')).toBe(
      true,
    );

    harness.rerender(thoughtTree(new Set(), ref, data, SCROLL_TO_ITEM_END));
    await tick();
    await tick();
    const lines = (harness.lastFrame() ?? '').split('\n');
    expect(lines.some((l) => l.includes('c1 thought line 0'))).toBe(false);
    expect(lines.filter((l) => l.trim() !== '').length).toBeLessThanOrEqual(6);
    expect(lines.length).toBeLessThanOrEqual(8);
    // Collapsed state must still render the head summary, not an empty
    // window (the assertions above also hold for a blank frame).
    //
    // 日本語
    // 折りたたみ状態でも head の要約は描画されていなければならず、空の窓であってはならない
    // （上のアサーションは空白フレームでも成り立ってしまうため、ここで確認する）。
    expect(lines.some((l) => l.includes('Thought for 1m 41s'))).toBe(true);
  });

  // 【補足】背の高い思考グループが画面外（ビューポートより上）で折りたたまれた場合でも、
  // スクロールして戻ったときに再マウント・再測定され、空白が固定されたままにならないことを確認する。
  it('does not lock the render window when a tall thought collapses off-screen', async () => {
    // Tall trailing answer mirrors production's bottom-stuck shape: the
    // viewport sits below the thought group, so the group collapses
    // outside the render window and only re-mounting can release its
    // cached expanded heights.
    //
    // 日本語
    // 背の高い最終回答は、本番の「末尾に張り付いた」状態を模している: ビューポートは思考グループより下にあるので、
    // グループは描画窓の外で折りたたまれ、キャッシュされた展開時の高さを解放できるのは再マウントだけになる。
    const data = thoughtHistory(60, 60);
    const ref: RefObject<VirtualizedListRef<HistoryItem> | null> = {
      current: null,
    };
    const harness = render(
      thoughtTree(new Set([HEAD_ID]), ref, data, SCROLL_TO_ITEM_END),
    );
    await tick();
    await tick();

    harness.rerender(thoughtTree(new Set(), ref, data, SCROLL_TO_ITEM_END));
    await tick();
    await tick();

    // Scroll back up to the collapsed group: it must remount,
    // re-measure, and release its stale heights instead of leaving a
    // locked blank gap.
    //
    // 日本語
    // 折りたたまれたグループまでスクロールして戻る: グループは再マウントされ、測り直され、
    // 古い高さを解放しなければならない。固定された空白の隙間を残してはならない。
    act(() => {
      ref.current?.scrollToIndex({ index: 1 });
    });
    await tick();
    for (let i = 0; i < 10; i++) {
      await tick();
    }

    const lines = (harness.lastFrame() ?? '').split('\n');
    expect(lines.some((l) => l.includes('Thought for 1m 41s'))).toBe(true);
    expect(lines.filter((l) => l.trim() === '').length).toBeLessThanOrEqual(4);
  });

  // 【補足】キャッシュされた高さ 0 の続き（cached-zero）が 5 件連続してビューポート上端にあるとき、
  // 再展開の 1 回の描画パスで全件がマウントされ、正しい高さに「修復（heal）」されることを確認する。
  // 1 パスで 1 件ずつしか直らないと、何度も再描画が走り画面がガタつく。
  it('heals every cached-zero continuation at the viewport top in one pass', async () => {
    const data = thoughtHistory(12, 0, 5);
    const ref: RefObject<VirtualizedListRef<HistoryItem> | null> = {
      current: null,
    };
    const harness = render(
      thoughtTree(new Set([HEAD_ID]), ref, data, SCROLL_TO_ITEM_END),
    );
    await tick();
    await tick();

    // Collapse while the group is still mounted so all five
    // continuations measure 0 and cache it, then grow the answer: the
    // bottom-stuck viewport moves below the collapsed group and the
    // cached zeros persist off-screen.
    //
    // 日本語
    // グループがマウントされている間に折りたたみ、5 件の続きすべてに高さ 0 を測定・キャッシュさせる。
    // 次に回答を長くする: 末尾に張り付いたビューポートは折りたたまれたグループより下へ移動し、
    // キャッシュされた 0 は画面外に残り続ける。
    harness.rerender(thoughtTree(new Set(), ref, data, SCROLL_TO_ITEM_END));
    await tick();
    await tick();
    const tallData = thoughtHistory(12, 60, 5);
    harness.rerender(thoughtTree(new Set(), ref, tallData, SCROLL_TO_ITEM_END));
    await tick();
    await tick();

    // Scroll while still collapsed: the viewport top lands exactly on
    // the coincident-offset run while the cached zeros are stable.
    // scrollToIndex lands on the run's own offset; scrollTo(2) lands
    // before the run and heals via a whole-list mount instead.
    //
    // 日本語
    // 折りたたんだままスクロールする: キャッシュされた 0 が安定している状態で、ビューポート上端が
    // ちょうど「オフセットが一致する区間（coincident-offset run）」に乗るようにする。
    // scrollToIndex なら区間自身のオフセットに着地する。scrollTo(2) だと区間の手前に着地し、
    // 代わりにリスト全体のマウントによって修復されてしまう（このテストの目的から外れる）。
    act(() => {
      ref.current?.scrollToIndex({ index: 2 });
    });
    await tick();
    await tick();

    // Re-expand: the render pass computing the window from the cached
    // zeros must mount the run's FIRST item. Indices render ascending
    // per pass, so the first descending step ends that first pass; a
    // one-step (`if`) or missing walk-back starts the window mid-run
    // and heals the run one item per pass. A `<=` walk-back collapses
    // the window to index 0 and mounts the whole list.
    //
    // 日本語
    // 再展開: キャッシュされた 0 から描画窓を計算する描画パスは、区間の「最初の」アイテムをマウントしなければならない。
    // 1 パス内では index が昇順に描画されるので、最初に index が減った地点で最初のパスが終わったと判断できる。
    // ウォークバックが 1 段だけ（`if` で実装）または無い場合、窓は区間の途中から始まり、
    // 1 パスに 1 件ずつしか修復されない。逆に `<=` で遡りすぎると窓が index 0 まで広がり、リスト全体をマウントしてしまう。
    // 【補足】そのため最初のパスがちょうど [2, 3, 4, 5, 6, 7]（続き 5 件 + 回答）であることを期待している。
    const rendered: number[] = [];
    harness.rerender(
      thoughtTree(new Set([HEAD_ID]), ref, tallData, SCROLL_TO_ITEM_END, (i) =>
        rendered.push(i),
      ),
    );
    const firstPass: number[] = [];
    for (const i of rendered) {
      if (firstPass.length > 0 && i <= firstPass[firstPass.length - 1]) break;
      firstPass.push(i);
    }
    expect(firstPass).toEqual([2, 3, 4, 5, 6, 7]);
    for (let i = 0; i < 10; i++) {
      await tick();
    }

    // Every cached zero must be healed in this one pass: each unhealed
    // continuation leaves scrollHeight 12 rows short of the fully
    // healed total.
    // 137 = user(2) + expanded head(14) + 5×12 continuation rows + answer(61)
    //
    // 日本語
    // キャッシュされた 0 はこの 1 パスですべて修復されなければならない: 修復されない続きが 1 件あるごとに、
    // scrollHeight は完全修復時の合計より 12 行少なくなる。
    // 137 = ユーザー入力(2) + 展開した head(14) + 続き 5 件×12 行 + 回答(61)
    expect(ref.current!.getScrollState().scrollHeight).toBe(137);
  });

  // 【補足】高さ 0 の区間にスクロールしたとき、アンカーが区間の先頭アイテムに解決され、
  // 再展開しても思考の内容（'c1 thought line 0'）がビューポートの上へ押し出されず見えることを確認する。
  it('anchors to the first item of a cached-zero run so re-expand stays visible', async () => {
    const data = thoughtHistory(12);
    const ref: RefObject<VirtualizedListRef<HistoryItem> | null> = {
      current: null,
    };
    const harness = render(
      thoughtTree(new Set([HEAD_ID]), ref, data, SCROLL_TO_ITEM_END),
    );
    await tick();
    await tick();

    // Collapse so the continuations cache 0, then grow the answer to pin
    // the viewport bottom-stuck below the collapsed group.
    //
    // 日本語
    // 折りたたんで続きに高さ 0 をキャッシュさせ、次に回答を長くして、
    // ビューポートを折りたたまれたグループより下の末尾に張り付かせる。
    harness.rerender(thoughtTree(new Set(), ref, data, SCROLL_TO_ITEM_END));
    await tick();
    await tick();
    const tallData = thoughtHistory(12, 60);
    harness.rerender(thoughtTree(new Set(), ref, tallData, SCROLL_TO_ITEM_END));
    await tick();
    await tick();

    // Land the viewport top exactly on the coincident-offset run.
    // ビューポート上端を、オフセットが一致する区間にちょうど着地させる。
    act(() => {
      ref.current?.scrollToIndex({ index: 2 });
    });
    await tick();
    await tick();
    // findLastLE alone resolves to the run's LAST index (the answer);
    // the anchor must walk back to the run's first item.
    //
    // 日本語
    // findLastLE（offset 以下となる最大の添字を探す二分探索）だけだと、区間の「最後の」添字（回答）に解決されてしまう。
    // アンカーは区間の最初のアイテムまで遡らなければならない。
    expect(ref.current!.getScrollIndex()).toBe(2);

    // Re-expand: the healed heights must not push the group's content
    // above the viewport.
    // 再展開: 修復された高さによって、グループの内容がビューポートより上へ押し出されてはならない。
    harness.rerender(
      thoughtTree(new Set([HEAD_ID]), ref, tallData, SCROLL_TO_ITEM_END),
    );
    await tick();
    for (let i = 0; i < 10; i++) {
      await tick();
    }
    expect((harness.lastFrame() ?? '').includes('c1 thought line 0')).toBe(
      true,
    );
  });

  // 【補足】スクロールした状態で折りたたみ → 再展開しても、画面が空白のまま固まらず、
  // すべての高さが正しく修復される（scrollHeight=159）ことを確認する回帰テスト。
  it('re-expands to a non-empty healed frame after collapsing while scrolled', async () => {
    // Keyboard path from the #8570 real-TUI verification: expand, PageUp
    // away from the bottom, collapse (Alt+T), re-expand (Alt+T). The
    // collapse cascade walks the anchor to the top and re-engages
    // sticking-to-bottom; the re-expanded window must still cover the
    // bottom-stuck viewport instead of stranding it over unmounted
    // cached-zero continuations (a persistent all-blank frame that only
    // a scroll healed).
    //
    // 日本語
    // #8570 の実 TUI 検証で使ったキーボード操作の再現: 展開 → PageUp で末尾から離れる →
    // 折りたたみ（Alt+T）→ 再展開（Alt+T）。折りたたみによる連鎖的な再計算でアンカーが先頭まで移動し、
    // 末尾追従が再開する。再展開後の描画窓は、末尾に張り付いたビューポートを覆っていなければならない。
    // さもないと、マウントされていない高さ 0 キャッシュの続きの上にビューポートが取り残され、
    // スクロールするまで直らない全面空白のフレームが続いてしまう。
    const data = thoughtHistory(30, 4, 4);
    const ref: RefObject<VirtualizedListRef<HistoryItem> | null> = {
      current: null,
    };
    const harness = render(
      thoughtTree(new Set([HEAD_ID]), ref, data, SCROLL_TO_ITEM_END),
    );
    await tick();
    await tick();

    // PageUp (ScrollableList scrolls by one containerHeight); the group
    // is taller than the viewport, so this stays inside it.
    //
    // 日本語
    // PageUp 相当（ScrollableList はコンテナ高さ 1 つ分スクロールする）。グループは
    // ビューポートより背が高いので、スクロール後もグループ内に留まる。
    act(() => {
      ref.current?.scrollBy(-40);
    });
    await tick();
    await tick();
    expect(ref.current!.getScrollState().scrollTop).toBeGreaterThan(0);

    // Collapse while scrolled: continuations cache 0 as the cascade
    // walks the window up, ending with the shrunken content fitting the
    // container.
    //
    // 日本語
    // スクロールした状態で折りたたむ: 連鎖的な再計算で描画窓が上へ移動する間に続きが高さ 0 をキャッシュし、
    // 最終的には縮んだ内容がコンテナに収まる。
    harness.rerender(thoughtTree(new Set(), ref, data, SCROLL_TO_ITEM_END));
    for (let i = 0; i < 10; i++) {
      await tick();
    }
    const collapsed = harness.lastFrame() ?? '';
    expect(collapsed.includes('Thought for 1m 41s')).toBe(true);
    expect(collapsed.includes('answer thought line 0')).toBe(true);

    // Re-expand: the frame must not blank, and every cached zero must
    // heal back to the full expanded total.
    //
    // 日本語
    // 再展開: フレームが空白になってはならず、キャッシュされた 0 はすべて展開時の合計高さまで修復されなければならない。
    harness.rerender(
      thoughtTree(new Set([HEAD_ID]), ref, data, SCROLL_TO_ITEM_END),
    );
    for (let i = 0; i < 15; i++) {
      await tick();
    }
    const lines = (harness.lastFrame() ?? '').split('\n');
    expect(lines.filter((l) => l.trim() !== '').length).toBeGreaterThan(0);
    expect(/thought line|answer/.test(harness.lastFrame() ?? '')).toBe(true);
    // 159 = user(2) + expanded head(32) + 4×30 continuation rows + answer(5)
    // 159 = ユーザー入力(2) + 展開した head(32) + 続き 4 件×30 行 + 回答(5)
    expect(ref.current!.getScrollState().scrollHeight).toBe(159);
  });

  // 【補足】targetScrollIndex に高さ 0 区間の途中（index 4）を指定しても、他のアンカー経路と同様に
  // 区間の先頭（index 2）へ解決され、再展開後も内容がビューポート上端に見えることを確認する。
  it('walks a mid-run targetScrollIndex anchor back to the first item of the run', async () => {
    const data = thoughtHistory(12, 0, 5);
    const ref: RefObject<VirtualizedListRef<HistoryItem> | null> = {
      current: null,
    };
    const harness = render(
      thoughtTree(new Set([HEAD_ID]), ref, data, SCROLL_TO_ITEM_END),
    );
    await tick();
    await tick();

    // Collapse so the continuations cache 0, then grow the answer to pin
    // the viewport bottom-stuck below the collapsed group.
    //
    // 日本語
    // 折りたたんで続きに高さ 0 をキャッシュさせ、次に回答を長くして、
    // ビューポートを折りたたまれたグループより下の末尾に張り付かせる。
    harness.rerender(thoughtTree(new Set(), ref, data, SCROLL_TO_ITEM_END));
    await tick();
    await tick();
    const tallData = thoughtHistory(12, 60, 5);
    harness.rerender(thoughtTree(new Set(), ref, tallData, SCROLL_TO_ITEM_END));
    await tick();
    await tick();

    // Target mid-run (collapsed continuations 2..6 share one offset):
    // the anchor must resolve to the run's FIRST item like every other
    // anchor path, or healing jumps scrollTop past the healed rows.
    //
    // 日本語
    // 区間の途中を指定する（折りたたまれた続き 2〜6 は同じオフセットを共有している）:
    // 他のすべてのアンカー経路と同様に、アンカーは区間の「最初の」アイテムに解決されなければならない。
    // さもないと、修復時に scrollTop が修復済みの行を飛び越えてしまう。
    harness.rerender(
      thoughtTree(new Set(), ref, tallData, SCROLL_TO_ITEM_END, undefined, 4),
    );
    await tick();
    await tick();
    expect(ref.current!.getScrollIndex()).toBe(2);

    // Re-expand: the healed run must stay visible at the viewport top
    // instead of being stranded above it.
    // 再展開: 修復された区間はビューポート上端に見えたままでなければならず、その上に取り残されてはならない。
    harness.rerender(
      thoughtTree(
        new Set([HEAD_ID]),
        ref,
        tallData,
        SCROLL_TO_ITEM_END,
        undefined,
        4,
      ),
    );
    for (let i = 0; i < 10; i++) {
      await tick();
    }
    expect((harness.lastFrame() ?? '').includes('c1 thought line 0')).toBe(
      true,
    );
  });
});
