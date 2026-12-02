/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CommandKind,
  type SlashCommand,
  type OpenDialogActionReturn,
} from './types.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: スラッシュコマンド `/agents` の定義（対話モード専用）。
// サブコマンド `manage`（既存サブエージェントの一覧・編集・削除）と `create`（ガイド付き新規作成）は
// どちらもダイアログを開くだけで、実処理は ui/hooks/slashCommandProcessor.ts が
// `dialog: 'subagent_list' / 'subagent_create'` を受け取って対応するダイアログを表示する。
// services/BuiltinCommandLoader.ts で登録される。
// なお `t(...)` は i18n（多言語化）関数で、description を getter にしているのは
// 言語設定の変更後に参照されたときにも正しい言語の文字列を返すため。

export const agentsCommand: SlashCommand = {
  name: 'agents',
  get description() {
    return t('Manage subagents for specialized task delegation.');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  subCommands: [
    {
      name: 'manage',
      get description() {
        return t('Manage existing subagents (view, edit, delete).');
      },
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive'] as const,
      action: (): OpenDialogActionReturn => ({
        type: 'dialog',
        dialog: 'subagent_list',
      }),
    },
    {
      name: 'create',
      get description() {
        return t('Create a new subagent with guided setup.');
      },
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive'] as const,
      action: (): OpenDialogActionReturn => ({
        type: 'dialog',
        dialog: 'subagent_create',
      }),
    },
  ],
};
