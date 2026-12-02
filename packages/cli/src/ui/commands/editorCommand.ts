/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CommandKind,
  type OpenDialogActionReturn,
  type SlashCommand,
} from './types.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: スラッシュコマンド `/editor`（外部エディターの設定）の定義。
// action は `{ type: 'dialog', dialog: 'editor' }` を返すだけで、実際のダイアログ表示は
// packages/cli/src/ui/hooks/slashCommandProcessor.ts の `case 'editor':` が行う。
// - `supportedModes: ['interactive'] as const`: 対話 UI（TUI）でのみ使える。ダイアログを
//   出せない非対話モード（headless / ACP）では使えない。`as const` は配列をリテラル型の
//   読み取り専用タプルとして推論させる TypeScript の構文（Java の定数配列より型が狭くなる）。
// - `canRunDuringStreaming: true`: モデル応答のストリーミング中でも即時実行してよい。
//   会話状態を変更しないため安全（packages/cli/src/ui/commands/types.ts の説明を参照）。
export const editorCommand: SlashCommand = {
  name: 'editor',
  get description() {
    return t('set external editor preference');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  canRunDuringStreaming: true,
  action: (): OpenDialogActionReturn => ({
    type: 'dialog',
    dialog: 'editor',
  }),
};
