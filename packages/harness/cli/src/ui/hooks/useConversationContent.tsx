/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, useApp } from 'ink';
import {
  HistoryItemDisplay,
  areHistoryItemPropsEqual,
} from '../components/HistoryItemDisplay.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { usePendingHistory } from '../contexts/PendingHistoryContext.js';
import { useSettings } from '../contexts/SettingsContext.js';

import { useAlternateBuffer } from './useAlternateBuffer.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { type VirtualizedListRef } from '../components/shared/VirtualizedList.js';
import {
  useMemo,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
} from 'react';
import {
  MAIN_SCREEN_HISTORY_WINDOW_STEP,
  MAX_MAIN_SCREEN_HISTORY_ITEMS,
  MAX_MAIN_SCREEN_HISTORY_ITEM_HEIGHT,
  MAX_MAIN_SCREEN_MODEL_MESSAGE_LINES,
  MAX_MAIN_SCREEN_RAW_HISTORY_ITEMS,
  MAX_MODEL_MESSAGE_LINES,
} from '../constants.js';
import { isTopicTool } from '../components/messages/TopicMessage.js';
import { appEvents, AppEvent } from '../../utils/events.js';
import { collapseReadOnlyGroups } from '../utils/collapseReadOnlyGroups.js';
import { reorderHistoryItems } from '../utils/reorderHistoryItems.js';
import {
  computeSuppressNarrationFlags,
  projectHistoryForDisplay,
  type ProjectedHistoryItem,
} from '../utils/historyProjection.js';
import {
  createStablePendingHistoryState,
  reconcileStablePendingHistory,
} from '../utils/stablePendingHistory.js';
import { isAgentSessionsEnabled, isAgentTask } from '@qwen-code/core';
import { useTaskRegistry } from '../contexts/TaskRegistryContext.js';
import { useTaskRegistryVersion } from './useTaskRegistryState.js';
import { useAnchoredWindow } from './useAnchoredWindow.js';
import type { HistoryItem } from '../types.js';

// 【補足】このファイルの役割: メイン画面に表示する会話履歴（確定済みの履歴 + ストリーミング中の保留項目）を、
// 描画用の React 要素へ組み立てるフック。描画そのものは components/MainContent.tsx が行う（唯一の呼び出し元）。
// データの流れ:
//   1. uiState.history（確定済み履歴）のうち末尾側だけを useAnchoredWindow で切り出す（長い会話での描画負荷対策）。
//   2. reorderHistoryItems → collapseReadOnlyGroups で並べ替え・連続する読み取り専用ツールの集約を行う。
//   3. projectHistoryForDisplay で「最初の thinking か」「ツールグループの境界か」などの表示用の属性を付ける。
//   4. もう一度 useAnchoredWindow で表示件数を絞り、HistoryItemDisplay の要素配列（historyItems）を作る。
//   5. 最後のユーザー入力までを staticHistoryItems、それ以降を lastResponseHistoryItems に分ける。
//   6. 保留中（ストリーミング中）の項目は pendingItems として別に組み立てる。
// 代替画面バッファ（alternate buffer）/ ターミナルバッファ使用時は、仮想スクロール用の virtualizedData を使う。
// サブエージェントの記録表示中は、メインの内容をそのエージェントの記録に差し替えるための情報も返す。

// 【補足】memo() は props が変わらない限り再描画しないコンポーネントを作る（Java には直接の対応なし）。
// 比較関数 areHistoryItemPropsEqual で「再描画が必要か」を判定し、長い履歴の再描画コストを抑える。
const MemoizedHistoryItemDisplay = memo(
  HistoryItemDisplay,
  areHistoryItemPropsEqual,
);
const getRawHistoryItemKey = (item: HistoryItem) => item.id;
const getProjectedHistoryItemKey = (entry: ProjectedHistoryItem) =>
  entry.item.id;

// Stable "narration disabled" flags. Returning a shared constant (instead of
// a freshly allocated array) keeps the downstream augmentedHistory /
// historyItems / virtualizedData memos valid while pending items churn once
// per streamed token batch — otherwise every token batch rebuilds the whole
// static-history projection and element array (O(history) per frame on long
// sessions, the streaming CPU spikes reported as "CPU 占用动不动 80%").
// ナレーションが無効なことを示すフラグを一定に保つ。
// 新しい配列を都度作らず共有定数を返せば、ストリーミングのトークン群が届くたびに保留中の項目が変わっても、後段の augmentedHistory、historyItems、virtualizedData のメモ化結果を使い続けられる。
// そうでないと毎回、静的な履歴の表示用データと要素配列の全体を作り直す。
// 長いセッションではフレームごとに O(history) かかり、「CPU 占用动不动 80%」と報告されたようにストリーミング中の CPU 使用率が急増する。
const EMPTY_SUPPRESS_NARRATION_FLAGS: readonly boolean[] = [];

