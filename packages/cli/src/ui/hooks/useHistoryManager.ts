/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 画面に表示する会話履歴（HistoryItem の配列）を管理する中核フック useHistory。
// 履歴項目の追加・更新・全消去・一括読み込み（セッション再開時）・指定項目以降の切り詰め・
// 古い項目の圧縮（メモリ節約）を提供し、各項目に一意かつ単調増加する数値 ID を採番する。
// ID は Ink の <Static> コンポーネントで React の key として使われるため、重複すると表示が壊れる。
// 主な呼び出し元: ui/AppContainer.tsx（OpenTUI 版の ui/opentui/opentui-host.ts は同じ挙動を独自に再実装し、型だけ参照）。addItem は多数のフック
// （useDeleteCommand、useContextualTips、useExtensionUpdates など）に引数として渡される。
// compactOldItems は ui/hooks/useMemoryMonitor.ts からメモリ逼迫時に呼ばれる。
import { useState, useRef, useCallback, useMemo } from 'react';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import type { HistoryItem, HistoryItemWithoutId } from '../types.js';
import {
  coalesceFindingsHistoryItems,
  isFindingsListDisplay,
} from '../utils/findings-coalescing.js';
import process from 'node:process';

const debugLogger = createDebugLogger('HISTORY_MANAGER');

// Type for the updater function passed to updateHistoryItem
//
// 日本語
// updateHistoryItem に渡す更新関数の型。
type HistoryItemUpdater = (
  prevItem: HistoryItem,
) => Partial<HistoryItemWithoutId>;

// 【補足】compactOldItems() で古いツール出力／画像を消したときに代わりに表示するプレースホルダー文字列と、
// 圧縮対象から除外する「直近の件数」（種類ごとに最新 20 件は保持する）。
export const UI_COMPACT_CLEARED_MESSAGE = '[Old tool result content cleared]';
export const UI_COMPACT_CLEARED_IMAGE_MESSAGE =
  '[Old assistant image content cleared]';
const UI_COMPACT_KEEP_RECENT = 20;

export interface UseHistoryManagerReturn {
  history: HistoryItem[];
  /** The session owning the history currently committed in the UI. （UI に現在反映されている履歴を所有するセッション。） */
  sessionId?: string;
  addItem: (itemData: HistoryItemWithoutId, baseTimestamp: number) => number; // Returns the generated ID （生成した ID を返す）
  updateItem: (
    id: number,
    updates: Partial<HistoryItemWithoutId> | HistoryItemUpdater,
  ) => void;
  clearItems: (sessionId?: string) => void;
  loadHistory: (newHistory: HistoryItem[], sessionId?: string) => void;
  truncateToItem: (itemId: number) => void;
  compactOldItems: () => void;
}

/**
 * Custom hook to manage the chat history state.
 *
 * Encapsulates the history array, message ID generation, adding items,
 * updating items, and clearing the history.
 *
 * 日本語
 * チャット履歴の状態を管理するカスタムフック。履歴配列、メッセージ ID の生成、項目の追加・更新、履歴の消去をまとめて扱う。
 */
