/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { MAX_TERMINAL_IMAGE_BYTES } from '@qwen-code/qwen-code-core';
import type { InlineImageData } from '../types.js';

// 【補足】このファイルの役割: メッセージやツール結果の Part 配列（@google/genai の形式）から、
// 端末にインライン表示する画像（base64 の inlineData）を取り出す。
// 1 項目あたりの表示枚数とデータサイズに上限を設け、超えた分は「[+N more images]」のように数だけ示す。
// 呼び出し元: packages/cli/src/ui/hooks/useReactToolScheduler.ts、ui/utils/resumeHistoryUtils.ts、
// ui/components/messages/ToolMessage.tsx / ConversationMessages.tsx、ui/opentui/item-projection.ts など。

// 【補足】1 項目に表示する画像の最大数と、base64 文字列の最大長。
// base64 は 3 バイトを 4 文字で表すので、バイト上限 × 4/3（+ パディング分 4）で文字数上限にしている。
export const MAX_INLINE_IMAGES_PER_ITEM = 4;
export const MAX_INLINE_IMAGE_ENCODED_LENGTH =
  Math.ceil((MAX_TERMINAL_IMAGE_BYTES * 4) / 3) + 4;

// 【補足】テキストと画像が混在するメッセージを、表示順の「連続区間（run）」に分けたもの。
// 連続したテキストは 1 つの text にまとめ、上限を超えた画像は omitted_images の枚数として表す。
export type InlineContentRun =
  | { kind: 'text'; text: string }
  | { kind: 'image'; image: InlineImageData }
  | { kind: 'omitted_images'; count: number };

export interface InlineImageCollection {
  images: InlineImageData[];
  omittedImageCount: number;
}

export function formatInlineImageOverflow(count: number): string {
  return `[+${count} more ${count === 1 ? 'image' : 'images'}]`;
}

// 【補足】Part が表示可能な画像なら { data, mimeType } を返す。MIME タイプが image/ で始まらない、
// データが文字列でない・空・大きすぎる場合は null（表示しない）。
export function getInlineImageData(part: Part): InlineImageData | null {
  const inlineData = part.inlineData;
  if (
    !inlineData?.mimeType?.trim().toLowerCase().startsWith('image/') ||
    typeof inlineData.data !== 'string' ||
    inlineData.data.length === 0 ||
    inlineData.data.length > MAX_INLINE_IMAGE_ENCODED_LENGTH
  ) {
    return null;
  }

  return {
    data: inlineData.data,
    mimeType: inlineData.mimeType,
  };
}

// 【補足】Part 配列から画像だけを集める（テキストとの順序は保持しない）。functionResponse の中に
// 入れ子になった parts（ツールが返した画像）も対象にする。上限を超えた画像は omittedImageCount に数える。
export function collectInlineImages(
  parts: Part[] | undefined,
): InlineImageCollection {
  if (!parts) {
    return { images: [], omittedImageCount: 0 };
  }

  const images: InlineImageData[] = [];
  let omittedImageCount = 0;
  const collectImage = (part: Part) => {
    const image = getInlineImageData(part);
    if (!image) {
      return;
    }
    if (images.length < MAX_INLINE_IMAGES_PER_ITEM) {
      images.push(image);
    } else {
      omittedImageCount++;
    }
  };

  for (const part of parts) {
    collectImage(part);

    for (const nested of part.functionResponse?.parts ?? []) {
      collectImage(nested as Part);
    }
  }
  return { images, omittedImageCount };
}

// 【補足】Part 配列を、テキストと画像の表示順を保った InlineContentRun の配列に変換する。
// 思考（thought）Part は除外する。画像が来たらそれまでのテキストを確定（flushText）してから画像を追加し、
// 上限超過分は 1 つの omitted_images にまとめて枚数を数え上げる（overflowRun を参照で保持して count を増やす）。
// textSeparator は連続するテキスト Part を連結するときの区切り文字。
// 【補足】`Extract<InlineContentRun, { kind: 'omitted_images' }>` はユニオン型から該当する型だけを取り出す組み込み型。
export function extractInlineContentRuns(
  parts: Part[] | undefined,
  textSeparator = '',
): InlineContentRun[] {
  if (!parts) {
    return [];
  }

  const runs: InlineContentRun[] = [];
  let textParts: string[] = [];
  let displayedImageCount = 0;
  let overflowRun: Extract<
    InlineContentRun,
    { kind: 'omitted_images' }
  > | null = null;
  const flushText = () => {
    if (textParts.length === 0) return;
    runs.push({ kind: 'text', text: textParts.join(textSeparator) });
    textParts = [];
  };

  for (const part of parts) {
    if (part.thought) continue;
    if (part.text) {
      textParts.push(part.text);
    }
    const image = getInlineImageData(part);
    if (image) {
      flushText();
      if (displayedImageCount < MAX_INLINE_IMAGES_PER_ITEM) {
        runs.push({ kind: 'image', image });
        displayedImageCount++;
      } else if (overflowRun) {
        overflowRun.count++;
      } else {
        overflowRun = { kind: 'omitted_images', count: 1 };
        runs.push(overflowRun);
      }
    }
  }
  flushText();
  return runs;
}
