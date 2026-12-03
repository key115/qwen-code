/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ターン終了後に daemon がプッシュしてくる「次の入力候補」
// （followup suggestion、入力欄に薄く表示されるゴーストテキスト）を Web Shell の入力欄へつなぐフック。
// - 入力源: トランスクリプトストアの lastFollowupSuggestion と、./followupSidechannel.ts の
//   サイドチャネル（どちらも DaemonSessionProvider が更新する）。
// - 表示制御: このファイル内の createDaemonFollowupController()（表示遅延・受理・却下・計測）。
// - 利用元: App.tsx と components/ChatPane.tsx が呼び、戻り値を ChatEditor に渡す。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSyncExternalStore } from 'react';
import {
  useDaemonConnection,
  useDaemonTranscriptStore,
} from './session/DaemonSessionProvider.js';
import {
  clearSidechannelFollowupSuggestion,
  getSidechannelFollowupSuggestion,
  subscribeSidechannelFollowupSuggestion,
} from './followupSidechannel.js';

// 【補足】SUGGESTION_DELAY_MS: 候補を受け取ってから表示するまでの遅延（ちらつき防止）。
// ACCEPT_DEBOUNCE_MS: 受理後、次の受理を受け付けるまでの間隔（キー連打による二重受理の防止）。
const SUGGESTION_DELAY_MS = 300;
const ACCEPT_DEBOUNCE_MS = 100;

// 【補足】入力欄に渡す表示状態。shownAt は表示開始時刻（ミリ秒）で、受理/無視までの時間計測に使う。
export interface FollowupState {
  suggestion: string | null;
  isVisible: boolean;
  shownAt: number;
}

const INITIAL_FOLLOWUP_STATE: Readonly<FollowupState> = Object.freeze({
  suggestion: null,
  isVisible: false,
  shownAt: 0,
});

// 【補足】フックのオプション。
// - enabled: false なら候補を表示しない（既定 true）。
// - onAccept: 候補が受理されたときに候補テキストを受け取るコールバック（入力欄への反映や送信）。
// - onOutcome: 受理/無視の結果と表示時間・文字数を通知するコールバック（テレメトリ用途）【推測】。
//   `'tab' | 'enter' | 'right'` は文字列リテラルのユニオン型で、Java の enum に近い役割を持つ。
export interface UseDaemonFollowupSuggestionOptions {
  enabled?: boolean;
  onAccept?: (suggestion: string) => void;
  onOutcome?: (params: {
    outcome: 'accepted' | 'ignored';
    accept_method?: 'tab' | 'enter' | 'right';
    time_ms: number;
    suggestion_length: number;
  }) => void;
}

interface DaemonFollowupController {
  setSuggestion: (text: string | null) => void;
  accept: (
    method?: 'tab' | 'enter' | 'right',
    options?: { skipOnAccept?: boolean },
  ) => void;
  dismiss: () => void;
  clear: () => void;
  cleanup: () => void;
}

// 【補足】トランスクリプトストアにキャッシュされた候補を消す。ストアの型定義には
// clearFollowupSuggestion が無い可能性があるため、交差型（`&`）でメソッドを任意として付け足し、
// `?.()` で「存在すれば呼ぶ」形にしている（ダックタイピング的な安全呼び出し）。
function clearStoreFollowupSuggestion(
  store: ReturnType<typeof useDaemonTranscriptStore>,
): void {
  const maybeStore = store as typeof store & {
    clearFollowupSuggestion?: () => void;
  };
  maybeStore.clearFollowupSuggestion?.();
}

