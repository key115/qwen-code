/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 圧縮（要約）リクエストを送る前に、メッセージ中の画像ブロックを
// "[image]" というテキストのプレースホルダーに置き換える。
// 呼び出し元: fork-compact.ts（フォーク要約コンテキストを作るとき、およびメディア過大で再試行するとき）。
import type { ModelStreamMessage } from '../provider/modelStreamRequest.js';

const IMAGE_PLACEHOLDER = '[image]';

/**
 * Replace inline image bytes in an API-ready compact context with
 * text placeholders. Running after attachment projection also covers images
 * stored as image_file, pdf_file, or queued_command attachments.
 *
 * A compaction summary only needs to retain the fact that media appeared in
 * the conversation. Sending the original base64 again can make the summary
 * request exceed the provider's body-size limit. The input is never mutated.
 *
 * 日本語
 * API 送信形式に変換済みの圧縮用コンテキストに含まれるインライン画像のバイト列を、
 * テキストのプレースホルダーに置き換える。添付の展開（projection）後に実行するので、
 * image_file / pdf_file / queued_command 添付として保存された画像も対象になる。
 *
 * 圧縮の要約に必要なのは「会話中にメディアがあった」という事実だけである。
 * 元の base64 を再送すると、要約リクエストがプロバイダーのリクエストボディサイズ上限を超えうる。
 * 入力は決して変更しない（イミュータブル）。
 * 【補足】画像を含まないメッセージ、user/tool 以外のロール、文字列 content のメッセージは同じ参照をそのまま返し、
 * 画像を含むものだけスプレッド構文（{ ...message }）で浅いコピーを作って content を差し替える。
 */
export function stripInlineDataForCompaction(
  messages: readonly ModelStreamMessage[],
): ModelStreamMessage[] {
  return messages.map((message) => {
    if ((message.role !== 'user' && message.role !== 'tool') || typeof message.content === 'string' ||
      !message.content.some((block) => block.type === 'image')) return message;
    return { ...message, content: message.content.map((block) =>
      block.type === 'image' ? { type: 'text', text: IMAGE_PLACEHOLDER } : block,
    ) };
  });
}
