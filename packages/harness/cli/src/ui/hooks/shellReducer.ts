/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Minimal reducer for foreground shell focus state.
 * Background task tracking has been moved to the unified TaskRegistry system.
 */
// フォアグラウンドシェルのフォーカス状態を扱う最小限のリデューサー。
// バックグラウンドタスクの追跡は共通の TaskRegistry に移した。

// 【補足】このファイルの役割: useExecutionLifecycle.ts が React の useReducer で使う、シェル関連状態の
// リデューサー（現在の状態とアクションから新しい状態を返す純粋関数）。
// - activeShellId: 前面で実行中のユーザーシェルコマンドのプロセス ID（PID）。なければ null。
// - lastShellOutputTime: そのシェルから最後に出力があった時刻（ms）。
// - 状態は直接書き換えず、スプレッド構文 `{ ...state, x }` で新しいオブジェクトを返す（React の再描画判定のため）。
export interface ShellFocusState {
  activeShellId: number | null;
  lastShellOutputTime: number;
}

// 【補足】アクションは `type` プロパティで区別する判別共用体（discriminated union）。
// switch (action.type) の各 case 内では、TypeScript が action の型を自動で絞り込む
// （例: 'SET_ACTIVE_SHELL' の case では action.pid が使える）。
export type ShellFocusAction =
  | { type: 'SET_ACTIVE_SHELL'; pid: number | null }
  | { type: 'SET_OUTPUT_TIME'; time: number };

export const initialShellFocusState: ShellFocusState = {
  activeShellId: null,
  lastShellOutputTime: 0,
};

export function shellFocusReducer(
  state: ShellFocusState,
  action: ShellFocusAction,
): ShellFocusState {
  switch (action.type) {
    case 'SET_ACTIVE_SHELL':
      return { ...state, activeShellId: action.pid };
    case 'SET_OUTPUT_TIME':
      return { ...state, lastShellOutputTime: action.time };
    default:
      return state;
  }
}