// 【補足】候補表示の状態機械を、React に依存しない素の関数 + クロージャで実装したもの。
// クラスの代わりにローカル変数（currentState, timeoutId, accepting 等）をクロージャで保持し、
// 操作関数をまとめたオブジェクトを返す（Java でいう private フィールドを持つ匿名クラスに近い）。
// 状態が変わるたびに onStateChange（フック側では React の setState）を呼ぶ。
// getOnAccept/getOnOutcome は関数で受け取り、呼び出し時点の最新コールバックを参照できるようにする。
function createDaemonFollowupController(options: {
  enabled?: boolean;
  onStateChange: (state: FollowupState) => void;
  getOnAccept: () => ((suggestion: string) => void) | undefined;
  getOnOutcome: () => UseDaemonFollowupSuggestionOptions['onOutcome'];
}): DaemonFollowupController {
  const { enabled = true, onStateChange, getOnAccept, getOnOutcome } = options;
  let currentState: FollowupState = INITIAL_FOLLOWUP_STATE;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let accepting = false;
  let acceptTimeoutId: ReturnType<typeof setTimeout> | null = null;

  function applyState(next: FollowupState): void {
    currentState = next;
    onStateChange(next);
  }

  function clearTimers(): void {
    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    if (acceptTimeoutId) {
      clearTimeout(acceptTimeoutId);
      acceptTimeoutId = null;
    }
  }

  // 【補足】候補を設定する。null/空なら即座に非表示へ。有効なら SUGGESTION_DELAY_MS 後に表示する
  // （その間に新しい候補が来れば前の予約は取り消される）。
  const setSuggestion = (text: string | null): void => {
    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    if (!text) {
      applyState(INITIAL_FOLLOWUP_STATE);
      return;
    }
    if (!enabled) return;
    timeoutId = setTimeout(() => {
      applyState({ suggestion: text, isVisible: true, shownAt: Date.now() });
    }, SUGGESTION_DELAY_MS);
  };

  // 【補足】表示中の候補を受理する。
  // 1. accepting フラグで多重受理を防ぐ（ACCEPT_DEBOUNCE_MS 後に解除）。
  // 2. onOutcome に 'accepted' と受理方法・表示時間を通知（例外はログのみで握りつぶす）。
  // 3. 表示状態を初期化した後、queueMicrotask で onAccept を呼ぶ。マイクロタスクにすることで
  //    現在の同期処理（キー入力ハンドラ等）が終わってから入力欄への反映を行う。
  //    skipOnAccept 指定時は onAccept を呼ばない（呼び出し側が自前で反映する場合）。
  const accept = (
    method?: 'tab' | 'enter' | 'right',
    options?: { skipOnAccept?: boolean },
  ): void => {
    if (accepting) return;
    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    accepting = true;

    const text = currentState.suggestion;
    const { shownAt } = currentState;
    if (!text) {
      accepting = false;
      return;
    }

    try {
      getOnOutcome()?.({
        outcome: 'accepted',
        accept_method: method,
        time_ms: shownAt > 0 ? Date.now() - shownAt : 0,
        suggestion_length: text.length,
      });
    } catch (error: unknown) {
      console.error('[followup] onOutcome callback threw:', error);
    }

    applyState(INITIAL_FOLLOWUP_STATE);

    queueMicrotask(() => {
      try {
        if (!options?.skipOnAccept) {
          getOnAccept()?.(text);
        }
      } catch (error: unknown) {
        console.error('[followup] onAccept callback threw:', error);
      } finally {
        if (acceptTimeoutId) {
          clearTimeout(acceptTimeoutId);
        }
        acceptTimeoutId = setTimeout(() => {
          accepting = false;
        }, ACCEPT_DEBOUNCE_MS);
      }
    });
  };

  // 【補足】候補を却下する。実際に表示中だった場合だけ 'ignored' を通知する
  // （表示待ちの段階で消された場合は計測対象にしない）。
  const dismiss = (): void => {
    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    if (!currentState.isVisible && !currentState.suggestion) return;
    if (currentState.isVisible && currentState.suggestion) {
      try {
        getOnOutcome()?.({
          outcome: 'ignored',
          time_ms:
            currentState.shownAt > 0 ? Date.now() - currentState.shownAt : 0,
          suggestion_length: currentState.suggestion.length,
        });
      } catch (error: unknown) {
        console.error('[followup] onOutcome callback threw:', error);
      }
    }
    applyState(INITIAL_FOLLOWUP_STATE);
  };

  // 【補足】clear は計測通知なしで即座に初期状態へ戻す。cleanup はタイマー解除のみで状態は
  // 通知しない（アンマウント時など、setState を呼ぶべきでない場面用）。
  const clear = (): void => {
    clearTimers();
    accepting = false;
    applyState(INITIAL_FOLLOWUP_STATE);
  };

  const cleanup = (): void => {
    clearTimers();
    accepting = false;
  };

  return { setSuggestion, accept, dismiss, clear, cleanup };
}

