/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SlashCommand, SlashCommandActionReturn } from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: スラッシュコマンド `/delete`（過去セッションの削除）の定義。
// 自分では削除処理を行わず、`{ type: 'dialog', dialog: 'delete' }` を返すだけ。
// 戻り値は packages/cli/src/ui/hooks/slashCommandProcessor.ts の `case 'delete':` で受け取られ、
// セッション削除用のダイアログが開かれる。コマンド自体は
// packages/cli/src/services/BuiltinCommandLoader.ts で組み込みコマンドとして登録される。
// 【補足】`description` を getter（`get description()`）にしているのは、t()（i18n 翻訳）を
// 参照されるたびに評価し、実行時に切り替わった表示言語を反映させるため。
export const deleteCommand: SlashCommand = {
  name: 'delete',
  kind: CommandKind.BUILT_IN,
  get description() {
    return t('Delete a previous session');
  },
  action: async (): Promise<SlashCommandActionReturn> => ({
    type: 'dialog',
    dialog: 'delete',
  }),
};
