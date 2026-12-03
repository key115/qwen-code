/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SessionEndReason, SessionStartSource } from '@qwen-code/core';
import { CommandKind, type SlashCommand } from './types.js';
import { resetConversationSession } from './resetConversationSession.js';

// 【補足】このファイルの役割: スラッシュコマンド /clear の定義。画面をクリアし、新しい会話を始める。
// 実処理は resetConversationSession.ts に共通化されており、ここでは終了理由・開始理由として
// 「Clear」を渡すだけ（SessionEnd / SessionStart フックやテレメトリに伝わる）。
// omitInputFromTranscript: true により、「/clear」という入力自体は新旧どちらの会話履歴にも保存されない。
export const clearCommand: SlashCommand = {
  name: 'clear',
  description: 'Clear the screen and start a new conversation',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  omitInputFromTranscript: true,
  action: async (context) =>
    resetConversationSession(context, {
      sessionEndReason: SessionEndReason.Clear,
      sessionStartSource: SessionStartSource.Clear,
    }),
};
