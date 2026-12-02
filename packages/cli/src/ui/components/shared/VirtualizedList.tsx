/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 端末 UI（Ink）用の仮想化リスト（virtualized list）VirtualizedList。
// 会話履歴のような長いリストのうち、ビューポート付近のアイテムだけを実際にマウントし、
// 残りは上下のスペーサー Box（高さだけを持つ空箱）で置き換えて描画コストを抑える。
// 主な利用元: ScrollableList.tsx（キー・マウス操作を足すラッパー）経由で
// components/MainContent.tsx（VP モードの会話履歴）、agent-view/AgentChatContent.tsx、messages/BtwMessage.tsx。
// 中心となる考え方:
//   - 各アイテムの高さは実測値（heights）を key ごとにキャッシュし、未測定なら estimatedItemHeight で推定
//   - 高さの累積和 offsets[] を作り、二分探索でスクロール位置 ↔ アイテム番号を変換
//   - スクロール位置は「アンカー（アイテム番号＋そのアイテム内のオフセット）」で保持し、
//     上のアイテムの高さが変わっても見ている場所がずれにくくする
//   - 末尾追従（stick to bottom）: 最下部にいる間は新しい内容が来ても最下部に張り付く
//   - スクロールは marginTop を負にして内側の Box をずらすことで表現する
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
import { useBatchedScroll } from '../../hooks/useBatchedScroll.js';
import { useAnimatedScrollbar } from '../../hooks/useAnimatedScrollbar.js';
import { StaticRender } from './StaticRender.js';
import { type DOMElement, Box, Text, useBoxMetrics } from 'ink';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { measureElementPosition } from '../../utils/measure-element-position.js';

const debugLogger = createDebugLogger('VIRTUALIZED_LIST');

// 【補足】「アイテムの末尾まで」を表す番兵値（sentinel）。アンカーの offset にこれを入れると
// 「そのアイテムの最下端がビューポート下端に来る位置」を意味し、高さが伸びても追従し続ける。
export const SCROLL_TO_ITEM_END = Number.MAX_SAFE_INTEGER;

// 【補足】主なプロパティ:
//   - data / renderItem / keyExtractor: 表示データ、各アイテムの描画関数、安定した key の生成関数
//   - estimatedItemHeight: 未測定アイテムの推定高さ（行数）
//   - initialScrollIndex / initialScrollOffsetInIndex: 初期スクロール位置（SCROLL_TO_ITEM_END で末尾）
//   - targetScrollIndex: 指定されるとそのアイテムを先頭に固定表示し、自動の末尾追従を止める
//   - renderStatic / isStaticItem: 窓の外も含めて全件描画する／変化しない項目を StaticRender で包む
//   - containerHeight: ビューポートの最大高さ（未指定なら実測）
//   - measureAtFullHeight: 内容変更時に一度だけ全高で測り直す（下記 rootHeight の説明参照）
export type VirtualizedListProps<T> = {
  data: T[];
  renderItem: (info: {
    item: T;
    index: number;
    isInViewport: boolean;
  }) => React.ReactElement;
  estimatedItemHeight: (index: number) => number;
  keyExtractor: (item: T, index: number) => string;
  initialScrollIndex?: number;
  initialScrollOffsetInIndex?: number;
  targetScrollIndex?: number;
  renderStatic?: boolean;
  isStaticItem?: (item: T, index: number) => boolean;
  width?: number | string;
  containerHeight?: number;
  showScrollbar?: boolean;
  measureAtFullHeight?: boolean;
  /**
   * Follow the tail when content grows or is measured. Defaults to true for
   * conversation-style logs. A viewport anchored to its first row (e.g. the
   * `/btw` side answer) passes false so a late measurement cannot jump the
   * view to the bottom.
   *
   * 日本語
   * 内容が増えたり測定されたりしたときに末尾を追いかける。会話形式のログ向けに既定は true。
   * 最初の行に固定されたビューポート（例: `/btw` の脇回答）は false を渡し、遅れて届いた
   * 測定結果でビューが最下部へ飛ばないようにする。
   */
  stickToBottom?: boolean;
  /**
   * Fade the scrollbar out once the user stops scrolling. Defaults to true.
   * Pass false for a surface that has no other way to advertise that more
   * content exists (e.g. the `/btw` answer panel).
   *
   * 日本語
   * ユーザーがスクロールを止めたらスクロールバーをフェードアウトさせる。既定は true。
   * まだ内容が続くことを他に示す手段が無い表示面（例: `/btw` の回答パネル）では false を渡す。
   */
  scrollbarAutoHide?: boolean;
};

// 【補足】親が ref 経由で呼べる命令的（imperative）API。ScrollableList.tsx がそのまま委譲して公開する。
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
  hitTestScrollbar: (location: { col: number; row: number }) => boolean;
  scrollToScrollbarRow: (row: number) => void;
  getScrollState: () => {
    scrollTop: number;
    scrollHeight: number;
    innerHeight: number;
  };
  getViewportRect: () => {
    x: number;
    y: number;
    width: number;
    height: number;
  } | null;
};

