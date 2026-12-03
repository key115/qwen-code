/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Project ordered transcript attachments into provider user messages.
 * Attachment classes decide provider visibility; this module projects and merges.
 *
 * 日本語
 * トランスクリプトに順序どおり記録された添付（attachment）を、プロバイダー向けの
 * user メッセージへ射影する。プロバイダーに見せるかどうかは各添付クラスが決め、
 * このモジュールは射影と結合だけを担う。
 */

// 【補足】このファイルの役割: 添付メッセージ（AttachmentMessage）の配列を、LLM へ送る
// user メッセージ（ModelStreamUserMessage）の配列へ変換する最終段。
// 1. transcript-conversion.ts の restoreAttachment() で保存済みペイロードを添付クラスへ復元
// 2. 各添付クラスの toUserMessages() で 0..N 件のメッセージに展開
// 3. 隣接する user メッセージを 1 つに結合
// attachments/index.ts から公開 API として再エクスポートされている。

import type { Attachment, AttachmentMessage } from './types.js';
import type { ModelInputContentBlock, ModelStreamUserMessage } from '../provider/modelStreamRequest.js';
import { restoreAttachment } from './transcript-conversion.js';

/** Normalize one attachment instance to 0..N messages. （添付インスタンス 1 件を 0..N 件のメッセージへ正規化する） */
export function normalizeAttachmentForAPI(
  attachment: Attachment,
): ModelStreamUserMessage[] {
  return attachment.toUserMessages();
}

/**
 * Restore transcript payloads in an AttachmentMessage array and merge the
 * resulting user messages. Unknown attachments contribute no messages.
 *
 * Adjacent user messages are merged: if the previous message was also a
 * user message, content blocks are appended to it rather than creating a
 * new message. This produces the minimum number of turns.
 *
 *
 * 日本語
 * AttachmentMessage 配列に含まれるトランスクリプトのペイロードを復元し、
 * 得られた user メッセージを結合する。未知の添付は何もメッセージを生まない。
 *
 * 隣接する user メッセージは結合される。直前のメッセージも user メッセージなら、
 * 新しいメッセージを作らずにそのコンテンツブロックへ追記する。これによりターン数が最小になる。
 *
 * 【補足】このループで生成されるのは user メッセージだけなので、実質的には全添付が
 * 1 つの user メッセージに集約される（結果配列の長さは 0 か 1）。
 *
 * @param attachmentMessages - Array of AttachmentMessage to normalize（正規化対象の AttachmentMessage 配列）
 * @returns Flattened, merged array of user messages ready for injection（注入可能な、平坦化・結合済みの user メッセージ配列）
 */
export function normalizeAttachmentsForAPI(
  attachmentMessages: readonly AttachmentMessage[],
): ModelStreamUserMessage[] {
  const result: ModelStreamUserMessage[] = [];

  for (const message of attachmentMessages) {
    // 【補足】restoreAttachment() は未知の type なら undefined を返すので、その添付は読み飛ばす。
    const attachment = restoreAttachment(message.attachment);
    if (!attachment) continue;

    const expanded = normalizeAttachmentForAPI(attachment);

    for (const msg of expanded) {
      const last = result[result.length - 1];
      // 【補足】content は「文字列」または「ブロック配列」のユニオン型。結合のために常に
      // ブロック配列へそろえるヘルパー（文字列なら text ブロック 1 個に包む）。
      const blocks = (content: ModelStreamUserMessage['content']): readonly ModelInputContentBlock[] =>
        typeof content === 'string' ? [{ type: 'text', text: content }] : content;
      if (last !== undefined) {
        result[result.length - 1] = {
          role: 'user', content: [...blocks(last.content), ...blocks(msg.content)],
        };
      } else {
        result.push({ ...msg, content: [...blocks(msg.content)] });
      }
    }
  }

  return result;
}