export interface UseDaemonFollowupSuggestionReturn {
  /**
   * Current follow-up suggestion display state — pass directly to
   * `<ChatEditor followupState={...} />`. Reflects the controller's
   * post-debounce visible state, not the raw daemon push.
   *
   * 日本語
   * 現在のフォローアップ候補の表示状態。`<ChatEditor followupState={...} />` にそのまま渡す。
   * daemon から届いた生の値ではなく、コントローラーの遅延処理後の表示状態を反映する。
   */
  followupState: FollowupState;
  /**
   * Accept the visible suggestion. Wire to
   * `<ChatEditor onAcceptFollowup={...} />`.
   * Calls the underlying controller's accept (which invokes the
   * consumer-provided `onAccept` from options) AND clears the daemon
   * store's `lastFollowupSuggestion` so the same suggestion does not
   * re-push into the controller on the next render.
   *
   * 日本語
   * 表示中の候補を受理する。`<ChatEditor onAcceptFollowup={...} />` に接続する。
   * 内部コントローラーの accept（オプションで渡した `onAccept` を呼ぶ）を実行し、さらに
   * daemon ストアの `lastFollowupSuggestion` を消して、次のレンダーで同じ候補が
   * コントローラーに再投入されないようにする。
   */
  onAcceptFollowup: (
    method?: 'tab' | 'enter' | 'right',
    options?: { skipOnAccept?: boolean },
  ) => void;
  /**
   * Dismiss the visible suggestion. Wire to
   * `<ChatEditor onDismissFollowup={...} />`.
   * Same store-clear semantics as `onAcceptFollowup`.
   *
   * 日本語
   * 表示中の候補を却下する。`<ChatEditor onDismissFollowup={...} />` に接続する。
   * ストアを消す挙動は `onAcceptFollowup` と同じ。
   */
  onDismissFollowup: () => void;
  /**
   * Explicit invalidation hook. Adapters call this just before invoking
   * `actions.sendPrompt(...)` so the prior turn's ghost-text disappears
   * synchronously — no wire round-trip needed (the daemon does not
   * emit a "suggestion cleared" event on prompt boundaries; clients
   * self-invalidate).
   *
   * 日本語
   * 明示的な無効化フック。アダプターは `actions.sendPrompt(...)` を呼ぶ直前にこれを呼び、
   * 前のターンのゴーストテキストを同期的に消す。通信の往復は不要（daemon はプロンプトの
   * 区切りで「候補クリア」イベントを送らないので、クライアント側で自ら無効化する）。
   */
  clear: () => void;
}