// Returns the smallest index i such that arr[i] > target. If every entry is
// <= target, returns arr.length. Assumes arr is monotonically non-decreasing.
// （arr[i] > target となる最小の添字 i を返す。全要素が target 以下なら arr.length を返す。
// arr が単調非減少であることを前提とする。いわゆる二分探索の upper_bound。）
// 【補足】`(lo + hi) >>> 1` は符号なし右シフトによる 2 での切り捨て除算（中点計算の定番）。
function upperBound(arr: number[], target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Largest index i such that arr[i] <= target, or -1 if none. Used in the
// hot render path on the offsets array (which is monotonic by construction);
// O(log n) replaces the previous O(n) linear scan.
// （arr[i] <= target となる最大の添字 i、無ければ -1。描画のホットパスで offsets 配列
// （構造上単調）に対して使う。以前の O(n) の線形走査を O(log n) に置き換えた。）
function findLastLE(arr: number[], target: number): number {
  return upperBound(arr, target) - 1;
}

// First index of the run of coincident offsets containing `index`.
// Cached zero heights make adjacent offsets equal, and findLastLE resolves
// such a run to its LAST item; the scroll anchor and the render window
// start must both resolve to the run's FIRST item, or they desynchronize
// when the cached zeros heal (blank gap / scroll jump on re-expand).
//
// 日本語
// `index` を含む「同じオフセットが続く区間」の先頭の添字を返す。
// 高さ 0 がキャッシュされていると隣り合うオフセットが等しくなり、findLastLE はそのような区間を
// 最後のアイテムに解決してしまう。スクロールアンカーと描画窓の開始位置はどちらも区間の
// 最初のアイテムに解決しなければならず、そうしないとキャッシュの 0 が解消されたとき
// （再展開時）に両者がずれて、空白の隙間やスクロールの飛びが起きる。
function firstIndexOfOffsetRun(offsets: number[], index: number): number {
  let i = index;
  while (i > 0 && offsets[i - 1] === offsets[i]) {
    i--;
  }
  return i;
}

// 【補足】リストの 1 アイテムを包むコンポーネント。useBoxMetrics で自身の描画後の高さを測り、
// onHeightChange で親（VirtualizedList）の heights キャッシュへ報告する。
// shouldBeStatic なら StaticRender で包む（幅を key に含め、幅が変わったら作り直す）。
const VirtualizedListItem = memo(
  ({
    content,
    shouldBeStatic,
    width,
    containerWidth,
    itemKey,
    onHeightChange,
  }: {
    content: React.ReactElement;
    shouldBeStatic: boolean;
    width: number | string | undefined;
    containerWidth: number;
    itemKey: string;
    onHeightChange: (key: string, height: number) => void;
  }) => {
    const itemRef = useRef<DOMElement>(null);

    const { height, hasMeasured } = useBoxMetrics(
      itemRef as React.RefObject<DOMElement>,
    );

    // 【補足】最新のコールバックを ref に保持し、エフェクトの依存配列に含めずに呼べるようにする。
    const onHeightChangeRef = useRef(onHeightChange);
    onHeightChangeRef.current = onHeightChange;

    useLayoutEffect(() => {
      // Report zero heights too: a collapsed thought continuation renders
      // nothing (height 0), and skipping the report would leave the cached
      // expanded height in `heights`, inflating totalHeight with a blank gap.
      // Only mounted (in-window) items report, so collapse-all leaves
      // off-screen items' cached heights stale until they scroll back into
      // the window (same as the grow direction).
      //
      // 日本語
      // 高さ 0 も報告する。折りたたまれた思考（thought）の続きは何も描画しない（高さ 0）ので、
      // 報告を省くと展開時の高さが `heights` にキャッシュされたまま残り、totalHeight が
      // 水増しされて空白の隙間ができる。報告するのはマウントされた（窓内の）アイテムだけなので、
      // 全部を折りたたんでも画面外のアイテムのキャッシュ高さは、窓内にスクロールして戻るまで
      // 古いまま（伸びる方向と同じ）。
      // 【補足】useLayoutEffect は描画確定直後・画面反映前に同期実行されるので、
      // 高さの報告が次のフレームまで遅れない。yogaNode の計算済み高さを優先して使う。
      const measuredHeight =
        itemRef.current?.yogaNode?.getComputedHeight() ?? height;
      if (hasMeasured) {
        onHeightChangeRef.current(itemKey, measuredHeight);
      }
    }, [itemKey, height, hasMeasured, content]);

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
  const {
    data,
    renderItem,
    estimatedItemHeight,
    keyExtractor,
    initialScrollIndex,
    initialScrollOffsetInIndex,
    renderStatic,
    isStaticItem,
    width,
  } = props;

  // 【補足】スクロール位置のアンカー＝{ index: 基準アイテム, offset: そのアイテム先頭からの行数 }。
  // 初期値は優先順に: 末尾指定 → initialScrollIndex → targetScrollIndex → 先頭。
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
      return {
        index: props.targetScrollIndex,
        offset: 0,
      };
    }

    return { index: 0, offset: 0 };
  });

  // 【補足】末尾追従モードかどうか。true の間は scrollTop を常に最大値として扱う。
  const [isStickingToBottom, setIsStickingToBottom] = useState(() => {
    if (props.stickToBottom === false) {
      return false;
    }
    const scrollToEnd =
      initialScrollIndex === SCROLL_TO_ITEM_END ||
      (typeof initialScrollIndex === 'number' &&
        initialScrollIndex >= data.length - 1 &&
        initialScrollOffsetInIndex === SCROLL_TO_ITEM_END);
    return scrollToEnd;
  });

  const containerRef = useRef<DOMElement>(null);
  const rootRef = useRef<DOMElement>(null);

  const { width: measuredContainerWidth, height: measuredContainerHeight } =
    useBoxMetrics(containerRef as React.RefObject<DOMElement>);

  const containerHeight = props.containerHeight ?? measuredContainerHeight;
  const containerWidth = measuredContainerWidth;

  // 【補足】アイテム key → 実測した高さ（行数）のキャッシュ。Record<string, number> は
  // Java の Map<String, Integer> に近い、文字列キーのオブジェクト型。
  const [heights, setHeights] = useState<Record<string, number>>({});
  const measureAtFullHeight = props.measureAtFullHeight === true;
  const [fullHeightMeasurementPending, setFullHeightMeasurementPending] =
    useState(measureAtFullHeight);
  const [previousMeasurementInputs, setPreviousMeasurementInputs] = useState({
    enabled: measureAtFullHeight,
    data,
    renderItem,
  });
  // 【補足】描画中に前回の入力と比較して state を調整するパターン（下の「Render-phase state update」と同じ）。
  // measureAtFullHeight 有効時に data か renderItem が変わったら、全高での測定待ちに戻す。
  if (
    previousMeasurementInputs.enabled !== measureAtFullHeight ||
    (measureAtFullHeight &&
      (previousMeasurementInputs.data !== data ||
        previousMeasurementInputs.renderItem !== renderItem))
  ) {
    setPreviousMeasurementInputs({
      enabled: measureAtFullHeight,
      data,
      renderItem,
    });
    setFullHeightMeasurementPending(measureAtFullHeight);
  }
  const isInitialScrollSet = useRef(false);

  // 【補足】アイテムからの高さ報告を受けてキャッシュを更新する。値が同じなら同じオブジェクトを返し、
  // 不要な再レンダリングを避ける。報告が来た時点で全高測定待ちは解除する。
  const onHeightChange = useCallback((key: string, height: number) => {
    setHeights((prev) => {
      if (prev[key] === height) return prev;
      return { ...prev, [key]: height };
    });
    setFullHeightMeasurementPending(false);
  }, []);

  // Prune stale height entries when the data set shrinks (`/clear`, history
  // reset) or when item keys change (pending → completed key transition).
  // Without this the heights record grows unbounded across long sessions —
  // every `p-N` from a turn that finalized is left behind, every cleared
  // turn's `h-N` lingers.
  //
  // Gated so we don't pay O(N) every streaming tick: only run when the
  // heights record has clearly outpaced the live data (size > 2× data.length,
  // a heuristic that fires after any `/clear` or after enough pending→
  // completed transitions). Steady-state streaming sees no work here. Use
  // useLayoutEffect so the prune commits in the same paint as the data
  // change, avoiding one frame of stale offsets.
  //
  // 日本語
  // データ集合が縮んだとき（`/clear`、履歴リセット）や、アイテムの key が変わったとき
  // （保留中 → 確定の key 遷移）に、古くなった高さのエントリーを削除する。これが無いと
  // 長いセッションで heights のレコードが際限なく増える。確定したターンの `p-N` はすべて
  // 取り残され、クリアされたターンの `h-N` も残り続ける。
  //
  // ストリーミングのたびに O(N) のコストを払わないよう条件を付けている。heights のレコードが
  // 生きたデータより明らかに多くなったとき（サイズ > 2 × data.length。`/clear` の後や、
  // 保留中→確定の遷移が十分に溜まった後に発火する経験則）だけ実行する。定常状態の
  // ストリーミングではここで何も処理しない。useLayoutEffect を使うので、削除はデータ変更と
  // 同じ描画で確定し、古いオフセットのフレームが 1 回挟まるのを避けられる。
  useLayoutEffect(() => {
    setHeights((prev) => {
      const prevKeys = Object.keys(prev);
      if (prevKeys.length <= Math.max(8, 2 * data.length)) return prev;
      const currentKeys = new Set<string>();
      for (let i = 0; i < data.length; i++) {
        currentKeys.add(keyExtractor(data[i], i));
      }
      let staleSeen = false;
      for (const k of prevKeys) {
        if (!currentKeys.has(k)) {
          staleSeen = true;
          break;
        }
      }
      if (!staleSeen) return prev;
      const next: Record<string, number> = {};
      for (const k of prevKeys) {
        if (currentKeys.has(k)) next[k] = prev[k];
      }
      return next;
    });
  }, [data, keyExtractor]);

  // 【補足】各アイテムの高さ（実測値、無ければ推定値）の累積和を作る。
  // offsets[i] = アイテム i の上端の位置、offsets[data.length] = totalHeight（全体の高さ）。
  // 例: 高さ [3, 0, 2] → offsets [0, 3, 3, 5]、totalHeight 5。
  const { totalHeight, offsets } = useMemo(() => {
    const offsets: number[] = [0];
    let totalHeight = 0;
    for (let i = 0; i < data.length; i++) {
      const key = keyExtractor(data[i], i);
      const raw = heights[key] ?? estimatedItemHeight(i);
      // Defensive coerce: a buggy estimator returning NaN / negative /
      // Infinity would poison every downstream scroll-math read (binary
      // search assumes monotonic offsets). Clamp at 0 and fall through.
      // （防御的な補正: バグのある推定関数が NaN・負数・Infinity を返すと、後続のスクロール計算が
      // すべて汚染される（二分探索はオフセットの単調性を前提とする）。0 に丸めてそのまま続行する。）
      const height = Number.isFinite(raw) && raw > 0 ? raw : 0;
      totalHeight += height;
      offsets.push(totalHeight);
    }
    return { totalHeight, offsets };
  }, [heights, data, estimatedItemHeight, keyExtractor]);

  const scrollableContainerHeight = containerHeight;

  // 【補足】絶対スクロール位置（行）→ アンカー { index, offset } に変換する。
  const getAnchorForScrollTop = useCallback(
    (
      scrollTop: number,
      offsets: number[],
    ): { index: number; offset: number } => {
      const found = findLastLE(offsets, scrollTop);
      if (found === -1) {
        return { index: 0, offset: 0 };
      }
      const index = firstIndexOfOffsetRun(offsets, found);
      return { index, offset: scrollTop - offsets[index] };
    },
    [],
  );

  const [prevTargetScrollIndex, setPrevTargetScrollIndex] = useState(
    props.targetScrollIndex,
  );
  // Seeded unusable so the first render with usable offsets re-walks the
  // mount-time targetScrollIndex anchor like every other anchor path;
  // seeding with offsets.length would leave an initial anchor inside a
  // coincident-offset run uncorrected.
  // （使えない値で初期化しておくことで、使えるオフセットが揃った最初の描画で、マウント時の
  // targetScrollIndex のアンカーを他のアンカー経路と同様に区間の先頭へ遡って補正させる。
  // offsets.length で初期化すると、同じオフセットが続く区間の中にある初期アンカーが補正されずに残る。）
  const prevOffsetsLength = useRef(1);

  // Render-phase state update — React-endorsed pattern for adjusting state
  // based on previous-render information (see React docs: "Adjusting state
  // while rendering"). This must run synchronously with the offsets memo so
  // the very first paint after a targetScrollIndex change shows the anchored
  // row instead of a one-frame flash at the previous position. Each setter
  // is guarded by an equality check so React bails out of repeat renders
  // when the value is unchanged.
  //
  // 日本語
  // 描画フェーズでの state 更新。前回の描画の情報に基づいて state を調整するための、React 公式が
  // 認めるパターン（React ドキュメントの "Adjusting state while rendering" を参照）。offsets の
  // useMemo と同期して実行する必要があり、そうすることで targetScrollIndex が変わった直後の最初の
  // 描画で、前の位置が 1 フレームだけ一瞬見えることなく、固定先の行が表示される。各 setter は
  // 等価チェックで守られているので、値が変わらなければ React は再描画の繰り返しを打ち切る。
  const target = props.targetScrollIndex;
  if (target !== undefined && offsets.length > 1) {
    const targetChanged = target !== prevTargetScrollIndex;
    const offsetsJustBecameUsable = prevOffsetsLength.current <= 1;
    if (targetChanged || offsetsJustBecameUsable) {
      if (targetChanged) {
        setPrevTargetScrollIndex(target);
      }
      if (isStickingToBottom) {
        setIsStickingToBottom(false);
      }
      // Clamp before the walk-back: for an out-of-range index both sides
      // of the comparison read undefined (undefined === undefined), so the
      // walk would decrement through the whole hole — a render-phase
      // freeze when target is the SCROLL_TO_ITEM_END sentinel.
      // （区間の先頭への遡りの前に範囲内へ丸める: 範囲外の添字だと比較の両辺が undefined になり
      // （undefined === undefined）、遡りがその穴全体を 1 ずつ減らしながら進んでしまう。
      // target が SCROLL_TO_ITEM_END の番兵値だと、描画フェーズでフリーズする。）
      const anchoredIndex = firstIndexOfOffsetRun(
        offsets,
        Math.max(0, Math.min(data.length - 1, target)),
      );
      if (scrollAnchor.index !== anchoredIndex || scrollAnchor.offset !== 0) {
        setScrollAnchor({ index: anchoredIndex, offset: 0 });
      }
    }
  }
  prevOffsetsLength.current = offsets.length;

  // 【補足】アンカーから実際のスクロール位置（行）を求める。offset が SCROLL_TO_ITEM_END なら
  // 「アイテム上端 + アイテム高さ - ビューポート高さ」＝アイテム下端がビューポート下端に来る位置。
  const actualScrollTop = useMemo(() => {
    const offset = offsets[scrollAnchor.index];
    if (typeof offset !== 'number') {
      return 0;
    }

    if (scrollAnchor.offset === SCROLL_TO_ITEM_END) {
      const item = data[scrollAnchor.index];
      const key = item ? keyExtractor(item, scrollAnchor.index) : '';
      const itemHeight = heights[key] ?? 0;
      return offset + itemHeight - scrollableContainerHeight;
    }

    return offset + scrollAnchor.offset;
  }, [
    scrollAnchor,
    offsets,
    heights,
    scrollableContainerHeight,
    data,
    keyExtractor,
  ]);

  const scrollTop = isStickingToBottom
    ? Number.MAX_SAFE_INTEGER
    : actualScrollTop;

  // 【補足】前回のレイアウト時の値を覚えておく ref 群。下の useLayoutEffect で「直前は最下部にいたか」
  // 「リストが伸びたか」「コンテナの高さが変わったか」を判定するのに使う。
  const prevDataLength = useRef(data.length);
  const prevTotalHeight = useRef(totalHeight);
  const prevScrollTop = useRef(actualScrollTop);
  const prevContainerHeight = useRef(scrollableContainerHeight);

  useLayoutEffect(() => {
    if (props.stickToBottom === false) {
      // Top-anchored viewport: never chase the tail when the content is
      // measured or grows. Keep the bookkeeping refs current so nothing else
      // reads a stale "previous" frame if the mode is ever flipped.
      // （先頭固定のビューポート: 内容が測定されたり伸びたりしても末尾を追いかけない。
      // モードが切り替わったときに他の処理が古い「前回」フレームを読まないよう、
      // 記録用の ref は最新に保っておく。）
      prevDataLength.current = data.length;
      prevTotalHeight.current = totalHeight;
      prevScrollTop.current = actualScrollTop;
      prevContainerHeight.current = scrollableContainerHeight;
      return;
    }
    // 【補足】末尾追従の判定と自動スクロールの手順:
    //   1. 前回、内容が全部収まっていた or 最下部（誤差 1 行）までスクロールしていた → wasAtBottom
    //   2. wasAtBottom で上方向へ戻っていなければ末尾追従モードを ON
    //   3. targetScrollIndex 未指定で、(リストが伸びて追従中/最下部) か (追従中にコンテナ高さが変化)
    //      なら、アンカーを最後のアイテムの末尾（SCROLL_TO_ITEM_END）へ移す
    //   4. それ以外でアンカーが範囲外・最大スクロール量を超えていれば、最大位置へ丸める
    //   5. データが空ならアンカーを先頭に戻す
    const contentPreviouslyFit =
      prevTotalHeight.current <= prevContainerHeight.current;
    const wasScrolledToBottomPixels =
      prevScrollTop.current >=
      prevTotalHeight.current - prevContainerHeight.current - 1;
    const wasAtBottom = contentPreviouslyFit || wasScrolledToBottomPixels;

    if (wasAtBottom && actualScrollTop >= prevScrollTop.current) {
      if (!isStickingToBottom) {
        setIsStickingToBottom(true);
      }
    }

    const listGrew = data.length > prevDataLength.current;
    const containerChanged =
      prevContainerHeight.current !== scrollableContainerHeight;

    const shouldAutoScroll = props.targetScrollIndex === undefined;

    if (
      shouldAutoScroll &&
      ((listGrew && (isStickingToBottom || wasAtBottom)) ||
        (isStickingToBottom && containerChanged))
    ) {
      const newIndex = data.length > 0 ? data.length - 1 : 0;
      if (
        scrollAnchor.index !== newIndex ||
        scrollAnchor.offset !== SCROLL_TO_ITEM_END
      ) {
        setScrollAnchor({
          index: newIndex,
          offset: SCROLL_TO_ITEM_END,
        });
      }
      if (!isStickingToBottom) {
        setIsStickingToBottom(true);
      }
    } else if (
      (scrollAnchor.index >= data.length ||
        actualScrollTop > totalHeight - scrollableContainerHeight) &&
      data.length > 0
    ) {
      const newScrollTop = Math.max(0, totalHeight - scrollableContainerHeight);
      const newAnchor = getAnchorForScrollTop(newScrollTop, offsets);
      if (
        scrollAnchor.index !== newAnchor.index ||
        scrollAnchor.offset !== newAnchor.offset
      ) {
        setScrollAnchor(newAnchor);
      }
    } else if (data.length === 0) {
      if (scrollAnchor.index !== 0 || scrollAnchor.offset !== 0) {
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
    scrollAnchor.index,
    scrollAnchor.offset,
    getAnchorForScrollTop,
    offsets,
    isStickingToBottom,
    props.targetScrollIndex,
    props.stickToBottom,
  ]);

  // 【補足】初期スクロール位置の適用（1 回だけ）。オフセットとコンテナの高さが測れるまで待ち、
  // initialScrollIndex（と offset）が指す位置を最大スクロール量で丸めてアンカーに変換する。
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
    heights,
    props.targetScrollIndex,
  ]);

  // Clamp for marginTop: can't be negative or exceed total - container
  // marginTop 用に丸める: 負にはできず、（全体の高さ - コンテナの高さ）も超えられない。
  const maxScroll = Math.max(0, totalHeight - scrollableContainerHeight);
  const clampedScrollTop = Math.min(
    Math.max(0, isStickingToBottom ? maxScroll : actualScrollTop),
    maxScroll,
  );

  // The render window must cover what the viewport actually paints, so
  // it is computed from clampedScrollTop, not the anchor-based
  // actualScrollTop. While bottom-stuck the viewport pins to maxScroll,
  // but the anchor can sit far above it (e.g. {0, 0} after a collapse
  // cascade shrank the content and re-engaged sticking); windowing
  // around the anchor then leaves the visible bottom rows unmounted and
  // paints a fully blank frame that only a scroll heals.
  //
  // 日本語
  // 描画窓はビューポートが実際に描く範囲をカバーしなければならないので、アンカーに基づく
  // actualScrollTop ではなく clampedScrollTop から計算する。最下部追従中はビューポートが
  // maxScroll に固定されるが、アンカーはそれよりずっと上にあることがある（例: 折りたたみの
  // 連鎖で内容が縮み、追従が再開した後の {0, 0}）。そのときアンカーの周りで窓を作ると、
  // 見えている下側の行がマウントされず、スクロールするまで直らない真っ白なフレームが描かれる。
  // 【補足】ここで求める値:
  //   - firstVisibleIndex / visibleEndIndex: 実際にビューポートに見えている範囲（isInViewport 判定用）
  //   - startIndex / endIndex: マウントする範囲（見える範囲の 1 つ上から、ビューポート下端を含むところまで）
  //   - topSpacerHeight / bottomSpacerHeight: マウントしない上下部分の代わりに置く空箱の高さ
  const firstVisibleIndex = findLastLE(offsets, clampedScrollTop);
  const viewportBottom = clampedScrollTop + scrollableContainerHeight;
  const bottomIndex = findLastLE(offsets, viewportBottom);
  // A run starting exactly at the bottom edge is outside the viewport.
  // ちょうど下端から始まる区間はビューポートの外。
  const visibleEndIndex =
    offsets[bottomIndex] === viewportBottom
      ? firstIndexOfOffsetRun(offsets, bottomIndex)
      : bottomIndex + 1;
  const startIndex = firstIndexOfOffsetRun(
    offsets,
    Math.max(0, firstVisibleIndex - 1),
  );
  const viewHeightForEndIndex =
    scrollableContainerHeight > 0 ? scrollableContainerHeight : 50;
  const endIndexOffsetRaw = upperBound(
    offsets,
    clampedScrollTop + viewHeightForEndIndex,
  );
  const endIndex =
    endIndexOffsetRaw >= offsets.length
      ? data.length - 1
      : Math.min(data.length - 1, endIndexOffsetRaw);

  const topSpacerHeight =
    renderStatic === true ? 0 : (offsets[startIndex] ?? 0);
  const bottomSpacerHeight = renderStatic
    ? 0
    : totalHeight - (offsets[endIndex + 1] ?? totalHeight);

  // 【補足】コンテナの高さが測れているか、テスト環境か、幅が数値で与えられていれば描画可能。
  // それまでは（下の renderedItems で）空のリストを返す。測定前に描画すると誤ったレイアウトに
  // なるのを避けるため【推測】。
  const isReady =
    containerHeight > 0 ||
    process.env['NODE_ENV'] === 'test' ||
    (width !== undefined && typeof width === 'number');

  // Surface the "blank viewport because not ready" failure mode in the
  // debug log so users with `--debug` can diagnose tiny-terminal or
  // resize-race blank screens instead of seeing nothing. The guard
  // above intentionally returns []; the warning is the only signal.
  //
  // 日本語
  // 「準備ができていないのでビューポートが空白」という失敗パターンをデバッグログに出す。
  // `--debug` を付けたユーザーが、極小の端末やリサイズ時の競合による空白画面を、何も見えない
  // 状態のままにせず診断できるようにするため。上のガードは意図的に [] を返しており、
  // この警告が唯一の手がかりとなる。
  // 【注意: 実装との差異】「上のガード（The guard above）」とあるが、[] を返すガードは実際には
  // このコードより下の renderedItems の useMemo（`if (!isReady) return [];`）にある。
  if (!isReady) {
    debugLogger.debug(
      `viewport not ready (containerHeight=${containerHeight}, width=${String(width)}); rendering empty until measurement settles`,
    );
  }

  const renderRangeStart = renderStatic ? 0 : startIndex;
  const renderRangeEnd = renderStatic ? data.length - 1 : endIndex;

  const renderedItems = useMemo(() => {
    if (!isReady) {
      return [];
    }

    const items = [];
    for (let i = renderRangeStart; i <= renderRangeEnd; i++) {
      const item = data[i];
      if (item) {
        const key = keyExtractor(item, i);
        // Keep unmeasured and zero-height rows mounted for layout only.
        // 未測定や高さ 0 の行は、レイアウトのためだけにマウントしておく（ビューポート内扱いにはしない）。
        const isInViewport =
          i >= firstVisibleIndex &&
          i < visibleEndIndex &&
          (heights[key] ?? 0) > 0;
        const isOutsideWindow = i < startIndex || i > endIndex;
        const shouldBeStatic =
          (renderStatic === true && isOutsideWindow) ||
          isStaticItem?.(item, i) === true;

        // Isolate per-item render failures so one buggy history record
        // can't take down the whole VP tree. Without this, a thrown
        // renderItem propagates through React's commit phase and Ink
        // tears down the entire UI. The fallback keeps the row in the
        // viewport so the user can scroll past it instead of losing the
        // session. The full error goes to the debug log; the visible
        // marker stays generic so paths / partial tool state can't leak
        // to scrollback or screen-scrapers.
        //
        // 日本語
        // アイテムごとの描画失敗を隔離し、バグのある 1 件の履歴レコードが VP のツリー全体を
        // 落とせないようにする。これが無いと、renderItem が投げた例外は React のコミットフェーズを
        // 伝播し、Ink が UI 全体を破棄してしまう。フォールバックはその行をビューポートに残すので、
        // ユーザーはセッションを失わずにそこを通り過ぎてスクロールできる。完全なエラーは
        // デバッグログへ送り、画面上の目印は汎用的なものにとどめる。パスや途中のツール状態が
        // スクロールバックや画面を読み取るツールに漏れないようにするため。
        let content: React.ReactElement;
        try {
          content = renderItem({ item, index: i, isInViewport });
        } catch (err) {
          debugLogger.debug(`renderItem threw at index ${i}`, err);
          content = (
            <Box flexDirection="column" flexShrink={0}>
              <Text color="red">[render error]</Text>
            </Box>
          );
        }
        items.push(
          <VirtualizedListItem
            key={key}
            itemKey={key}
            content={content}
            shouldBeStatic={shouldBeStatic}
            width={width}
            containerWidth={containerWidth}
            onHeightChange={onHeightChange}
          />,
        );
      }
    }
    return items;
  }, [
    isReady,
    renderRangeStart,
    renderRangeEnd,
    data,
    firstVisibleIndex,
    visibleEndIndex,
    heights,
    startIndex,
    endIndex,
    renderStatic,
    isStaticItem,
    renderItem,
    keyExtractor,
    width,
    containerWidth,
    onHeightChange,
  ]);

  // 【補足】useBatchedScroll は、同じフレーム内で複数回 scrollBy された場合でも、
  // 直前に設定した「保留中のスクロール位置」を読めるようにするフック（state の反映待ちを補う）。
  const { getScrollTop, setPendingScrollTop } = useBatchedScroll(scrollTop);

  // 【補足】スクロールバーの画面上の位置（列・上端の行・高さ、すべて 0 始まり）を求める。
  // ルート Box の右端の列がスクロールバー。スクロール不要や未測定なら null。
  const getScrollbarGeometry = useCallback(() => {
    const shouldShowScrollbar = (props.showScrollbar ?? true) && maxScroll > 0;
    if (
      !shouldShowScrollbar ||
      !rootRef.current ||
      scrollableContainerHeight <= 0
    ) {
      return null;
    }

    const metrics = measureElementPosition(rootRef.current);
    if (metrics.width <= 0 || metrics.height <= 0) return null;

    return {
      col: metrics.x + metrics.width - 1,
      top: metrics.y,
      height: scrollableContainerHeight,
    };
  }, [props.showScrollbar, maxScroll, scrollableContainerHeight]);

  // 【補足】マウス座標（1 始まり）がスクロールバー上かを判定する。ScrollableList の
  // left-press 処理から呼ばれ、ドラッグ開始の判定に使われる。
  const hitTestScrollbar = useCallback(
    ({ col, row }: { col: number; row: number }) => {
      const geometry = getScrollbarGeometry();
      if (!geometry) return false;

      const zeroBasedCol = col - 1;
      const zeroBasedRow = row - 1;
      return (
        zeroBasedCol === geometry.col &&
        zeroBasedRow >= geometry.top &&
        zeroBasedRow < geometry.top + geometry.height
      );
    },
    [getScrollbarGeometry],
  );

  // 【補足】スクロールバー上のクリック／ドラッグ位置の行を、トラック内の比率 → スクロール位置へ
  // 変換して移動する。最下端に達したら末尾追従モードに入る。
  const scrollToScrollbarRow = useCallback(
    (row: number) => {
      const geometry = getScrollbarGeometry();
      if (!geometry) return;

      const zeroBasedRow = row - 1;
      const rowInTrack = Math.max(
        0,
        Math.min(geometry.height - 1, zeroBasedRow - geometry.top),
      );
      const scrollRatio = rowInTrack / Math.max(1, geometry.height - 1);
      const newScrollTop = Math.round(scrollRatio * maxScroll);
      if (newScrollTop >= maxScroll) {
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
        setPendingScrollTop(newScrollTop);
        setScrollAnchor(getAnchorForScrollTop(newScrollTop, offsets));
      }
    },
    [
      data.length,
      getAnchorForScrollTop,
      getScrollbarGeometry,
      maxScroll,
      offsets,
      setPendingScrollTop,
    ],
  );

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
        const newScrollTop = Math.max(0, actualCurrent + delta);
        // Reaching the bottom must use the same live-recomputing end anchor as
        // scrollTo/scrollToEnd ({ index: last, offset: SCROLL_TO_ITEM_END }).
        // A fixed getAnchorForScrollTop(maxScroll) anchor would not track the
        // last item growing during streaming, so keyboard scroll-to-bottom
        // would lag behind new tokens.
        //
        // 日本語
        // 最下部に到達したときは、scrollTo/scrollToEnd と同じ、常に再計算される末尾アンカー
        // （{ index: 最後, offset: SCROLL_TO_ITEM_END }）を使わなければならない。
        // 固定の getAnchorForScrollTop(maxScroll) アンカーだと、ストリーミング中に最後のアイテムが
        // 伸びても追従しないので、キーボードで最下部へスクロールしても新しいトークンに遅れてしまう。
        if (newScrollTop >= maxScroll) {
          setIsStickingToBottom(true);
          setPendingScrollTop(Number.MAX_SAFE_INTEGER);
          if (data.length > 0) {
            setScrollAnchor({
              index: data.length - 1,
              offset: SCROLL_TO_ITEM_END,
            });
          }
          return;
        }
        setPendingScrollTop(newScrollTop);
        setScrollAnchor(getAnchorForScrollTop(newScrollTop, offsets));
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
      hitTestScrollbar,
      scrollToScrollbarRow,
      getScrollIndex: () => scrollAnchor.index,
      getScrollState: () => {
        const maxScroll = Math.max(0, totalHeight - scrollableContainerHeight);
        return {
          scrollTop: Math.min(getScrollTop(), maxScroll),
          scrollHeight: totalHeight,
          innerHeight: scrollableContainerHeight,
        };
      },
      getViewportRect: () =>
        rootRef.current ? measureElementPosition(rootRef.current) : null,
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
      hitTestScrollbar,
      scrollToScrollbarRow,
    ],
  );

  // 【補足】スクロールバーはスクロールの余地（maxScroll > 0）があるときだけ表示する。
  const showScrollbar = (props.showScrollbar ?? true) && maxScroll > 0;

  // Animated scrollbar: the thumb glyph pops bright on scroll, then
  // fades back into the dim track after a short idle. The track column
  // itself stays in the layout regardless, so the viewport width never
  // reflows (which would force per-item re-measure + a visible jitter).
  //
  // 日本語
  // アニメーションするスクロールバー: スクロールするとつまみ（thumb）の記号が明るく浮かび上がり、
  // 短い無操作時間の後に暗いトラックへフェードして戻る。トラックの列自体は常にレイアウトに残るので、
  // ビューポートの幅が組み直される（アイテムごとの再測定と目に見えるガタつきを招く）ことはない。
  const { isVisible: scrollbarThumbActive, flashScrollbar } =
    useAnimatedScrollbar();
  // The transcript lets the bar fade out so it does not compete with the
  // conversation; a small panel that has no other scroll affordance (the
  // `/btw` answer) keeps it painted while content overflows.
  // （トランスクリプトでは会話と競合しないようバーをフェードアウトさせる。他にスクロールできることを
  // 示す手段が無い小さなパネル（`/btw` の回答）では、内容がはみ出している間は描画し続ける。）
  const scrollbarPainted =
    scrollbarThumbActive || props.scrollbarAutoHide === false;

  // `clampedScrollTop` updates on every scroll-driven recompute, so a
  // layout-effect keyed on it is the cheapest "the user just scrolled"
  // signal we have. Skip the very first commit (no scroll happened) so
  // we don't paint a flash on initial mount.
  // （`clampedScrollTop` はスクロールによる再計算のたびに更新されるので、それを依存にした
  // レイアウトエフェクトが「ユーザーがスクロールした」ことを知る最も安価な合図になる。
  // 初回のコミット（スクロールは起きていない）は飛ばし、マウント直後に一瞬光らないようにする。）
  const isInitialScrollFlash = useRef(true);
  useLayoutEffect(() => {
    if (isInitialScrollFlash.current) {
      isInitialScrollFlash.current = false;
      return;
    }
    flashScrollbar();
  }, [clampedScrollTop, flashScrollbar]);

  // 【補足】スクロールバーを 1 列 × trackLen 行の <Text> の並びで描く。
  // つまみの長さ = trackLen² / totalHeight（最低 1）、つまみの位置 = スクロール比率 × (trackLen - つまみ長)。
  const scrollbarContent = useMemo(() => {
    if (!showScrollbar || scrollableContainerHeight <= 0) return null;
    const trackLen = scrollableContainerHeight;
    const thumbLen = Math.max(
      1,
      Math.round((trackLen * trackLen) / totalHeight),
    );
    const thumbTop = Math.round(
      (clampedScrollTop / maxScroll) * (trackLen - thumbLen),
    );
    return (
      <Box width={1} flexDirection="column" flexShrink={0}>
        {Array.from({ length: trackLen }, (_, i) => {
          const inThumb = i >= thumbTop && i < thumbTop + thumbLen;
          // Overlay-style auto-hide: while idle (no recent scroll) the whole
          // bar renders as blank cells so it doesn't sit permanently in the
          // gutter competing with the conversation. On scroll it pops in —
          // bright `█` thumb over a dim `│` track — then fades back to blank
          // after the idle window. The column keeps width 1 in all states, so
          // the viewport never reflows (which would force a per-item
          // re-measure + visible jitter).
          //
          // 日本語
          // オーバーレイ風の自動非表示: 無操作中（最近スクロールしていない）はバー全体を空白セルとして
          // 描画し、会話と競合しながら余白に居座り続けないようにする。スクロールすると現れ
          // （暗い `│` トラックの上に明るい `█` のつまみ）、無操作時間が過ぎると空白へ戻る。
          // 列の幅はどの状態でも 1 のままなので、ビューポートが組み直される（アイテムごとの
          // 再測定と目に見えるガタつきを招く）ことはない。
          if (!scrollbarPainted) {
            return (
              <Text key={i} selectable={false}>
                {' '}
              </Text>
            );
          }
          return (
            <Text key={i} dimColor={!inThumb} selectable={false}>
              {inThumb ? '█' : '│'}
            </Text>
          );
        })}
      </Box>
    );
  }, [
    showScrollbar,
    scrollableContainerHeight,
    totalHeight,
    clampedScrollTop,
    maxScroll,
    scrollbarPainted,
  ]);

  // The host passes `containerHeight` as the *maximum* viewport height (the
  // room available between the header and the composer). Pinning the root box
  // to that height unconditionally left a tall empty gap below short content
  // and pushed the composer far down the screen — the legacy <Static> path
  // instead grows with its content. Collapse to `totalHeight` whenever the
  // content fits so the composer sits right beneath the conversation. A
  // caller can request one full-height measurement pass while content changes
  // shape under a stable item key; otherwise a stale cached total can clip
  // the new content before it is measured. The root collapses again after the
  // measurement so short content does not leave a gap above the composer.
  // `scrollableContainerHeight` (the scroll math) still uses the full
  // `containerHeight`, so scrolling is unaffected.
  //
  // 日本語
  // ホストは `containerHeight` をビューポートの *最大* 高さ（ヘッダーと入力欄の間で使える領域）として
  // 渡す。ルート Box を無条件にその高さへ固定すると、短い内容の下に大きな空白ができ、入力欄が画面の
  // ずっと下へ押しやられていた（従来の <Static> 経路は内容に合わせて伸びる）。内容が収まるときは
  // `totalHeight` まで縮めて、入力欄が会話のすぐ下に来るようにする。呼び出し元は、安定した
  // アイテム key のまま内容の形が変わる間、全高での測定を 1 回だけ要求できる。そうしないと、古い
  // キャッシュの合計値が、新しい内容を測定前に切り取ってしまうことがある。測定後にルートは再び縮むので、
  // 短い内容のときに入力欄の上に隙間が残ることはない。スクロール計算に使う
  // `scrollableContainerHeight` は引き続き `containerHeight` の全高を使うので、スクロールには影響しない。
  const rootHeight =
    props.containerHeight !== undefined
      ? fullHeightMeasurementPending
        ? props.containerHeight
        : Math.min(props.containerHeight, totalHeight)
      : '100%';

  // 【補足】構造: ルート（横並び）＝ [overflow hidden の表示窓 | スクロールバー列]。
  // 表示窓の中の Box を marginTop = -clampedScrollTop でずらすことでスクロールを表現し、
  // その中に「上スペーサー → マウント中のアイテム群 → 下スペーサー」を並べる。
  return (
    <Box ref={rootRef} width="100%" height={rootHeight} flexDirection="row">
      <Box
        ref={containerRef}
        overflowY="hidden"
        overflowX="hidden"
        flexGrow={1}
        flexDirection="column"
      >
        <Box
          flexShrink={0}
          width="100%"
          flexDirection="column"
          marginTop={-clampedScrollTop}
        >
          <Box height={topSpacerHeight} flexShrink={0} />
          {renderedItems}
          <Box height={bottomSpacerHeight} flexShrink={0} />
        </Box>
      </Box>
      {scrollbarContent}
    </Box>
  );
}

// 【補足】forwardRef はジェネリクスの型パラメーター <T> を失うため、`as` で
// ジェネリクス関数コンポーネントの型にキャストし直している（ScrollableList.tsx と同じ回避策）。
const VirtualizedListWithForwardRef = forwardRef(VirtualizedList) as <T>(
  props: VirtualizedListProps<T> & { ref?: React.Ref<VirtualizedListRef<T>> },
) => React.ReactElement;

export { VirtualizedListWithForwardRef as VirtualizedList };

VirtualizedList.displayName = 'VirtualizedList';
