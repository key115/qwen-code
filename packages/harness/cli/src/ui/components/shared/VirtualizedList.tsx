/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useState,
  useRef,
  useLayoutEffect,
  forwardRef,
  useImperativeHandle,
  useMemo,
  useCallback,
  memo,
} from 'react';
import type React from 'react';
import { theme } from '../../semantic-colors.js';
import { useThemeRevision } from '../../hooks/useThemeRevision.js';
import { useBatchedScroll } from '../../hooks/useBatchedScroll.js';

import { type DOMElement, Box, StaticRender,
  useAfterLayout,
  AFTER_LAYOUT_PRIORITY,
} from 'ink';

// 【補足】このファイルの役割: 長い一覧（主に会話履歴）を「画面に見えている項目＋前後少し」だけ描画する
// 仮想化リスト（virtualized list）。Android の RecyclerView や Swing の大きな JList の遅延描画に近い考え方。
// ./ScrollableList.tsx がこれを包んでキー操作・マウス操作を追加し、../MainContent.tsx が会話履歴に使う。
// 仕組みの概要:
// 1. 各項目の高さ（端末の行数）を heightCache に記録し、未測定なら estimatedItemHeight で推定する。
// 2. 高さの累積和 offsets から、現在のスクロール位置（actualScrollTop）で見える範囲 startIndex〜endIndex を求める。
// 3. 範囲外の項目は描画せず、上下に同じ高さの空 Box（スペーサー）を置いて全体の高さを保つ。
// 4. 描画後（Yoga のレイアウト計算直後）に実際の高さを読み取ってキャッシュを更新し、必要なら再計算する。
// 5. スクロール位置は「何番目の項目の何行目か」（scrollAnchor）で持つ。高さが後から変わっても
//    見ている項目がずれにくい。末尾追従（isStickingToBottom）中は新しいメッセージが来ると自動で最下部へ移動する。
// 【推測】「フェーズ2/3」は過去の性能改善の段階名で、2 は ResizeObserver を使わない高さ測定、
// 3 は端末リサイズ時の再描画の連鎖防止を指す。

// 【補足】「項目の末尾」「一覧の末尾」を表す特別な値。scrollTo などにこの値を渡すと最下部へ移動する。
export const SCROLL_TO_ITEM_END = Number.MAX_SAFE_INTEGER;

// 【補足】主な props:
// - data / renderItem / keyExtractor: 表示データ、1 項目の描画関数、項目ごとの一意キー（高さキャッシュのキーにもなる）
// - estimatedItemHeight: 未測定の項目の推定高さ
// - initialScrollIndex / initialScrollOffsetInIndex: 初期スクロール位置（SCROLL_TO_ITEM_END で末尾から開始）
// - targetScrollIndex: 親が明示的に制御するスクロール先。指定時は自動の末尾追従を行わない
// - renderStatic / isStaticItem: 画面外・確定済みの項目を StaticRender で一度だけ出力し再描画しない
// - overflowToBackbuffer: 上にはみ出した内容を端末のスクロールバック（画面外の履歴）へ流す
// - fixedItemHeight / isStatic: 高さが変わらない前提で項目の高さ測定を省略する
// - containerHeight: 表示領域の高さを親から与える（未指定なら実測）
export type VirtualizedListProps<T> = {
  data: T[];
  renderItem: (info: { item: T; index: number }) => React.ReactElement;
  estimatedItemHeight: (index: number) => number;
  keyExtractor: (item: T, index: number) => string;
  initialScrollIndex?: number;
  initialScrollOffsetInIndex?: number;
  targetScrollIndex?: number;
  backgroundColor?: string;
  scrollbarThumbColor?: string;
  renderStatic?: boolean;
  isStatic?: boolean;
  isStaticItem?: (item: T, index: number) => boolean;
  width?: number | string;
  overflowToBackbuffer?: boolean;
  scrollbar?: boolean;
  stableScrollback?: boolean;
  fixedItemHeight?: boolean;
  containerHeight?: number;
};

// 【補足】ref 経由で親（ScrollableList）から呼べる命令的 API。viewPosition は表示領域内の位置の割合
// （0 = 上端、0.5 = 中央、1 = 下端）、viewOffset は追加のずらし行数。
export type VirtualizedListRef<T> = {
  scrollBy: (delta: number) => void;
  scrollTo: (offset: number) => void;
  scrollToEnd: () => void;
  scrollToIndex: (params: {
    index: number;
    viewOffset?: number;
    viewPosition?: number;
  }) => void;
  scrollToItem: (params: {
    item: T;
    viewOffset?: number;
    viewPosition?: number;
  }) => void;
  getScrollIndex: () => number;
  getScrollState: () => {
    scrollTop: number;
    scrollHeight: number;
    innerHeight: number;
  };
};

