/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /new スラッシュコマンドの定義（新しい会話を開始する）。
// 実処理は同じディレクトリの resetConversationSession.ts に委譲し、ここでは
// 「終了理由 = Clear」「開始元 = New」というフック（SessionEnd/SessionStart）向けの区別だけを渡す。
// /clear など他のリセット系コマンドも同じ関数を使い、この 2 つの値だけが異なる。
// BuiltinCommandLoader.ts で組み込みコマンドとして登録される。

import { SessionEndReason, SessionStartSource } from '@qwen-code/core';
import { CommandKind, type SlashCommand } from './types.js';
import { resetConversationSession } from './resetConversationSession.js';

export const newCommand: SlashCommand = {
  name: 'new',
  description: 'Start a new conversation',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  // 【補足】"/new" という入力自体は新旧どちらの会話の文脈にも含めない（types.ts の omitInputFromTranscript 参照）。
  omitInputFromTranscript: true,
  action: async (context) =>
    resetConversationSession(context, {
      sessionEndReason: SessionEndReason.Clear,
      sessionStartSource: SessionStartSource.New,
    }),
};
