/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PartListUnion } from '@google/genai';
import {
  filterOrphanedImages,
  parseImagePlaceholderIds,
  type PastedContent,
} from '@qwen-code/core';
import { extractContentBlocks } from '../../session/messageInput.js';

// 【補足】このファイルの役割: TUI の入力（文字列や Gemini 形式の Part 配列）と、貼り付け済み画像を
// セッションへ送る「コンテンツブロック（content blocks）」配列に変換する。
// ブロックは `{ type: 'text', text }` や `{ type: 'image', source: { type: 'base64', ... } }` のような
// Anthropic Messages API 風の形をしている。
// 主な呼び出し元: ui/session/useSession.ts の送信処理（partToContentBlocks でブロックを作り、
// extractTextFromBlocks で表示・履歴用のテキストを取り出す）。
// 関連: session/messageInput.ts の extractContentBlocks、@qwen-code/core の text-expander.ts
// （[Image #N] プレースホルダーの解析）。
//
// 【補足】`Array<{ type: string; [key: string]: unknown }>` は「type プロパティを必ず持ち、
// それ以外は任意のキーを持てるオブジェクト」の配列。Java でいう Map<String, Object> に
// 必須キー type を足したようなイメージ。

// 【補足】入力 content をコンテンツブロック配列に変換し、pastedContents があれば画像ブロックを末尾に足す。
// 手順:
//  1. null/undefined なら空配列。
//  2. 文字列なら（空白だけなら空文字扱いで）text ブロック 1 個にする。
//  3. Part / Part 配列なら各要素を partToContentBlock で変換し、変換できなかった null は
//     extractContentBlocks が取り除く。
//  4. 貼り付け内容（pastedContents）があれば、本文テキストを手掛かりに画像ブロックを後ろに連結する。
export function partToContentBlocks(
  content: PartListUnion,
  pastedContents?: Record<number, PastedContent>,
): Array<{ type: string; [key: string]: unknown }> {
  let blocks: Array<{ type: string; [key: string]: unknown }>;
  if (content == null) {
    blocks = [];
  } else if (typeof content === 'string') {
    blocks = extractContentBlocks(content.trim() ? content : '');
  } else {
    const parts = Array.isArray(content) ? content : [content];
    blocks = extractContentBlocks(parts.map(partToContentBlock));
  }
  if (!pastedContents) {
    return blocks;
  }
  return [
    ...blocks,
    ...pastedContentsToContentBlocks(
      pastedContents,
      extractTextFromBlocks(blocks),
    ),
  ];
}

// 【補足】Part 1 個をコンテンツブロック 1 個に変換する。対応できない形なら null を返す。
// 受け付ける形:
//  - 文字列 → text ブロック
//  - `{ text: string }`（Gemini の text Part）→ text ブロック
//  - `{ type: 'image', source: {...} }`（すでにブロック形式の画像）→ そのまま image ブロック
//  - `{ inlineData: { mimeType, data } }`（Gemini の画像 Part、data は base64）→ base64 の image ブロック。
//    mimeType がなければ image/png とみなす。
// part は unknown 型なので、`'text' in part` などで存在を確かめてから `as` で型を付けて読む
// （TypeScript では unknown のままプロパティを読めないため）。
function partToContentBlock(
  part: unknown,
): { type: string; [key: string]: unknown } | null {
  if (typeof part === 'string') {
    return { type: 'text', text: part };
  }
  if (part == null || typeof part !== 'object') {
    return null;
  }
  if ('text' in part && typeof (part as { text?: unknown }).text === 'string') {
    return { type: 'text', text: (part as { text: string }).text };
  }
  if ((part as { type?: unknown }).type === 'image' && 'source' in part) {
    const source = (part as { source?: unknown }).source;
    if (source != null && typeof source === 'object') {
      return { type: 'image', source };
    }
  }
  if ('inlineData' in part) {
    const inline = (part as { inlineData?: unknown }).inlineData;
    if (inline != null && typeof inline === 'object') {
      const inlineRecord = inline as { mimeType?: unknown; data?: unknown };
      if (typeof inlineRecord.data === 'string') {
        return {
          type: 'image',
          source: {
            type: 'base64',
            media_type:
              typeof inlineRecord.mimeType === 'string'
                ? inlineRecord.mimeType
                : 'image/png',
            data: inlineRecord.data,
          },
        };
      }
    }
  }
  return null;
}

// 【補足】ブロック配列から text ブロックの文字列だけを順に連結して返す（画像は無視）。
// useSession.ts では送信メッセージの text 欄に使い、ここでも画像プレースホルダーの検出元として使う。
export function extractTextFromBlocks(
  blocks: Array<{ type: string; [key: string]: unknown }>,
): string {
  return blocks
    .filter((block) => block.type === 'text')
    .map((block) => {
      const text = block['text'];
      return typeof text === 'string' ? text : '';
    })
    .join('');
}

// 【補足】貼り付け内容（キーは貼り付け ID）から、送信すべき画像だけを base64 の image ブロックにする。
// 手順:
//  1. filterOrphanedImages で、本文に `[Image #N]` が残っていない画像（ユーザーが消した画像）を除く。
//     テキストの貼り付けは本文に展開済みなので、ここでは画像だけを扱う。
//  2. 本文中のプレースホルダーの出現順に画像 ID を並べる。
//  3. 残りの画像（プレースホルダーに現れない ID）を ID の昇順で後ろに足す。
//     中身が空の画像は送らない。
// 例: 本文が "見て [Image #2] と [Image #1]" なら、画像は #2 → #1 の順で送られる。
// 【推測】1 の時点で参照されない画像は除かれているため、3 は通常空になる。念のための保険と思われる。
function pastedContentsToContentBlocks(
  pastedContents: Record<number, PastedContent>,
  promptText: string,
): Array<{ type: string; [key: string]: unknown }> {
  const filtered = filterOrphanedImages(pastedContents, promptText);
  const placeholderIds = parseImagePlaceholderIds(promptText);
  const ids = [
    ...placeholderIds.filter(
      (id) => filtered[id]?.type === 'image' && filtered[id].content.length > 0,
    ),
    ...Object.keys(filtered)
      .map((id) => Number(id))
      .filter(
        (id) =>
          filtered[id]?.type === 'image' &&
          filtered[id].content.length > 0 &&
          !placeholderIds.includes(id),
      )
      .sort((a, b) => a - b),
  ];
  return ids.map((id) => {
    const image = filtered[id];
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: image.mediaType ?? 'image/png',
        data: image.content,
      },
    };
  });
}
