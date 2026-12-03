/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 保存済み/実行中の会話メッセージ（core の Message 配列、JSONL の会話記録と同じ形式）を、
// メイン画面の履歴と同じ見た目（HistoryItemDisplay.tsx）で描画する読み取り専用ビュー。
// 呼び出し元: AgentTranscriptView.tsx（サブエージェントの会話記録）、SessionBrowser/SessionPreview.tsx（過去セッションのプレビュー）。
// 処理の流れ（下の history / augmentedHistory の useMemo）:
// 1. useAnchoredWindow で生メッセージを末尾付近の一定件数に絞る（長い会話で描画が重くならないように）
// 2. sessionUtils の convertMessagesToIdentifiedHistoryFormats で UI 用の履歴項目（HistoryItem）に変換
// 3. 実行中のツール呼び出しを「Executing」に書き換え、終了済みタスクでは結果のないツール呼び出しを除外
// 4. 並べ替え（reorderHistoryItems）・読み取り系ツールの折りたたみ（collapseReadOnlyGroups）・表示用の投影（projectHistoryForDisplay）
// 5. もう一度 useAnchoredWindow で表示件数を絞り、各項目を描画
import type React from 'react';
import { memo, useCallback, useMemo } from 'react';
import {
  CoreToolCallStatus,
  isTerminalStatus,
  type Message,
  type TaskStatus,
} from '@qwen-code/core';
import {
  HistoryItemDisplay,
  areHistoryItemPropsEqual,
} from './HistoryItemDisplay.js';
import {
  convertMessagesToIdentifiedHistoryFormats,
  type IdentifiedHistoryItemWithoutId,
} from '../../utils/sessionUtils.js';
import { collapseReadOnlyGroups } from '../utils/collapseReadOnlyGroups.js';
import { reorderHistoryItems } from '../utils/reorderHistoryItems.js';
import {
  MAIN_SCREEN_HISTORY_WINDOW_STEP,
  MAX_MAIN_SCREEN_HISTORY_ITEMS,
  MAX_MAIN_SCREEN_MODEL_MESSAGE_LINES,
  MAX_MAIN_SCREEN_RAW_HISTORY_ITEMS,
} from '../constants.js';
import type { HistoryItem } from '../types.js';
import {
  projectHistoryForDisplay,
  type ProjectedHistoryItem,
} from '../utils/historyProjection.js';
import { useAnchoredWindow } from '../hooks/useAnchoredWindow.js';

// 【補足】memo の第 2 引数に独自の比較関数を渡し、項目の内容が変わっていなければ再描画しないようにする（大量の履歴の描画コスト削減）。
const MemoizedHistoryItemDisplay = memo(
  HistoryItemDisplay,
  areHistoryItemPropsEqual,
);

// 【補足】`A & B` は交差型（intersection type）。HistoryItem のすべての項目に加えて renderKey を持つ型を表す。
type IdentifiedHistoryItem = HistoryItem & { renderKey: string };

// 【補足】変換後の履歴項目に 1 から始まる連番 id を振る（HistoryItem は id 必須のため）。
function assignIds(
  items: IdentifiedHistoryItemWithoutId[],
): IdentifiedHistoryItem[] {
  return items.map((item, index) => ({ ...item, id: index + 1 }));
}

// 【補足】まだ実行中のツール呼び出し（inProgressToolUseIds に含まれる callId）を持つツールグループについて、
// そのツールの状態を Executing に差し替えた新しいオブジェクトを返す。保存されたメッセージだけでは
// 「実行中」かどうか分からないため、呼び出し元から渡された ID 一覧で補う。変更がない項目は同じ参照のまま返す（memo を効かせるため）。
function markInProgressToolUses(
  items: IdentifiedHistoryItemWithoutId[],
  inProgressToolUseIds: Set<string>,
): IdentifiedHistoryItemWithoutId[] {
  if (inProgressToolUseIds.size === 0) {
    return items;
  }

  return items.map((item) => {
    if (item.type !== 'tool_group') {
      return item;
    }

    let changed = false;
    const tools = item.tools.map((tool) => {
      if (!inProgressToolUseIds.has(tool.callId)) {
        return tool;
      }
      changed = true;
      return {
        ...tool,
        status: CoreToolCallStatus.Executing,
      };
    });

    return changed ? { ...item, tools } : item;
  });
}

