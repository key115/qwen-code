/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useRef, useCallback, useMemo } from 'react';
import type { HistoryItem, HistoryItemWithoutId } from '../types.js';

// Type for the updater function passed to updateHistoryItem
// updateHistoryItem に渡す更新関数の型。
type HistoryItemUpdater = (
  prevItem: HistoryItem,
) => Partial<Omit<HistoryItem, 'id'>>;

// Prevents adding duplicate consecutive user messages
// (shared by addItem and loadHistoryItems so both paths dedup alike).
// 同じユーザーメッセージが連続した場合に重複追加を防ぐ。
// addItem と loadHistoryItems で共用し、どちらでも同じ規則を適用する。
function isDuplicateConsecutiveUser(
  lastItem: HistoryItem | undefined,
  newItem: HistoryItem,
): boolean {
  return (
    lastItem !== undefined &&
    lastItem.type === 'user' &&
    newItem.type === 'user' &&
    lastItem.text === newItem.text
  );
}

export interface UseHistoryManagerReturn {
  history: HistoryItem[];
  addItem: (
    itemData: Omit<HistoryItem, 'id'>,
    baseTimestamp?: number,
    isResuming?: boolean,
  ) => number; // Returns the generated ID（生成した ID を返す。）
  updateItem: (
    id: number,
    updates: Partial<Omit<HistoryItem, 'id'>> | HistoryItemUpdater,
  ) => void;
  clearItems: () => void;
  loadHistory: (newHistory: HistoryItem[]) => void;
  /**
   * Replaces the whole history with `items` in a single state update.
   * Produces the same result as clearItems() followed by
   * addItem(item, index, true) for every item (same id assignment and
   * consecutive-duplicate-user suppression), but schedules one React state
   * update instead of N — bulk-loading a resumed session must not pay
   * per-item update dispatch and intermediate history copies.
   */
  // 一度の状態更新で履歴全体を items に置き換える。
  // clearItems() の後で各項目に addItem(item, index, true) を呼んだ場合と、ID の割り当てや連続するユーザーメッセージの重複除去の結果は同じ。
  // 再開したセッションを一括で読み込むとき、項目数だけ React の更新を予約したり、途中の履歴を繰り返しコピーしたりせずに済む。
  loadHistoryItems: (items: HistoryItemWithoutId[]) => void;
}

/**
 * Custom hook to manage the chat history state.
 *
 * Encapsulates the history array, message ID generation, adding items,
 * updating items, and clearing the history.
 */
