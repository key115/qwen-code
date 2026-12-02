/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/vim` コマンドの定義。入力欄の Vim キーバインドモードを切り替える。
// context.ui.toggleVimEnabled() は slashCommandProcessor.ts 経由で渡される関数で、
// Vim モードの状態（VimModeContext）と設定を反転させ、切替後の状態を返す。

import type { SlashCommand } from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';

export const vimCommand: SlashCommand = {
  name: 'vim',
  get description() {
    return t('toggle vim mode on/off');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  canRunDuringStreaming: true,
  action: async (context, _args) => {
    // 【補足】切替後の状態（true = Vim モード有効）を受け取り、表示するメッセージを選ぶ。
    const newVimState = await context.ui.toggleVimEnabled();

    const message = newVimState
      ? 'Entered Vim mode. Run /vim again to exit.'
      : 'Exited Vim mode.';
    return {
      type: 'message',
      messageType: 'info',
      content: message,
    };
  },
};
