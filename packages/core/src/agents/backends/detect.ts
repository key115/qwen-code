/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '../../utils/debugLogger.js';
import type { Config } from '../../config/config.js';
// import { TmuxBackend } from './TmuxBackend.js';
import { InProcessBackend } from './InProcessBackend.js';
import { type Backend, DISPLAY_MODE, type DisplayMode } from './types.js';
// import { isTmuxAvailable } from './tmux-commands.js';

const debugLogger = createDebugLogger('BACKEND_DETECT');

export interface DetectBackendResult {
  backend: Backend;
  warning?: string;
}

/**
 * Detect and create the appropriate Backend.
 *
 * Detection priority:
 * 1. User explicit preference (--display=in-process|tmux|iterm2)
 * 2. Auto-detect:
 *    - inside tmux: TmuxBackend
 *    - other terminals: tmux external session mode when tmux is available
 *    - fallback to InProcessBackend
 *
 *
 * 日本語
 * 適切な Backend を検出して作成します。
 * 検出の優先順は次のとおりです。
 * 1. ユーザーの明示的な指定（--display=in-process|tmux|iterm2）を優先します。
 * 2. 自動検出の場合、tmux 内では TmuxBackend を使い、ほかの端末でも tmux を利用できれば外部セッションモードを使います。それ以外は InProcessBackend にフォールバックします。
 * preference は任意の表示モード指定、runtimeContext はプロセス内実行にフォールバックするための実行時設定です。
 * @param preference - Optional display mode preference
 * @param runtimeContext - Runtime config for in-process fallback
 */
export async function detectBackend(
  preference: DisplayMode | undefined,
  runtimeContext: Config,
): Promise<DetectBackendResult> {
  // Currently only in-process mode is supported. Other backends (tmux,
  // iterm2) are kept in the codebase but not wired up as entry points.
  //
  // 日本語
  // 現在対応しているのはプロセス内モードだけです。tmux や
  // iTerm2 のバックエンドはコードベースに残していますが、選択可能な入口には接続していません。
  const warning =
    preference && preference !== DISPLAY_MODE.IN_PROCESS
      ? `Display mode "${preference}" is not currently supported. Using in-process mode instead.`
      : undefined;
  debugLogger.info('Using InProcessBackend');
  return { backend: new InProcessBackend(runtimeContext), warning };

  // --- Disabled backends (kept for future use) ---
  // // 1. User explicit preference
  // if (preference === DISPLAY_MODE.IN_PROCESS) {
  //   debugLogger.info('Using InProcessBackend (user preference)');
  //   return { backend: new InProcessBackend(runtimeContext) };
  // }
  //
  // if (preference === DISPLAY_MODE.ITERM2) {
  //   throw new Error(
  //     `Arena display mode "${DISPLAY_MODE.ITERM2}" is not implemented yet. Please use "${DISPLAY_MODE.TMUX}" or "${DISPLAY_MODE.IN_PROCESS}".`,
  //   );
  // }
  //
  // if (preference === DISPLAY_MODE.TMUX) {
  //   debugLogger.info('Using TmuxBackend (user preference)');
  //   return { backend: new TmuxBackend() };
  // }
  //
  // // 2. Auto-detect
  // if (process.env['TMUX']) {
  //   debugLogger.info('Detected $TMUX — attempting TmuxBackend');
  //   return { backend: new TmuxBackend() };
  // }
  //
  // // Other terminals (including iTerm2): use tmux external session mode if available.
  // if (isTmuxAvailable()) {
  //   debugLogger.info(
  //     'tmux is available — using TmuxBackend external session mode',
  //   );
  //   return { backend: new TmuxBackend() };
  // }
  //
  // // Fallback: use InProcessBackend
  // debugLogger.info(
  //   'No PTY backend available — falling back to InProcessBackend',
  // );
  // return {
  //   backend: new InProcessBackend(runtimeContext),
  //   warning:
  //     'tmux is not available. Using in-process mode (no split-pane terminal view).',
  // };
  //
  // 日本語
  // ─── 無効化しているバックエンド（将来の利用に備えて保持） ───
  // // 1. ユーザーが明示した表示モードの指定です。
  //
  //
  //
  // // 2. 表示モードを自動検出します。
  //
  // // iTerm2 を含むほかの端末では、tmux が利用可能なら外部セッションモードを使います。
  //
  // // フォールバック先は InProcessBackend です。
}
