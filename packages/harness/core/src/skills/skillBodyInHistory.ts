/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: skill 本文が会話履歴の中に既に存在するかを調べる。
// inlineSkillActivation.ts の elideUnchangedSkillBody() から呼ばれ、同じ skill を再起動したときに
// 長い本文を再注入せず短いリマインダーで済ませる（トークン節約）判断に使われる。

import type { Message } from '../protocol/transcript/message.js';
import { isWellFormedAttachmentPayload } from '../protocol/transcript/message-utils.js';

/** A retained invocation body takes precedence over a historical reminder. （履歴に残っている起動時の本文そのものが、過去の起動を示すリマインダーより優先される） */
// 【補足】戻り値:
//  - 'body': meta 扱いのユーザーメッセージとして本文と完全一致するものが残っている
//  - 'attachment': 圧縮（compaction）後に付く invoked_skills 添付の中に同じ本文がある
//  - undefined: どちらもない（本文を再注入する必要がある）
// 新しい順（末尾から）に走査し、'body' が見つかれば即座に返す。仮想メッセージや圧縮要約は対象外。
// 本文がテキストブロックの配列で保存されている場合は "\n\n" で連結して比較する。
export function findSkillBodyInHistory(
  messages: readonly Message[],
  content: string,
): 'body' | 'attachment' | undefined {
  let hasAttachment = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.isVirtual || message.isCompactSummary) continue;

    if (message.type === 'user' && message.isMeta) {
      const previous = message.message.content;
      if (typeof previous === 'string') {
        if (previous === content) return 'body';
      } else if (
        previous.every((block) => block.type === 'text') &&
        previous.map((block) => block.text).join('\n\n') === content
      ) {
        return 'body';
      }
    }

    if (
      !hasAttachment &&
      message.type === 'attachment' &&
      message.attachment.type === 'invoked_skills' &&
      isWellFormedAttachmentPayload(message.attachment)
    ) {
      const skills = message.attachment['skills'] as Array<
        Record<string, unknown>
      >;
      hasAttachment = skills.some((skill) => skill['content'] === content);
    }
  }
  return hasAttachment ? 'attachment' : undefined;
}