/**
 * Wire the daemon's server-pushed `followup_suggestion` event into the
 * Web Shell's composer. Consumers:
 *
 *   1. Render `<ChatEditor followupState={...} onAcceptFollowup={...}
 *      onDismissFollowup={...} />` with the three values returned here.
 *      `ChatEditor` declares exactly these three props, typed from this
 *      interface; `ChatPane` and `App` are the two in-tree hosts that call
 *      this hook and thread them down.
 *   2. Call `clear()` from the hook just before `actions.sendPrompt(...)`
 *      so the prior turn's ghost-text disappears immediately.
 *
 * The hook subscribes to daemon follow-up sidechannels and drives a
 * daemon-local accept/dismiss controller. The controller is the source
 * of truth for what the input renders; the store/sidechannel is the
 * source of truth for what the daemon last sent for this session.
 *
 * Wiring `onAccept` and `onOutcome` propagates straight to the
 * daemon-local controller.
 *
 * Must be called within a `<DaemonSessionProvider>` — throws via
 * `useDaemonTranscriptStore` otherwise.
 *
 * 日本語
 * daemon がサーバー側からプッシュする `followup_suggestion` イベントを Web Shell の入力欄
 * （コンポーザー）へつなぐ。利用側は次のようにする:
 *
 *   1. ここで返される 3 つの値を使って `<ChatEditor followupState={...} onAcceptFollowup={...}
 *      onDismissFollowup={...} />` を描画する。`ChatEditor` はちょうどこの 3 つの props を、
 *      このインターフェースから型付けして宣言している。このフックを呼んで値を下へ渡している
 *      ツリー内のホストは `ChatPane` と `App` の 2 つ。
 *   2. `actions.sendPrompt(...)` の直前にフックの `clear()` を呼び、前のターンの
 *      ゴーストテキストを即座に消す。
 *
 * このフックは daemon のフォローアップ用サイドチャネルを購読し、daemon ローカルの
 * 受理/却下コントローラーを駆動する。入力欄に何を描画するかの信頼できる情報源（source of truth）は
 * コントローラーであり、このセッションに daemon が最後に送ったものの情報源はストア/サイドチャネルである。
 *
 * `onAccept` と `onOutcome` を渡すと、そのまま daemon ローカルのコントローラーへ伝わる。
 *
 * `<DaemonSessionProvider>` の内側で呼ぶ必要がある。そうでなければ
 * `useDaemonTranscriptStore` が例外を投げる。
 */
