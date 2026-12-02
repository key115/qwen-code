/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/terminal-setup` コマンドの定義。
// 実処理は packages/cli/src/ui/utils/terminalSetup.ts の terminalSetup() で、エディタ内蔵ターミナル
// （VS Code 系）の keybindings.json に Shift+Enter / Ctrl+Enter で改行入力できる設定を追加する。
// このファイルはその結果を MessageActionReturn（画面に表示するメッセージ）に変換するだけ。

import type { MessageActionReturn, SlashCommand } from './types.js';
import { CommandKind } from './types.js';
import { terminalSetup } from '../utils/terminalSetup.js';
import { t } from '../../i18n/index.js';

/**
 * Command to configure terminal keybindings for multiline input support.
 *
 * This command automatically detects and configures VS Code, Cursor, and Windsurf
 * to support Shift+Enter and Ctrl+Enter for multiline input.
 *
 * 日本語
 * 複数行入力に対応させるため、ターミナルのキーバインドを設定するコマンド。
 *
 * VS Code、Cursor、Windsurf を自動検出して設定し、Shift+Enter と Ctrl+Enter で
 * 複数行入力ができるようにする。
 * 【注意: 実装との差異】上の英語説明には Trae が無いが、description の文言と
 * terminalSetup.ts の実装（SupportedTerminal 型）は Trae にも対応している。
 */
export const terminalSetupCommand: SlashCommand = {
  name: 'terminal-setup',
  get description() {
    return t(
      'Configure terminal keybindings for multiline input (VS Code, Cursor, Windsurf, Trae)',
    );
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  canRunDuringStreaming: true,

  action: async (): Promise<MessageActionReturn> => {
    try {
      const result = await terminalSetup();

      let content = result.message;
      // 【補足】設定ファイルを書き換えた場合はターミナルの再起動が必要なため、その案内を追記する。
      if (result.requiresRestart) {
        content +=
          '\n\n' +
          t('Please restart your terminal for the changes to take effect.');
      }

      return {
        type: 'message',
        content,
        messageType: result.success ? 'info' : 'error',
      };
    } catch (error) {
      // 【補足】ファイル書き込み失敗などの例外は、throw せずエラーメッセージとして表示する。
      return {
        type: 'message',
        content: t('Failed to configure terminal: {{error}}', {
          error: String(error),
        }),
        messageType: 'error',
      };
    }
  },
};
