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

// 【補足】このファイルの役割: Ctrl+S で入力中の下書きを一時退避（stash）し、もう一度 Ctrl+S で取り出す機能のフック。
// Git の stash に似た発想で、書きかけのプロンプトを残したまま別の質問をしたいときに使う。
// - 呼び出し元: packages/harness/cli/src/ui/contexts/InputStateProvider.tsx（InputPrompt より外側で保持する）。
//   packages/harness/cli/src/ui/components/InputPrompt.tsx が toggleStash() と、
//   スラッシュコマンド送信時に markRestorePending()（「終わったら下書きを戻して」の予約）を呼ぶ。
// - 退避先はメモリ上の 1 枠だけ（ファイルには保存しない）。会話が切り替わると破棄する。
// - 「一度だけ Ctrl+S を案内する」ヒントの表示済みフラグは persistentState（ディスクに永続化される小さな状態）に保存する。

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

// 【補足】snapshot: 退避中の下書き（テキストとカーソル位置などのスナップショット）。null なら未退避。
// restorePending: 入力欄が再び有効になったら自動で戻す予約が入っているか。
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
// 【補足】各アクションの意味: push=退避、pop=取り出し完了、reset=会話切り替えで破棄、
// armRestore=自動復元を予約（退避が無ければ無視）、consumeRestore=予約だけ消して退避内容は残す。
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

  // 【補足】Ctrl+S の処理。入力欄に文字があれば退避して空にする（push）。空で退避があれば復元する（pop）。
  // どちらでもなければ noop。一度退避を使ったら案内ヒントはもう不要なので表示済みにする。
  // `bufferRef.current ?? buffer` は「最新のバッファーがあればそれを、なければ引数の buffer を使う」の意味。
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

  // 【補足】自動復元の effect。予約があり、入力欄が有効で、入力欄が空なら退避内容を戻す。
  // 入力欄に既に別の文字があれば、上書きせず予約だけ取り消す（退避内容は次の Ctrl+S で取り出せる）。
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

  // 【補足】conversationKey（会話の識別子）が変わった＝別の会話に切り替わったら、古い会話の下書きを持ち越さないよう破棄する。
  // 初回レンダーでは変化とみなさないよう、前回値を ref で比較している。
  const previousConversationKeyRef = useRef(conversationKey);
  useEffect(() => {
    if (previousConversationKeyRef.current === conversationKey) return;
    previousConversationKeyRef.current = conversationKey;
    dispatch({ type: 'reset' });
  }, [conversationKey]);

  // 【補足】一度だけ Ctrl+S を案内するための監視。具体例:
  //   - 30 文字書いて Backspace で 1 文字ずつ 4 文字まで消した → 「別の質問のために消している」とみなし案内を出す。
  //   - 30 文字を Ctrl+U で一気に消した → 意図的な破棄とみなし案内しない。
  // peakLength はこれまでの最大長、previousLength は直前の長さ。空になったら最大長をリセットする。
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

  // 【補足】戻り値オブジェクトを useMemo で安定させ、利用側の不要な再描画や依存配列の変化を防ぐ。
  return useMemo(
    () => ({
      hasStash: state.snapshot !== null,
      toggleStash,
      markRestorePending,
    }),
    [state.snapshot, toggleStash, markRestorePending],
  );
}
