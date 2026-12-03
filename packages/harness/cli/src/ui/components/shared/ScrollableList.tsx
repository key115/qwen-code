/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useRef,
  forwardRef,
  useImperativeHandle,
  useCallback,
  useMemo,
  useLayoutEffect,
} from 'react';
import type React from 'react';
import {
  VirtualizedList,
  type VirtualizedListRef,
  type VirtualizedListProps,
  SCROLL_TO_ITEM_END,
} from './VirtualizedList.js';
import { useScrollable } from '../../contexts/ScrollProvider.js';
import { Box, type DOMElement } from 'ink';
import { useAnimatedScrollbar } from '../../hooks/useAnimatedScrollbar.js';
import {
  useRegisterActionHandlers,
  type ActionHandler,
} from '../../contexts/ActionHandlerRegistry.js';
import type { KeyboardContextName } from '../../contexts/KeyboardContextRegistry.js';

// 【補足】このファイルの役割: ./VirtualizedList.tsx（見えている行だけを描画する仮想化リスト）に
// 「キーボード・マウスでのスクロール操作」と「スクロールバー表示」を付け足したラッパー。
// 主な利用元: ../MainContent.tsx（会話履歴の本体）、../messages/DenseToolMessage.tsx。
// 付け足している機能:
// 1. ref 経由の命令的 API（scrollBy / scrollTo / scrollToEnd など）を内部の VirtualizedList に転送する。
// 2. PageUp/PageDown/Home/End は約 200ms のなめらかなスクロール（イーズイン・アウト）で動かす。
// 3. キーボードのスクロール操作をアクションハンドラーとして keyboardContext（既定 'Dialog'）に登録する。
// 4. ScrollProvider に自分を登録し、マウスホイールやスクロールバーのドラッグを受け取れるようにする。

// 【補足】なめらかスクロールで位置を更新する間隔（約 30fps）。
const ANIMATION_FRAME_DURATION_MS = 33;

// 【補足】VirtualizedList の props に、フォーカス有無・登録先のキーボードコンテキスト・スクロールバー設定などを追加した型。
interface ScrollableListProps<T> extends VirtualizedListProps<T> {
  hasFocus: boolean;
  keyboardContext?: KeyboardContextName;
  width?: string | number;
  scrollbar?: boolean;
  stableScrollback?: boolean;
  isStatic?: boolean;
  fixedItemHeight?: boolean;
  targetScrollIndex?: number;
  containerHeight?: number;
  scrollbarThumbColor?: string;
}

export type ScrollableListRef<T> = VirtualizedListRef<T>;