// 【補足】条件を満たす最後の要素のインデックスを返す（無ければ -1）。Array.prototype.findLastIndex の自前実装。
function findLastIndex<T>(
  array: T[],
  predicate: (value: T, index: number, obj: T[]) => unknown,
): number {
  for (let i = array.length - 1; i >= 0; i--) {
    if (predicate(array[i], i, array)) {
      return i;
    }
  }
  return -1;
}

// 【補足】1 項目分のラッパー。memo で包み、props が変わらない限り再描画しない。
// - onSetRef で自分の DOM 要素（Ink の DOMElement）を親に登録し、親が yogaNode から実際の高さを読めるようにする。
// - shouldBeStatic の項目は StaticRender で一度だけ出力して以後再描画しない。幅が変わったら key が変わるので作り直される。
const VirtualizedListItem = memo(
  ({
    content,
    shouldBeStatic,
    width,
    containerWidth,
    itemKey,
    index,
    onSetRef,
  }: {
    content: React.ReactElement;
    shouldBeStatic: boolean;
    width: number | string | undefined;
    containerWidth: number;
    itemKey: string;
    index: number;
    onSetRef: (index: number, el: DOMElement | null) => void;
  }) => {
    const itemRef = useCallback(
      (el: DOMElement | null) => {
        onSetRef(index, el);
      },
      [index, onSetRef],
    );

    return (
      <Box width="100%" flexDirection="column" flexShrink={0} ref={itemRef}>
        {shouldBeStatic ? (
          <StaticRender
            width={typeof width === 'number' ? width : containerWidth}
            key={
              itemKey +
              '-static-' +
              (typeof width === 'number' ? width : containerWidth)
            }
          >
            {content}
          </StaticRender>
        ) : (
          content
        )}
      </Box>
    );
  },
);

VirtualizedListItem.displayName = 'VirtualizedListItem';

