/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CommandKind, type SlashCommand } from './types.js';

// 【補足】このファイルの役割: `/shortcuts` コマンドの定義。
// 入力欄の上にキーボードショートカット一覧パネルを表示/非表示に切り替える。
// isInstant: true … 会話履歴への追加や「処理中」表示をせず、同期的に即時実行する UI トグル。
// hideInput: true … 入力した「/shortcuts」を会話フィードに表示しない。

export const shortcutsCommand: SlashCommand = {
  name: 'shortcuts',
  altNames: [],
  kind: CommandKind.BUILT_IN,
  isSafeConcurrent: true,
  description: 'Toggle the shortcuts panel above the input',
  autoExecute: true,
  isInstant: true,
  hideInput: true,
  action: (context) => {
    context.ui.toggleShortcutsHelp();
  },
};
