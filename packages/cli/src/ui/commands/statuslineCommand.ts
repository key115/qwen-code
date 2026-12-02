/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/statusline` コマンドの定義。画面下部のステータスライン UI を設定する。
// - 引数なし: ステータスライン設定ダイアログ（'statusline'）を開く。
// - 引数あり: その文章を依頼内容として、組み込みサブエージェント "statusline-setup"
//   （packages/core/src/subagents/builtin-agents.ts で定義）に作業させるプロンプトをモデルへ送信する。

import type {
  OpenDialogActionReturn,
  SlashCommand,
  SubmitPromptActionReturn,
} from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';

export const statuslineCommand: SlashCommand = {
  name: 'statusline',
  get description() {
    return t("Set up Qwen Code's status line UI");
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  action: (
    _context,
    args,
  ): OpenDialogActionReturn | SubmitPromptActionReturn => {
    const prompt = args.trim();
    // 【補足】空文字列は falsy なので、引数が無い（空白のみを含む）場合はダイアログを開く。
    if (!prompt) {
      return {
        type: 'dialog',
        dialog: 'statusline',
      };
    }

    // 【補足】submit_prompt はユーザー入力と同じようにモデルのターンを開始させる。
    // モデルは Agent ツール（サブエージェント呼び出し）を使って statusline-setup に処理を委譲する想定。
    return {
      type: 'submit_prompt',
      content: [
        {
          text: `Use the Agent tool with subagent_type: "statusline-setup" and this prompt:\n\n${prompt}`,
        },
      ],
    };
  },
};
