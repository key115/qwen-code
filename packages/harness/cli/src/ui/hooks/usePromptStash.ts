/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MutableRefObject } from 'react';
import { useCallback, useEffect, useMemo, useReducer, useRef } from 'react';
import type {
  TextBuffer,
  TextBufferSnapshot,
} from '../components/shared/text-buffer.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { persistentState } from '../../utils/persistentState.js';
import { AppEvent, appEvents, TransientMessageType } from '../../utils/events.js';

/**
 * Length thresholds for the one-time stash hint. A draft that peaked above
 * HINT_PEAK_LENGTH and was whittled down below HINT_REMAINING_LENGTH one
 * keystroke at a time reads as "clearing the composer to ask something else" —
 * the moment stashing is worth teaching.
 */
// 下書きの一時退避を一度だけ案内するための長さのしきい値。
// 一度 HINT_PEAK_LENGTH を超えた下書きを 1 キーずつ消して HINT_REMAINING_LENGTH 未満にした場合、別の質問のために入力欄を空にしているとみなし、そのときに一時退避を案内する。
const HINT_PEAK_LENGTH = 20;
const HINT_REMAINING_LENGTH = 5;

/** What a ctrl+s press actually did, so callers can stay silent on a no-op. */
// Ctrl+S が実際に行った操作。
// 何も起きなかった場合は、呼び出し側が通知を省ける。
export type StashToggleResult = 'push' | 'pop' | 'noop';

export interface PromptStashState {
  /** Whether a stashed draft is currently held. */
  // 現在、一時退避した下書きを保持しているかを示す。
  hasStash: boolean;
  /** ctrl+s — push when the composer has text, pop when it is empty. */
  // Ctrl+S で入力欄にテキストがあれば退避し、空なら取り出す。
  toggleStash: () => StashToggleResult;
  /** Arm one best-effort auto-restore attempt; ignored when nothing is stashed. */
  // 自動復元を一度だけ試すよう予約する。
  // 退避中の下書きがなければ何もしない。
  markRestorePending: () => void;
}

interface StashState {
  snapshot: TextBufferSnapshot | null;
  restorePending: boolean;
}

type StashAction =
  | { type: 'push'; snapshot: TextBufferSnapshot }
  | { type: 'pop' }
  | { type: 'armRestore' }
  | { type: 'consumeRestore' }
  | { type: 'reset' };

const initialStashState: StashState = {
  snapshot: null,
  restorePending: false,
};

/**
 * Invariant: any action that moves `snapshot` between null and non-null also
 * clears `restorePending`. A pending flag that outlives its snapshot would fire
 * against the *next* stash, popping a draft back the instant it was stashed.
 */
// snapshot を null と非 null の間で切り替える操作では、必ず restorePending も消す。
// 予約だけが残ると、次の下書きを退避した直後にその下書きを取り出してしまう。
function stashReducer(state: StashState, action: StashAction): StashState {
  switch (action.type) {
    case 'push':
      return { snapshot: action.snapshot, restorePending: false };
    case 'pop':
    case 'reset':
      return initialStashState;
    case 'armRestore':
      if (!state.snapshot) return state;
      return { ...state, restorePending: true };
    case 'consumeRestore':
      if (!state.restorePending) return state;
      return { ...state, restorePending: false };
    default:
      return state;
  }
}

function isComposerEmpty(buffer: TextBuffer): boolean {
  return buffer.text.trim() === '';
}

export interface UsePromptStashOptions {
  buffer: TextBuffer;
  /**
   * Always-current buffer. The `buffer` memo is recreated on every edit, so the
   * auto-restore effect must go through the ref to reach the live object —
   * especially across an InputPrompt unmount.
   */
  // 常に最新のバッファーを指す参照。
  // メモ化した buffer は編集ごとに作り直すため、自動復元のエフェクトは、特に InputPrompt のアンマウントをまたぐ場合に、この参照から現行のオブジェクトを取得する。
  bufferRef: MutableRefObject<TextBuffer | null>;
}

/**
 * Ctrl+S prompt stash: a single in-memory slot holding one draft.
 *
 * Lives beside the buffer rather than inside InputPrompt because InputPrompt
 * unmounts while a slash command runs — exactly the window the stash has to
 * survive to be restored afterwards.
 */
