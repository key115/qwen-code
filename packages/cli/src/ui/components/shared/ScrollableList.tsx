/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: VirtualizedList.tsx にキーボード（↑↓/PageUp/PageDown/Home/End）と
// マウス（ホイール・スクロールバーのドラッグ）によるスクロール操作を足す薄いラッパー ScrollableList。
// VP（仮想ビューポート、代替画面で UI 自身がスクロールを管理するモード）で使われる。
// 主な利用元: components/MainContent.tsx（会話履歴）、agent-view/AgentChatContent.tsx、
// messages/BtwMessage.tsx。
// マウスイベントは 1 フレームに 1 回へまとめて適用し（useFrameCoalescedFlush）、カクつきを抑える。
import {
  useRef,
  forwardRef,
  useImperativeHandle,
  useCallback,
  useEffect,
} from 'react';
import type React from 'react';
import {
  VirtualizedList,
  type VirtualizedListRef,
  type VirtualizedListProps,
} from './VirtualizedList.js';
import { useFrameCoalescedFlush } from '../../hooks/use-frame-coalesced-flush.js';
import { useKeypress, type Key } from '../../hooks/useKeypress.js';
import { keyMatchers, Command } from '../../keyMatchers.js';
import { useMouseEvents } from '../../hooks/useMouseEvents.js';
import type { MouseEvent } from '../../utils/mouse.js';

export { SCROLL_TO_ITEM_END } from './VirtualizedList.js';

interface ScrollableListProps<T> extends VirtualizedListProps<T> {
  hasFocus: boolean;
  width?: string | number;
  targetScrollIndex?: number;
  containerHeight?: number;
}

export type ScrollableListRef<T> = VirtualizedListRef<T>;

