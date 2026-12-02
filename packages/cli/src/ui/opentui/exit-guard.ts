/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Two-press exit confirmation for the OpenTUI backend (ink parity).
 *
 * The ink tree never exits on a single Ctrl+C / Ctrl+D: the first press only
 * arms a confirmation window (`useDoublePress` + Footer "Press Ctrl+C again
 * to exit." hint, `CTRL_EXIT_PROMPT_DURATION_MS` in
 * `ui/utils/platformConstants.ts`), and only a second press inside that
 * window actually quits. The original OpenTUI backend exited on the first
 * press, losing unsent input and skipping the cleanup chain.
 *
 * This module is a framework-free state machine so the guard semantics can
 * be unit tested without the native renderer; `backend.tsx` drives it from
 * its keyboard handler and renders the hint in the footer.
 *
 * 日本語
 * OpenTUI バックエンド向けの「2 回押しで終了」確認（ink と同等の挙動）。
 *
 * ink のツリーは Ctrl+C / Ctrl+D を 1 回押しただけでは終了しない: 1 回目は確認用の
 * 時間枠（window）を開始するだけで（`useDoublePress` + フッターの
 * "Press Ctrl+C again to exit." のヒント、`ui/utils/platformConstants.ts` の
 * `CTRL_EXIT_PROMPT_DURATION_MS`）、その時間枠内の 2 回目の押下で初めて終了する。
 * 当初の OpenTUI バックエンドは 1 回目で終了しており、未送信の入力が失われ、
 * 後始末の処理連鎖も飛ばされていた。
 *
 * このモジュールはフレームワーク非依存の状態機械（state machine）なので、ネイティブの
 * レンダラー無しでガードの意味論を単体テストできる。`backend.tsx` がキーボード
 * ハンドラーからこれを駆動し、フッターにヒントを描画する。
 * 【注意: 実装との差異】`backend.tsx` は現在存在せず、実際に createExitGuard() を使って
 * いるのは start-opentui-ui.tsx（onWindowExpired でフッターのヒントを消している）。
 */

// 【補足】このファイルの役割: Ctrl+C / Ctrl+D の「2 回押し終了」を判定する小さな状態機械。
// キーごとに独立した時間枠（既定 CTRL_EXIT_PROMPT_DURATION_MS = 1000ms）をタイマーで管理する。
// press() が 'exit' を返したら呼び出し側（start-opentui-ui.tsx）が exit-lifecycle.ts の
// exitSession() で後始末付きの終了を行う。

import { CTRL_EXIT_PROMPT_DURATION_MS } from '../utils/platformConstants.js';

export type ExitGuardKey = 'ctrl-c' | 'ctrl-d';

export interface ExitGuardOptions {
  /** Confirmation window in ms (ink: CTRL_EXIT_PROMPT_DURATION_MS). （確認用の時間枠のミリ秒数。ink では CTRL_EXIT_PROMPT_DURATION_MS） */
  windowMs?: number;
  /**
   * Fired when an armed window lapses without a confirming second press.
   * The backend uses it to hide the footer hint.
   *
   * 日本語
   * 時間枠が開始されたまま、確定の 2 回目の押下が無く期限切れになったときに呼ばれる。
   * バックエンドはこれを使ってフッターのヒントを隠す。
   */
  onWindowExpired?: (key: ExitGuardKey) => void;
  /** Injectable timer for tests. （テスト用に差し替え可能なタイマー関数） */
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
}

