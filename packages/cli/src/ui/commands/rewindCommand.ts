/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/rewind`（別名 `/rollback`）コマンドの定義。
// 会話を以前のターンまで巻き戻すためのダイアログ（'rewind'）を開くだけで、実際の巻き戻し処理は
// ダイアログ側（packages/cli/src/ui/hooks/slashCommandProcessor.ts の case 'rewind' から開かれる UI）が行う。
// 登録は packages/cli/src/services/BuiltinCommandLoader.ts。

import type { SlashCommand, SlashCommandActionReturn } from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';

export const rewindCommand: SlashCommand = {
  name: 'rewind',
  // 【補足】altNames は別名。`/rollback` でも同じコマンドが実行される。
  altNames: ['rollback'],
  // 【補足】description を getter（get 構文）にしているのは、参照のたびに t()（i18n 翻訳関数）を
  // 呼び、言語設定の変更を即座に反映させるため。他のコマンド定義でも同じパターンが使われる。
  get description() {
    return t('Rewind conversation to a previous turn');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  action: async (): Promise<SlashCommandActionReturn> => ({
    type: 'dialog',
    dialog: 'rewind',
  }),
};
