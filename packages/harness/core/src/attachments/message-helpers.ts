/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - 添付クラス（models/*.ts）の toUserMessages() が、モデルに渡す user ロールのメッセージを
//   組み立てるための小さなヘルパー集。
// - systemReminder(): 本文を <system-reminder> タグで囲んだ user メッセージを作る。
//   「ユーザー本人の発言ではなく、システムが付け加えた補足情報」であることをモデルに示す慣習。
// - userMessage(): タグで囲まない素の user メッセージを作る。

import type { ModelStreamUserMessage } from '../provider/modelStreamRequest.js';

// 【補足】content を <system-reminder>…</system-reminder> で包んだ text ブロック 1 つを持つ
// user メッセージを返す。
export function systemReminder(content: string): ModelStreamUserMessage {
  return {
    role: 'user',
    content: [
      {
        type: 'text',
        text: `<system-reminder>\n${content}\n</system-reminder>`,
      },
    ],
  };
}

// 【補足】text をそのまま text ブロック 1 つに入れた user メッセージを返す。
export function userMessage(text: string): ModelStreamUserMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
  };
}