export function useConversationContent() {
  const uiState = useUIState();
  const isDetailedTranscript = uiState.conversationScreen === 'transcript';
  const isAlternateBufferOrTerminalBuffer = useAlternateBuffer();
  const config = useConfig();
  const useTerminalBuffer = config.getUseTerminalBuffer();
  const isAlternateBuffer = config.getUseAlternateBuffer();

  const scrollableListRef = useRef<VirtualizedListRef<unknown>>(null);
  const pendingHistoryStateRef = useRef(
    createStablePendingHistoryState(uiState.conversationKey),
  );

  // 【補足】アプリ全体のイベント（AppEvent.ScrollToBottom）を受けて、仮想スクロールのリストを末尾までスクロールする。
  useEffect(() => {
    const handleScroll = () => {
      scrollableListRef.current?.scrollToEnd();
    };
    appEvents.on(AppEvent.ScrollToBottom, handleScroll);
    return () => {
      appEvents.off(AppEvent.ScrollToBottom, handleScroll);
    };
  }, []);

  const { pendingHistoryItems } = usePendingHistory();
  const { mainAreaWidth, staticAreaMaxItemHeight, availableTerminalHeight } =
    uiState;

  const settings = useSettings();
  const topicUpdateNarrationEnabled =
    settings.merged.experimental?.topicUpdateNarration === true;
  const rawHistoryWindow = useAnchoredWindow(
    uiState.history,
    uiState.conversationKey,
    {
      capacity: MAX_MAIN_SCREEN_RAW_HISTORY_ITEMS,
      step: MAIN_SCREEN_HISTORY_WINDOW_STEP,
      keyOf: getRawHistoryItemKey,
      enabled: !isAlternateBufferOrTerminalBuffer && !isDetailedTranscript,
    },
  );
  const previousRawHistoryItem =
    rawHistoryWindow.startIndex > 0
      ? uiState.history[rawHistoryWindow.startIndex - 1]
      : undefined;

  // Collapse consecutive read-only tool groups into single merged groups
  // to reduce visual clutter during exploration sequences.
  // 探索中の表示が煩雑にならないよう、連続する読み取り専用のツールグループを一つにまとめる。
  const collapsedHistory = useMemo(
    () =>
      collapseReadOnlyGroups(
        reorderHistoryItems(Array.from(rawHistoryWindow.items)),
      ),
    [rawHistoryWindow.items],
  );

  const suppressNarrationFlags = useMemo(() => {
    if (!topicUpdateNarrationEnabled) {
      return EMPTY_SUPPRESS_NARRATION_FLAGS;
    }
    const combinedHistory = [...collapsedHistory, ...pendingHistoryItems];
    return computeSuppressNarrationFlags(
      combinedHistory,
      topicUpdateNarrationEnabled,
      isTopicTool,
    );
  }, [collapsedHistory, pendingHistoryItems, topicUpdateNarrationEnabled]);

  const augmentedHistory = useMemo(
    () =>
      projectHistoryForDisplay(
        collapsedHistory,
        suppressNarrationFlags,
        previousRawHistoryItem,
      ),
    [collapsedHistory, suppressNarrationFlags, previousRawHistoryItem],
  );
  // 【補足】最後のユーザー入力（通常のプロンプトまたはシェルコマンド）の位置を後ろから探す。
  // これより前を「静的な履歴」、後ろを「直近の応答」として分けるために使う。
  const lastUserPromptIndex = useMemo(() => {
    for (let i = collapsedHistory.length - 1; i >= 0; i--) {
      const type = collapsedHistory[i].type;
      if (type === 'user' || type === 'user_shell') {
        return i;
      }
    }
    return -1;
  }, [collapsedHistory]);

  const mainScreenHistoryWindow = useAnchoredWindow(
    augmentedHistory,
    uiState.conversationKey,
    {
      capacity: MAX_MAIN_SCREEN_HISTORY_ITEMS,
      step: MAIN_SCREEN_HISTORY_WINDOW_STEP,
      keyOf: getProjectedHistoryItemKey,
      enabled: !isAlternateBufferOrTerminalBuffer && !isDetailedTranscript,
    },
  );

  const mainScreenHistoryStartIndex = mainScreenHistoryWindow.startIndex;
  const renderedAugmentedHistory = mainScreenHistoryWindow.items;

  // 【補足】保留中の項目は、ストリーミング中に中身が更新されても React の key（識別子）が変わらないよう、
  // reconcileStablePendingHistory()（../utils/stablePendingHistory.ts）で安定した key を割り当て直す。
  // key が変わると React は要素を作り直すため、ちらつきや無駄な再描画の原因になる。
  const pendingHistoryState = useMemo(
    () =>
      reconcileStablePendingHistory(
        pendingHistoryStateRef.current,
        pendingHistoryItems,
        uiState.conversationKey,
      ),
    [pendingHistoryItems, uiState.conversationKey],
  );
  // Do not let an abandoned concurrent render advance pending item identities.
  // 破棄された並行描画によって保留中の項目の識別子が先に進まないようにする。
  useLayoutEffect(() => {
    pendingHistoryStateRef.current = pendingHistoryState;
  }, [pendingHistoryState]);
  const stablePendingHistoryItems = pendingHistoryState.items;

  const renderedLastUserPromptIndex =
    lastUserPromptIndex >= mainScreenHistoryStartIndex
      ? lastUserPromptIndex - mainScreenHistoryStartIndex
      : -1;

  const mainScreenHistoryItemHeight = Math.min(
    staticAreaMaxItemHeight,
    MAX_MAIN_SCREEN_HISTORY_ITEM_HEIGHT,
  );
  // 【補足】アシスタントのメッセージの最大表示行数。詳細表示（transcript 画面）なら無制限、
  // 代替画面バッファ使用時と通常のメイン画面とで別の上限を使う。
  const assistantLineLimit = isDetailedTranscript
    ? undefined
    : isAlternateBufferOrTerminalBuffer
      ? MAX_MODEL_MESSAGE_LINES
      : MAX_MAIN_SCREEN_MODEL_MESSAGE_LINES;

  const historyItems = useMemo(
    () =>
      renderedAugmentedHistory.map(
        ({
          item,
          isFirstThinking,
          isToolGroupBoundary,
          suppressNarration,
          category,
          prevCategory,
        }) => (
          <MemoizedHistoryItemDisplay
            terminalWidth={mainAreaWidth}
            availableTerminalHeight={
              uiState.constrainHeight && !isDetailedTranscript
                ? mainScreenHistoryItemHeight
                : undefined
            }
            availableTerminalHeightAssistant={assistantLineLimit}
            key={item.id}
            item={item}
            isPending={false}
            isStatic={true}
            isExpandable={true}
            isFirstThinking={isFirstThinking}
            isToolGroupBoundary={isToolGroupBoundary}
            suppressNarration={suppressNarration}
            category={category}
            prevCategory={prevCategory}
          />
        ),
      ),
    [
      renderedAugmentedHistory,
      mainAreaWidth,
      mainScreenHistoryItemHeight,
      uiState.constrainHeight,
      isDetailedTranscript,
      assistantLineLimit,
    ],
  );

  const staticHistoryItems = useMemo(
    () => historyItems.slice(0, renderedLastUserPromptIndex + 1),
    [historyItems, renderedLastUserPromptIndex],
  );

  const lastResponseHistoryItems = useMemo(
    () => historyItems.slice(renderedLastUserPromptIndex + 1),
    [historyItems, renderedLastUserPromptIndex],
  );

  const pendingProjection = useMemo(
    () =>
      projectHistoryForDisplay(
        stablePendingHistoryItems.map((entry) => entry.item),
        suppressNarrationFlags.slice(collapsedHistory.length),
        collapsedHistory.at(-1),
      ),
    [stablePendingHistoryItems, suppressNarrationFlags, collapsedHistory],
  );

  const pendingItems = useMemo(
    () => (
      <Box flexDirection="column" key="pending-items-group">
        {stablePendingHistoryItems.map(({ item, key, id }, i) => {
          const {
            isFirstThinking,
            isToolGroupBoundary,
            suppressNarration,
            category,
            prevCategory,
          } = pendingProjection[i];

          return (
            <HistoryItemDisplay
              key={key}
              availableTerminalHeight={
                uiState.constrainHeight && !isDetailedTranscript
                  ? availableTerminalHeight
                  : undefined
              }
              terminalWidth={mainAreaWidth}
              item={{ ...item, id }}
              isPending={true}
              isStatic={false}
              isExpandable={true}
              isFirstThinking={isFirstThinking}
              isToolGroupBoundary={isToolGroupBoundary}
              suppressNarration={suppressNarration}
              category={category}
              prevCategory={prevCategory}
            />
          );
        })}
      </Box>
    ),
    [
      stablePendingHistoryItems,
      pendingProjection,
      uiState.constrainHeight,
      isDetailedTranscript,
      availableTerminalHeight,
      mainAreaWidth,
    ],
  );

  // 【補足】仮想スクロールリスト（VirtualizedList）用のデータ。先頭にヘッダー、中間に履歴、末尾に保留中の項目の
  // 3 種類の要素を並べる。`as const` は 'header' などを string ではなく文字列リテラル型として扱わせるための指定。
  const virtualizedData = useMemo(
    () => [
      { type: 'header' as const },
      ...renderedAugmentedHistory.map((data, index) => ({
        type: 'history' as const,
        item: data.item,
        element: historyItems[index],
      })),
      { type: 'pending' as const },
    ],
    [renderedAugmentedHistory, historyItems],
  );

  const estimatedItemHeight = useCallback(() => 100, []);

  const keyExtractor = useCallback(
    (item: (typeof virtualizedData)[number], _index: number) => {
      if (item.type === 'header') return 'header';
      if (item.type === 'history') return item.item.id.toString();
      return 'pending';
    },
    [],
  );

  // TODO(jacobr): we should return true for all messages that are not
  // interactive. Assistant messages and Tool results that are not scrollable,
  // collapsible, or clickable should also be tagged as static in the future.
  // jacobr の TODO。
  // 操作できないメッセージはすべて true を返すようにしたい。
  // スクロール、折りたたみ、クリックのいずれもできないアシスタントのメッセージやツール結果は、将来は静的と指定する。
  const isStaticItem = useCallback(
    (item: (typeof virtualizedData)[number]) => item.type === 'header',
    [],
  );

  // Agent transcript view: when viewing a subagent, replace main content
  // サブエージェントの記録を表示するときは、メインの内容を差し替える。
  const registry = useTaskRegistry();
  const registryVersion = useTaskRegistryVersion(registry);
  const viewedAgentTask = useMemo(() => {
    // `registryVersion` intentionally invalidates this memo when TaskRegistry emits.
    // TaskRegistry からの通知でこのメモ化結果を作り直すため、registryVersion を依存値に含める。
    void registryVersion;
    if (!uiState.viewedAgentTaskId || !registry) return undefined;
    const task = registry.get(uiState.viewedAgentTaskId);
    return task && isAgentTask(task) ? task : undefined;
  }, [uiState.viewedAgentTaskId, registry, registryVersion]);
  const shouldRenderAgentTranscript =
    isAgentSessionsEnabled() && viewedAgentTask !== undefined;
  const activeTranscriptKey = shouldRenderAgentTranscript
    ? `${uiState.conversationScreen}:agent:${viewedAgentTask.id}`
    : `${uiState.conversationScreen}:main`;
  // 【補足】表示対象（メイン会話 ↔ サブエージェントの記録、画面種別）が変わったら、Ink の
  // requestTranscriptReplacement() で画面上の記録の描き直しを要求する（ターミナルにすでに出力した内容を入れ替えるため）。
  const previousTranscriptKeyRef = useRef(activeTranscriptKey);
  const { requestTranscriptReplacement } = useApp();
  useLayoutEffect(() => {
    if (previousTranscriptKeyRef.current === activeTranscriptKey) return;
    previousTranscriptKeyRef.current = activeTranscriptKey;
    requestTranscriptReplacement?.();
  }, [activeTranscriptKey, requestTranscriptReplacement]);

  return {
    uiState,
    mainAreaWidth,
    staticAreaMaxItemHeight,
    isDetailedTranscript,
    isAlternateBufferOrTerminalBuffer,
    useTerminalBuffer,
    isAlternateBuffer,
    scrollableListRef,
    virtualizedData,
    historyItems,
    staticHistoryItems,
    lastResponseHistoryItems,
    pendingItems,
    estimatedItemHeight,
    keyExtractor,
    isStaticItem,
    shouldRenderAgentTranscript,
    viewedAgentTask,
    renderedLastUserPromptIndex,
  };
}
