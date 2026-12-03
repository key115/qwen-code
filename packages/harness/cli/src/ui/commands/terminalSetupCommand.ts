/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CommandKind, type SlashCommand } from './types.js';
import {
  formatTerminalSetupResultMessage,
  getTerminalProgram,
  terminalSetup,
} from '../utils/terminalSetup.js';
import { type MessageActionReturn } from '@qwen-code/core';

// 【補足】背景: 多くの端末では Shift+Enter や Option+Enter が通常の Enter と区別されずに届くため、
// そのままでは入力欄で「送信せずに改行」ができない。このコマンドは端末側の設定を調整して、
// 改行用のキー操作を CLI が判別できるようにする。結果（成功/失敗と案内文）は
// formatTerminalSetupResultMessage() で整形してメッセージとして表示する。

/**
 * Command to configure terminal keybindings for multiline input support.
 *
 * This command detects the active terminal and either installs supported
 * shortcuts, reports native support, or returns a manual fallback.
 */
// 複数行入力用のキー割り当てを設定するコマンド。
// 使用中の端末を検出し、対応するショートカットを設定するか、端末の標準対応を案内する。
// どちらも使えなければ手動での設定方法を示す。
// 【補足】このファイルの役割: `/terminal-setup` コマンドの定義。実処理は ../utils/terminalSetup.ts。
// description を getter（get description()）にしているのは、表示のたびに端末種別を判定して
// 説明文を変えるため（Apple Terminal は設定変更、Ghostty 等は標準対応の確認のみ、その他は推奨設定）。
// bridgeCommandType: 'local-jsx' により、リモート制御/ブリッジ経由では実行できない
// （ローカル端末の設定を変更する操作のため）。スクリーンリーダーモードでは音（ベル）の無効化をスキップする。
export const terminalSetupCommand: SlashCommand = {
  name: 'terminal-setup',
  get description() {
    const terminal = getTerminalProgram();
    if (terminal === 'apple-terminal') {
      return 'Enable Option+Enter for newlines and disable the audible bell (skipped in screen-reader mode)';
    }
    if (
      terminal === 'ghostty' ||
      terminal === 'kitty' ||
      terminal === 'iterm2' ||
      terminal === 'wezterm' ||
      terminal === 'warp' ||
      terminal === 'windows-terminal'
    ) {
      return 'Check terminal shortcut support';
    }
    return 'Configure recommended terminal shortcuts';
  },
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  bridgeCommandType: 'local-jsx',
  action: async (context): Promise<MessageActionReturn> => {
    try {
      const result = await terminalSetup({
        screenReader:
          context.services.agentContext?.config.getScreenReader() ?? false,
      });
      return {
        type: 'message',
        content: formatTerminalSetupResultMessage(result),
        messageType: result.success ? 'info' : 'error',
      };
    } catch (error) {
      return {
        type: 'message',
        content: `Failed to configure terminal: ${error}`,
        messageType: 'error',
      };
    }
  },
};
