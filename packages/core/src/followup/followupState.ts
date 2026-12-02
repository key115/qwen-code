/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Shared Follow-up Suggestions State Logic
 *
 * Framework-agnostic state management for prompt suggestions,
 * used by the CLI (Ink) follow-up hook; Web Shell's daemon followup hook
 * maintains its own copy.
 */

/**
 * State for prompt suggestion display.
 *
 * 日本語
 * プロンプト候補を表示するための状態です。
 */
export interface FollowupState {
  /** Current suggestion text （現在の候補のテキストです。） */
  suggestion: string | null;
  /** Whether to show suggestion （候補を表示するかどうかを示します。） */
  isVisible: boolean;
  /** Timestamp when suggestion was shown (for telemetry) （候補を表示した時刻です。テレメトリーで使用します。） */
  shownAt: number;
}

/** Initial empty state （何も設定されていない初期状態です。） */
export const INITIAL_FOLLOWUP_STATE: Readonly<FollowupState> = Object.freeze({
  suggestion: null,
  isVisible: false,
  shownAt: 0,
});

// ---------------------------------------------------------------------------
// Framework-agnostic controller
// ---------------------------------------------------------------------------
//
// 日本語
// 特定のフレームワークに依存しないコントローラーです。

/** Delay before showing suggestion after response completes （応答が完了してから候補を表示するまでの待ち時間です。） */
const SUGGESTION_DELAY_MS = 300;
/** Debounce lock duration to prevent rapid-fire accepts （採用操作の連打を防ぐため、デバウンスでロックする時間です。） */
const ACCEPT_DEBOUNCE_MS = 100;

/**
 * Options for creating a followup controller
 *
 * 日本語
 * フォローアップのコントローラーを作るときのオプションです。
 */
export interface FollowupControllerOptions {
  /** Whether the feature is enabled (checked when setting suggestion) （機能の有効状態です。候補を設定するときに確認します。） */
  enabled?: boolean;
  /** Called whenever the internal state changes （内部状態が変わるたびに呼び出されます。） */
  onStateChange: (state: FollowupState) => void;
  /**
   * Returns the current onAccept callback.
   * A getter is used so the controller always invokes the latest callback
   * without requiring re-creation when the callback reference changes.
   *
   * 日本語
   * 現在の onAccept コールバックを返します。
   * ゲッターを使うため、コールバックの参照が変わってもコントローラーを作り直さず、常に最新のものを呼び出せます。
   */
  getOnAccept?: () => ((text: string) => void) | undefined;
  /**
   * Called when a suggestion outcome is determined (accepted or ignored).
   * Used for telemetry. Note: 'suppressed' outcomes are logged separately
   * at the generation site, not through this callback.
   *
   * 日本語
   * 候補を採用したか無視したかが確定したときに呼び出され、テレメトリーに使われます。
   * 'suppressed' の結果はこのコールバックに渡さず、候補を生成した箇所で別途記録します。
   */
  onOutcome?: (params: {
    outcome: 'accepted' | 'ignored';
    accept_method?: 'tab' | 'enter' | 'right';
    /**
     * Whether the accepted text came from the live controller suggestion or
     * from `fallbackText` (no live suggestion — e.g. type-then-delete or
     * within the show delay). Lets analytics distinguish the two, since a
     * fallback accept reports `time_ms: 0` (it was never shown via the timer).
     *
     * 日本語
     * 採用したテキストがコントローラーの現在の候補から来たか、fallbackText から来たかを示します。
     * 入力後に消去したときや表示までの待ち時間中など、現在の候補がない場合にフォールバックします。
     * フォールバックはタイマーによって表示していないため time_ms: 0 を報告します。この区別を分析で使用します。
     */
    accept_source?: 'live' | 'fallback';
    time_ms: number;
    suggestion_length: number;
  }) => void;
}

/**
 * Actions returned by createFollowupController.
 * These are stable (never change identity) and safe to call from any context.
 *
 * 日本語
 * createFollowupController が返す操作です。
 * 参照は変わらず、どのコンテキストからも呼び出せます。
 */
