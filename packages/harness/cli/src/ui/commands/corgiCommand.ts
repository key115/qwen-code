/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CommandKind, type SlashCommand } from './types.js';

// 【補足】このファイルの役割: 隠しコマンド /corgi の定義（hidden: true のため補完候補に出ない）。
// 画面にコーギー（犬）の表示を出す遊び用モードを切り替える。実際の切り替えは AppContainer.tsx の toggleCorgiMode。
// isInstant: true は「処理中フラグや会話履歴を使わず、その場で同期的に実行する UI トグル」であることを示し、
// hideInput: true で入力した「/corgi」自体も会話欄に表示しない。
export const corgiCommand: SlashCommand = {
  name: 'corgi',
  description: 'Toggles corgi mode',
  hidden: true,
  kind: CommandKind.BUILT_IN,
  isSafeConcurrent: true,
  autoExecute: true,
  isInstant: true,
  hideInput: true,
  action: (context) => {
    context.ui.toggleCorgiMode();
  },
};
