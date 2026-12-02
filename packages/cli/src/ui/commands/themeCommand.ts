/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/theme` コマンドの定義。配色テーマを選ぶダイアログ（'theme'）を開く。
// ただし環境変数 NO_COLOR が設定されている（色出力を無効にする慣習的な変数）場合は、
// テーマを選べないため、ダイアログを開かずに説明メッセージを返す。

import process from 'node:process';
import type {
  MessageActionReturn,
  OpenDialogActionReturn,
  SlashCommand,
} from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';

export const themeCommand: SlashCommand = {
  name: 'theme',
  get description() {
    return t('change the theme');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  canRunDuringStreaming: true,
  action: (_context, _args): OpenDialogActionReturn | MessageActionReturn => {
    // Reject before opening the dialog: with NO_COLOR the theme picker
    // cannot run, and returning a message lets the processor record the
    // feedback after the invocation record instead of before it.
    //
    // 日本語
    // ダイアログを開く前に拒否する。NO_COLOR が設定されているとテーマ選択画面は動かせない。
    // メッセージとして返すことで、コマンドプロセッサー（slashCommandProcessor.ts）がその
    // フィードバックを呼び出しの記録より前ではなく後に履歴へ記録できる。
    if (process.env['NO_COLOR']) {
      return {
        type: 'message',
        messageType: 'info',
        content: t(
          'Theme configuration unavailable due to NO_COLOR env variable.',
        ),
      };
    }
    return {
      type: 'dialog',
      dialog: 'theme',
    };
  },
};
