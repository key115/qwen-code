/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SlashCommand, CommandContext } from './types.js';
import type { SubmitPromptActionReturn } from '@qwen-code/core';
import { CommandKind } from './types.js';

// 【補足】このファイルの役割: `/statusline` コマンドの定義（下記 JSDoc の訳も参照）。
// このコマンド自体はステータスライン設定を行わず、メインエージェントに
// 「statusline-setup ツール（サブエージェント）を使って設定して」というプロンプトを送るだけ。
// 実処理はサブエージェントがシェル設定（PS1 等）を読み、スクリプト作成と settings.json 更新を行う。
// autoExecute: false なので、候補選択で Enter を押すと即実行されず、入力欄に補完されて
// ユーザーが追加の要望（args）を書き足せる。

/**
 * The `/statusline` command.
 *
 * This is a "prompt" style command: it submits a prompt to the main agent
 * instructing it to spawn the `statusline-setup` sub-agent which reads
 * the user's shell configs, creates statusline scripts, and updates
 * settings.json.
 */
// `/statusline` コマンド。
// これは「プロンプト型」のコマンドで、メインエージェントにプロンプトを送り、
// `statusline-setup` サブエージェントを起動させる。サブエージェントはユーザーのシェル設定を読み、
// ステータスライン用スクリプトを作成し、settings.json を更新する。
export const statuslineCommand: SlashCommand = {
  name: 'statusline',
  description:
    "Set up a custom status line. Uses a sub-agent to read your shell config and create a statusline script that's updated after each response.",
  kind: CommandKind.BUILT_IN,
  autoExecute: false,

  action: (
    context: CommandContext,
    args?: string,
  ): SubmitPromptActionReturn => {
    // 【補足】引数が空（空文字含む）なら || で既定の依頼文を使う（?? と違い空文字も既定値に置き換わる）。
    const prompt =
      args?.trim() || 'Configure my statusLine from my shell PS1 configuration';

    return {
      type: 'submit_prompt',
      content: [
        {
          text: `Please use the "statusline-setup" tool with the following request: "${prompt}"`,
        },
      ],
    };
  },
};
