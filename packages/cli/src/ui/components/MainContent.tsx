/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Static, type DOMElement } from 'ink';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { HistoryItem, HistoryItemWithoutId } from '../types.js';
import {
  isHistoryItemVisibleAfterRestore,
  StreamingState,
  ToolCallStatus,
} from '../types.js';
import { HistoryItemDisplay } from './HistoryItemDisplay.js';
import { ShowMoreLines } from './ShowMoreLines.js';
import { Notifications } from './Notifications.js';
import { OverflowProvider } from '../contexts/OverflowContext.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useAppContext } from '../contexts/AppContext.js';
import { useThoughtExpanded } from '../contexts/ThoughtExpandedContext.js';
import type { ScrollActions } from '../contexts/ScrollContext.js';
import { AppHeader } from './AppHeader.js';
import { DebugModeNotification } from './DebugModeNotification.js';
import {
  countMarkdownSourceBlocks,
  type MarkdownSourceCopyIndexOffsets,
} from '../utils/MarkdownDisplay.js';
import { buildThoughtHeadIdMap } from '../utils/historyUtils.js';
import {
  ScrollableList,
  SCROLL_TO_ITEM_END,
  type ScrollableListRef,
} from './shared/ScrollableList.js';
import {
  TextSelectionController,
  type SelectionQuery,
} from '../selection/use-text-selection.js';
import { ContentMouseController } from '../context-menu/ContentMouseController.js';
import { useContextMenu } from '../context-menu/ContextMenuContext.js';
import { measureElementPosition } from '../utils/measure-element-position.js';

// 【補足】このファイルの役割: 画面上部〜中央の「会話トランスクリプト」領域を描画するコンポーネント。
// 確定済み履歴（uiState.history）と処理中の項目（pendingHistoryItems）を HistoryItemDisplay で並べる。
// 描画方式は 2 通り:
// 1. 従来方式: Ink の <Static> に確定済み履歴を流し込み（一度描いたら再描画しない）、処理中の項目だけを
//    通常の領域で再描画する。長い履歴は段階的リプレイ（progressive replay）で少しずつ <Static> に渡す。
// 2. 仮想スクロール方式（uiState.useTerminalBuffer が true）: ScrollableList で表示範囲の項目だけを描画し、
//    テキスト選択（TextSelectionController）やマウス操作（ContentMouseController）も扱う。
// 呼び出し元: packages/cli/src/ui/layouts/DefaultAppLayout.tsx、layouts/ScreenReaderAppLayout.tsx。

// Limit LLM messages to a very high number of lines to mitigate performance
// issues in the worst case if we somehow get an enormous model response.
// This threshold is arbitrary but should be high enough to never impact normal
// usage.
//
// 日本語
// 万一モデルが巨大な応答を返した場合の最悪ケースの性能問題を緩和するため、LLM メッセージの
// 行数を非常に大きな値で制限する。この閾値は恣意的だが、通常の利用には決して影響しない程度に大きくしてある。
const MAX_GEMINI_MESSAGE_LINES = 65536;

// 【補足】以下 3 つは「ソースコピー番号（source-copy index）」のオフセット管理用ヘルパー。
// 応答内のコードブロック（言語別）や数式ブロックには `/copy mermaid N` などで参照するための通し番号が付く。
// 1 つの応答が複数の履歴項目（'gemini' + 続きの 'gemini_content'）に分割されても番号が連続するよう、
// それまでに出現したブロック数を累積して次の項目に渡す。Map は参照共有を避けるため clone してから渡す。

function createEmptySourceCopyOffsets(): MarkdownSourceCopyIndexOffsets {
  return {
    codeBlockLanguageCounts: new Map<string, number>(),
    mathBlockCount: 0,
  };
}

function cloneSourceCopyOffsets(
  offsets: MarkdownSourceCopyIndexOffsets,
): MarkdownSourceCopyIndexOffsets {
  return {
    codeBlockLanguageCounts: new Map(offsets.codeBlockLanguageCounts),
    mathBlockCount: offsets.mathBlockCount,
  };
}

function addSourceBlockCounts(
  offsets: MarkdownSourceCopyIndexOffsets,
  text: string,
) {
  const counts = countMarkdownSourceBlocks(text);
  for (const [lang, count] of counts.codeBlockLanguageCounts) {
    const current = offsets.codeBlockLanguageCounts.get(lang) ?? 0;
    offsets.codeBlockLanguageCounts.set(lang, current + count);
  }
  offsets.mathBlockCount += counts.mathBlockCount;
}

// Issue #3899: Ink's <Static> renders all items synchronously on (re)mount.
// For long histories that's O(N) blocking work — bad on Ctrl+O which clears
// the terminal and forces a full remount. To keep input responsive, we
// progressively grow the slice of history fed to <Static> when the catch-up
// gap is large (initial mount of a resumed session, or post-Ctrl+O remount).
// Below the threshold the slice jumps to full length in one render so normal
// runtime appends are bit-identical to the previous behavior.
//
// TODO(#3899 follow-up): the thresholds below are unbenchmarked. Per-item
// render cost varies hugely (a one-line user message vs. thousands of lines
// of tool stdout), so an item-count budget over-yields for tiny items and
// under-yields for big ones. Consider switching to a *line-budget* per
// chunk once we have telemetry on actual render times.
//
// 日本語
// Issue #3899: Ink の <Static> は（再）マウント時にすべての項目を同期的に描画する。
// 長い履歴では O(N) のブロッキング処理になり、ターミナルをクリアして完全な再マウントを強制する
// Ctrl+O では特に問題になる。入力の応答性を保つため、追いつくべき差が大きいとき（再開したセッションの
// 初回マウントや Ctrl+O 後の再マウント）は、<Static> に渡す履歴の範囲を段階的に広げていく。
// 閾値未満なら 1 回の描画で全長まで一気に広げるので、通常の実行時の追記は従来の挙動と完全に同一になる。
//
// TODO(#3899 の続き): 下の閾値はベンチマークしていない。項目あたりの描画コストは大きく異なる
// （1 行のユーザーメッセージと、数千行のツール標準出力など）ため、項目数による予算は小さい項目では
// 譲りすぎ、大きい項目では譲らなさすぎになる。実際の描画時間のテレメトリが得られたら、
// チャンクごとの「行数予算」への切り替えを検討すること。
const PROGRESSIVE_REPLAY_THRESHOLD = 100;
const PROGRESSIVE_REPLAY_CHUNK_SIZE = 50;