function VirtualizedList<T>(
  props: VirtualizedListProps<T>,
  ref: React.Ref<VirtualizedListRef<T>>,
) {
  const themeRevision = useThemeRevision();
  const {
    data,
    renderItem,
    estimatedItemHeight,
    keyExtractor,
    initialScrollIndex,
    initialScrollOffsetInIndex,
    renderStatic,
    isStatic,
    isStaticItem,
    width,
    overflowToBackbuffer,
    scrollbar = true,
    stableScrollback,
    fixedItemHeight = false,
  } = props;
  const dataRef = useRef(data);
  useLayoutEffect(() => {
    dataRef.current = data;
  }, [data]);

  // 【補足】スクロール位置を「index 番目の項目の先頭から offset 行下」で表す。
  // offset が SCROLL_TO_ITEM_END なら「その項目の末尾が表示領域の下端に来る位置」。
  // useState に関数を渡すと初回描画時だけ実行される（遅延初期化）。初期値の決め方:
  // 1. 末尾から開始の指定 → 最後の項目の末尾 / 2. initialScrollIndex → その項目
  // 3. targetScrollIndex → その項目 / 4. いずれも無ければ先頭。
  const [scrollAnchor, setScrollAnchor] = useState(() => {
    const scrollToEnd =
      initialScrollIndex === SCROLL_TO_ITEM_END ||
      (typeof initialScrollIndex === 'number' &&
        initialScrollIndex >= data.length - 1 &&
        initialScrollOffsetInIndex === SCROLL_TO_ITEM_END);

    if (scrollToEnd) {
      return {
        index: data.length > 0 ? data.length - 1 : 0,
        offset: SCROLL_TO_ITEM_END,
      };
    }

    if (typeof initialScrollIndex === 'number') {
      return {
        index: Math.max(0, Math.min(data.length - 1, initialScrollIndex)),
        offset: initialScrollOffsetInIndex ?? 0,
      };
    }

    if (typeof props.targetScrollIndex === 'number') {
      // NOTE: When targetScrollIndex is specified, we rely on the component
      // correctly tracking targetScrollIndex instead of initialScrollIndex.
      // We set isInitialScrollSet.current = true inside the second layout effect
      // to avoid it overwriting the targetScrollIndex.
      // targetScrollIndex がある場合は、initialScrollIndex に代わってそちらを追跡する。
      // 2つ目のレイアウトエフェクト内で isInitialScrollSet.current を true にし、targetScrollIndex が初期値に上書きされないようにする。
      return {
        index: props.targetScrollIndex,
        offset: 0,
      };
    }

    return { index: 0, offset: 0 };
  });

  // 【補足】末尾追従モード。true の間は内容が増えても常に最下部を表示する（チャットの自動スクロール）。
  // ユーザーが上へスクロールすると false になり、最下部まで戻すと再び true になる。
  const [isStickingToBottom, setIsStickingToBottom] = useState(() => {
    const scrollToEnd =
      initialScrollIndex === SCROLL_TO_ITEM_END ||
      (typeof initialScrollIndex === 'number' &&
        initialScrollIndex >= data.length - 1 &&
        initialScrollOffsetInIndex === SCROLL_TO_ITEM_END);
    return scrollToEnd;
  });

  const containerRef = useRef<DOMElement | null>(null);
  const itemRefs = useRef<Array<DOMElement | null>>([]);
  const isInitialScrollSet = useRef(false);

  // Phase 2: ref-based height measurement — no ResizeObserver, no cascading setState.
  // yogaNode heights are always fresh by the time useLayoutEffect fires
  // (resetAfterCommit → onComputeLayout() sync Yoga BEFORE commit effects).
  // フェーズ2は ref による高さの測定。
  // ResizeObserver を使わず、setState を連鎖させない。
  // resetAfterCommit から onComputeLayout() でコミットエフェクト前に Yoga を同期計算するため、useLayoutEffect 時には yogaNode の高さが最新になっている。
  // 【補足】heightCache は「項目キー → 実測の高さ」。Map 自体は ref に入れて変更しても再描画しないので、
  // 変更したら measureVersion を +1 して再描画と offsets の再計算を起こす（手動のバージョン番号による通知）。
  const containerHeightRef = useRef(0);
  const containerWidthRef = useRef(0);
  const heightCache = useRef(new Map<string, number>());
  const [measureVersion, setMeasureVersion] = useState(0);

  // Phase 3: resize cascade prevention
  // フェーズ3はサイズ変更の連鎖を防ぐ処理。
  // 【補足】prevColumnsRef: 前回のコンテナー幅。skipMeasurementRef: 次回の高さ測定を 1 回飛ばすフラグ。
  // freezeRendersRef: リサイズ後に描画範囲を固定する残りフレーム数。
  const prevColumnsRef = useRef(0);
  const skipMeasurementRef = useRef(false);
  const freezeRendersRef = useRef(0);

  const onSetRef = useCallback((index: number, el: DOMElement | null) => {
    itemRefs.current[index] = el;
  }, []);

  const containerRefCallback = useCallback((node: DOMElement | null) => {
    containerRef.current = node;
  }, []);

  // 【補足】各項目の開始位置（累積和）を計算する。例: 高さが [3, 1, 5] なら offsets = [0, 3, 4, 9]、totalHeight = 9。
  // offsets[i] は i 番目の項目の上端の行位置、最後の要素は全体の高さ。
  const { totalHeight, offsets } = useMemo(() => {
    const offsets: number[] = [0];
    let totalHeight = 0;
    for (let i = 0; i < data.length; i++) {
      const key = keyExtractor(data[i], i);
      const height = heightCache.current.get(key) ?? estimatedItemHeight(i);
      totalHeight += height;
      offsets.push(totalHeight);
    }
    return { totalHeight, offsets };
    // measureVersion ensures recalc when heightCache changes
    // heightCache の変更後に再計算されるよう、measureVersion を使う。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [measureVersion, data, estimatedItemHeight, keyExtractor]);

  const containerWidth = containerWidthRef.current;
  const scrollableContainerHeight =
    props.containerHeight ?? containerHeightRef.current;

  // 【補足】行単位のスクロール位置 scrollTop を「項目番号＋項目内オフセット」のアンカーに変換する。
  // 例: offsets = [0, 3, 4, 9] で scrollTop = 6 → index 2（開始 4）, offset 2。
  const getAnchorForScrollTop = useCallback(
    (
      scrollTop: number,
      offsets: number[],
    ): { index: number; offset: number } => {
      const index = findLastIndex(offsets, (offset) => offset <= scrollTop);
      if (index === -1) {
        return { index: 0, offset: 0 };
      }

      return { index, offset: scrollTop - offsets[index] };
    },
    [],
  );

  const [prevTargetScrollIndex, setPrevTargetScrollIndex] = useState(
    props.targetScrollIndex,
  );
  const prevOffsetsLength = useRef(offsets.length);

  // NOTE: If targetScrollIndex is provided, and we haven't rendered items yet (offsets.length <= 1),
  // we do NOT set scrollAnchor yet, because actualScrollTop wouldn't know the real offset!
  // We wait until offsets populate.
  // targetScrollIndex を渡されてもまだ項目を描いておらず offsets.length が 1 以下なら、実際の位置を actualScrollTop が把握できない。
  // オフセットがそろうまで scrollAnchor を設定しない。
  // 【補足】描画中に state を更新するパターン（React 公式の「props 変化に応じて state を調整する」手法）。
  // targetScrollIndex が変わった、または項目が初めて揃ったときに、アンカーをその項目へ移し末尾追従を解除する。
  if (
    (props.targetScrollIndex !== undefined &&
      props.targetScrollIndex !== prevTargetScrollIndex &&
      offsets.length > 1) ||
    (props.targetScrollIndex !== undefined &&
      prevOffsetsLength.current <= 1 &&
      offsets.length > 1)
  ) {
    if (props.targetScrollIndex !== prevTargetScrollIndex) {
      setPrevTargetScrollIndex(props.targetScrollIndex);
    }
    prevOffsetsLength.current = offsets.length;
    setIsStickingToBottom(false);
    setScrollAnchor({ index: props.targetScrollIndex, offset: 0 });
  } else {
    prevOffsetsLength.current = offsets.length;
  }

  // 【補足】アンカーから実際の行単位スクロール位置を求める。
  // offset が SCROLL_TO_ITEM_END なら「項目の上端 + 項目の高さ − 表示領域の高さ」＝項目の末尾が下端に揃う位置。
  const actualScrollTop = useMemo(() => {
    const offset = offsets[scrollAnchor.index];
    if (typeof offset !== 'number') {
      return 0;
    }

    if (scrollAnchor.offset === SCROLL_TO_ITEM_END) {
      const item = data[scrollAnchor.index];
      const key = item ? keyExtractor(item, scrollAnchor.index) : '';
      const measuredHeight = heightCache.current.get(key);
      // If the item height hasn't been measured yet,
      // fall back to the estimated height instead of 0 to prevent
      // actualScrollTop from computing a large negative value (which gets
      // clamped to 0 and causes the view to jump to the top).
      // 項目の高さが未測定なら 0 の代わりに推定高を使う。
      // そうしないと actualScrollTop の計算結果が大きな負数となり、0 に制限されて表示が先頭へ飛んでしまう。
      const itemHeight =
        measuredHeight ?? estimatedItemHeight(scrollAnchor.index);
      return offset + itemHeight - scrollableContainerHeight;
    }

    return offset + scrollAnchor.offset;
    // measureVersion is intentionally included to recompute when heights change.
    // 高さが変わったときも再計算するために measureVersion を含める。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    scrollAnchor,
    offsets,
    measureVersion,
    scrollableContainerHeight,
    data,
    keyExtractor,
    estimatedItemHeight,
  ]);

  // 【補足】Ink の Box に渡すスクロール位置。末尾追従中は巨大な値を渡し、Ink 側で「最下部」に丸めさせる。
  const scrollTop = isStickingToBottom
    ? Number.MAX_SAFE_INTEGER
    : actualScrollTop;

  // 【補足】前回描画時の値。次のエフェクトで「前は最下部にいたか」「項目が増えたか」を判定するために保持する。
  const prevDataLength = useRef(data.length);
  const prevTotalHeight = useRef(totalHeight);
  const prevScrollTop = useRef(actualScrollTop);
  const prevContainerHeight = useRef(scrollableContainerHeight);

  // Refs to read current scroll-anchor & sticking state *without* making
  // them useLayoutEffect dependencies.  The effect below writes both of
  // these — having them as deps caused a self-triggering loop:
  //   effect fires → setScrollAnchor → dep changes → effect fires → …
  // scrollAnchor と末尾追従の現在値は ref を介して読み、useLayoutEffect の依存値に入れない。
  // 下のエフェクトは両方を書き換えるため、依存にするとエフェクト実行、setScrollAnchor、依存値の変更、再実行という循環が起きる。
  const scrollAnchorRef = useRef(scrollAnchor);
  scrollAnchorRef.current = scrollAnchor;
  const isStickingToBottomRef = useRef(isStickingToBottom);
  isStickingToBottomRef.current = isStickingToBottom;

  // 【補足】データや高さが変わった後のスクロール位置の自動調整。手順:
  // 1. 前回「内容が全部収まっていた」か「最下部（誤差 2 行以内）にいた」かを判定する。
  // 2. その状態で内容が収まっていた/項目が増えた場合は末尾追従を再開する。
  // 3. 親が位置を管理していない（targetScrollIndex 未指定）とき、項目が増えて最下部にいた、
  //    または追従中に表示領域の高さが変わったなら、アンカーを最後の項目の末尾へ移す（新着メッセージへの自動スクロール）。
  // 4. それ以外でアンカーが範囲外（項目削除など）なら、最大スクロール位置に収め直す。データが空なら先頭に戻す。
  // useLayoutEffect は描画内容が端末に出る前に同期実行されるため、ちらつき（一瞬違う位置が見える）を防げる。
  useLayoutEffect(() => {
    const curAnchor = scrollAnchorRef.current;
    const curSticking = isStickingToBottomRef.current;
    const contentPreviouslyFit =
      prevTotalHeight.current <= prevContainerHeight.current;
    const maxScrollPrev = prevTotalHeight.current - prevContainerHeight.current;
    const wasScrolledToBottomPixels =
      maxScrollPrev <= 0 || prevScrollTop.current >= maxScrollPrev - 2;
    const wasAtBottom = contentPreviouslyFit || wasScrolledToBottomPixels;
    const listGrew = data.length > prevDataLength.current;

    // Only re-engage stickToBottom when content previously fit entirely
    // in the container or when new items were added. This prevents false
    // re-engagement when height measurement updates item heights (which would
    // cause the scroll position to jump to the bottom unexpectedly).
    // 以前は全内容がコンテナーに収まっていた場合か、新しい項目を追加した場合に限り、末尾追従を再開する。
    // 測定で項目の高さが更新されたときに、誤って追従に戻り表示位置が末尾へ飛ぶのを防ぐ。
    if (
      wasAtBottom &&
      (contentPreviouslyFit || listGrew) &&
      actualScrollTop >= prevScrollTop.current
    ) {
      if (!curSticking) {
        setIsStickingToBottom(true);
      }
    }

    const containerChanged =
      prevContainerHeight.current !== scrollableContainerHeight;

    // If targetScrollIndex is provided, we NEVER auto-snap to the bottom
    // because the parent is explicitly managing the scroll position.
    // targetScrollIndex が渡された場合は親がスクロール位置を明示的に管理しているので、自動では末尾へ移動しない。
    const shouldAutoScroll = props.targetScrollIndex === undefined;

    if (
      shouldAutoScroll &&
      ((listGrew && (curSticking || wasAtBottom)) ||
        (curSticking && containerChanged))
    ) {
      const newIndex = data.length > 0 ? data.length - 1 : 0;
      if (
        curAnchor.index !== newIndex ||
        curAnchor.offset !== SCROLL_TO_ITEM_END
      ) {
        setScrollAnchor({
          index: newIndex,
          offset: SCROLL_TO_ITEM_END,
        });
      }
      if (!curSticking) {
        setIsStickingToBottom(true);
      }
    } else if (
      (curAnchor.index >= data.length ||
        actualScrollTop > totalHeight - scrollableContainerHeight) &&
      data.length > 0
    ) {
      // We still clamp the scroll top if it's completely out of bounds
      // スクロール位置が完全に範囲外なら、引き続き範囲内に収める。
      const newScrollTop = Math.max(0, totalHeight - scrollableContainerHeight);
      const newAnchor = getAnchorForScrollTop(newScrollTop, offsets);
      if (
        curAnchor.index !== newAnchor.index ||
        curAnchor.offset !== newAnchor.offset
      ) {
        setScrollAnchor(newAnchor);
      }
    } else if (data.length === 0) {
      if (curAnchor.index !== 0 || curAnchor.offset !== 0) {
        setScrollAnchor({ index: 0, offset: 0 });
      }
    }

    prevDataLength.current = data.length;
    prevTotalHeight.current = totalHeight;
    prevScrollTop.current = actualScrollTop;
    prevContainerHeight.current = scrollableContainerHeight;
  }, [
    data.length,
    totalHeight,
    actualScrollTop,
    scrollableContainerHeight,
    // REMOVED: scrollAnchor.index, scrollAnchor.offset, isStickingToBottom
    // — these are read via refs to break the self-triggering loop.
    // scrollAnchor.index、scrollAnchor.offset、isStickingToBottom は、自己再実行のループを断つため依存配列から外し、ref から読む。
    getAnchorForScrollTop,
    offsets,
    props.targetScrollIndex,
  ]);

  // 【補足】初期スクロール位置の適用（一度だけ）。項目の位置と表示領域の高さが確定するまで待ってから、
  // initialScrollIndex の位置へ移動する。末尾指定なら末尾追従を有効にする。
  useLayoutEffect(() => {
    if (
      isInitialScrollSet.current ||
      offsets.length <= 1 ||
      totalHeight <= 0 ||
      scrollableContainerHeight <= 0
    ) {
      return;
    }

    if (props.targetScrollIndex !== undefined) {
      // If we are strictly driving from targetScrollIndex, do not apply initialScrollIndex
      // targetScrollIndex のみで位置を制御する場合は、initialScrollIndex を適用しない。
      isInitialScrollSet.current = true;
      return;
    }

    if (typeof initialScrollIndex === 'number') {
      const scrollToEnd =
        initialScrollIndex === SCROLL_TO_ITEM_END ||
        (initialScrollIndex >= data.length - 1 &&
          initialScrollOffsetInIndex === SCROLL_TO_ITEM_END);

      if (scrollToEnd) {
        setScrollAnchor({
          index: data.length - 1,
          offset: SCROLL_TO_ITEM_END,
        });
        setIsStickingToBottom(true);
        isInitialScrollSet.current = true;
        return;
      }

      const index = Math.max(0, Math.min(data.length - 1, initialScrollIndex));
      const offset = initialScrollOffsetInIndex ?? 0;
      const newScrollTop = (offsets[index] ?? 0) + offset;

      const clampedScrollTop = Math.max(
        0,
        Math.min(totalHeight - scrollableContainerHeight, newScrollTop),
      );

      setScrollAnchor(getAnchorForScrollTop(clampedScrollTop, offsets));
      isInitialScrollSet.current = true;
    }
  }, [
    initialScrollIndex,
    initialScrollOffsetInIndex,
    offsets,
    totalHeight,
    scrollableContainerHeight,
    getAnchorForScrollTop,
    data.length,
    props.targetScrollIndex,
  ]);

  // 【補足】描画する範囲を決める。startIndex は表示領域の上端を含む項目の 1 つ前（余裕を持たせる）、
  // endIndex は表示領域の下端を越える最初の項目まで。表示領域の高さが未測定なら仮に 50 行とする。
  // 上下のスペーサーの高さで描画しない項目分の空間を確保する。renderStatic / overflowToBackbuffer では
  // 上側の項目も実際に描画（または静的出力）するので上スペーサーは 0。
  const startIndex = Math.max(
    0,
    findLastIndex(offsets, (offset) => offset <= actualScrollTop) - 1,
  );
  const viewHeightForEndIndex =
    scrollableContainerHeight > 0 ? scrollableContainerHeight : 50;
  const endIndexOffset = offsets.findIndex(
    (offset) => offset > actualScrollTop + viewHeightForEndIndex,
  );
  const endIndex =
    endIndexOffset === -1
      ? data.length - 1
      : Math.min(data.length - 1, endIndexOffset);

  const topSpacerHeight =
    renderStatic === true || overflowToBackbuffer === true
      ? 0
      : (offsets[startIndex] ?? 0);
  const bottomSpacerHeight = renderStatic
    ? 0
    : totalHeight - (offsets[endIndex + 1] ?? totalHeight);

  // Phase 3: detect column width change and scale cached heights proportionally
  // to prevent massive mount/unmount churn during terminal resize.
  // フェーズ3では列幅の変化を検出して、キャッシュ内の高さを比例換算する。
  // 端末のサイズ変更で多数の項目が繰り返しマウント・アンマウントされるのを防ぐ。
  // 【補足】例: 幅 100 → 50 に縮んだら ratio = 2 で、キャッシュ済みの高さをすべて 2 倍に見積もり直す
  // （折り返しが増えて行数が増えるため）。直後の測定を 1 回飛ばし、2 フレームのあいだ描画範囲を固定する。
  const currentWidth = containerWidthRef.current;
  if (
    prevColumnsRef.current > 0 &&
    prevColumnsRef.current !== currentWidth &&
    currentWidth > 0
  ) {
    const ratio = prevColumnsRef.current / currentWidth;
    for (const [k, h] of heightCache.current) {
      heightCache.current.set(k, Math.max(1, Math.round(h * ratio)));
    }
    skipMeasurementRef.current = true;
    freezeRendersRef.current = 2;
  }
  prevColumnsRef.current = currentWidth;

  const renderRangeStart =
    renderStatic || overflowToBackbuffer ? 0 : startIndex;
  const renderRangeEnd = renderStatic ? data.length - 1 : endIndex;

  // Phase 2: every frame in which this list committed — read container +
  // item yogaNode heights directly, right after the frame's Yoga pass.
  // Priority 'items': depends on the container geometry measured before it.
  // フェーズ2では、この一覧にコミットがあったフレームで、そのフレームの Yoga 計算直後にコンテナーと項目の yogaNode の高さを直接読む。
  // 先に測定したコンテナーの寸法に依存するため、優先順位は items。
  // 【補足】useAfterLayout は改造版 Ink（packages/harness/cli/src/ink/）独自のフックで、Yoga のレイアウト計算直後に呼ばれる。
  // ここでコンテナーと描画中の各項目の実際の高さを読み、キャッシュと違えば measureVersion を上げて再計算させる。
  // 高さ 0 でも幅があれば「本当に空の項目」として 0 を記録する（幅 0 の未レイアウト状態とは区別する）。
  useAfterLayout(() => {
    // Container measurement
    // コンテナーの測定。
    const containerNode = containerRef.current;
    let containerChanged = false;
    if (containerNode?.yogaNode) {
      const h = containerNode.yogaNode.getComputedHeight();
      const w = containerNode.yogaNode.getComputedWidth();
      if (h > 0 && h !== containerHeightRef.current) {
        containerHeightRef.current = h;
        containerChanged = true;
      }
      if (w > 0 && w !== containerWidthRef.current) {
        containerWidthRef.current = w;
        containerChanged = true;
      }
    }

    // Item height measurement (skip if Phase 3 freeze is active)
    // 項目の高さの測定。
    // フェーズ3で範囲を固定している間は省く。
    if (skipMeasurementRef.current) {
      skipMeasurementRef.current = false;
      if (containerChanged) {
        setMeasureVersion((v) => v + 1);
      }
      return;
    }

    if (isStatic || fixedItemHeight) {
      if (containerChanged) {
        setMeasureVersion((v) => v + 1);
      }
      return;
    }

    let anyItemChanged = false;
    const measureStart = renderStatic || overflowToBackbuffer ? 0 : startIndex;
    const measureEnd = renderStatic ? data.length - 1 : endIndex;

    for (let i = measureStart; i <= measureEnd; i++) {
      const node = itemRefs.current[i];
      if (!node?.yogaNode) continue;
      const h = node.yogaNode.getComputedHeight();
      const item = data[i];
      if (!item) continue;
      const key = keyExtractor(item, i);
      const prev = heightCache.current.get(key);
      if (h > 0 && prev !== h) {
        heightCache.current.set(key, h);
        anyItemChanged = true;
      } else if (
        h === 0 &&
        node.yogaNode.getComputedWidth() > 0 &&
        prev !== 0
      ) {
        heightCache.current.set(key, 0);
        anyItemChanged = true;
      }
    }

    if (containerChanged || anyItemChanged) {
      setMeasureVersion((v) => v + 1);
    }
  }, AFTER_LAYOUT_PRIORITY.items);

  // Phase 3: freeze mount range for 2 frames after resize to avoid churn
  // フェーズ3では、サイズ変更後の2フレームはマウント範囲を固定し、項目が頻繁に入れ替わるのを防ぐ。
  if (freezeRendersRef.current > 0) {
    freezeRendersRef.current--;
  }

  // Always evaluate shouldBeStatic, width, etc. if we have a known width from the prop.
  // If containerHeight or containerWidth is 0 we defer rendering unless a static render or defined width overrides.
  // Wait, if it's not static and no width we need to wait for measure.
  // BUT the initial render MUST render *something* with a width if width prop is provided to avoid layout shifts.
  // We MUST wait for containerHeight > 0 before rendering, especially if renderStatic is true.
  // If containerHeight is 0, we will misclassify items as isOutsideViewport and permanently print them to StaticRender!
  // プロパティに既知の幅があれば、shouldBeStatic や幅などを必ず評価する。
  // コンテナーの高さや幅が 0 なら通常は測定を待つが、幅を指定した初回描画では配置の跳ねを防ぐため、何らかの幅付きの内容を描く必要がある。
  // 特に renderStatic が true のときは、必ずコンテナーの高さが正になるのを待つ。
  // 高さ 0 のままだと項目を表示領域の外と誤判定し、StaticRender に永久に出力してしまう。
  const isReady =
    scrollableContainerHeight > 0 ||
    process.env['NODE_ENV'] === 'test' ||
    (width !== undefined && typeof width === 'number');

  // 【補足】実際に描画する項目要素の配列を作る。表示範囲外の項目は renderStatic 時に静的出力扱いとし、
  // isStaticItem が true の項目（確定済みの履歴など）も静的出力にする。
  // themeRevision を依存に入れているのは、テーマ切り替え時に色を解決し直して作り直すため。
  const renderedItems = useMemo(() => {
    // renderItem can resolve colors into cached JSX props.
    // renderItem は色を解決し、キャッシュする JSX の props に含めることがある。
    void themeRevision;
    if (!isReady) {
      return [];
    }

    const items = [];
    for (let i = renderRangeStart; i <= renderRangeEnd; i++) {
      const item = data[i];
      if (item) {
        const isOutsideViewport = i < startIndex || i > endIndex;
        const shouldBeStatic =
          (renderStatic === true && isOutsideViewport) ||
          isStaticItem?.(item, i) === true;

        const content = renderItem({ item, index: i });
        const key = keyExtractor(item, i);

        items.push(
          <VirtualizedListItem
            key={key}
            itemKey={key}
            content={content}
            shouldBeStatic={shouldBeStatic}
            width={width}
            containerWidth={containerWidth}
            index={i}
            onSetRef={onSetRef}
          />,
        );
      }
    }
    return items;
  }, [
    themeRevision,
    isReady,
    renderRangeStart,
    renderRangeEnd,
    data,
    startIndex,
    endIndex,
    renderStatic,
    isStaticItem,
    renderItem,
    keyExtractor,
    width,
    containerWidth,
    onSetRef,
  ]);

  // 【補足】useBatchedScroll は、同じフレーム内に連続したスクロール操作（ホイール連打など）を
  // 正しく積み上げるため、まだ描画に反映されていない「保留中のスクロール位置」を保持する。
  const { getScrollTop, setPendingScrollTop } = useBatchedScroll(scrollTop);

  // 【補足】親に公開するスクロール操作。共通の考え方:
  // - 上方向へ動かしたら末尾追従を解除し、最大位置以上に達したら末尾追従を有効にする。
  // - 位置は 0〜最大スクロール位置（全体の高さ − 表示領域の高さ）に収めてからアンカーに変換する。
  // - scrollToIndex / scrollToItem は viewPosition と viewOffset で項目を表示領域内のどこに置くかを調整する。
  useImperativeHandle(
    ref,
    () => ({
      scrollBy: (delta: number) => {
        if (delta < 0) {
          setIsStickingToBottom(false);
        }
        const currentScrollTop = getScrollTop();
        const maxScroll = Math.max(0, totalHeight - scrollableContainerHeight);
        const actualCurrent = Math.min(currentScrollTop, maxScroll);
        let newScrollTop = Math.max(0, actualCurrent + delta);
        if (newScrollTop >= maxScroll) {
          setIsStickingToBottom(true);
          newScrollTop = Number.MAX_SAFE_INTEGER;
        }
        setPendingScrollTop(newScrollTop);
        setScrollAnchor(
          getAnchorForScrollTop(Math.min(newScrollTop, maxScroll), offsets),
        );
      },
      scrollTo: (offset: number) => {
        const maxScroll = Math.max(0, totalHeight - scrollableContainerHeight);
        if (offset >= maxScroll || offset === SCROLL_TO_ITEM_END) {
          setIsStickingToBottom(true);
          setPendingScrollTop(Number.MAX_SAFE_INTEGER);
          if (data.length > 0) {
            setScrollAnchor({
              index: data.length - 1,
              offset: SCROLL_TO_ITEM_END,
            });
          }
        } else {
          setIsStickingToBottom(false);
          const newScrollTop = Math.max(0, offset);
          setPendingScrollTop(newScrollTop);
          setScrollAnchor(getAnchorForScrollTop(newScrollTop, offsets));
        }
      },
      scrollToEnd: () => {
        setIsStickingToBottom(true);
        setPendingScrollTop(Number.MAX_SAFE_INTEGER);
        if (data.length > 0) {
          setScrollAnchor({
            index: data.length - 1,
            offset: SCROLL_TO_ITEM_END,
          });
        }
      },
      scrollToIndex: ({
        index,
        viewOffset = 0,
        viewPosition = 0,
      }: {
        index: number;
        viewOffset?: number;
        viewPosition?: number;
      }) => {
        setIsStickingToBottom(false);
        const offset = offsets[index];
        if (offset !== undefined) {
          const maxScroll = Math.max(
            0,
            totalHeight - scrollableContainerHeight,
          );
          const newScrollTop = Math.max(
            0,
            Math.min(
              maxScroll,
              offset - viewPosition * scrollableContainerHeight + viewOffset,
            ),
          );
          setPendingScrollTop(newScrollTop);
          setScrollAnchor(getAnchorForScrollTop(newScrollTop, offsets));
        }
      },
      scrollToItem: ({
        item,
        viewOffset = 0,
        viewPosition = 0,
      }: {
        item: T;
        viewOffset?: number;
        viewPosition?: number;
      }) => {
        setIsStickingToBottom(false);
        const index = data.indexOf(item);
        if (index !== -1) {
          const offset = offsets[index];
          if (offset !== undefined) {
            const maxScroll = Math.max(
              0,
              totalHeight - scrollableContainerHeight,
            );
            const newScrollTop = Math.max(
              0,
              Math.min(
                maxScroll,
                offset - viewPosition * scrollableContainerHeight + viewOffset,
              ),
            );
            setPendingScrollTop(newScrollTop);
            setScrollAnchor(getAnchorForScrollTop(newScrollTop, offsets));
          }
        }
      },
      getScrollIndex: () => scrollAnchor.index,
      getScrollState: () => {
        const maxScroll = Math.max(0, totalHeight - scrollableContainerHeight);
        return {
          scrollTop: Math.min(getScrollTop(), maxScroll),
          scrollHeight: totalHeight,
          innerHeight: scrollableContainerHeight,
        };
      },
    }),
    [
      offsets,
      scrollAnchor,
      totalHeight,
      getAnchorForScrollTop,
      data,
      scrollableContainerHeight,
      getScrollTop,
      setPendingScrollTop,
    ],
  );

  // 【補足】外側の Box がスクロールコンテナー（縦スクロール、右端 1 桁をスクロールバー用に空ける）。
  // 内側は「上スペーサー → 描画中の項目 → 下スペーサー」で、全体の高さが全項目分と一致するようにしている。
  return (
    <Box
      ref={containerRefCallback}
      overflowY="scroll"
      overflowX="hidden"
      scrollTop={scrollTop}
      scrollbarThumbColor={props.scrollbarThumbColor ?? theme.text.secondary}
      backgroundColor={props.backgroundColor}
      width="100%"
      height="100%"
      flexDirection="column"
      paddingRight={scrollbar ? 1 : 0}
      overflowToBackbuffer={overflowToBackbuffer}
      scrollbar={scrollbar}
      stableScrollback={stableScrollback}
    >
      <Box
        flexShrink={0}
        width="100%"
        flexDirection="column"
      >
        <Box height={topSpacerHeight} flexShrink={0} />
        {renderedItems}
        <Box height={bottomSpacerHeight} flexShrink={0} />
      </Box>
    </Box>
  );
}

// 【補足】forwardRef はジェネリクスを保持できないため、型を付け直してジェネリックなコンポーネントとして export する
// （./ScrollableList.tsx と同じ手法）。
const VirtualizedListWithForwardRef = forwardRef(VirtualizedList) as <T>(
  props: VirtualizedListProps<T> & { ref?: React.Ref<VirtualizedListRef<T>> },
) => React.ReactElement;

export { VirtualizedListWithForwardRef as VirtualizedList };

VirtualizedList.displayName = 'VirtualizedList';
