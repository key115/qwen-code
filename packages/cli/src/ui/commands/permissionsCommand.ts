/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド `/permissions` の定義。
// ツール実行の許可ルール（allow / deny 等）を管理するダイアログを開くだけの薄いコマンド。
// 'dialog' を返すと packages/cli/src/ui/hooks/slashCommandProcessor.ts が対応するダイアログを表示する。
// 対話モード（TUI）専用。登録先: packages/cli/src/services/BuiltinCommandLoader.ts
import type { OpenDialogActionReturn, SlashCommand } from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';

export const permissionsCommand: SlashCommand = {
  name: 'permissions',
  get description() {
    return t('Manage permission rules');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  action: (): OpenDialogActionReturn => ({
    type: 'dialog',
    dialog: 'permissions',
  }),
};
