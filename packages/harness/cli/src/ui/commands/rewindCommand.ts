/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  OpenDialogActionReturn,
  CommandContext,
  SlashCommand,
} from './types.js';
import { CommandKind } from './types.js';

// 【補足】このファイルの役割: `/rewind`（別名 `/checkpoint`）コマンドの定義。
// 会話を過去の時点に巻き戻すための選択ダイアログを開くだけのコマンドで、処理本体は持たない。
// action は { type: 'dialog', dialog: 'rewind' } を返し、コマンド処理側
// （slashCommandProcessor）がそれを見て巻き戻しセレクタを表示する。
// omitInputFromTranscript: true により、「/rewind」という入力自体は会話コンテキストに残さない
// （巻き戻し操作は UI の遷移であり、どちらの会話の一部でもないため）。
export const rewindCommand: SlashCommand = {
  name: 'rewind',
  altNames: ['checkpoint'],
  description: 'Open rewind selector',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  omitInputFromTranscript: true,
  action: async (
    _context: CommandContext,
    _args: string,
  ): Promise<OpenDialogActionReturn> => ({
    type: 'dialog',
    dialog: 'rewind',
  }),
};
