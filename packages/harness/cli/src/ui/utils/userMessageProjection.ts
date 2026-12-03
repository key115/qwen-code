/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HistoryItemWithoutId } from '../types.js';

// 【補足】このファイルの役割: ユーザーが送ったメッセージを、画面の履歴に表示する項目
// （type: 'user'）へ変換して追加する。呼び出し元は ui/session/cliSessionBridge.ts。
// 似た処理の ./userMessageContent.ts は保存済み記録の復元用、こちらは送信時のブロックを扱う。
export interface UserMessageDisplayContent {
  text: string;
  images: Array<{ media_type: string; data: string; blob_id?: string }>;
}

export function appendUserMessageToHistory(
  content: UserMessageDisplayContent,
  addHistoryItem: (item: HistoryItemWithoutId) => void,
): void {
  // 【補足】`'user' as const` はリテラル型 'user' として扱わせる指定（ただの string に広げない）。
  // `...(条件 ? { images } : {})` は条件付きでプロパティを足すスプレッド構文で、
  // 画像が無いときは images キー自体を含めない。
  const historyItem = {
    type: 'user' as const,
    text: content.text,
    ...(content.images.length > 0 ? { images: content.images } : {}),
  };
  addHistoryItem(historyItem);
}

// 【補足】ブロック配列から画像だけを取り出す。base64 は data に画像本体を、blob_ref は
// data を空にして blob_id に参照を入れる（userMessageContent.ts の同名処理と同じ規則）。
export function extractUserMessageImages(
  blocks: Array<{ type: string; [key: string]: unknown }>,
): Array<{ media_type: string; data: string; blob_id?: string }> {
  const images: Array<{ media_type: string; data: string; blob_id?: string }> =
    [];
  for (const block of blocks) {
    if (block.type !== 'image') continue;
    const source = block['source'];
    if (source == null || typeof source !== 'object') continue;
    const sourceRecord = source as Record<string, unknown>;
    const mediaType = sourceRecord['media_type'];
    const data = sourceRecord['data'];
    const blobId = sourceRecord['blob_id'];
    if (
      sourceRecord['type'] === 'base64' &&
      typeof mediaType === 'string' &&
      typeof data === 'string'
    ) {
      images.push({
        media_type: mediaType,
        data,
      });
    } else if (
      sourceRecord['type'] === 'blob_ref' &&
      typeof blobId === 'string'
    ) {
      images.push({
        media_type: typeof mediaType === 'string' ? mediaType : 'image/png',
        data: '',
        blob_id: blobId,
      });
    }
  }
  return images;
}
