/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Prompt Suggestion Hook for CLI
 *
 * Thin React wrapper around the framework-agnostic controller from core.
 */

// 【補足】このファイルの役割（上のヘッダーコメントの訳を兼ねる）: CLI 用のプロンプト提案（フォローアップ提案）フック。
// コアにあるフレームワーク非依存のコントローラー（createFollowupController）を包む薄い React ラッパー。
// 「モデル応答の後、次にユーザーが入力しそうな文を入力欄にゴースト表示し、Tab / Enter / → で確定できる」機能の
// 状態（表示中か、提案テキスト、表示時刻など）を React の state に同期し、確定／無視の結果をテレメトリに記録する。
// 主な呼び出し元: ui/components/InputPrompt.tsx、ui/opentui/input-prompt.tsx。
import { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import {
  INITIAL_FOLLOWUP_STATE,
  createFollowupController,
  logPromptSuggestion,
  PromptSuggestionEvent,
} from '@qwen-code/qwen-code-core';
import type { FollowupState, Config } from '@qwen-code/qwen-code-core';

// Re-export for consumers that import from here
// ここから import する利用側のために再エクスポートする。
export type { FollowupState } from '@qwen-code/qwen-code-core';

/**
 * Options for the hook
 * （フックのオプション）
 */
export interface UseFollowupSuggestionsOptions {
  /** Whether the feature is enabled （機能が有効かどうか） */
  enabled?: boolean;
  /** Callback when suggestion is accepted （提案が確定されたときのコールバック） */
  onAccept?: (suggestion: string) => void;
  /** Config for telemetry logging （テレメトリ記録用の Config） */
  config?: Config;
  /** Whether the terminal is focused (for telemetry) （端末にフォーカスがあるか。テレメトリ用） */
  isFocused?: boolean;
}

/**
 * Result returned by the hook
 * （フックの戻り値）
 */
export interface UseFollowupSuggestionsReturn {
  /** Current state （現在の状態） */
  state: FollowupState;
  /** Set suggestion text (called by parent component) （提案テキストを設定する。親コンポーネントから呼ばれる） */
  setSuggestion: (text: string | null) => void;
  /** Accept the current suggestion （現在の提案を確定する） */
  accept: (
    method?: 'tab' | 'enter' | 'right',
    options?: { skipOnAccept?: boolean; fallbackText?: string },
  ) => void;
  /** Dismiss the current suggestion （現在の提案を却下する） */
  dismiss: () => void;
  /** Clear all state （すべての状態をクリアする） */
  clear: () => void;
  /**
   * Notify that the user typed while suggestion was visible.
   * Call from the input handler on first keystroke.
   *
   * 日本語
   * 提案の表示中にユーザーが入力したことを通知する。
   * 入力ハンドラから最初のキー入力時に呼ぶ。
   */
  recordKeystroke: () => void;
}

/**
 * Hook for managing prompt suggestions in CLI.
 *
 * Delegates all timer/debounce/state logic to the shared
 * `createFollowupController` from core.
 *
 * 日本語
 * CLI でプロンプト提案を管理するフック。
 *
 * タイマー／デバウンス／状態のロジックはすべて、コアの共有 `createFollowupController` に委譲する。
 */
export function useFollowupSuggestionsCLI(
  options: UseFollowupSuggestionsOptions = {},
): UseFollowupSuggestionsReturn {
  const { enabled = true, onAccept, config, isFocused = true } = options;

  const [state, setState] = useState<FollowupState>(INITIAL_FOLLOWUP_STATE);

  // Keep mutable refs so the controller always sees the latest callbacks
  // コントローラーが常に最新のコールバックを参照できるよう、書き換え可能な ref に保持する。
  // 【補足】コントローラーは一度だけ生成されるので、生成時の onAccept をクロージャで捕まえると古くなる。
  // 毎レンダリングで ref.current を更新し、コントローラー側は getOnAccept() で最新値を読む。
  const onAcceptRef = useRef(onAccept);
  onAcceptRef.current = onAccept;
  const configRef = useRef(config);
  configRef.current = config;

  // Engagement tracking refs
  // エンゲージメント（ユーザーの反応）計測用の ref。
  // 【補足】firstKeystrokeAtRef: 提案表示後の最初のキー入力時刻、prevShownAtRef: 直近の提案の表示時刻、
  // wasFocusedWhenShownRef: 提案表示時に端末がフォーカスされていたか。
  const firstKeystrokeAtRef = useRef(0);
  const prevShownAtRef = useRef(0);
  const wasFocusedWhenShownRef = useRef(true);

  // Track when a new suggestion appears (in useEffect to avoid render-time side effects)
  // 新しい提案が表示されたタイミングを追跡する（レンダリング中の副作用を避けるため useEffect 内で行う）。
  useEffect(() => {
    if (state.shownAt > 0 && state.shownAt !== prevShownAtRef.current) {
      prevShownAtRef.current = state.shownAt;
      wasFocusedWhenShownRef.current = isFocused;
      firstKeystrokeAtRef.current = 0;
    } else if (state.shownAt === 0) {
      prevShownAtRef.current = 0;
    }
  }, [state.shownAt, isFocused]);

  const recordKeystroke = useCallback(() => {
    if (firstKeystrokeAtRef.current === 0 && state.isVisible) {
      firstKeystrokeAtRef.current = Date.now();
    }
  }, [state.isVisible]);

  // Telemetry callback from controller (accept/dismiss)
  // コントローラーから呼ばれるテレメトリ用コールバック（確定／却下）。
  // 【補足】PromptSuggestionEvent を組み立てて logPromptSuggestion で送信する。
  // `...(cond ? {a} : {b})` や `...(cond && {x})` はスプレッド構文で条件付きにプロパティを追加する書き方
  // （false をスプレッドしても何も追加されない）。
  const onOutcome = useCallback(
    (params: {
      outcome: 'accepted' | 'ignored';
      accept_method?: 'tab' | 'enter' | 'right';
      accept_source?: 'live' | 'fallback';
      time_ms: number;
      suggestion_length: number;
    }) => {
      const cfg = configRef.current;
      if (!cfg) return;
      logPromptSuggestion(
        cfg,
        new PromptSuggestionEvent({
          outcome: params.outcome,
          accept_method: params.accept_method,
          accept_source: params.accept_source,
          ...(params.outcome === 'accepted'
            ? { time_to_accept_ms: params.time_ms }
            : { time_to_ignore_ms: params.time_ms }),
          // Skip for fallback accepts: the suggestion was never shown via the
          // timer (shownAt stayed 0), so `prevShownAtRef` still holds a previous
          // suggestion's timestamp and the delta would be meaningless.
          //
          // 日本語
          // フォールバック経由の確定では記録しない: その提案はタイマー経由で一度も表示されておらず（shownAt は 0 のまま）、
          // `prevShownAtRef` は以前の提案のタイムスタンプを保持しているので、差分に意味がない。
          ...(params.accept_source !== 'fallback' &&
            firstKeystrokeAtRef.current > 0 &&
            prevShownAtRef.current > 0 && {
              time_to_first_keystroke_ms:
                firstKeystrokeAtRef.current - prevShownAtRef.current,
            }),
          suggestion_length: params.suggestion_length,
          similarity: params.outcome === 'accepted' ? 1.0 : 0.0,
          was_focused_when_shown: wasFocusedWhenShownRef.current,
        }),
      );
    },
    [],
  );

  // Create the controller once — it is stable across renders
  // コントローラーは一度だけ生成する（レンダリングをまたいで安定）。
  // 【補足】正確には enabled か onOutcome が変わったときだけ再生成される（onOutcome は依存なしの useCallback なので不変）。
  const controller = useMemo(
    () =>
      createFollowupController({
        enabled,
        onStateChange: setState,
        getOnAccept: () => onAcceptRef.current,
        onOutcome,
      }),
    [enabled, onOutcome],
  );

  // Clear state when disabled; clean up timers on unmount
  // 無効化されたら状態をクリアし、アンマウント時（およびコントローラー再生成時）にタイマーを片付ける。
  useEffect(() => {
    if (!enabled) {
      controller.clear();
    }
    return () => controller.cleanup();
  }, [controller, enabled]);

  return useMemo(
    () => ({
      state,
      setSuggestion: controller.setSuggestion,
      accept: controller.accept,
      dismiss: controller.dismiss,
      clear: controller.clear,
      recordKeystroke,
    }),
    [state, controller, recordKeystroke],
  );
}
