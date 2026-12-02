/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useState } from 'react';
import {
  type TextBuffer,
  logicalPosToOffset,
} from '../components/shared/text-buffer.js';
import {
  useReverseSearchCompletion,
  type UseReverseSearchCompletionReturn,
} from './useReverseSearchCompletion.js';

export interface UseHistorySearchReturn {
  /** Whether the search overlay is currently open. */
  // 履歴検索の重ね表示が開いているか。
  active: boolean;
  /** Snapshot of the suggestion engine for this search. */
  // この検索に使う候補生成処理のスナップショット。
  completion: UseReverseSearchCompletionReturn;
  /** Open the overlay; snapshots current buffer text + cursor for cancel(). */
  // 検索画面を開く。
  // cancel() で戻せるよう現在のテキストとカーソル位置を保存する。
  enter: () => void;
  /**
   * Restore the buffer to the pre-search state and close the overlay.
   * Used by Escape and the chat:escape action handler.
   */
  // バッファーを検索前の状態に戻し、検索画面を閉じる。
  // Escape と chat:escape のアクションハンドラーが使う。
  cancel: () => void;
  /**
   * Close the overlay without restoring text. Optionally autocomplete the
   * currently active suggestion first. Used after submit/accept.
   */
  // テキストを元に戻さずに検索画面を閉じる。
  // 任意で先に現在の候補を補完できる。
  // 送信や採用の後に使う。
  finish: (opts?: { autocomplete?: boolean }) => void;
  /**
   * Resolve which text to submit: the active suggestion's value if one is
   * selected, otherwise the current buffer text.
   */
  // 送信するテキストを決める。
  // 候補を選択していればその値を、なければ現在のバッファーを使う。
  resolveSubmitText: () => string;
}

/**
 * Encapsulates the lifecycle of a history-search overlay (Ctrl+R reverse
 * search in shell mode, or chat-message search in chat mode):
 *   - active flag
 *   - snapshot of the buffer text + cursor at entry, for restore-on-cancel
 *   - the underlying completion engine (suggestions / navigation / accept)
 *
 * The owning component decides which history source to feed in and when to
 * call enter()/cancel()/finish() based on its keybindings.
 */
// シェルの Ctrl+R 逆方向検索やチャットのメッセージ検索について、表示中フラグ、取り消しで戻す入力テキストとカーソル、候補生成・移動・採用を行う補完処理をまとめて管理する。
// どの履歴を渡すかと、キー割り当てに応じていつ enter()、cancel()、finish() を呼ぶかは持ち主のコンポーネントが決める。
export function useHistorySearch(
  buffer: TextBuffer,
  history: readonly string[],
): UseHistorySearchReturn {
  const [active, setActive] = useState(false);
  const [savedText, setSavedText] = useState('');
  const [savedCursor, setSavedCursor] = useState<[number, number]>([0, 0]);

  const completion = useReverseSearchCompletion(buffer, history, active);

  const enter = useCallback(() => {
    setSavedText(buffer.text);
    setSavedCursor(buffer.cursor);
    setActive(true);
  }, [buffer]);

  const cancel = useCallback(() => {
    completion.resetCompletionState();
    buffer.setText(savedText);
    const offset = logicalPosToOffset(
      buffer.lines,
      savedCursor[0],
      savedCursor[1],
    );
    buffer.moveToOffset(offset);
    setActive(false);
  }, [buffer, completion, savedText, savedCursor]);

  const finish = useCallback(
    (opts?: { autocomplete?: boolean }) => {
      if (
        opts?.autocomplete &&
        completion.showSuggestions &&
        completion.activeSuggestionIndex > -1
      ) {
        completion.handleAutocomplete(completion.activeSuggestionIndex);
      }
      completion.resetCompletionState();
      setActive(false);
    },
    [completion],
  );

  const resolveSubmitText = useCallback(() => {
    if (completion.showSuggestions && completion.activeSuggestionIndex > -1) {
      return completion.suggestions[completion.activeSuggestionIndex].value;
    }
    return buffer.text;
  }, [buffer, completion]);

  return { active, completion, enter, cancel, finish, resolveSubmitText };
}