// 【補足】メッセージ中の tool_result ブロック（ツール実行結果）を走査し、結果が返ってきたツール呼び出しの ID を集める。
// メッセージの中身は形式により `blocks` か `content` のどちらかに入っているため、`'blocks' in ...` で判別している
// （`in` 演算子はプロパティの有無を調べ、TypeScript はこれでユニオン型を絞り込める）。
function collectResolvedToolUseIds(messages: Message[]): Set<string> {
  const resolvedIds = new Set<string>();

  for (const message of messages) {
    if (message.type !== 'assistant' && message.type !== 'user') {
      continue;
    }

    const content =
      'blocks' in message.message
        ? message.message.blocks
        : message.message.content;
    if (!Array.isArray(content)) {
      continue;
    }

    for (const block of content) {
      if (block.type === 'tool_result') {
        resolvedIds.add(block.tool_use_id);
      }
    }
  }

  return resolvedIds;
}

// 【補足】タスクが終了しているのに結果が無いツール呼び出し（中断などで結果が書かれなかったもの）を履歴から除く。
// 除かないと、永遠に「実行中」のように見えるツールが残ってしまう。shouldFilter が false なら何もしない。
// ツールが 1 つも残らないグループは丸ごと削除する。
function filterTerminalUnresolvedTools(
  items: IdentifiedHistoryItemWithoutId[],
  resolvedToolUseIds: Set<string>,
  shouldFilter: boolean,
): IdentifiedHistoryItemWithoutId[] {
  if (!shouldFilter) {
    return items;
  }

  const filteredItems: IdentifiedHistoryItemWithoutId[] = [];

  for (const item of items) {
    if (item.type !== 'tool_group') {
      filteredItems.push(item);
      continue;
    }

    const tools = item.tools.filter((tool) =>
      resolvedToolUseIds.has(tool.callId),
    );
    if (tools.length === 0) {
      continue;
    }

    filteredItems.push(
      tools.length === item.tools.length ? item : { ...item, tools },
    );
  }

  return filteredItems;
}

// 【補足】実行中のツールを含む項目かどうか。描画時に isPending / isStatic（確定済みで変化しない表示か）の判定に使う。
function hasInProgressTool(item: HistoryItem): boolean {
  return (
    item.type === 'tool_group' &&
    item.tools.some((tool) => tool.status === CoreToolCallStatus.Executing)
  );
}

// 【補足】表示範囲（ウィンドウ）の開始位置より前にある、直前の履歴項目を 1 つ探す。projectHistoryForDisplay が
// 「前の項目との関係」（区切り線を入れるか等）を決めるのに使うため、範囲外でも直前の 1 件だけは必要になる。
function findPreviousHistoryItem(
  messages: Message[],
  startIndex: number,
): HistoryItem | undefined {
  for (let index = startIndex - 1; index >= 0; index--) {
    const { uiHistory } = convertMessagesToIdentifiedHistoryFormats([
      messages[index],
    ]);
    const item = uiHistory.at(-1);
    if (item) {
      return { ...item, id: 0 };
    }
  }
  return undefined;
}

export interface TranscriptHistoryViewProps {
  conversationKey: string;
  messages: Message[];
  terminalWidth: number;
  taskStatus?: TaskStatus;
  inProgressToolUseIds?: string[];
  availableTerminalHeight?: number;
  /** Render the complete transcript instead of the anchored main-screen window. */
  // メイン画面の表示位置に固定した範囲ではなく、会話履歴の全体を描画する。
  showAll?: boolean;
}