export interface FollowupControllerActions {
  /** Set suggestion text (with delayed show). Null clears immediately. （候補テキストを設定し、時間をおいて表示します。null を渡すとすぐに消去します。） */
  setSuggestion: (text: string | null) => void;
  /**
   * Accept the current suggestion and invoke onAccept callback.
   *
   * When the controller has no live suggestion (e.g. still within the show
   * delay, or dismissed after type-then-delete while the placeholder text is
   * still available), pass `fallbackText` so the accept — including telemetry —
   * is logged instead of silently bypassing this path.
   *
   * 日本語
   * 現在の候補を採用し、onAccept コールバックを呼び出します。
   * 表示までの待ち時間中や、入力後に消去して候補が非表示になってもプレースホルダーが残る場合など、現在の候補がなければ fallbackText を渡します。
   * この経路で採用を処理し、テレメトリーも記録できます。
   */
  accept: (
    method?: 'tab' | 'enter' | 'right',
    options?: { skipOnAccept?: boolean; fallbackText?: string },
  ) => void;
  /** Dismiss/clear suggestion （候補を非表示にして消去します。） */
  dismiss: () => void;
  /** Hard-clear all state and timers （すべての状態とタイマーを強制的に消去します。） */
  clear: () => void;
  /** Clean up timers — call on unmount （タイマーを後片付けします。アンマウント時に呼び出します。） */
  cleanup: () => void;
}

/**
 * Creates a framework-agnostic followup suggestion controller.
 *
 * Encapsulates timer management, accept debounce, and state transitions so
 * that React hooks only need thin wrappers around `useState` + this
 * controller.
 *
 * 日本語
 * 特定のフレームワークに依存しないフォローアップ候補のコントローラーを作ります。
 * タイマーの管理、採用のデバウンス、状態遷移をまとめて扱います。React のフックでは、useState とこのコントローラーをつなぐ簡単な処理だけで済みます。
 */
export function createFollowupController(
  options: FollowupControllerOptions,
): FollowupControllerActions {
  const { enabled = true, onStateChange, getOnAccept, onOutcome } = options;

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

  const setSuggestion = (text: string | null): void => {
    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }

    if (!text) {
      applyState(INITIAL_FOLLOWUP_STATE);
      return;
    }

    // Only schedule new suggestions when enabled
    //
    // 日本語
    // 有効な場合に限って新しい候補の表示を予約します。
    if (!enabled) {
      return;
    }

    timeoutId = setTimeout(() => {
      applyState({ suggestion: text, isVisible: true, shownAt: Date.now() });
    }, SUGGESTION_DELAY_MS);
  };

  const accept = (
    method?: 'tab' | 'enter' | 'right',
    options?: { skipOnAccept?: boolean; fallbackText?: string },
  ): void => {
    if (accepting) {
      return;
    }

    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }

    accepting = true;

    const accept_source: 'live' | 'fallback' = currentState.suggestion
      ? 'live'
      : 'fallback';
    const text = currentState.suggestion ?? options?.fallbackText ?? null;
    const { shownAt } = currentState;
    if (!text) {
      accepting = false;
      return;
    }

    try {
      onOutcome?.({
        outcome: 'accepted',
        accept_method: method,
        accept_source,
        time_ms: shownAt > 0 ? Date.now() - shownAt : 0,
        suggestion_length: text.length,
      });
    } catch (e: unknown) {
      // eslint-disable-next-line no-console
      console.error('[followup] onOutcome callback threw:', e);
    }

    applyState(INITIAL_FOLLOWUP_STATE);

    queueMicrotask(() => {
      try {
        if (!options?.skipOnAccept) {
          getOnAccept?.()?.(text);
        }
      } catch (error: unknown) {
        // eslint-disable-next-line no-console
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

  const dismiss = (): void => {
    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }

    // Skip if already cleared (e.g., accept already ran)
    //
    // 日本語
    // 採用済みなど、すでに候補が消去されている場合は何もしません。
    if (!currentState.isVisible && !currentState.suggestion) {
      return;
    }

    // Log ignored outcome if a suggestion was visible
    //
    // 日本語
    // 候補を表示していた場合は、無視された結果を記録します。
    if (currentState.isVisible && currentState.suggestion) {
      try {
        onOutcome?.({
          outcome: 'ignored',
          time_ms:
            currentState.shownAt > 0 ? Date.now() - currentState.shownAt : 0,
          suggestion_length: currentState.suggestion.length,
        });
      } catch (e: unknown) {
        // eslint-disable-next-line no-console
        console.error('[followup] onOutcome callback threw:', e);
      }
    }

    applyState(INITIAL_FOLLOWUP_STATE);
  };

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
