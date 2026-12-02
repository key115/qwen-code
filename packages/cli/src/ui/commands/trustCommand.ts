/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/trust` コマンドの定義。フォルダの信頼（folder trust）設定を管理する
// ダイアログ（'trust'）を開く。信頼されていないフォルダではワークスペース設定の適用などが制限される
// （packages/cli/src/config/settings.ts の isTrusted 参照）ため、その信頼状態を変更する入口になる。
// ダイアログは slashCommandProcessor.ts の case 'dialog' 内の case 'trust' で開かれる。

import type { OpenDialogActionReturn, SlashCommand } from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';

export const trustCommand: SlashCommand = {
  name: 'trust',
  get description() {
    return t('Manage folder trust settings');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  action: (): OpenDialogActionReturn => ({
    type: 'dialog',
    dialog: 'trust',
  }),
};