export const TranscriptHistoryView: React.FC<TranscriptHistoryViewProps> = ({
  conversationKey,
  messages,
  terminalWidth,
  taskStatus,
  inProgressToolUseIds: rawInProgressToolUseIds,
  availableTerminalHeight,
  showAll = false,
}) => {
  // 【補足】taskIsTerminal: タスクが完了/失敗/中断などの終了状態か。終了していて実行中のツールも無いときだけ、
  // 結果の無いツール呼び出しを除外する（filterTerminalUnresolvedTools の shouldFilter）。
  const taskIsTerminal = taskStatus ? isTerminalStatus(taskStatus) : false;
  const inProgressToolUseIds = useMemo(
    () => new Set(rawInProgressToolUseIds ?? []),
    [rawInProgressToolUseIds],
  );
  const getRawMessageKey = useCallback((message: Message) => message.uuid, []);
  // 【補足】showAll=false のとき、生メッセージを最大 MAX_MAIN_SCREEN_RAW_HISTORY_ITEMS 件に絞る。conversationKey が
  // 変わる（別の会話を表示する）と範囲がリセットされる。keyOf はメッセージを識別するキー（uuid）を返す関数。
  const rawMessageWindow = useAnchoredWindow(messages, conversationKey, {
    capacity: MAX_MAIN_SCREEN_RAW_HISTORY_ITEMS,
    step: MAIN_SCREEN_HISTORY_WINDOW_STEP,
    keyOf: getRawMessageKey,
    enabled: !showAll,
  });
  const windowMessages = useMemo(
    () => Array.from(rawMessageWindow.items),
    [rawMessageWindow.items],
  );
  const previousRawHistoryItem = useMemo(
    () => findPreviousHistoryItem(messages, rawMessageWindow.startIndex),
    [messages, rawMessageWindow.startIndex],
  );
  const resolvedToolUseIds = useMemo(
    () => collectResolvedToolUseIds(windowMessages),
    [windowMessages],
  );

  const history = useMemo(() => {
    const { uiHistory } =
      convertMessagesToIdentifiedHistoryFormats(windowMessages);
    const withInProgressTools = markInProgressToolUses(
      uiHistory,
      inProgressToolUseIds,
    );
    const filteredHistory = filterTerminalUnresolvedTools(
      withInProgressTools,
      resolvedToolUseIds,
      taskIsTerminal && inProgressToolUseIds.size === 0,
    );
    return collapseReadOnlyGroups(
      reorderHistoryItems(assignIds(filteredHistory)),
    ) as IdentifiedHistoryItem[];
  }, [
    windowMessages,
    inProgressToolUseIds,
    resolvedToolUseIds,
    taskIsTerminal,
  ]);

  const augmentedHistory = useMemo(
    () => projectHistoryForDisplay(history, [], previousRawHistoryItem),
    [history, previousRawHistoryItem],
  );
  const getHistoryItemKey = useCallback(
    (entry: ProjectedHistoryItem) =>
      entry.item.renderKey ?? String(entry.item.id),
    [],
  );
  const historyWindow = useAnchoredWindow(augmentedHistory, conversationKey, {
    capacity: MAX_MAIN_SCREEN_HISTORY_ITEMS,
    step: MAIN_SCREEN_HISTORY_WINDOW_STEP,
    keyOf: getHistoryItemKey,
    enabled: !showAll,
  });

  // 【補足】`<>...</>` は Fragment（余分な Box を作らずに複数要素を返す書き方）。showAll（全文表示）のときは
  // アシスタントの長いメッセージも行数制限なし（Number.MAX_SAFE_INTEGER）で描画する。
  return (
    <>
      {historyWindow.items.map(
        ({
          item,
          isFirstThinking,
          isToolGroupBoundary,
          suppressNarration,
          category,
          prevCategory,
        }) => {
          const hasInProgressTools = hasInProgressTool(item);
          return (
            <MemoizedHistoryItemDisplay
              key={item.renderKey ?? item.id}
              terminalWidth={terminalWidth}
              availableTerminalHeight={availableTerminalHeight}
              availableTerminalHeightAssistant={
                showAll
                  ? Number.MAX_SAFE_INTEGER
                  : MAX_MAIN_SCREEN_MODEL_MESSAGE_LINES
              }
              item={item}
              isPending={hasInProgressTools}
              isStatic={!hasInProgressTools}
              isExpandable={true}
              isFirstThinking={isFirstThinking}
              isToolGroupBoundary={isToolGroupBoundary}
              suppressNarration={suppressNarration}
              category={category}
              prevCategory={prevCategory}
            />
          );
        },
      )}
    </>
  );
};