// 【補足】最初に <Static> へ渡す件数。履歴が 100 件以下なら全件、それを超えるなら最初は 50 件だけ。
function initialReplayCount(length: number): number {
  return length <= PROGRESSIVE_REPLAY_THRESHOLD
    ? length
    : Math.min(PROGRESSIVE_REPLAY_CHUNK_SIZE, length);
}

// Memoized wrapper used only by the virtual scroll path. Prevents re-rendering
// stable completed items when unrelated UIState fields change during streaming.
// 仮想スクロール経路でだけ使うメモ化ラッパー。ストリーミング中に無関係な UIState のフィールドが
// 変わったとき、変化のない完了済み項目が再描画されるのを防ぐ。
const VirtualHistoryItem = memo(HistoryItemDisplay);

// Banner sentinel injected as the first virtual-scroll item so it scrolls with
// content instead of being pinned at the top (saves vertical space on small
// terminals).
// 仮想スクロールの先頭項目として差し込むバナー用の番兵（sentinel）。上部に固定せず内容と一緒に
// スクロールさせる（小さいターミナルで縦の領域を節約するため）。
// 【補足】VpItem = HistoryItem | VpBannerItem はユニオン型。type === 'vp-banner' で判別する。
// id に Number.MIN_SAFE_INTEGER を使うのは、通常の履歴 id（正）や処理中項目の id（負の小さい値）と衝突させないため【推測】。
type VpBannerItem = { type: 'vp-banner'; id: number };
type VpItem = HistoryItem | VpBannerItem;
const VP_BANNER_ID = Number.MIN_SAFE_INTEGER;
const VP_BANNER_ITEM: VpBannerItem = { type: 'vp-banner', id: VP_BANNER_ID };

// Pure functions with no closure deps — defined outside the component so they
// are stable references and never trigger useMemo/useCallback invalidation.
// index 0 is always the banner sentinel (VP_BANNER_ITEM is prepended first).
// クロージャの依存を持たない純粋関数。コンポーネントの外で定義しているので参照が安定し、
// useMemo/useCallback の無効化を引き起こさない。
// index 0 は常にバナーの番兵（VP_BANNER_ITEM を最初に先頭へ追加しているため）。
// 【補足】キーは確定済み項目なら `h-<id>`、処理中項目（負の id）なら `p-<index>`。
// virtualIsStaticItem はバナーと確定済み項目（id > 0）を「内容が変わらない項目」として ScrollableList に伝える。
const virtualEstimatedItemHeight = (index: number) => (index === 0 ? 10 : 3);
const virtualKeyExtractor = (item: VpItem) =>
  item.type === 'vp-banner'
    ? 'vp-banner'
    : item.id >= 0
      ? `h-${item.id}`
      : `p-${-item.id - 1}`;
const virtualIsStaticItem = (item: VpItem) =>
  item.type === 'vp-banner' || item.id > 0;

interface MainContentProps {
  footerRef?: RefObject<DOMElement | null>;
  scrollActionsRef?: React.MutableRefObject<ScrollActions | null>;
}

