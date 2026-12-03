/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CommandKind,
  type OpenDialogActionReturn,
  type SlashCommand,
} from './types.js';

// 【補足】このファイルの役割: `/theme` コマンドの定義。
// 配色テーマ選択ダイアログを開くよう { type: 'dialog', dialog: 'theme' } を返すだけで、
// 実際のテーマ一覧表示・適用は ThemeDialog 側が行う。
export const themeCommand: SlashCommand = {
  name: 'theme',
  description: 'Change the theme',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  action: (_context, _args): OpenDialogActionReturn => ({
    type: 'dialog',
    dialog: 'theme',
  }),
};