// Ctrl+S で下書き一つをメモリ上に一時退避する。
// スラッシュコマンドの実行中は InputPrompt がアンマウントされ、その間も下書きを維持して実行後に戻す必要があるため、退避先は InputPrompt の内側ではなくバッファーのそばに置く。
export function usePromptStash({
  buffer,
  bufferRef,
}: UsePromptStashOptions): PromptStashState {
  const { isInputActive, conversationKey } = useUIState();
  const [state, dispatch] = useReducer(stashReducer, initialStashState);

  // Read state through a ref so the callbacks keep a stable identity: they feed
  // InputPrompt's handleSubmitAndClear dependency array, which would otherwise
  // rebuild every frame.
  // 参照経由で状態を読み、コールバックの参照を一定に保つ。
  // InputPrompt の handleSubmitAndClear の依存配列に渡すため、そうしないと毎フレーム作り直される。
  const stateRef = useRef(state);
  stateRef.current = state;

  const toggleStash = useCallback((): StashToggleResult => {
    const live = bufferRef.current ?? buffer;
    if (!isComposerEmpty(live)) {
      dispatch({ type: 'push', snapshot: live.getSnapshot() });
      live.setText('');
      if (persistentState.get('promptStashHintShown') !== true) {
        persistentState.set('promptStashHintShown', true);
      }
      return 'push';
    }
    if (stateRef.current.snapshot) {
      live.restoreSnapshot(stateRef.current.snapshot);
      dispatch({ type: 'pop' });
      return 'pop';
    }
    return 'noop';
  }, [buffer, bufferRef]);

  const markRestorePending = useCallback(() => {
    dispatch({ type: 'armRestore' });
  }, []);

  useEffect(() => {
    const { snapshot, restorePending } = state;
    if (!restorePending || !snapshot) return;
    // Keep the flag armed while the composer is down (slash command in flight);
    // the restore happens when input reactivates.
    // スラッシュコマンドの実行中で入力欄が表示されない間は予約を維持し、入力が再開されたときに復元する。
    if (!isInputActive) return;
    const live = bufferRef.current;
    if (!live) return;
    if (isComposerEmpty(live)) {
      live.restoreSnapshot(snapshot);
      dispatch({ type: 'pop' });
    } else {
      // The user started a new draft — abandon this attempt, keep the stash.
      // ユーザーが新しい下書きを始めたので、今回の復元は中止し、退避した内容は保持する。
      dispatch({ type: 'consumeRestore' });
    }
  }, [state, isInputActive, bufferRef]);

  const previousConversationKeyRef = useRef(conversationKey);
  useEffect(() => {
    if (previousConversationKeyRef.current === conversationKey) return;
    previousConversationKeyRef.current = conversationKey;
    dispatch({ type: 'reset' });
  }, [conversationKey]);

  const previousLengthRef = useRef(buffer.text.length);
  const peakLengthRef = useRef(buffer.text.length);
  useEffect(() => {
    const length = buffer.text.length;
    const previousLength = previousLengthRef.current;
    const peakLength = peakLengthRef.current;
    previousLengthRef.current = length;

    if (length > peakLength) {
      peakLengthRef.current = length;
      return;
    }
    if (length === 0) {
      peakLengthRef.current = 0;
      return;
    }
    const clearedSubstantialDraft =
      peakLength >= HINT_PEAK_LENGTH && length <= HINT_REMAINING_LENGTH;
    // A single-step wipe (ctrl+u, esc esc) is a deliberate discard, not the
    // hesitant backspacing the hint is meant to catch.
    // Ctrl+U や Esc の 2 回押しによる一括消去は意図的な破棄なので、少しずつ消しているときに出す案内の対象から外す。
    const wasSingleStepClear =
      previousLength >= HINT_PEAK_LENGTH && length <= HINT_REMAINING_LENGTH;
    if (!clearedSubstantialDraft || wasSingleStepClear) return;
    peakLengthRef.current = length;
    if (persistentState.get('promptStashHintShown') === true) return;
    persistentState.set('promptStashHintShown', true);
    appEvents.emit(AppEvent.TransientMessage, {
      id: 'prompt-stash-hint',
      message: 'Tip: press ctrl+s to stash your draft and bring it back later.',
      type: TransientMessageType.Hint,
    });
  }, [buffer.text]);

  return useMemo(
    () => ({
      hasStash: state.snapshot !== null,
      toggleStash,
      markRestorePending,
    }),
    [state.snapshot, toggleStash, markRestorePending],
  );
}