export function useDaemonFollowupSuggestion(
  opts: UseDaemonFollowupSuggestionOptions = {},
): UseDaemonFollowupSuggestionReturn {
  const { enabled = true, onAccept, onOutcome } = opts;
  const store = useDaemonTranscriptStore();
  const sessionId = useDaemonConnection().sessionId;
  const [state, setState] = useState<FollowupState>(INITIAL_FOLLOWUP_STATE);
  const onAcceptRef = useRef(onAccept);
  onAcceptRef.current = onAccept;
  const onOutcomeRef = useRef(onOutcome);
  onOutcomeRef.current = onOutcome;
  // 【補足】候補の入力源は 2 つ。ストアの lastFollowupSuggestion（トランスクリプトの reducer 経由）と、
  // グローバルなサイドチャネル（生イベントを直接 publish したもの）。サイドチャネルの値が現在の
  // セッションのものであればそちらを優先し、そうでなければストアの値を使う。
  const lastFollowupSuggestion = useSyncExternalStore(
    store.subscribe,
    () => store.getSnapshot().lastFollowupSuggestion,
    () => store.getSnapshot().lastFollowupSuggestion,
  );
  const sidechannelFollowupSuggestion = useSyncExternalStore(
    subscribeSidechannelFollowupSuggestion,
    getSidechannelFollowupSuggestion,
    getSidechannelFollowupSuggestion,
  );
  const activeFollowupSuggestion =
    sidechannelFollowupSuggestion?.sessionId === sessionId
      ? sidechannelFollowupSuggestion
      : lastFollowupSuggestion;

  // 【補足】コントローラーは enabled が変わったときだけ作り直す（useMemo）。
  // 下の effect で、無効化時はクリアし、作り直し・アンマウント時は旧コントローラーのタイマーを解除する。
  const controller = useMemo(
    () =>
      createDaemonFollowupController({
        enabled,
        onStateChange: setState,
        getOnAccept: () => onAcceptRef.current,
        getOnOutcome: () => onOutcomeRef.current,
      }),
    [enabled],
  );
  const { setSuggestion } = controller;

  useEffect(() => {
    if (!enabled) {
      controller.clear();
    }
    return () => controller.cleanup();
  }, [controller, enabled]);

  // Push the store's latest suggestion into the controller exactly once
  // per (promptId, suggestion) pair. Tracking the last-pushed promptId
  // is what prevents the effect from re-pushing the same suggestion
  // after the user dismisses it locally — `dismiss` clears the
  // controller's React state, which would otherwise re-trigger this
  // effect on the next render and re-show the suggestion.
  //
  // 日本語
  // ストアの最新候補を、(promptId, suggestion) の組ごとにちょうど 1 回だけコントローラーへ投入する。
  // 最後に投入した promptId を追跡していることで、ユーザーがローカルで却下した後に同じ候補を
  // 再投入するのを防いでいる — `dismiss` はコントローラーの React state を消すので、そうしないと
  // 次のレンダーでこの effect が再実行されて候補が再表示されてしまう。
  const lastPushedPromptIdRef = useRef<string | undefined>(undefined);
  const previousSessionIdRef = useRef<string | undefined>(sessionId);
  useEffect(() => {
    const previousSessionId = previousSessionIdRef.current;
    previousSessionIdRef.current = sessionId;
    const sessionChanged =
      previousSessionId !== undefined &&
      sessionId !== undefined &&
      previousSessionId !== sessionId;
    if (!sessionChanged) return;
    // Session switches should drop the old local display and global
    // sidechannel value, but not the transcript store: the provider resets
    // that store for the new session, and it may already contain the new
    // session's own follow-up suggestion.
    // セッション切り替え時は、古いローカル表示とグローバルなサイドチャネルの値は捨てるが、
    // トランスクリプトストアは消さない。ストアはプロバイダーが新セッション用にリセットしており、
    // すでに新セッション自身のフォローアップ候補を含んでいる可能性があるため。
    controller.clear();
    clearSidechannelFollowupSuggestion();
    lastPushedPromptIdRef.current = undefined;
  }, [controller, sessionId]);

  // 【補足】有効な候補の promptId が前回投入時と異なるときだけコントローラーへ渡す
  // （候補が消えた＝undefined の場合は null を渡して非表示にする）。
  useEffect(() => {
    const nextPromptId = activeFollowupSuggestion?.promptId;
    if (nextPromptId === lastPushedPromptIdRef.current) return;
    lastPushedPromptIdRef.current = nextPromptId;
    setSuggestion(activeFollowupSuggestion?.suggestion ?? null);
  }, [activeFollowupSuggestion, setSuggestion]);

  const clear = useCallback(() => {
    // Clear local controller state immediately (no debounce) — the
    // user is about to type, so a 300ms-delayed display would be
    // jarring.
    // ローカルのコントローラー状態を（遅延なしで）即座に消す — ユーザーはこれから
    // 入力するところなので、300ms 遅れて表示が変わると違和感がある。
    controller.clear();
    // Drop the store's cached suggestion so the effect doesn't re-push
    // it. Also so that a reconnecting peer client doesn't see a stale
    // suggestion in the SDK reducer's sidechannel.
    // ストアにキャッシュされた候補を捨て、effect が再投入しないようにする。また、
    // 再接続してきた他のクライアントが SDK の reducer のサイドチャネルで古い候補を
    // 見ないようにするためでもある。
    clearStoreFollowupSuggestion(store);
    clearSidechannelFollowupSuggestion();
    lastPushedPromptIdRef.current = undefined;
  }, [controller, store]);

  const onAcceptFollowup = useCallback(
    (
      method?: 'tab' | 'enter' | 'right',
      options?: { skipOnAccept?: boolean },
    ) => {
      controller.accept(method, options);
      // Same invalidation rationale as `clear` — once the suggestion is
      // consumed, the store should not redeliver it.
      // `clear` と同じ無効化の理由 — 候補が使われた後は、ストアがそれを再配信すべきではない。
      clearStoreFollowupSuggestion(store);
      clearSidechannelFollowupSuggestion();
      lastPushedPromptIdRef.current = undefined;
    },
    [controller, store],
  );

  const onDismissFollowup = useCallback(() => {
    controller.dismiss();
    clearStoreFollowupSuggestion(store);
    clearSidechannelFollowupSuggestion();
    lastPushedPromptIdRef.current = undefined;
  }, [controller, store]);

  // 【補足】戻り値オブジェクトを useMemo で安定させ、利用側の props 比較による不要な再レンダーを避ける。
  return useMemo(
    () => ({
      followupState: state,
      onAcceptFollowup,
      onDismissFollowup,
      clear,
    }),
    [state, onAcceptFollowup, onDismissFollowup, clear],
  );
}
