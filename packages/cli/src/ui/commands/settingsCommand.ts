/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/settings` コマンドの定義。Qwen Code の設定を閲覧・編集する
// 設定ダイアログ（'settings'）を開く。ダイアログは slashCommandProcessor.ts の case 'dialog' 内で開かれ、
// 実体は packages/cli/src/ui/components/SettingsDialog.tsx。
// canRunDuringStreaming: true なので、モデルの応答ストリーミング中でも即時に開ける。

import type { OpenDialogActionReturn, SlashCommand } from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';

export const settingsCommand: SlashCommand = {
  name: 'settings',
  get description() {
    return t('View and edit Qwen Code settings');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  canRunDuringStreaming: true,
  // 【補足】引数名の先頭の `_` は「未使用」を示す慣習（未使用変数の lint 警告を避ける）。
  action: (_context, _args): OpenDialogActionReturn => ({
    type: 'dialog',
    dialog: 'settings',
  }),
};