export const MainContent = ({
  footerRef,
  scrollActionsRef,
}: MainContentProps) => {
  const { version } = useAppContext();
  const uiState = useUIState();
  const transcriptSessionId = uiState.historyManager.sessionId;
  const { allExpanded: fullDetail } = useThoughtExpanded();
  const streamingState = uiState.streamingState;
  const showScrollbar = uiState.showScrollbar ?? true;
  const {
    pendingHistoryItems,
    terminalWidth,
    mainAreaWidth,
    staticAreaMaxItemHeight,
    availableTerminalHeight,
    historyRemountKey,
  } = uiState;

  // Filter out items whose display is suppressed (e.g. /history collapse).
  // 表示が抑制されている項目（例: /history の折りたたみ）を除外する。
  const visibleHistory = useMemo(
    () => uiState.history.filter(isHistoryItemVisibleAfterRestore),
    [uiState.history],
  );

  // History is rendered as-is (no cross-group merging).
  // 履歴はそのまま描画する（グループをまたいだ結合はしない）。

  // Virtual viewport path short-circuits below before any of the
  // <Static>-only machinery is needed. The offsets / progressive-replay
  // state still computes because it lives at the top of the component, but
  // useMemo keeps it cheap when nothing changes.
  // 仮想ビューポート経路は、<Static> 専用の仕組みが必要になる前に下でショートカット（早期 return）する。
  // オフセットや段階的リプレイの状態はコンポーネント冒頭にあるため計算はされるが、
  // 何も変わらなければ useMemo により低コストで済む。
  const useVirtualScroll = uiState.useTerminalBuffer;
  const scrollRef = useRef<ScrollableListRef<VpItem>>(null);
  const selectionQueryRef = useRef<SelectionQuery | null>(null);
  const { menu: contextMenuOpen } = useContextMenu();

  // Expose the transcript's scroll controls to sibling components (e.g.
  // InputPrompt) so bare Up/Down keys can scroll the conversation in VP mode
  // when the input is empty. The ref is populated here but the
  // ScrollContext.Provider lives in DefaultAppLayout so it wraps both
  // MainContent and Composer.
  // トランスクリプトのスクロール操作を兄弟コンポーネント（例: InputPrompt）に公開し、入力欄が空のとき
  // 仮想ビューポート（VP）モードで素の上下キーで会話をスクロールできるようにする。ref はここで設定するが、
  // ScrollContext.Provider は MainContent と Composer の両方を包むため DefaultAppLayout 側にある。
  useEffect(() => {
    if (!scrollActionsRef) return;
    scrollActionsRef.current = {
      scrollBy: (delta: number) => scrollRef.current?.scrollBy(delta),
      hasScrollableTranscript: () => {
        const state = scrollRef.current?.getScrollState();
        // innerHeight is 0 until the viewport has been measured.
        // ビューポートが計測されるまでは innerHeight は 0。
        return (
          !!state &&
          state.innerHeight > 0 &&
          state.scrollHeight > state.innerHeight
        );
      },
    };
    return () => {
      scrollActionsRef.current = null;
    };
  }, [scrollActionsRef]);

  // 【補足】確定済み履歴の各項目に、その時点までのソースコピー番号オフセットを付与する。
  // 'gemini'（応答の先頭）とユーザー発話で累積をリセットし、'gemini_content'（応答の続き）では累積を引き継ぐ。
  // 最後の累積値（pendingStartSourceCopyOffsets）は、処理中の項目の番号付けの開始値として下で使う。
  const { historyItemsWithSourceCopyOffsets, pendingStartSourceCopyOffsets } =
    useMemo(() => {
      let runningOffsets = createEmptySourceCopyOffsets();

      const items = visibleHistory.map((item) => {
        if (item.type === 'gemini') {
          runningOffsets = createEmptySourceCopyOffsets();
          const offsets = cloneSourceCopyOffsets(runningOffsets);
          addSourceBlockCounts(runningOffsets, item.text);
          return { item, sourceCopyIndexOffsets: offsets };
        }

        if (item.type === 'gemini_content') {
          const offsets = cloneSourceCopyOffsets(runningOffsets);
          addSourceBlockCounts(runningOffsets, item.text);
          return { item, sourceCopyIndexOffsets: offsets };
        }

        // Steer items (sentToModel === false) are mid-turn injections, not turn
        // boundaries; don't reset code-block copy numbering on them.
        // ステア項目（sentToModel === false）はターン途中の差し込みでありターンの境界ではないので、
        // コードブロックのコピー番号をリセットしない。
        if (item.type === 'user' && item.sentToModel !== false) {
          runningOffsets = createEmptySourceCopyOffsets();
        }

        return { item, sourceCopyIndexOffsets: undefined };
      });

      return {
        historyItemsWithSourceCopyOffsets: items,
        pendingStartSourceCopyOffsets: cloneSourceCopyOffsets(runningOffsets),
      };
    }, [visibleHistory]);

  const pendingHistoryItemsWithSourceCopyOffsets = useMemo(() => {
    let runningOffsets = cloneSourceCopyOffsets(pendingStartSourceCopyOffsets);

    return pendingHistoryItems.map((item) => {
      if (item.type === 'gemini') {
        runningOffsets = createEmptySourceCopyOffsets();
        const offsets = cloneSourceCopyOffsets(runningOffsets);
        addSourceBlockCounts(runningOffsets, item.text);
        return { item, sourceCopyIndexOffsets: offsets };
      }

      if (item.type === 'gemini_content') {
        const offsets = cloneSourceCopyOffsets(runningOffsets);
        addSourceBlockCounts(runningOffsets, item.text);
        return { item, sourceCopyIndexOffsets: offsets };
      }

      // Steer items (sentToModel === false) are mid-turn injections, not turn
      // boundaries; don't reset code-block copy numbering on them.
      // ステア項目（sentToModel === false）はターン途中の差し込みでありターンの境界ではないので、
      // コードブロックのコピー番号をリセットしない。
      if (item.type === 'user' && item.sentToModel !== false) {
        runningOffsets = createEmptySourceCopyOffsets();
      }

      return { item, sourceCopyIndexOffsets: undefined };
    });
  }, [pendingHistoryItems, pendingStartSourceCopyOffsets]);

  // Progressive Static replay (issue #3899). `replayCount` is the number of
  // history items currently passed to <Static>. It catches up to
  // visibleHistory.length either in one shot (small lag) or chunk-by-chunk
  // through setImmediate (large lag, e.g., post-Ctrl+O remount of a 500-item
  // session).
  //
  // Note: source-copy offsets are computed across the FULL visibleHistory
  // above so each code block keeps its stable copy index even when only a
  // prefix is visible; we slice the post-offset array here.
  //
  // 日本語
  // 段階的な Static リプレイ（issue #3899）。`replayCount` は現在 <Static> に渡している履歴項目数。
  // 差が小さければ一度に、大きければ（例: 500 項目のセッションでの Ctrl+O 後の再マウント）
  // setImmediate を介してチャンクごとに visibleHistory.length へ追いつく。
  //
  // 注: ソースコピーのオフセットは上で visibleHistory 全体に対して計算しているので、
  // 先頭の一部しか見えていなくても各コードブロックは安定したコピー番号を保つ。ここではオフセット計算後の配列を切り出す。
  // 【補足】setImmediate は Node.js のイベントループで I/O 処理の後に実行されるコールバック登録。
  // 1 チャンクごとに処理を譲るので、その間にキー入力が処理され UI が固まらない。
  const [replayCount, setReplayCount] = useState(() =>
    initialReplayCount(visibleHistory.length),
  );
  const visibleHistoryLengthRef = useRef(visibleHistory.length);
  visibleHistoryLengthRef.current = visibleHistory.length;

  // The reset MUST happen during render (not in an effect): historyRemountKey
  // also drives the <Static> key below, and Ink remounts Static synchronously
  // on its first render with the new key. If we reset replayCount in a
  // useEffect, that first render would already feed the full history to the
  // new <Static> and we'd hit the freeze the PR is trying to avoid. The
  // canonical "store previous prop in state" pattern queues a re-render
  // that discards this one before commit, so <Static> never sees the
  // stale full slice. Refs alone won't work — they don't trigger a re-render.
  // See: https://react.dev/reference/react/useState#storing-information-from-previous-renders
  //
  // 日本語
  // リセットは（エフェクト内ではなく）描画中に行わなければならない: historyRemountKey は下の <Static> の
  // key も決めており、Ink は新しい key での最初の描画時に Static を同期的に再マウントする。
  // replayCount を useEffect でリセットすると、その最初の描画ですでに履歴全体が新しい <Static> に渡され、
  // この PR が避けようとしているフリーズが起きてしまう。定番の「前回の prop を state に保存する」パターンは、
  // コミット前に今回の描画を破棄する再描画をキューに入れるので、<Static> が古い全件スライスを見ることはない。
  // ref だけではうまくいかない — ref は再描画を起こさないため。
  // 参照: 上記 URL（React 公式ドキュメント）
  const [lastRemountKey, setLastRemountKey] = useState(historyRemountKey);
  if (lastRemountKey !== historyRemountKey) {
    setLastRemountKey(historyRemountKey);
    // VP path consumes the full `allVirtualItems` array and never reads
    // `replayCount` / `visibleHistoryItemsWithSourceCopyOffsets`. Skip the
    // chunked-replay reset for VP users so a Ctrl+O / model-change bump
    // doesn't trigger ~M/CHUNK_SIZE extra setImmediate-scheduled
    // re-renders (M = visibleHistory.length) that the VP path discards.
    // VP 経路は `allVirtualItems` 配列全体を使い、`replayCount` / `visibleHistoryItemsWithSourceCopyOffsets`
    // は一切読まない。VP 利用者ではチャンク単位リプレイのリセットを省き、Ctrl+O やモデル変更による
    // key の更新で、VP 経路が捨てるだけの setImmediate 予約の再描画（約 M/CHUNK_SIZE 回、M = visibleHistory.length）が
    // 発生しないようにする。
    if (!useVirtualScroll) {
      setReplayCount(initialReplayCount(visibleHistoryLengthRef.current));
    }
  }

  // 【補足】段階的リプレイの本体: replayCount が全長に届くまで、setImmediate で次の描画を予約して
  // 50 件ずつ増やす。残りが 50 件以下なら一気に全長にする。依存値が変わる/アンマウントされると
  // クリーンアップ関数（clearImmediate）で予約を取り消す。
  useEffect(() => {
    if (useVirtualScroll) return;
    if (replayCount >= visibleHistory.length) return;
    const remaining = visibleHistory.length - replayCount;
    if (remaining <= PROGRESSIVE_REPLAY_CHUNK_SIZE) {
      setReplayCount(visibleHistory.length);
      return;
    }
    const handle = setImmediate(() => {
      setReplayCount((c) =>
        Math.min(
          c + PROGRESSIVE_REPLAY_CHUNK_SIZE,
          visibleHistoryLengthRef.current,
        ),
      );
    });
    return () => clearImmediate(handle);
  }, [useVirtualScroll, replayCount, visibleHistory.length]);

  // Render the full list when the tail gap is small (≤ CHUNK_SIZE). This
  // covers the normal append path: a pending item finalizes, replayCount is
  // already close to the new length, so we skip one useless slice frame.
  // Without this, a just-finalized item could briefly disappear for one tick
  // because it is gone from pendingHistoryItems but not yet in the Static
  // slice. Chunked replay is still used for large remount gaps (Ctrl+O on a
  // long session) where the gap is >> CHUNK_SIZE.
  //
  // 日本語
  // 末尾の差が小さい（CHUNK_SIZE 以下の）ときはリスト全体を描画する。これは通常の追記経路を
  // カバーする: 処理中の項目が確定すると、replayCount はすでに新しい長さに近いので、無駄なスライス描画を
  // 1 フレーム省ける。これが無いと、確定直後の項目が pendingHistoryItems からは消えたのに Static の
  // スライスにはまだ入っていない状態になり、一瞬（1 tick）消えて見えることがある。
  // チャンク単位のリプレイは、差が CHUNK_SIZE よりはるかに大きい再マウント（長いセッションでの Ctrl+O）でのみ使われる。
  const visibleHistoryItemsWithSourceCopyOffsets =
    historyItemsWithSourceCopyOffsets.length - replayCount <=
    PROGRESSIVE_REPLAY_CHUNK_SIZE
      ? historyItemsWithSourceCopyOffsets
      : historyItemsWithSourceCopyOffsets.slice(0, replayCount);

  // Combine completed history + live pending items for the virtualized list.
  // The banner sentinel is prepended so it scrolls with content (not pinned).
  // Pending items get negative IDs (-(i+1)) so renderItem can tell them apart.
  // 仮想リスト用に、完了済み履歴と処理中の項目を結合する。
  // バナー番兵を先頭に追加して、内容と一緒にスクロールさせる（固定しない）。
  // 処理中の項目には負の ID（-(i+1)）を付け、renderItem が区別できるようにする。
  const allVirtualItems = useMemo((): VpItem[] => {
    const combined: VpItem[] = [
      VP_BANNER_ITEM,
      ...visibleHistory,
      ...pendingHistoryItems.map((item, i) => ({ ...item, id: -(i + 1) })),
    ];
    // Collapse duplicate tool_group rows (#9420): the same in-flight batch
    // renders from both committed history and the live pending list between
    // the onComplete commit and the scheduler clearing its display state.
    // Continuation thought/content items can land between the copies, so
    // match across the whole list — never by adjacency — on the scheduler-
    // minted batchId stamped on both copies of one batch, and only when a
    // live pending counterpart exists (it keeps updating, so it wins).
    // callIds are NOT an identity (ids are re-minted after core-history
    // compaction and providers can reuse wire ids), so unrelated batches
    // whose callIds collide keep rendering. Groups without a batchId
    // (adapters) are never collapsed; restored-history ids are unique per
    // mount, so they can never match a live pending batch either.
    //
    // 日本語
    // 重複した tool_group 行をまとめる（#9420）: 実行中の同じバッチは、onComplete でのコミットから
    // スケジューラーが表示状態をクリアするまでの間、確定済み履歴と処理中リストの両方から描画される。
    // 続きの思考/コンテンツ項目がコピー同士の間に入り得るので、隣接関係ではなくリスト全体で照合する。
    // 照合キーはスケジューラーが発行し 1 つのバッチの両コピーに付与される batchId で、生きている
    // 処理中側の対応物がある場合に限る（処理中側は更新され続けるので、そちらを残す）。
    // callId は同一性の判定には使えない（コア履歴の圧縮後に id が再発行され、プロバイダーが通信上の id を
    // 再利用することもある）ため、callId が衝突しただけの無関係なバッチは描画され続ける。batchId を持たない
    // グループ（アダプター由来）は決してまとめない。復元された履歴の id はマウントごとに一意なので、
    // 生きている処理中バッチと一致することもない。
    const livePendingBatchIds = new Set<string>();
    for (const item of pendingHistoryItems) {
      if (item.type === 'tool_group' && item.batchId !== undefined) {
        livePendingBatchIds.add(item.batchId);
      }
    }
    if (livePendingBatchIds.size === 0) return combined;
    const dropped = new Set<VpItem>();
    const committedByBatchId = new Map<string, VpItem>();
    // Same batch twice within the pending list: keep the latest copy only.
    // 処理中リスト内に同じバッチが 2 回ある場合: 最新のコピーだけを残す。
    const keptPendingByBatchId = new Map<string, VpItem>();
    for (const item of combined) {
      if (
        item.type !== 'tool_group' ||
        item.batchId === undefined ||
        !livePendingBatchIds.has(item.batchId)
      ) {
        continue;
      }
      if (item.id > 0) {
        committedByBatchId.set(item.batchId, item);
      } else {
        const kept = keptPendingByBatchId.get(item.batchId);
        if (kept) dropped.add(kept);
        keptPendingByBatchId.set(item.batchId, item);
      }
    }
    for (const item of committedByBatchId.values()) dropped.add(item);
    if (dropped.size === 0) return combined;
    return combined.filter((item) => !dropped.has(item));
  }, [visibleHistory, pendingHistoryItems]);

  // Source-copy index offsets propagation. The legacy <Static> path threads
  // per-item offsets so `/copy mermaid N` / `/copy latex N` hints under each
  // diagram stay stable across continuation messages. Build lookup tables so
  // the VP renderItem can attach the same offsets without changing the
  // VirtualizedList API.
  //   - Static items: look up by HistoryItem reference (visibleHistory items
  //     are passed by ref, so identity-keyed lookup is stable).
  //   - Pending items: look up by pending-array index (the spread
  //     `{...item, id: -(i+1)}` creates a new object every render, so the
  //     index is the only stable handle).
  //
  // 日本語
  // ソースコピー番号オフセットの受け渡し。従来の <Static> 経路は項目ごとのオフセットを渡しているので、
  // 各図の下に出る `/copy mermaid N` / `/copy latex N` のヒントは、続きのメッセージをまたいでも安定する。
  // VirtualizedList の API を変えずに VP の renderItem が同じオフセットを付けられるよう、検索用テーブルを作る。
  //   - 確定済み項目: HistoryItem の参照で検索する（visibleHistory の項目は参照で渡されるので、
  //     同一性をキーにした検索が安定する）。
  //   - 処理中の項目: 処理中配列のインデックスで検索する（スプレッド `{...item, id: -(i+1)}` は毎回の描画で
  //     新しいオブジェクトを作るので、インデックスが唯一の安定した手がかり）。
  const sourceCopyOffsetsByHistoryItem = useMemo(() => {
    const map = new Map<
      HistoryItem | HistoryItemWithoutId,
      MarkdownSourceCopyIndexOffsets
    >();
    for (const {
      item,
      sourceCopyIndexOffsets,
    } of historyItemsWithSourceCopyOffsets) {
      if (sourceCopyIndexOffsets) {
        map.set(item, sourceCopyIndexOffsets);
      }
    }
    return map;
  }, [historyItemsWithSourceCopyOffsets]);

  // 【補足】各思考の続き項目 → その思考グループの先頭 id の対応表（utils/historyUtils.ts の buildThoughtHeadIdMap）。
  // HistoryItemDisplay の thoughtHeadId に渡し、クリック 1 回でグループ全体を開閉できるようにする。
  const thoughtHeadIdByItem = useMemo(
    () => buildThoughtHeadIdMap(visibleHistory),
    [visibleHistory],
  );
  const thoughtHeadIdByItemRef = useRef(thoughtHeadIdByItem);
  thoughtHeadIdByItemRef.current = thoughtHeadIdByItem;

  const pendingSourceCopyOffsetsByIndex = useMemo(
    () =>
      pendingHistoryItemsWithSourceCopyOffsets.map(
        ({ sourceCopyIndexOffsets }) => sourceCopyIndexOffsets,
      ),
    [pendingHistoryItemsWithSourceCopyOffsets],
  );

  // Refs for streaming-only UI state (activePtyId, embeddedShellFocused,
  // isEditorDialogOpen) AND for pending source-copy offsets. Reading these
  // via refs inside `renderVirtualItem` keeps the callback identity stable
  // when they change mid-stream (a shell tool starts/stops, a new pending
  // chunk lands). Without the refs, every change would rebuild
  // `renderVirtualItem`, invalidate `VirtualizedList.renderedItems`'s
  // useMemo, and rebuild JSX for every visible item — defeating
  // `StaticRender`/`memo(HistoryItemDisplay)`'s skip. Pending items are
  // still correctly re-rendered because their `item` reference changes
  // per tick, so the per-item render is called fresh and reads the latest
  // ref values.
  //
  // 日本語
  // ストリーミング中にだけ変わる UI 状態（activePtyId, embeddedShellFocused, isEditorDialogOpen）と、
  // 処理中項目のソースコピー番号オフセット用の ref。`renderVirtualItem` の中でこれらを ref 経由で読むことで、
  // ストリーム途中で値が変わっても（シェルツールが開始/終了する、新しい処理中チャンクが届く）コールバックの
  // 同一性が保たれる。ref が無いと、変更のたびに `renderVirtualItem` が作り直され、
  // `VirtualizedList.renderedItems` の useMemo が無効化され、表示中の全項目の JSX が組み直されて、
  // `StaticRender`/`memo(HistoryItemDisplay)` による描画スキップが台無しになる。それでも処理中の項目は
  // 正しく再描画される: tick ごとに `item` 参照が変わるので、項目ごとの描画が毎回新たに呼ばれ、
  // 最新の ref 値を読むため。
  const pendingStateRef = useRef({
    activePtyId: uiState.activePtyId,
    embeddedShellFocused: uiState.embeddedShellFocused,
    isEditorDialogOpen: uiState.isEditorDialogOpen,
  });
  pendingStateRef.current = {
    activePtyId: uiState.activePtyId,
    embeddedShellFocused: uiState.embeddedShellFocused,
    isEditorDialogOpen: uiState.isEditorDialogOpen,
  };
  const pendingAvailableTerminalHeight =
    pendingHistoryItems.length > 0 && uiState.constrainHeight
      ? availableTerminalHeight
      : undefined;
  // 【補足】処理中のツールに「プロンプトをプレーンテキストで表示する info 種別の承認待ち」があるか。
  // true のとき ScrollableList の measureAtFullHeight を有効にする（下の JSX 参照）。
  const hasPendingPlainTextConfirmation = pendingHistoryItems.some(
    (item) =>
      item.type === 'tool_group' &&
      item.tools.some(
        (tool) =>
          tool.status === ToolCallStatus.Confirming &&
          tool.confirmationDetails?.type === 'info' &&
          tool.confirmationDetails.renderPromptAsPlainText === true,
      ),
  );
  const pendingSourceCopyOffsetsRef = useRef(pendingSourceCopyOffsetsByIndex);
  pendingSourceCopyOffsetsRef.current = pendingSourceCopyOffsetsByIndex;

  // Stable renderItem: deps shrink to inputs that legitimately change the
  // render output for a given item identity (terminalWidth, slashCommands,
  // static-history source-copy offsets).
  // Streaming-only state — including pending source-copy offsets — is read
  // from refs so callback identity is stable.
  // 安定した renderItem: 依存配列は、ある項目に対する描画結果を正当に変える入力
  // （terminalWidth, slashCommands, 確定済み履歴のソースコピー番号オフセット）だけに絞っている。
  // ストリーミング中だけ変わる状態（処理中項目のソースコピー番号オフセットを含む）は ref から読むので、
  // コールバックの同一性が安定する。
  const renderVirtualItem = useCallback(
    ({ item, isInViewport }: { item: VpItem; isInViewport: boolean }) => {
      if (item.type === 'vp-banner') {
        return (
          <Box flexDirection="column">
            <AppHeader version={version} />
            <DebugModeNotification />
            <Notifications />
          </Box>
        );
      }
      const isPending = item.id < 0;
      const sourceCopyIndexOffsets = isPending
        ? pendingSourceCopyOffsetsRef.current[-item.id - 1]
        : sourceCopyOffsetsByHistoryItem.get(item);
      if (isPending) {
        const ps = pendingStateRef.current;
        return (
          <VirtualHistoryItem
            terminalWidth={terminalWidth}
            mainAreaWidth={mainAreaWidth}
            availableTerminalHeight={pendingAvailableTerminalHeight}
            item={{ ...item, id: 0 }}
            isPending={true}
            isFocused={!ps.isEditorDialogOpen}
            activeShellPtyId={ps.activePtyId}
            embeddedShellFocused={ps.embeddedShellFocused}
            commands={uiState.slashCommands}
            sourceCopyIndexOffsets={sourceCopyIndexOffsets}
            fullDetail={fullDetail}
          />
        );
      }
      return (
        <VirtualHistoryItem
          terminalWidth={terminalWidth}
          mainAreaWidth={mainAreaWidth}
          availableTerminalHeight={
            uiState.constrainHeight ? staticAreaMaxItemHeight : undefined
          }
          availableTerminalHeightLlm={
            uiState.constrainHeight ? MAX_GEMINI_MESSAGE_LINES : undefined
          }
          item={item}
          isPending={false}
          commands={uiState.slashCommands}
          sourceCopyIndexOffsets={sourceCopyIndexOffsets}
          thoughtHeadId={thoughtHeadIdByItemRef.current.get(item)}
          fullDetail={fullDetail}
          modSessionId={transcriptSessionId}
          isInViewport={isInViewport}
        />
      );
    },
    [
      version,
      terminalWidth,
      mainAreaWidth,
      staticAreaMaxItemHeight,
      uiState.slashCommands,
      sourceCopyOffsetsByHistoryItem,
      fullDetail,
      pendingAvailableTerminalHeight,
      uiState.constrainHeight,
      transcriptSessionId,
    ],
  );

  if (useVirtualScroll) {
    const scrollContainerHeight = Math.max(
      0,
      uiState.availableTerminalHeight ?? 0,
    );
    // While the context menu is open it owns the pointer and keyboard: the
    // scroll list goes quiet so clicks/keys don't leak into the content under
    // the menu. The selection controller only PAUSES (it must keep the current
    // selection — the menu's Copy Selection offers it — and clearing it the
    // instant the menu opens would hide what is about to be copied).
    // While the /btw answer panel is open it owns keyboard and wheel
    // scrolling: it renders its own viewport in the bottom controls region, so
    // leaving this list subscribed too would scroll both surfaces on every
    // keypress and wheel tick. A pending answer has no viewport yet — the
    // panel only mounts its scroller once the answer arrives — so during that
    // window the transcript keeps the keys instead of nothing owning them.
    //
    // 日本語
    // コンテキストメニューが開いている間は、メニューがポインターとキーボードを所有する: スクロールリストは
    // 反応を止め、クリックやキーがメニューの下の内容に漏れないようにする。選択コントローラーは一時停止
    // （PAUSE）するだけ（現在の選択は保持しなければならない — メニューの「Copy Selection」がそれを提供するため。
    // メニューが開いた瞬間に選択をクリアすると、これからコピーしようとする内容が見えなくなる）。
    // /btw の回答パネルが開いている間は、パネルがキーボードとホイールスクロールを所有する: パネルは下部の
    // 操作領域に独自のビューポートを描画するので、このリストも購読したままだと、キー入力やホイール操作の
    // たびに両方の面がスクロールしてしまう。回答待ちの間はまだビューポートが無い（回答が届いて初めて
    // パネルがスクロール領域をマウントする）ので、その間は誰もキーを持たない状態にせず、トランスクリプトがキーを保持する。
    // 【補足】viewportInteractive は、ダイアログ非表示（または承認ダイアログが履歴スクロールを許可）かつ
    // コンテキストメニューも /btw パネルも操作を握っていないときだけ true になる。
    const btwPanelOwnsViewport =
      uiState.btwItem !== null && !uiState.btwItem.btw.isPending;
    const viewportInteractive =
      (!uiState.dialogsVisible ||
        uiState.confirmationRequest?.allowHistoryScroll === true) &&
      contextMenuOpen === null &&
      !btwPanelOwnsViewport;

    return (
      <OverflowProvider>
        <ScrollableList
          ref={scrollRef}
          hasFocus={viewportInteractive}
          data={allVirtualItems}
          renderItem={renderVirtualItem}
          estimatedItemHeight={virtualEstimatedItemHeight}
          keyExtractor={virtualKeyExtractor}
          initialScrollIndex={
            allVirtualItems.length <= 1 ? 0 : SCROLL_TO_ITEM_END
          }
          isStaticItem={virtualIsStaticItem}
          containerHeight={scrollContainerHeight}
          measureAtFullHeight={hasPendingPlainTextConfirmation}
          showScrollbar={showScrollbar}
        />
        <TextSelectionController
          isActive={!uiState.dialogsVisible}
          eventsPaused={contextMenuOpen !== null}
          getViewportRect={() => scrollRef.current?.getViewportRect() ?? null}
          getAdditionalSelectableRects={() =>
            footerRef?.current
              ? [measureElementPosition(footerRef.current)]
              : []
          }
          getScrollState={() =>
            scrollRef.current?.getScrollState() ?? {
              scrollTop: 0,
              scrollHeight: 0,
              innerHeight: 0,
            }
          }
          hitTestScrollbar={(location) =>
            scrollRef.current?.hitTestScrollbar(location) ?? false
          }
          selectionQueryRef={selectionQueryRef}
        />
        <ContentMouseController
          isActive={!uiState.dialogsVisible}
          getViewportRect={() => scrollRef.current?.getViewportRect() ?? null}
          hitTestScrollbar={(location) =>
            scrollRef.current?.hitTestScrollbar(location) ?? false
          }
          selectionQueryRef={selectionQueryRef}
        />
        <ShowMoreLines constrainHeight={uiState.constrainHeight} />
      </OverflowProvider>
    );
  }

  // 【補足】ここからは従来（非仮想スクロール）経路。JSX 内の既存コメントの訳:
  // (1) renderMode は意図的にここ（<Static> の key）に含めていない。renderMode が変わると AppContainer が
  //     refreshStatic() を呼び historyRemountKey を更新するので、両方を含めると Static が 2 回再マウントされる。
  // (2) 処理中（非 <Static>）領域に対する Ink の強制的な歯止め（backstop）。推定器による元テキスト行の
  //     切り出し（MarkdownDisplay の fitPendingSlice）が主な上限だが、availableTerminalHeight が undefined の
  //     とき — まさに constrainHeight がオフ（ctrl-s「show more lines」）のとき — は無効になる。すると
  //     背の高い処理中項目（例: 縦向きフォールバックの長い表）がビューポートを超えて描画され、Ink は差分更新
  //     できずにターミナルをクリアし、再描画のたびに先頭から描き直す —「scroll-to-top lock」。この領域を
  //     availableTerminalHeight（フッター/操作部はすでに除外済み）で上限を設ければ、計測上の高さが
  //     ビューポート内に収まり、Ink がその経路に入ることはない。制限中は推定器がこれより十分小さく抑えるので
  //     ここでの上限は何もせず、残った超過分にだけ効く。ShowMoreLines は上限の外に置く（制限中にしか
  //     描画されず＝上限は無効、かつ切り取られてはならないため）。
  //     上限は、制限中、またはモデルがストリーミング中（Responding）— すなわち scroll-to-top lock を
  //     引き起こすケース — に有効になる。「show more lines」モード（constrainHeight オフ）でストリーミングが
  //     静的な承認待ち（WaitingForConfirmation）に落ち着いた後は意図的に外す: edit/write_file の背の高い
  //     差分プレビューは、承認前にユーザーがターミナルのスクロールバックで変更全体を確認できるよう、
  //     全行を描画しなければならない（#6809）。静的な承認待ちは 1 回の描画なので、ストリーミング中の表のように
  //     Ink の先頭からの全再描画経路を引き起こさない。
  return (
    <>
      {/*
        renderMode is intentionally omitted here. AppContainer calls
        refreshStatic() when renderMode changes, which updates
        historyRemountKey; including both would remount Static twice.
      */}
      <Static
        key={`${historyRemountKey}-${uiState.currentModel}`}
        items={[
          <AppHeader key="app-header" version={version} />,
          <DebugModeNotification key="debug-notification" />,
          <Notifications key="notifications" />,
          ...visibleHistoryItemsWithSourceCopyOffsets.map(
            ({ item: h, sourceCopyIndexOffsets }) => (
              <HistoryItemDisplay
                terminalWidth={terminalWidth}
                mainAreaWidth={mainAreaWidth}
                availableTerminalHeight={staticAreaMaxItemHeight}
                availableTerminalHeightLlm={MAX_GEMINI_MESSAGE_LINES}
                key={h.id}
                item={h}
                isPending={false}
                commands={uiState.slashCommands}
                sourceCopyIndexOffsets={sourceCopyIndexOffsets}
                thoughtHeadId={thoughtHeadIdByItem.get(h)}
                fullDetail={fullDetail}
              />
            ),
          ),
        ]}
      >
        {(item) => item}
      </Static>
      <OverflowProvider>
        <Box flexDirection="column">
          {/*
            Hard Ink backstop on the live (non-<Static>) pending region. The
            estimator's source-line slice (MarkdownDisplay's fitPendingSlice) is
            the primary bound, but it is disabled whenever availableTerminalHeight
            is undefined — which is exactly what happens when constrainHeight is
            off (ctrl-s "show more lines"). A tall pending item (e.g. a long
            vertical-fallback table) then renders past the viewport, Ink cannot
            update incrementally and clears the terminal, redrawing from the top
            on every repaint — the "scroll-to-top lock". Capping this region at
            availableTerminalHeight (which already excludes the footer/controls)
            keeps its measured height within the viewport so Ink never trips that
            path. While constrained the estimator keeps content well under this,
            so the clamp is a no-op there and only engages on residual overflow.
            ShowMoreLines stays OUTSIDE the clamp; it only renders while
            constrained (so the clamp is inert) and must not be clipped.

            The clamp engages while constrained OR while the model is actively
            streaming (Responding) — i.e. the case that trips the scroll-to-top
            lock. It is deliberately dropped in "show more lines" mode
            (constrainHeight off) once streaming has settled to a static
            confirmation (WaitingForConfirmation): a tall edit/write_file diff
            preview must render every row so the user can scroll the terminal
            scrollback and review the full change before approving (#6809). A
            static confirmation is a single render, so it does not trip Ink's
            from-top full-redraw path the way a streaming table does.
          */}
          <Box
            flexDirection="column"
            flexShrink={0}
            maxHeight={
              uiState.constrainHeight ||
              streamingState === StreamingState.Responding
                ? availableTerminalHeight || undefined
                : undefined
            }
            overflow="hidden"
          >
            {pendingHistoryItemsWithSourceCopyOffsets.map(
              ({ item, sourceCopyIndexOffsets }, i) => (
                <HistoryItemDisplay
                  key={i}
                  availableTerminalHeight={
                    uiState.constrainHeight
                      ? availableTerminalHeight
                      : undefined
                  }
                  terminalWidth={terminalWidth}
                  mainAreaWidth={mainAreaWidth}
                  item={{ ...item, id: 0 }}
                  isPending={true}
                  isFocused={!uiState.isEditorDialogOpen}
                  activeShellPtyId={uiState.activePtyId}
                  embeddedShellFocused={uiState.embeddedShellFocused}
                  sourceCopyIndexOffsets={sourceCopyIndexOffsets}
                  fullDetail={fullDetail}
                />
              ),
            )}
          </Box>
          <ShowMoreLines constrainHeight={uiState.constrainHeight} />
        </Box>
      </OverflowProvider>
    </>
  );
};
