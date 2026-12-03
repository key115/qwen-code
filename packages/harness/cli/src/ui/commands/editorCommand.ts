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

// 【補足】このファイルの役割: スラッシュコマンド /editor の定義。差分の確認や編集に使う
// 外部エディタ（VS Code、Vim など）の設定ダイアログ（'editor'）を開くよう UI に指示するだけで、
// 実際の選択・保存はダイアログ側が行う。
export const editorCommand: SlashCommand = {
  name: 'editor',
  description: 'Set external editor preference',
  kind: CommandKind.BUILT_IN,
  isSafeConcurrent: true,
  autoExecute: true,
  action: (): OpenDialogActionReturn => ({
    type: 'dialog',
    dialog: 'editor',
  }),
};