function ScrollableList<T>(
  props: ScrollableListProps<T>,
  ref: React.Ref<ScrollableListRef<T>>,
) {
  const {
    hasFocus,
    keyboardContext = 'Dialog',
    width,
    scrollbar = true,
    stableScrollback,
  } = props;
  const virtualizedListRef = useRef<VirtualizedListRef<T>>(null);
  const containerRef = useRef<DOMElement>(null);

  // 【補足】useImperativeHandle は親から渡された ref に「公開するメソッド群」を設定する React のフック。
  // Java でいえば、親が子コンポーネントのメソッドを直接呼べるようにインターフェースを公開するイメージ。
  // ここでは中身をすべて内部の VirtualizedList に委譲し、未マウント時は安全な既定値を返す。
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
      getScrollIndex: () => virtualizedListRef.current?.getScrollIndex() ?? 0,
      getScrollState: () =>
        virtualizedListRef.current?.getScrollState() ?? {
          scrollTop: 0,
          scrollHeight: 0,
          innerHeight: 0,
        },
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

  const scrollBy = useCallback((delta: number) => {
    virtualizedListRef.current?.scrollBy(delta);
  }, []);

  // 【補足】useAnimatedScrollbar は、スクロールしたときだけスクロールバーを一時的に目立たせる（flash）色制御を提供する。
  const { scrollbarColor, flashScrollbar, scrollByWithAnimation } =
    useAnimatedScrollbar(hasFocus, scrollBy);

  // 【補足】なめらかスクロールの進行状態。描画に影響しない内部状態なので useState ではなく useRef で持つ
  // （値を変えても再描画されない）。timer は setInterval の戻り値で、停止時に clearInterval する。
  const smoothScrollState = useRef<{
    active: boolean;
    start: number;
    from: number;
    to: number;
    duration: number;
    timer: NodeJS.Timeout | null;
  }>({ active: false, start: 0, from: 0, to: 0, duration: 0, timer: null });

  const stopSmoothScroll = useCallback(() => {
    if (smoothScrollState.current.timer) {
      clearInterval(smoothScrollState.current.timer);
      smoothScrollState.current.timer = null;
    }
    smoothScrollState.current.active = false;
  }, []);

  // 【補足】アンマウント時にタイマーを止める（クリーンアップとして stopSmoothScroll を返している）。
  useLayoutEffect(() => stopSmoothScroll, [stopSmoothScroll]);

  // 【補足】目標位置 targetScrollTop までなめらかにスクロールする。手順:
  // 1. 実行中のアニメーションを止め、現在のスクロール状態を取得する。
  // 2. 最大スクロール位置（全体の高さ − 表示領域の高さ）を求め、目標を 0〜最大に収める。
  //    SCROLL_TO_ITEM_END か最大以上なら「末尾」扱い。
  // 3. duration が 0（テスト環境の既定）なら即座に移動して終了。
  // 4. それ以外は 33ms ごとに経過割合 progress から ease 値を計算し、from→to の途中位置へ移動する。
  // 5. 完了時、末尾指定なら Number.MAX_SAFE_INTEGER を渡して「必ず最下部」に合わせる
  //    （アニメーション中に内容が増えても末尾に張り付けるため）。
  const smoothScrollTo = useCallback(
    (
      targetScrollTop: number,
      duration: number = process.env['NODE_ENV'] === 'test' ? 0 : 200,
    ) => {
      stopSmoothScroll();

      const scrollState = virtualizedListRef.current?.getScrollState() ?? {
        scrollTop: 0,
        scrollHeight: 0,
        innerHeight: 0,
      };
      const {
        scrollTop: rawStartScrollTop,
        scrollHeight,
        innerHeight,
      } = scrollState;

      const maxScrollTop = Math.max(0, scrollHeight - innerHeight);
      const startScrollTop = Math.min(rawStartScrollTop, maxScrollTop);

      let effectiveTarget = targetScrollTop;
      if (
        targetScrollTop === SCROLL_TO_ITEM_END ||
        targetScrollTop >= maxScrollTop
      ) {
        effectiveTarget = maxScrollTop;
      }

      const clampedTarget = Math.max(
        0,
        Math.min(maxScrollTop, effectiveTarget),
      );

      if (duration === 0) {
        if (
          targetScrollTop === SCROLL_TO_ITEM_END ||
          targetScrollTop >= maxScrollTop
        ) {
          virtualizedListRef.current?.scrollTo(Number.MAX_SAFE_INTEGER);
        } else {
          virtualizedListRef.current?.scrollTo(Math.round(clampedTarget));
        }
        flashScrollbar();
        return;
      }

      smoothScrollState.current = {
        active: true,
        start: Date.now(),
        from: startScrollTop,
        to: clampedTarget,
        duration,
        timer: setInterval(() => {
          const now = Date.now();
          const elapsed = now - smoothScrollState.current.start;
          const progress = Math.min(elapsed / duration, 1);

          // Ease-in-out
          // ゆっくり動き始め、終わりもゆっくりになる補間。
          const t = progress;
          const ease = t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t;

          const current =
            smoothScrollState.current.from +
            (smoothScrollState.current.to - smoothScrollState.current.from) *
              ease;

          if (progress >= 1) {
            if (
              targetScrollTop === SCROLL_TO_ITEM_END ||
              targetScrollTop >= maxScrollTop
            ) {
              virtualizedListRef.current?.scrollTo(Number.MAX_SAFE_INTEGER);
            } else {
              virtualizedListRef.current?.scrollTo(Math.round(current));
            }
            stopSmoothScroll();
            flashScrollbar();
          } else {
            virtualizedListRef.current?.scrollTo(Math.round(current));
          }
        }, ANIMATION_FRAME_DURATION_MS),
      };
    },
    [stopSmoothScroll, flashScrollbar],
  );

  // 【補足】キーボード操作名 → 処理 の対応表。↑↓は 1 行ずつ即時、PageUp/PageDown は表示領域 1 画面分、
  // Home/End は先頭/末尾へなめらかに移動する。アニメーション中の連打では「現在位置」ではなく
  // 「アニメーションの目標位置（to）」を基準にするので、連打した分だけ確実に進む。
  // true を返すとそのキー操作は処理済みとして他に伝播しない。
  const scrollHandlers = useMemo<Record<string, ActionHandler>>(
    () => ({
      'scroll:up': () => {
        stopSmoothScroll();
        scrollByWithAnimation(-1);
        return true;
      },
      'scroll:down': () => {
        stopSmoothScroll();
        scrollByWithAnimation(1);
        return true;
      },
      'scroll:pageUp': () => {
        const scrollState = getScrollState();
        const maxScroll = Math.max(
          0,
          scrollState.scrollHeight - scrollState.innerHeight,
        );
        const current = smoothScrollState.current.active
          ? smoothScrollState.current.to
          : Math.min(scrollState.scrollTop, maxScroll);
        const innerHeight = scrollState.innerHeight;
        smoothScrollTo(current - innerHeight);
        return true;
      },
      'scroll:pageDown': () => {
        const scrollState = getScrollState();
        const maxScroll = Math.max(
          0,
          scrollState.scrollHeight - scrollState.innerHeight,
        );
        const current = smoothScrollState.current.active
          ? smoothScrollState.current.to
          : Math.min(scrollState.scrollTop, maxScroll);
        const innerHeight = scrollState.innerHeight;
        smoothScrollTo(current + innerHeight);
        return true;
      },
      'scroll:home': () => {
        smoothScrollTo(0);
        return true;
      },
      'scroll:end': () => {
        smoothScrollTo(SCROLL_TO_ITEM_END);
        return true;
      },
    }),
    [stopSmoothScroll, scrollByWithAnimation, getScrollState, smoothScrollTo],
  );

  // 【補足】フォーカスがあるときだけ、上記ハンドラーを keyboardContext に登録する。
  useRegisterActionHandlers(keyboardContext, scrollHandlers, hasFocus);

  // 【補足】ScrollProvider に登録する情報。マウスイベントの位置がこの containerRef の範囲内なら、
  // ScrollProvider はここに登録された scrollBy / scrollTo を呼んでスクロールさせる。
  const hasFocusCallback = useCallback(() => hasFocus, [hasFocus]);

  const scrollableEntry = useMemo(
    () => ({
      ref: containerRef as React.RefObject<DOMElement>,
      getScrollState,
      scrollBy: scrollByWithAnimation,
      scrollTo: smoothScrollTo,
      hasFocus: hasFocusCallback,
      flashScrollbar,
    }),
    [
      getScrollState,
      hasFocusCallback,
      flashScrollbar,
      scrollByWithAnimation,
      smoothScrollTo,
    ],
  );

  useScrollable(scrollableEntry, true);

  return (
    <Box ref={containerRef} flexGrow={1} flexDirection="column" width={width}>
      <VirtualizedList
        ref={virtualizedListRef}
        {...props}
        scrollbar={scrollbar}
        scrollbarThumbColor={scrollbarColor}
        stableScrollback={stableScrollback}
      />
    </Box>
  );
}

// 【補足】forwardRef は親からの ref を関数コンポーネントで受け取れるようにする React の関数。
// ただし forwardRef はジェネリクス <T> を保持できないため、`as <T>(...) => ...` で型を付け直し、
// 呼び出し側で <ScrollableList<Item> ...> のように型引数を使えるようにしている。
const ScrollableListWithForwardRef = forwardRef(ScrollableList) as <T>(
  props: ScrollableListProps<T> & { ref?: React.Ref<ScrollableListRef<T>> },
) => React.ReactElement;

export { ScrollableListWithForwardRef as ScrollableList };
