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

// 【補足】このファイルの役割: `/settings`（別名 `/config`）コマンドの定義。
// 設定の閲覧・編集ダイアログを開くよう { type: 'dialog', dialog: 'settings' } を返すだけ。
// 実際の画面は SettingsDialog コンポーネント側が担当する。
// isSafeConcurrent: true なので、モデルが応答をストリーミング中でも開ける。
export const settingsCommand: SlashCommand = {
  name: 'settings',
  altNames: ['config'],
  description: 'View and edit application settings',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  isSafeConcurrent: true,
  action: (_context, _args): OpenDialogActionReturn => ({
    type: 'dialog',
    dialog: 'settings',
  }),
};