function ScrollableList<T>(
  props: ScrollableListProps<T>,
  ref: React.Ref<ScrollableListRef<T>>,
) {
  // Separate ScrollableList-only props from the ones we pass through to
  // VirtualizedList. Spreading the full props would silently forward
  // `hasFocus` (which VirtualizedList does not declare) and create a
  // latent name collision if VirtualizedList ever adds the same prop.
  //
  // 日本語
  // ScrollableList 専用のプロパティと、VirtualizedList にそのまま渡すプロパティを分ける。
  // props 全体を展開して渡すと、（VirtualizedList が宣言していない）`hasFocus` まで黙って
  // 転送され、将来 VirtualizedList に同名プロパティが追加されたときに名前衝突の火種になる。
  // 【補足】`const { hasFocus, ...rest } = props` は分割代入＋残余（rest）構文で、
  // hasFocus 以外のプロパティを新しいオブジェクトにまとめる。
  const { hasFocus, ...virtualizedListProps } = props;
  const virtualizedListRef = useRef<VirtualizedListRef<T>>(null);
  const isDraggingScrollbar = useRef(false);

  // 【補足】useImperativeHandle で、親が ref 経由で呼べるメソッド群（scrollBy など）を公開する。
  // 中身はすべて内部の VirtualizedList の ref へ委譲するだけ。まだマウント前（current が null）の
  // 場合に備え、`?.` と `??` で安全な既定値を返す。
  useImperativeHandle(
    ref,
    () => ({
      scrollBy: (delta) => virtualizedListRef.current?.scrollBy(delta),
      scrollTo: (offset) => virtualizedListRef.current?.scrollTo(offset),
      scrollToEnd: () => virtualizedListRef.current?.scrollToEnd(),
      scrollToIndex: (params) =>
        virtualizedListRef.current?.scrollToIndex(params),
      scrollToItem: (params) =>
        virtualizedListRef.current?.scrollToItem(params),
      hitTestScrollbar: (location) =>
        virtualizedListRef.current?.hitTestScrollbar(location) ?? false,
      scrollToScrollbarRow: (row) =>
        virtualizedListRef.current?.scrollToScrollbarRow(row),
      getScrollIndex: () => virtualizedListRef.current?.getScrollIndex() ?? 0,
      getScrollState: () =>
        virtualizedListRef.current?.getScrollState() ?? {
          scrollTop: 0,
          scrollHeight: 0,
          innerHeight: 0,
        },
      getViewportRect: () =>
        virtualizedListRef.current?.getViewportRect() ?? null,
    }),
    [],
  );

  const getScrollState = useCallback(
    () =>
      virtualizedListRef.current?.getScrollState() ?? {
        scrollTop: 0,
        scrollHeight: 0,
        innerHeight: 0,
      },
    [],
  );

  // 【補足】フォーカスがある間だけキー入力でスクロールする。PageUp/PageDown は
  // 表示領域の高さ（未計測なら 20 行）ずつ移動する。
  useKeypress(
    useCallback(
      (key: Key) => {
        if (keyMatchers[Command.SCROLL_UP](key)) {
          virtualizedListRef.current?.scrollBy(-1);
        } else if (keyMatchers[Command.SCROLL_DOWN](key)) {
          virtualizedListRef.current?.scrollBy(1);
        } else if (keyMatchers[Command.PAGE_UP](key)) {
          const state = getScrollState();
          const delta = state.innerHeight > 0 ? state.innerHeight : 20;
          virtualizedListRef.current?.scrollBy(-delta);
        } else if (keyMatchers[Command.PAGE_DOWN](key)) {
          const state = getScrollState();
          const delta = state.innerHeight > 0 ? state.innerHeight : 20;
          virtualizedListRef.current?.scrollBy(delta);
        } else if (keyMatchers[Command.SCROLL_HOME](key)) {
          virtualizedListRef.current?.scrollTo(0);
        } else if (keyMatchers[Command.SCROLL_END](key)) {
          virtualizedListRef.current?.scrollToEnd();
        }
      },
      [getScrollState],
    ),
    { isActive: hasFocus },
  );

  // Mouse scrolling. Legacy `<Static>` mode let the host terminal scroll its
  // native scrollback. In VP mode the list owns the visible region, so route
  // wheel ticks and scrollbar drags to the virtualized viewport.
  //
  // 日本語
  // マウスによるスクロール。従来の `<Static>` モードではホスト端末が自前のスクロールバック
  // （scrollback）をスクロールしていた。VP モードではリストが可視領域を所有しているので、
  // ホイールの回転とスクロールバーのドラッグを仮想化されたビューポートへ振り向ける。
  const WHEEL_LINES_PER_TICK = 3;

  // Terminal mouse reporting emits one event per row the pointer crosses, so a
  // brisk wheel spin or scrollbar drag fires a rapid burst. Applying each event
  // synchronously forced one Ink reflow + terminal flush per event — the source
  // of the "一顿一顿" stutter. Accumulate the intent in refs and let
  // useFrameCoalescedFlush apply the latest at most once per frame. A drag is
  // absolute (snap to the newest row); a wheel burst is relative (sum the
  // ticks); a drag in the same window wins.
  //
  // 日本語
  // 端末のマウス報告はポインターが横切る行ごとに 1 イベントを出すので、勢いよくホイールを
  // 回したりスクロールバーをドラッグしたりすると短時間に大量のイベントが発生する。各イベントを
  // 同期的に適用すると、イベントごとに Ink の再レイアウトと端末への書き出しが 1 回ずつ発生し、
  // これが「カクカク」（原文の中国語「一顿一顿」）した引っかかりの原因だった。そこで意図を ref に
  // 蓄積し、useFrameCoalescedFlush で 1 フレームにつき最大 1 回、最新の状態だけを適用する。
  // ドラッグは絶対指定（最新の行に合わせる）、ホイールの連続回転は相対指定（回転量を合計する）で、
  // 同じ期間内にドラッグがあればドラッグが優先される。
  const pendingWheelDelta = useRef(0);
  const pendingDragRow = useRef<number | null>(null);

  // 【補足】フレームごとに 1 回呼ばれ、蓄積した意図を取り出して（同時にリセットして）適用する。
  const applyPendingScroll = useCallback(() => {
    const list = virtualizedListRef.current;
    const dragRow = pendingDragRow.current;
    const wheelDelta = pendingWheelDelta.current;
    pendingDragRow.current = null;
    pendingWheelDelta.current = 0;
    if (!list) return;
    if (dragRow !== null) {
      list.scrollToScrollbarRow(dragRow);
      return;
    }
    if (wheelDelta !== 0) {
      list.scrollBy(wheelDelta);
    }
  }, []);

  const { schedule: scheduleScrollFlush, cancel: cancelScrollFlush } =
    useFrameCoalescedFlush(applyPendingScroll);

  // Discard any queued wheel/drag intent and cancel an in-flight flush. Used
  // when a scrollbar press takes over: without it, a wheel burst scheduled
  // moments earlier would still fire and `scrollBy` the view away from the row
  // the user just clicked.
  //
  // 日本語
  // 待ち行列にあるホイール／ドラッグの意図を捨て、実行待ちの書き出し（flush）も取り消す。
  // スクロールバーの押下が操作を引き継ぐときに使う。これが無いと、直前に予約された
  // ホイールの連続回転がまだ発火し、ユーザーがクリックした行からビューを `scrollBy` で
  // ずらしてしまう。
  const cancelPendingScroll = useCallback(() => {
    pendingWheelDelta.current = 0;
    pendingDragRow.current = null;
    cancelScrollFlush();
  }, [cancelScrollFlush]);

  // Losing focus unsubscribes the keypress and mouse handlers, so a still-armed
  // flush belongs to a gesture the user can no longer steer. Letting it fire
  // after the flip scrolls the surface out from under whatever took focus.
  //
  // 日本語
  // フォーカスを失うとキー入力・マウスのハンドラーは購読解除されるので、まだ予約中の
  // 書き出しは、ユーザーがもう操作できないジェスチャーのもの。切り替え後に発火させると、
  // フォーカスを得た別の要素の下で画面がスクロールしてしまう。
  useEffect(() => {
    if (!hasFocus) cancelPendingScroll();
  }, [hasFocus, cancelPendingScroll]);

  // 【補足】マウスイベントの処理:
  //   - left-press: スクロールバー上なら「ドラッグ中」にし、即座にその行へジャンプ
  //   - move（ドラッグ中のみ）: 最新の行を記録してフレーム単位の適用を予約
  //   - left-release: ドラッグ終了
  //   - scroll-up / scroll-down: 1 ノッチ 3 行分を加算して適用を予約
  const handleMouseEvent = useCallback(
    (event: MouseEvent) => {
      if (!virtualizedListRef.current) return;
      if (event.name === 'left-release') {
        isDraggingScrollbar.current = false;
        return;
      }
      if (event.name === 'left-press') {
        isDraggingScrollbar.current =
          virtualizedListRef.current.hitTestScrollbar(event);
        if (isDraggingScrollbar.current) {
          // A press should feel instant — apply now and drop any queued
          // wheel/drag intent (and its timer) so a flush scheduled moments
          // earlier can't yank the view off the clicked row.
          // （押下は即座に反応すべきなので今すぐ適用し、待ち行列のホイール／ドラッグの意図
          // （とそのタイマー）を捨てる。直前に予約された書き出しが、クリックした行から
          // ビューを引き離せないようにするため。）
          cancelPendingScroll();
          virtualizedListRef.current.scrollToScrollbarRow(event.row);
        }
        return;
      }
      if (event.name === 'move' && isDraggingScrollbar.current) {
        pendingDragRow.current = event.row;
        scheduleScrollFlush();
        return;
      }
      if (event.name === 'scroll-up') {
        pendingWheelDelta.current -= WHEEL_LINES_PER_TICK;
        scheduleScrollFlush();
      } else if (event.name === 'scroll-down') {
        pendingWheelDelta.current += WHEEL_LINES_PER_TICK;
        scheduleScrollFlush();
      }
    },
    [scheduleScrollFlush, cancelPendingScroll],
  );

  // The VP viewport owns the wheel (this IS the in-app scroller), so opt out
  // of the VP gate — though in practice ScrollableList only mounts in VP mode.
  // （VP のビューポートがホイールを所有する（これこそがアプリ内スクロール機構）ので、
  // VP ゲートを迂回する。もっとも実際には ScrollableList は VP モードでしかマウントされない。）
  useMouseEvents(handleMouseEvent, { isActive: hasFocus, bypassVpGate: true });

  // ScrollableList is a thin keyboard / mouse wrapper around VirtualizedList.
  // The previous outer <Box flexGrow={1}> wrapper carried a never-read
  // containerRef and collapsed to zero height in test renderers (no flex
  // parent). MainContent passes an explicit `containerHeight`, which
  // VirtualizedList's outermost Box honours, so the wrapper added nothing
  // beyond the dead ref.
  //
  // 日本語
  // ScrollableList は VirtualizedList を包むキーボード／マウス用の薄いラッパー。
  // 以前あった外側の <Box flexGrow={1}> ラッパーは一度も読まれない containerRef を持ち、
  // テスト用レンダラー（flex の親が無い）では高さ 0 に潰れていた。MainContent は明示的に
  // `containerHeight` を渡し、VirtualizedList の最外側の Box がそれを守るので、
  // そのラッパーは死んだ ref 以外に何も追加していなかった。
  return <VirtualizedList ref={virtualizedListRef} {...virtualizedListProps} />;
}

// 【補足】forwardRef はジェネリクス関数コンポーネントの型パラメーター <T> を失ってしまうため、
// `as` で「<T> を受け取る関数」型にキャストし直している（TypeScript + React でよく使う回避策）。
const ScrollableListWithForwardRef = forwardRef(ScrollableList) as <T>(
  props: ScrollableListProps<T> & { ref?: React.Ref<ScrollableListRef<T>> },
) => React.ReactElement;

export { ScrollableListWithForwardRef as ScrollableList };
