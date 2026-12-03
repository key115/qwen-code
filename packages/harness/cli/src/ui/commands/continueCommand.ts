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

// 【補足】このファイルの役割: スラッシュコマンド /continue の定義。現在のプロジェクトで
// 最後に使ったセッションを再開する。処理自体は持たず、セッションブラウザ（sessionBrowser）ダイアログを
// continueLatest: true 付きで開くよう UI に指示するだけ。受け取った側（hooks/useSessionBrowser.ts）は
// 一覧を表示せず、最新セッションを直接再開する。
// 引数名の先頭の `_` は「受け取るが使わない」ことを示す慣習（未使用変数の lint 警告を避ける）。
export const continueCommand: SlashCommand = {
  name: 'continue',
  description: 'Continue the most recent session for the current project',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  omitInputFromTranscript: true,
  action: async (
    _context: CommandContext,
    _args: string,
  ): Promise<OpenDialogActionReturn> => ({
    type: 'dialog',
    dialog: 'sessionBrowser',
    props: {
      continueLatest: true,
    },
  }),
};
