/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SlashCommand } from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: スラッシュコマンド `/help`（別名 `/?`）の定義。
// action は `{ type: 'dialog', dialog: 'help' }` を返すだけで、ヘルプ画面の表示は
// packages/cli/src/ui/hooks/slashCommandProcessor.ts の `case 'help':` が担当する。
// `altNames` は別名の一覧で、`/?` と入力しても同じコマンドとして解決される。
// 対話 UI 専用（supportedModes）で、ストリーミング中でも実行できる（canRunDuringStreaming）。
export const helpCommand: SlashCommand = {
  name: 'help',
  altNames: ['?'],
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  canRunDuringStreaming: true,
  get description() {
    return t('for help on Qwen Code');
  },
  action: async () => ({
    type: 'dialog',
    dialog: 'help',
  }),
};