export interface ExitGuard {
  /**
   * Register a press. Returns `'exit'` when this press confirms a pending
   * armed exit (second press of the SAME guard key inside its own window —
   * ink keeps per-key windows, `ctrlCPressedOnce` vs `ctrlDPressedOnce`), or
   * `'armed'` when it starts a confirmation window for that key. A press of
   * the other key arms its own independent window.
   *
   * 日本語
   * キー押下を登録する。この押下が保留中の終了を確定させる場合（同じキーを
   * そのキー自身の時間枠内で 2 回押した場合。ink はキーごとに時間枠を持つ:
   * `ctrlCPressedOnce` と `ctrlDPressedOnce`）は `'exit'` を返し、そのキーの確認用
   * 時間枠を開始した場合は `'armed'` を返す。もう一方のキーを押すと、そのキー独自の
   * 時間枠が別に開始される。
   */
  press(key: ExitGuardKey): 'exit' | 'armed';
  /** Most recently armed key, or null when no confirmation is pending. （最後に時間枠を開始したキー。保留中の確認が無ければ null） */
  armedKey(): ExitGuardKey | null;
  /** Cancel all pending confirmations (e.g. the user took another action). （保留中の確認をすべて取り消す。例: 利用者が別の操作をした） */
  disarm(): void;
  /** Clear pending timers; call on unmount. （保留中のタイマーを解除する。アンマウント時に呼ぶ） */
  dispose(): void;
}

// 【補足】ファクトリ関数でクロージャに状態（windows / lastArmed）を閉じ込め、ExitGuard
// インターフェースを満たすオブジェクトリテラルを返す。Java の「インターフェース + 実装クラス」を
// クラス無しで書いた形。start-opentui-ui.tsx の useMemo 内で 1 回だけ生成される。
export function createExitGuard(options: ExitGuardOptions = {}): ExitGuard {
  const windowMs = options.windowMs ?? CTRL_EXIT_PROMPT_DURATION_MS;
  const setTimeoutFn =
    options.setTimeoutFn ??
    ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  const clearTimeoutFn =
    options.clearTimeoutFn ??
    ((handle: unknown): void =>
      clearTimeout(handle as ReturnType<typeof setTimeout>));
  // One armed window per key, exactly like ink's ctrlCPressedOnce/ctrlD
  // pair — a different-key press must not drop the first key's window.
  // キーごとに 1 つの時間枠を持つ（ink の ctrlCPressedOnce/ctrlD の組とまったく同じ）。
  // 別のキーを押しても、最初のキーの時間枠を消してはならない。
  const windows = new Map<ExitGuardKey, { timer: unknown }>();
  let lastArmed: ExitGuardKey | null = null;

  // 【補足】指定キーのタイマーを止めて時間枠を消す。lastArmed がそのキーなら、残っている
  // 時間枠のうち最後に登録されたもの（Map は挿入順を保持する）を新しい lastArmed にする。
  const disarmKey = (key: ExitGuardKey) => {
    const window = windows.get(key);
    if (window) {
      clearTimeoutFn(window.timer);
      windows.delete(key);
    }
    if (lastArmed === key) {
      lastArmed = [...windows.keys()].at(-1) ?? null;
    }
  };

  return {
    press(key: ExitGuardKey): 'exit' | 'armed' {
      if (windows.has(key)) {
        // Second press of the same key inside its own window exits.
        // 同じキーを自身の時間枠内でもう一度押したら終了。
        disarmKey(key);
        return 'exit';
      }
      windows.set(key, {
        timer: setTimeoutFn(() => {
          windows.delete(key);
          if (lastArmed === key) {
            lastArmed = [...windows.keys()].at(-1) ?? null;
          }
          options.onWindowExpired?.(key);
        }, windowMs),
      });
      lastArmed = key;
      return 'armed';
    },
    armedKey: () => lastArmed,
    disarm: () => {
      for (const key of [...windows.keys()]) disarmKey(key);
    },
    dispose: () => {
      for (const key of [...windows.keys()]) disarmKey(key);
    },
  };
}

/** Footer hint text for an armed exit (ink Footer.tsx / ExitWarning parity). （終了待機中にフッターへ出すヒント文。ink の Footer.tsx / ExitWarning と同等） */
export function exitGuardHint(key: ExitGuardKey): string {
  return key === 'ctrl-d'
    ? 'Press Ctrl+D again to exit.'
    : 'Press Ctrl+C again to exit.';
}
