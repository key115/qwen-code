/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./inline-image-parts.ts のテスト。モデルの応答やツール結果の
// Part 配列（@google/genai 形式。text / inlineData / functionResponse などを持つ）から、端末に
// インライン表示する画像（base64 の inlineData）を取り出す処理を検証する。
// 1 項目あたりの枚数上限（MAX_INLINE_IMAGES_PER_ITEM）とサイズ上限（MAX_INLINE_IMAGE_ENCODED_LENGTH）を
// 超えたら表示せず、省略枚数だけを伝えること（巨大画像で端末描画が固まるのを防ぐ）が重要な点。
// 呼び出し元: hooks/useReactToolScheduler.ts、components/messages/ToolMessage.tsx など。
import { describe, expect, it } from 'vitest';
import {
  collectInlineImages,
  extractInlineContentRuns,
  getInlineImageData,
  MAX_INLINE_IMAGE_ENCODED_LENGTH,
  MAX_INLINE_IMAGES_PER_ITEM,
} from './inline-image-parts.js';

describe('collectInlineImages', () => {
  // 【補足】直下の inlineData から画像を取り出す。表示に不要な displayName は結果に含めない。
  it('extracts an image from a top-level tool response part', () => {
    const image = {
      data: 'aW1hZ2U=',
      mimeType: 'image/png',
      displayName: 'chart.png',
    };

    expect(collectInlineImages([{ inlineData: image }])).toEqual({
      images: [{ data: image.data, mimeType: image.mimeType }],
      omittedImageCount: 0,
    });
  });

  // 【補足】ツール結果（functionResponse）の中にネストした parts の画像も拾う。
  it('extracts an image from nested function response parts', () => {
    const image = {
      data: 'bmVzdGVkLWltYWdl',
      mimeType: 'image/webp',
    };

    expect(
      collectInlineImages([
        {
          functionResponse: {
            id: 'call-1',
            name: 'generate_image',
            response: { output: 'done' },
            parts: [{ inlineData: image }],
          },
        },
      ]),
    ).toEqual({ images: [image], omittedImageCount: 0 });
  });

  // 【補足】MIME タイプが image/ でないデータ（text/plain 等）は画像として扱わない。
  it('ignores non-image inline data', () => {
    expect(
      collectInlineImages([
        {
          inlineData: {
            data: 'bm90LWFuLWltYWdl',
            mimeType: 'text/plain',
          },
        },
      ]),
    ).toEqual({ images: [], omittedImageCount: 0 });
  });

  // 【補足】上限枚数を超えた分は捨て、何枚省略したか（omittedImageCount）を返す。
  it('caps images and reports how many were omitted', () => {
    const images = Array.from(
      { length: MAX_INLINE_IMAGES_PER_ITEM + 2 },
      (_, index) => ({
        data: Buffer.from(`image-${index}`).toString('base64'),
        mimeType: 'image/png',
      }),
    );

    expect(
      collectInlineImages(images.map((inlineData) => ({ inlineData }))),
    ).toEqual({
      images: images.slice(0, MAX_INLINE_IMAGES_PER_ITEM),
      omittedImageCount: 2,
    });
  });
});

describe('getInlineImageData', () => {
  // 【補足】base64 文字列が上限長を 1 文字でも超えたら null（表示しない）。
  it('rejects payloads above the renderer encoded-length limit', () => {
    expect(
      getInlineImageData({
        inlineData: {
          data: 'A'.repeat(MAX_INLINE_IMAGE_ENCODED_LENGTH + 1),
          mimeType: 'image/png',
        },
      }),
    ).toBeNull();
  });
});

describe('extractInlineContentRuns', () => {
  // 【補足】extractInlineContentRuns: テキストと画像を表示順のまま区間（run）に分ける。
  // 思考（thought: true）のテキストは本文ではないので含めない。
  it('preserves text-image-text order and skips thought parts', () => {
    const image = {
      data: 'aW1hZ2U=',
      mimeType: 'image/png',
    };

    expect(
      extractInlineContentRuns([
        { text: 'before' },
        { text: 'hidden reasoning', thought: true },
        { inlineData: image },
        { text: 'after' },
      ]),
    ).toEqual([
      { kind: 'text', text: 'before' },
      { kind: 'image', image },
      { kind: 'text', text: 'after' },
    ]);
  });

  // 【補足】上限を超えた画像は、最初に省略が起きた位置に omitted_images（枚数）の印を 1 つ置く。
  // 後続のテキストの位置関係は保たれる。
  it('caps images and preserves an overflow marker at the first omission', () => {
    const images = Array.from(
      { length: MAX_INLINE_IMAGES_PER_ITEM + 2 },
      (_, index) => ({
        data: Buffer.from(`image-${index}`).toString('base64'),
        mimeType: 'image/png',
      }),
    );

    expect(
      extractInlineContentRuns([
        { text: 'before' },
        ...images.map((inlineData) => ({ inlineData })),
        { text: 'after' },
      ]),
    ).toEqual([
      { kind: 'text', text: 'before' },
      ...images
        .slice(0, MAX_INLINE_IMAGES_PER_ITEM)
        .map((image) => ({ kind: 'image' as const, image })),
      { kind: 'omitted_images', count: 2 },
      { kind: 'text', text: 'after' },
    ]);
  });
});