// チャット履歴の状態を管理するカスタムフック。
// 履歴配列、メッセージ ID の生成、項目の追加・更新、履歴の消去をまとめて扱う。
export function useHistory({
  initialItems = [],
  onRecordItem,
}: {
  initialItems?: HistoryItem[];
  onRecordItem?: (item: HistoryItemWithoutId) => void | Promise<void>;
} = {}): UseHistoryManagerReturn {
  const [history, setHistory] = useState<HistoryItem[]>(initialItems);
  const lastIdRef = useRef(
    initialItems.reduce((max, item) => Math.max(max, item.id), 0),
  );

  // Generates a unique message ID based on a timestamp, ensuring it is always
  // greater than any previously assigned ID.
  // タイムスタンプを基に、過去に割り当てたどの ID よりも大きい一意のメッセージ ID を生成する。
  const getNextMessageId = useCallback((baseTimestamp: number): number => {
    const nextId = Math.max(baseTimestamp, lastIdRef.current + 1);
    lastIdRef.current = nextId;
    return nextId;
  }, []);

  const loadHistory = useCallback((newHistory: HistoryItem[]) => {
    setHistory(newHistory);
    const maxId = newHistory.reduce((max, item) => Math.max(max, item.id), 0);
    lastIdRef.current = Math.max(lastIdRef.current, maxId);
  }, []);

  // Adds a new item to the history state with a unique ID.
  // 新しい項目に一意の ID を付け、履歴に追加する。
  const addItem = useCallback(
    (
      itemData: Omit<HistoryItem, 'id'>,
      baseTimestamp: number = Date.now(),
      isResuming: boolean = false,
    ): number => {
      const id = getNextMessageId(baseTimestamp);
      const newItem: HistoryItem = { ...itemData, id } as HistoryItem;

      setHistory((prevHistory) => {
        if (
          isDuplicateConsecutiveUser(
            prevHistory[prevHistory.length - 1],
            newItem,
          )
        ) {
          return prevHistory; // Don't add the duplicate（重複した項目は追加しない。）
        }
        return [...prevHistory, newItem];
      });

      // Record UI-specific messages, but don't do it if we're actually loading
      // an existing session.
      // UI 固有のメッセージを記録する。
      // ただし既存のセッションを読み込んでいる場合は記録しない。
      if (!isResuming) {
        if (onRecordItem) {
          void Promise.resolve(
            onRecordItem(itemData as HistoryItemWithoutId),
          ).catch(() => undefined);
        }
      }

      return id; // Return the generated ID (even if not added, to keep signature)（インターフェースを維持するため、項目を追加しなかった場合も生成した ID を返す。）
    },
    [getNextMessageId, onRecordItem],
  );

  /**
   * Updates an existing history item identified by its ID.
   * @deprecated Prefer not to update history item directly as we are currently
   * rendering all history items in <Static /> for performance reasons. Only use
   * if ABSOLUTELY NECESSARY
   */
  // 指定した ID の既存の履歴項目を更新する。
  // この操作は非推奨。
  // 現在は処理速度を優先して全履歴を Static で描画しているため、直接の更新はどうしても必要な場合に限る。
  //
  const updateItem = useCallback(
    (
      id: number,
      updates: Partial<Omit<HistoryItem, 'id'>> | HistoryItemUpdater,
    ) => {
      setHistory((prevHistory) =>
        prevHistory.map((item) => {
          if (item.id === id) {
            // Apply updates based on whether it's an object or a function
            // 更新内容がオブジェクトか関数かに応じて適用する。
            const newUpdates =
              typeof updates === 'function' ? updates(item) : updates;
            return { ...item, ...newUpdates } as HistoryItem;
          }
          return item;
        }),
      );
    },
    [],
  );

  // Clears the entire history state and resets the ID counter.
  // 履歴全体を消去し、ID カウンターをリセットする。
  const clearItems = useCallback(() => {
    setHistory([]);
    lastIdRef.current = 0;
  }, []);

  // Bulk replacement of the history (see UseHistoryManagerReturn docs).
  // Ids restart at 1 and advance once per input item — including items
  // dropped by duplicate suppression — matching the clearItems() +
  // sequential addItem(item, index, true) flow this replaces on resume.
  // 履歴を一括で置き換える。
  // 詳細は UseHistoryManagerReturn を参照。
  // ID は 1 から再開し、重複で除外する項目も含めて入力 1 件ごとに進める。
  // セッション再開時に以前使っていた clearItems() と順次の addItem(item, index, true) の結果に一致する。
  const loadHistoryItems = useCallback((items: HistoryItemWithoutId[]) => {
    const nextHistory: HistoryItem[] = [];
    items.forEach((itemData, index) => {
      const newItem: HistoryItem = {
        ...itemData,
        id: index + 1,
      } as HistoryItem;
      if (isDuplicateConsecutiveUser(nextHistory.at(-1), newItem)) {
        return; // Don't add the duplicate（重複した項目は追加しない。）
      }
      nextHistory.push(newItem);
    });
    lastIdRef.current = items.length;
    setHistory(nextHistory);
  }, []);

  return useMemo(
    () => ({
      history,
      addItem,
      updateItem,
      clearItems,
      loadHistory,
      loadHistoryItems,
    }),
    [history, addItem, updateItem, clearItems, loadHistory, loadHistoryItems],
  );
}
