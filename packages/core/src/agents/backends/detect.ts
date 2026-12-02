/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Arena（複数エージェントを並べて走らせる機能）でエージェントを
// 起動する「表示バックエンド」（Backend）を選ぶ。バックエンドにはプロセス内実行
// （InProcessBackend）、tmux の分割ペイン（TmuxBackend）、iTerm2（ITermBackend）があるが、
// 現状は常に InProcessBackend を返し、tmux/iTerm2 の判定ロジックは下にコメントアウトして残してある。
// 主な呼び出し元: packages/core/src/agents/arena/ArenaManager.ts（detectBackend(displayMode, this.config)）。
// 関連: ./types.ts（Backend インターフェース・DISPLAY_MODE）、./tmux-commands.ts（tmux 操作）。
import { createDebugLogger } from '../../utils/debugLogger.js';
import type { Config } from '../../config/config.js';
// import { TmuxBackend } from './TmuxBackend.js';
// （TmuxBackend の import。tmux バックエンドを無効化しているためコメントアウト中）
import { InProcessBackend } from './InProcessBackend.js';
import { type Backend, DISPLAY_MODE, type DisplayMode } from './types.js';
// import { isTmuxAvailable } from './tmux-commands.js';
// （tmux が使えるか判定する関数の import。自動検出を無効化しているためコメントアウト中）

const debugLogger = createDebugLogger('BACKEND_DETECT');

// 【補足】detectBackend() の戻り値。backend は選ばれたバックエンドのインスタンス、
// warning は「指定された表示モードが使えなかった」等、ユーザーに見せる警告文（任意）。
// warning?: string の `?` は省略可能プロパティ（Java なら null 許容フィールドに近い）。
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
  // 【補足】in-process 以外（tmux / iterm2）が指定された場合だけ警告文を作り、
  // 呼び出し元（ArenaManager）がユーザーに表示する。指定なし（undefined）なら警告なし。
  // 下の return 以降のコードは到達不能（unreachable）で、すべてコメントアウトされている。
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
