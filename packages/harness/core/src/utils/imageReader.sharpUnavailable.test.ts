/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Covers a poisoned Sharp module cache whose export is not callable. （エクスポートが呼び出し不能な、汚染された Sharp のモジュールキャッシュのケースをカバーする） */

// 【補足】このファイルの役割: imageReader.ts の getSharp() が「sharp の import は成功したが、
// 中身が関数でない（呼び出せない）」状態に陥ったときの挙動をテストする。
// Bun でコンパイルしたバイナリでは、一時ディレクトリのネイティブファイルが OS に削除されると
// モジュールキャッシュが壊れ、以後「T is not a function」のような分かりにくい TypeError が出る。
// imageReader.ts はこれを「sharp 使用不可」として扱い、検証済みの画像だけをパススルーする。
// ここでは Photon も使えない状態にして、その最小限のパススルー経路を検証する。

import { describe, expect, it, vi } from 'vitest';

// 【補足】Photon の require を常に失敗させる（imageReader.noSharpBuild.test.ts と同じ仕組み）。
vi.mock('node:module', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:module')>();
  return {
    ...original,
    createRequire: (url: string | URL) => {
      const realRequire = original.createRequire(url);
      const wrappedRequire = ((request: string) => {
        if (request === '@silvia-odwyer/photon-node') {
          throw new Error('Photon unavailable in raw-passthrough test');
        }
        return realRequire(request);
      }) as NodeJS.Require;
      Object.assign(wrappedRequire, realRequire);
      return wrappedRequire;
    },
  };
});

// 【補足】sharp の default エクスポートを空オブジェクト（関数ではない）にして、汚染されたキャッシュを模擬する。
vi.mock('sharp', () => ({ default: {} }));

import {
  maybeResizeAndDownsampleImageBuffer,
  processImageBufferWithMediaLimits,
} from './imageReader.js';

const validPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAsAAAALCAYAAACprHcmAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAFklEQVR4nGO4oyHyn1jMMKpYY2iHBgB1vfzgoM5voQAAAABJRU5ErkJggg==',
  'base64',
);
const tooSmallPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

describe('imageReader when the Sharp module cache is poisoned', () => {
  // 【補足】画像処理系が 1 つも無くても、構造チェック（IEND チャンクの有無）は行われ壊れた PNG は拒否される。
  it('rejects an incomplete PNG even when neither image processor is available', async () => {
    const incomplete = validPng.subarray(0, validPng.length - 12);
    await expect(
      maybeResizeAndDownsampleImageBuffer(incomplete, incomplete.length, 'png'),
    ).rejects.toThrow('invalid PNG structure (missing IEND chunk)');
  });

  // 【補足】「呼び出し不能」エラーをユーザーに見せず、検証済みの画像はそのまま通すこと。
  it('passes a verified image through instead of surfacing a callable error', async () => {
    const result = await maybeResizeAndDownsampleImageBuffer(
      validPng,
      validPng.length,
      'png',
    );

    expect(result.buffer).toEqual(validPng);
    expect(result.mediaType).toBe('png');
  });

  // 【補足】上位の processImageBufferWithMediaLimits（Base64 化して LLM に渡す直前の処理）を通しても、
  // 元の画像が変化せずに Base64 として出てくること。
  it('propagates the verified original through the media-limits pipeline', async () => {
    const result = await processImageBufferWithMediaLimits(validPng, {
      originalMediaType: 'image/png',
    });

    expect(result.base64).toBe(validPng.toString('base64'));
    expect(result.mediaType).toBe('image/png');
  });

  // 【補足】1x1 の極小画像は余白追加（padding）ができないので拒否される。
  it('rejects an image below the minimum dimensions when no processor can pad it', async () => {
    await expect(
      maybeResizeAndDownsampleImageBuffer(
        tooSmallPng,
        tooSmallPng.length,
        'png',
      ),
    ).rejects.toThrow(/dimensions could not be verified/);
  });
});
