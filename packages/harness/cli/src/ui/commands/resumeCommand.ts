/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /resume スラッシュコマンドの定義。
// 過去のセッションを再開するためのセッションブラウザー（dialog: 'sessionBrowser'）を開く。
// 引数（例: /resume <セッションID やタイトル>）があれば resumeTarget としてダイアログに渡し、
// 該当セッションの直接再開に使う。実際のダイアログ処理は ui/hooks/slashCommandProcessor.ts の
// 'sessionBrowser' 分岐と ui/hooks/useSessionBrowser.ts が担当する。

import type {
  OpenDialogActionReturn,
  CommandContext,
  SlashCommand,
} from './types.js';
import { CommandKind } from './types.js';

export const resumeCommand: SlashCommand = {
  name: 'resume',
  description: 'Resume a session by identifier, or open the session browser',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  omitInputFromTranscript: true,
  action: async (
    _context: CommandContext,
    args: string,
  ): Promise<OpenDialogActionReturn> => ({
    type: 'dialog',
    dialog: 'sessionBrowser',
    props: {
      // 【補足】空文字なら || により undefined にして「指定なし（一覧を開くだけ）」を表す。
      resumeTarget: args.trim() || undefined,
    },
  }),
};
