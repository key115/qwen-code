/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Notification routing service.
 *
 * When `terminalBell` setting is enabled, auto-detects the terminal and
 * sends notifications through the best available channel:
 *
 *   iTerm.app → OSC 9 (native notification)
 *   kitty     → OSC 99 (desktop notification protocol)
 *   ghostty   → OSC 777 (notify)
 *   others    → terminal bell fallback
 *
 * When disabled, no notification is sent.
 *
 * 日本語
 * 通知のルーティング（振り分け）サービス。
 *
 * `terminalBell` 設定が有効なとき、ターミナルの種類を自動判定し、
 * 利用可能な最適な経路で通知を送る:
 *
 *   iTerm.app → OSC 9（ネイティブ通知）
 *   kitty     → OSC 99（デスクトップ通知プロトコル）
 *   ghostty   → OSC 777（notify）
 *   その他    → ターミナルベル（BEL 文字）にフォールバック
 *
 * 無効なときは通知を一切送らない。
 */

// 【補足】このファイルの役割: エージェントの応答完了や確認待ちなど「ユーザーの注意を引きたい」
// タイミングで、ターミナル固有のエスケープシーケンス（OSC: Operating System Command）を使って
// デスクトップ通知を出す。実際のエスケープシーケンス書き込みは引数 terminal
// （ui/hooks/useTerminalNotification.ts が提供）に委ね、ここは「どの経路を使うか」の判定だけを担う。
// 主な呼び出し元: packages/cli/src/ui/hooks/useAttentionNotifications.ts、
// packages/cli/src/ui/AppContainer.tsx の sendNotification() 呼び出し。

import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { TerminalNotification } from '../ui/hooks/useTerminalNotification.js';
import { detectTerminal, generateKittyId } from '../utils/osc.js';

const debugLogger = createDebugLogger('NOTIFICATION_SERVICE');

// 【補足】通知の内容。title? の `?` はオプショナルプロパティ（省略可能。Java の Optional ではなく
// 「undefined でもよい」という意味）。省略時は DEFAULT_TITLE が使われる。
export interface NotificationOptions {
  message: string;
  title?: string;
}

const DEFAULT_TITLE = 'Qwen Code';

/**
 * Send a notification through the auto-detected channel.
 *
 * @param opts - Notification content
 * @param terminal - Terminal notification primitives
 * @param enabled - Whether notifications are enabled (from `terminalBell` setting)
 * @returns The channel method that was actually used, or 'disabled'.
 *
 * 日本語
 * 自動判定した経路で通知を送る。
 * - opts: 通知内容
 * - terminal: ターミナル通知の基本操作（エスケープシーケンスを書き込む関数群）
 * - enabled: 通知が有効か（`terminalBell` 設定の値）
 * - 戻り値: 実際に使った経路名、または 'disabled'。
 * 【補足】戻り値は 'disabled' | 'iterm2' | 'kitty' | 'ghostty' | 'terminal_bell' | 'error' のいずれか。
 * 型は string だが、主にログやテストでどの経路が選ばれたかを確認するために使われる【推測】。
 */
export function sendNotification(
  opts: NotificationOptions,
  terminal: TerminalNotification,
  enabled: boolean,
): string {
  if (!enabled) {
    return 'disabled';
  }

  // Don't write raw escape sequences when stdout is not a TTY
  // (CI, piped output, redirected to log files, etc.)
  // 標準出力が TTY でない場合（CI、パイプ出力、ログファイルへのリダイレクト等）は
  // 生のエスケープシーケンスを書き込まない。
  // 【補足】process.stdout?.isTTY の `?.` はオプショナルチェーン。stdout が無い環境でも例外にならず undefined になる。
  if (!process.stdout?.isTTY) {
    return 'disabled';
  }

  const title = opts.title ?? DEFAULT_TITLE;

  // 【補足】ターミナル判定や書き込みで例外が起きても通知は「おまけ」の機能なので、
  // 警告ログを出すだけで呼び出し元（UI 描画）には例外を伝播させない。
  try {
    const terminalType = detectTerminal();

    switch (terminalType) {
      case 'iTerm.app':
        terminal.notifyITerm2({ ...opts, title });
        return 'iterm2';
      case 'kitty':
        // 【補足】kitty の OSC 99 は通知ごとに ID を持つため generateKittyId() で一意な ID を付ける。
        terminal.notifyKitty({ ...opts, title, id: generateKittyId() });
        return 'kitty';
      case 'ghostty':
        terminal.notifyGhostty({ ...opts, title });
        return 'ghostty';
      // 【補足】macOS 標準ターミナルは OSC 通知に対応しないため、default と同じくベルにフォールバックする。
      case 'Apple_Terminal':
      default:
        terminal.notifyBell();
        return 'terminal_bell';
    }
  } catch (error) {
    debugLogger.warn('Failed to send notification:', error);
    return 'error';
  }
}
