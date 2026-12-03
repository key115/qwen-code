/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CommandKind, type SlashCommand } from './types.js';

// 【補足】このファイルの役割: `/vim` コマンドの定義。
// 入力欄の Vim 風キー操作モードをこのセッション限りで ON/OFF する。
// context.ui.toggleVimEnabled() は切り替え後の状態（true=ON）を返す非同期関数で、
// その結果に応じたメッセージを local_command_result（モデルには送らない、画面表示用の結果）として返す。

export const vimCommand: SlashCommand = {
  name: 'vim',
  description: 'Toggle vim mode on/off for this session',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  isSafeConcurrent: true,
  action: async (context, _args) => {
    const newVimState = await context.ui.toggleVimEnabled();

    const message = newVimState
      ? 'Entered Vim mode. Run /vim again to exit.'
      : 'Exited Vim mode.';
    return {
      type: 'local_command_result',
      text: message,
    };
  },
};