export function useHistory(initialSessionId?: string): UseHistoryManagerReturn {
  // 【補足】履歴とセッション ID を 1 つの state オブジェクトにまとめ、両者を原子的に更新できるようにしている。
  // useState に関数を渡すと初期値の計算は初回レンダリング時のみ行われる（遅延初期化）。
  // setHistory は履歴部分だけを更新するヘルパーで、更新関数が同じ配列を返した場合は前の state をそのまま返し、
  // 不要な再レンダリングを防ぐ。
  const [{ history, sessionId }, setTranscript] = useState(() => ({
    history: [] as HistoryItem[],
    sessionId: initialSessionId,
  }));
  const setHistory = useCallback(
    (update: (items: HistoryItem[]) => HistoryItem[]) => {
      setTranscript((previous) => {
        const history = update(previous.history);
        return history === previous.history
          ? previous
          : { ...previous, history };
      });
    },
    [],
  );
  const messageIdCounterRef = useRef(0);
  const lastMessageIdRef = useRef(0);

  // Generates a unique message ID based on a timestamp and a counter.
  // Callers pass bases captured at different wall-clock times: a turn's items
  // reuse the timestamp taken at submitQuery entry, while notification items
  // are minted mid-turn from onRequestStarted with a fresh Date.now(). When
  // the ms gap between two bases equals the counter delta between the two
  // mints, base + counter repeats — a duplicate React key in the <Static>
  // transcript. Clamp against the last minted id so ids stay strictly
  // increasing no matter which base a caller supplies.
  //
  // 日本語
  // タイムスタンプとカウンターから一意のメッセージ ID を生成する。
  // 呼び出し側は異なる実時刻で取得した基準値（base）を渡してくる: 1 ターン分の項目は submitQuery 開始時に
  // 取得したタイムスタンプを使い回すが、通知項目はターンの途中で onRequestStarted から新しい Date.now() で作られる。
  // 2 つの基準値のミリ秒差が、2 回の採番間のカウンター差と等しいと base + counter が重複し、
  // <Static> トランスクリプトで React の key が重複してしまう。最後に採番した ID でクランプ（下限を設定）し、
  // どの基準値が渡されても ID が厳密に単調増加するようにする。
  // 【補足】例: base=1000 で counter=5 → 1005、その後 base=1003 で counter=2 相当 → 1005 と衝突し得るが、
  // Math.max(..., 前回 ID + 1) により 1006 になる。
  const getNextMessageId = useCallback((baseTimestamp: number): number => {
    messageIdCounterRef.current += 1;
    const id = Math.max(
      baseTimestamp + messageIdCounterRef.current,
      lastMessageIdRef.current + 1,
    );
    lastMessageIdRef.current = id;
    return id;
  }, []);

  const loadHistory = useCallback(
    (newHistory: HistoryItem[], sessionId?: string) => {
      setTranscript((previous) => ({
        history: newHistory,
        sessionId: sessionId ?? previous.sessionId,
      }));
      // Restored transcripts stamp items with IDs relative to their own load
      // timestamp (base + 1..N, see buildResumedHistoryItems). Advance the ID
      // counter past the highest loaded ID so a subsequent addItem — which
      // computes Date.now() + ++counter — cannot land inside the restored
      // range and duplicate a React key in the <Static> transcript. The next
      // getNextMessageId call increments again, so equality here still yields
      // maxLoadedId + 1 at the earliest.
      //
      // 日本語
      // 復元されたトランスクリプトは、各項目にそれ自身の読み込み時刻を基準とした ID（base + 1..N。
      // buildResumedHistoryItems を参照）を付けている。読み込んだ中で最大の ID より先まで ID カウンターを進めておき、
      // 後続の addItem（Date.now() + ++counter を計算する）が復元済み範囲の中に入って <Static> トランスクリプトで
      // React の key を重複させることがないようにする。次の getNextMessageId 呼び出しでもう一度インクリメントされるので、
      // ここで等しくしておけば、最も早くても maxLoadedId + 1 になる。
      let maxLoadedId = 0;
      for (const item of newHistory) {
        if (item.id > maxLoadedId) {
          maxLoadedId = item.id;
        }
      }
      messageIdCounterRef.current = Math.max(
        messageIdCounterRef.current,
        maxLoadedId - Date.now(),
      );
      lastMessageIdRef.current = Math.max(
        lastMessageIdRef.current,
        maxLoadedId,
      );
    },
    [],
  );

  // Adds a new item to the history state with a unique ID.
  //
  // 日本語
  // 新しい項目に一意の ID を付け、履歴に追加する。
  const addItem = useCallback(
    (itemData: HistoryItemWithoutId, baseTimestamp: number): number => {
      const id = getNextMessageId(baseTimestamp);
      const newItem: HistoryItem = { ...itemData, id } as HistoryItem;

      setHistory((prevHistory) => {
        if (prevHistory.length > 0) {
          const lastItem = prevHistory[prevHistory.length - 1];
          // Prevent adding duplicate consecutive user messages
          // 同じユーザーメッセージが連続して追加されるのを防ぐ。
          if (
            lastItem.type === 'user' &&
            newItem.type === 'user' &&
            lastItem.text === newItem.text &&
            lastItem.recallText === newItem.recallText
          ) {
            return prevHistory; // Don't add the duplicate （重複は追加しない）
          }
        }

        const newHistory = [...prevHistory, newItem];
        if (debugLogger.isEnabled()) {
          const textSize = newItem.text?.length ?? 0;
          debugLogger.debug(
            `[ADD_ITEM] type=${newItem.type}, ` +
              `textSize=${textSize}, ` +
              `historyLength=${newHistory.length}`,
          );
        }
        // A delivered report_findings list REPLACES the session's earlier
        // one; collapse the superseded displays the moment the new group
        // commits so live history, the Ctrl+O transcript, and every
        // re-render surface show only the latest list.
        //
        // 日本語
        // 配信された report_findings のリストは、そのセッションで以前に出たリストを「置き換える」。
        // 新しいグループが確定した瞬間に置き換えられた古い表示を畳み込み、ライブ履歴・Ctrl+O のトランスクリプト・
        // あらゆる再描画面で最新のリストだけが表示されるようにする。
        if (
          newItem.type === 'tool_group' &&
          newItem.tools.some((tool) =>
            isFindingsListDisplay(tool.resultDisplay),
          )
        ) {
          return coalesceFindingsHistoryItems(newHistory);
        }
        return newHistory;
      });
      return id; // Return the generated ID (even if not added, to keep signature)（インターフェースを維持するため、項目を追加しなかった場合も生成した ID を返す。）
    },
    [getNextMessageId, setHistory],
  );

  /**
   * Updates an existing history item identified by its ID.
   *
   * 日本語
   * ID で指定した既存の履歴項目を更新する。
   * 【補足】Ink の <Static> は一度描画した要素を再描画しないため、更新しても画面に反映されないことがある。
   *
   * @deprecated Prefer not to update history item directly as we are currently
   * rendering all history items in <Static /> for performance reasons. Only use
   * if ABSOLUTELY NECESSARY
   * （非推奨: パフォーマンスのため現在すべての履歴項目を <Static /> で描画しているので、
   * 履歴項目を直接更新するのは避けること。どうしても必要な場合にだけ使う。）
   */
  //
  const updateItem = useCallback(
    (
      id: number,
      updates: Partial<HistoryItemWithoutId> | HistoryItemUpdater,
    ) => {
      setHistory((prevHistory) => {
        let updated = false;
        const nextHistory = prevHistory.map((item) => {
          if (item.id === id) {
            updated = true;
            // Apply updates based on whether it's an object or a function
            //
            // 日本語
            // 更新内容がオブジェクトか関数かに応じて適用する。
            const newUpdates =
              typeof updates === 'function' ? updates(item) : updates;
            return { ...item, ...newUpdates } as HistoryItem;
          }
          return item;
        });
        if (!updated) {
          debugLogger.debug(
            `Skipped history update; item ${id} was not found.`,
          );
          return prevHistory;
        }
        return nextHistory;
      });
    },
    [setHistory],
  );

  // Clears the entire history state and resets the ID counter.
  //
  // 日本語
  // 履歴全体を消去し、ID カウンターをリセットする。
  const clearItems = useCallback((sessionId?: string) => {
    if (debugLogger.isEnabled()) {
      debugLogger.debug(
        `[CLEAR_HISTORY] Clearing history, memory before=${(process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1)}MB`,
      );
    }
    setTranscript((previous) => ({
      history: [],
      sessionId: sessionId ?? previous.sessionId,
    }));
    messageIdCounterRef.current = 0;
    lastMessageIdRef.current = 0;
  }, []);

  // Truncates history to exclude the item with the given ID and everything after it.
  // 指定 ID の項目とそれ以降をすべて除外するよう、履歴を切り詰める。
  // 【補足】ID が見つからなければ何もしない。巻き戻し（rewind）や分岐（branch）系の操作で使われる【推測】。
  const truncateToItem = useCallback(
    (itemId: number) => {
      setHistory((prev) => {
        const index = prev.findIndex((h) => h.id === itemId);
        return index === -1 ? prev : prev.slice(0, index);
      });
    },
    [setHistory],
  );

  // 【補足】古い履歴項目を圧縮してメモリ使用量を減らす（useMemoryMonitor から呼ばれる）。手順:
  //   1. 種類ごとに件数を数える: 思考（thought）項目、画像付きアシスタント応答、出力付きツールグループ。
  //   2. それぞれ最新 UI_COMPACT_KEEP_RECENT（20）件を残し、それより古いものを対象にする。
  //   3. 思考項目は古いものから削除（filter）、画像付きアシスタント応答は画像を外してプレースホルダー文を追記、
  //      ツールグループは結果表示・詳細表示・画像をプレースホルダーに置き換える（map）。
  //   4. 何も変わらなければ元の配列 prev をそのまま返し、再レンダリングを避ける。
  // あくまで UI 表示用の履歴の圧縮であり、モデルに送る会話履歴（コンテキスト）には影響しない。
  const compactOldItems = useCallback(() => {
    setHistory((prev) => {
      if (prev.length === 0) return prev;

      let thoughtRemoved = 0;
      let toolGroupsCompacted = 0;
      let assistantImageItemsCompacted = 0;

      let totalThoughts = 0;
      let totalToolGroupsWithOutput = 0;
      let totalAssistantItemsWithImages = 0;
      for (const item of prev) {
        if (
          item.type === 'gemini_thought' ||
          item.type === 'gemini_thought_content'
        ) {
          totalThoughts++;
        } else if (
          (item.type === 'gemini' || item.type === 'gemini_content') &&
          (item.images?.length || item.omittedImageCount)
        ) {
          totalAssistantItemsWithImages++;
        } else if (
          item.type === 'tool_group' &&
          item.tools.some(
            (t) =>
              (t.resultDisplay != null &&
                t.resultDisplay !== UI_COMPACT_CLEARED_MESSAGE) ||
              t.detailedDisplay != null ||
              Boolean(t.images?.length || t.omittedImageCount),
          )
        ) {
          totalToolGroupsWithOutput++;
        }
      }
      const thoughtsToDrop = Math.max(
        0,
        totalThoughts - UI_COMPACT_KEEP_RECENT,
      );
      const toolGroupsToCompact = Math.max(
        0,
        totalToolGroupsWithOutput - UI_COMPACT_KEEP_RECENT,
      );
      const assistantImageItemsToCompact = Math.max(
        0,
        totalAssistantItemsWithImages - UI_COMPACT_KEEP_RECENT,
      );
      let thoughtsDropped = 0;
      let toolGroupsSeen = 0;
      let assistantImageItemsSeen = 0;

      const next = prev
        .filter((item) => {
          if (
            item.type === 'gemini_thought' ||
            item.type === 'gemini_thought_content'
          ) {
            if (thoughtsDropped < thoughtsToDrop) {
              thoughtsDropped++;
              thoughtRemoved++;
              return false;
            }
          }
          return true;
        })
        .map((item) => {
          if (
            (item.type === 'gemini' || item.type === 'gemini_content') &&
            (item.images?.length || item.omittedImageCount)
          ) {
            assistantImageItemsSeen++;
            if (assistantImageItemsSeen <= assistantImageItemsToCompact) {
              assistantImageItemsCompacted++;
              return {
                ...item,
                text: item.text
                  ? `${item.text}\n\n${UI_COMPACT_CLEARED_IMAGE_MESSAGE}`
                  : UI_COMPACT_CLEARED_IMAGE_MESSAGE,
                images: undefined,
                omittedImageCount: undefined,
              };
            }
          }
          if (item.type !== 'tool_group') return item;
          // Check for any non-null resultDisplay (covers string, FileDiff,
          // AnsiOutputDisplay, AgentResultDisplay, etc.), a lingering
          // `detailedDisplay`, or image payloads. Every retained output form
          // must participate in the same keep-recent limit.
          //
          // 日本語
          // null でない resultDisplay（string、FileDiff、AnsiOutputDisplay、AgentResultDisplay などを含む）、
          // 残っている `detailedDisplay`、または画像データがあるかを確認する。
          // 保持されている出力の形式はすべて、同じ「直近だけ残す」上限の対象にしなければならない。
          const hasOldOutput = item.tools.some(
            (t) =>
              (t.resultDisplay != null &&
                t.resultDisplay !== UI_COMPACT_CLEARED_MESSAGE) ||
              t.detailedDisplay != null ||
              Boolean(t.images?.length || t.omittedImageCount),
          );
          if (!hasOldOutput) return item;
          toolGroupsSeen++;
          if (toolGroupsSeen > toolGroupsToCompact) return item;
          toolGroupsCompacted++;
          return {
            ...item,
            tools: item.tools.map((t) => {
              if (
                (t.resultDisplay != null &&
                  t.resultDisplay !== UI_COMPACT_CLEARED_MESSAGE) ||
                t.detailedDisplay != null ||
                t.images?.length ||
                t.omittedImageCount
              ) {
                // Also drop `detailedDisplay` (the raw functionResponse text
                // kept for the Ctrl+O full-detail transcript): clearing only
                // `resultDisplay` would let a post-compaction transcript reopen
                // re-surface the supposedly cleared read/search/list output,
                // defeating the memory/privacy compaction. The `detailedDisplay`
                // and `images` arms keep the guard robust when a tool carries
                // raw detail or media without a `resultDisplay`.
                //
                // 日本語
                // `detailedDisplay`（Ctrl+O の完全詳細トランスクリプト用に保持している functionResponse の生テキスト）も消す。
                // `resultDisplay` だけを消すと、圧縮後にトランスクリプトを開き直したとき、消したはずの
                // read/search/list の出力が再び現れ、メモリ／プライバシーのための圧縮が無意味になる。
                // `detailedDisplay` と `images` の条件は、ツールが `resultDisplay` なしで生の詳細やメディアを
                // 持っている場合にもガードが確実に効くようにするためのもの。
                return {
                  ...t,
                  resultDisplay: UI_COMPACT_CLEARED_MESSAGE,
                  detailedDisplay: undefined,
                  supersededFindingsDisplay: undefined,
                  images: undefined,
                  omittedImageCount: undefined,
                };
              }
              return t;
            }),
          };
        });

      if (
        thoughtRemoved > 0 ||
        toolGroupsCompacted > 0 ||
        assistantImageItemsCompacted > 0
      ) {
        if (debugLogger.isEnabled()) {
          debugLogger.debug(
            `[COMPACT_UI_HISTORY] removed ${thoughtRemoved} thought item(s), ` +
              `compacted ${assistantImageItemsCompacted} assistant image item(s), ` +
              `compacted ${toolGroupsCompacted} tool group(s), ` +
              `historyLength ${prev.length} -> ${next.length}, ` +
              `memory=${(process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1)}MB`,
          );
        }
      }
      return thoughtRemoved > 0 ||
        toolGroupsCompacted > 0 ||
        assistantImageItemsCompacted > 0
        ? next
        : prev;
    });
  }, [setHistory]);

  return useMemo(
    () => ({
      history,
      sessionId,
      addItem,
      updateItem,
      clearItems,
      loadHistory,
      truncateToItem,
      compactOldItems,
    }),
    [
      history,
      sessionId,
      addItem,
      updateItem,
      clearItems,
      loadHistory,
      truncateToItem,
      compactOldItems,
    ],
  );
}
