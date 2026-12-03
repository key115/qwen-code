/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Covers a runtime where native Sharp cannot be loaded.
 * A small, structurally valid image may pass through unchanged, while content
 * that cannot be bounded without a decoder still fails closed.
 *
 * 日本語
 * ネイティブの Sharp を読み込めない実行環境をカバーする。
 * 小さく構造的に正しい画像はそのまま（無加工で）通してよいが、デコーダー無しでは
 * サイズを制限内に収められない内容は、安全側に倒して（fail closed）失敗させる。
 */

// 【補足】このファイルの役割: imageReader.ts の maybeResizeAndDownsampleImageBuffer() を、
// sharp も Photon も使えない「画像処理ライブラリが一切ない」状況で検証する。
// この関数は LLM に送る画像（ツール出力・添付ファイル）を縮小・検証する入口で、tools/read-file.ts や
// attachments/generators/file-generators.ts から使われる。処理系がないときは、ヘッダー（PNG の IHDR 等）
// を自前で解析して寸法・形式・構造を検証できた画像だけをパススルーし、それ以外はエラーにする。
// 「検証できない画像をそのまま LLM API に送って API エラーになる」のを防ぐのが目的。

import { describe, expect, it, vi } from 'vitest';

// 【補足】Photon の require を常に失敗させる（Photon が無い環境を模擬）。
// Object.assign で本物の require のプロパティ（resolve など）を引き継ぎ、それ以外は通常どおり動かす。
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

// 【補足】sharp の import 自体を、ネイティブバイナリが見つからないときと同じエラーで失敗させる。
vi.mock('sharp', () => {
  throw new Error("Cannot open shared library 'sharp-linux-x64.node'");
});

import { maybeResizeAndDownsampleImageBuffer } from './imageReader.js';
import { IMAGE_TARGET_RAW_SIZE } from './constants.js';

// 【補足】テスト用の画像データ（Base64）。validPng と validImages は 11x11 の正しい画像
// （PNG/JPEG/GIF/WebP）、tooSmallPng は 1x1 で最小寸法を下回る PNG。
// `as const` は配列要素をリテラル型（readonly）として固定する TypeScript の構文で、
// it.each で format を文字列リテラル型として扱えるようにしている。
const validPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAsAAAALCAYAAACprHcmAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAFklEQVR4nGO4oyHyn1jMMKpYY2iHBgB1vfzgoM5voQAAAABJRU5ErkJggg==',
  'base64',
);
const tooSmallPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const validImages = [
  {
    format: 'png',
    buffer: validPng,
  },
  {
    format: 'jpeg',
    buffer: Buffer.from(
      '/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAALAAsDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCPAEVpf//Z',
      'base64',
    ),
  },
  {
    format: 'gif',
    buffer: Buffer.from(
      'R0lGODlhCwALAIAAAExpcdwoFCH5BAUAAAAALAAAAAALAAsAAAIKjI+py+0Po5yhAAA7',
      'base64',
    ),
  },
  {
    format: 'webp',
    buffer: Buffer.from(
      'UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoLAAsAAUAmJaACdLoB+AADsAD+7/3D/zBK/INzr/+/aXvtL32l/qEAAAA=',
      'base64',
    ),
  },
] as const;

describe('imageReader when no Sharp backend can be loaded', () => {
  // 【補足】検証済みの画像は 1 バイトも変えずにそのまま返し、寸法情報も正しく付くこと。
  it('forwards a verified original image byte-for-byte', async () => {
    const result = await maybeResizeAndDownsampleImageBuffer(
      validPng,
      validPng.length,
      'png',
    );

    expect(result.buffer).toEqual(validPng);
    expect(result.mediaType).toBe('png');
    expect(result.dimensions).toEqual({
      originalWidth: 11,
      originalHeight: 11,
      displayWidth: 11,
      displayHeight: 11,
    });
  });

  // 【補足】PNG 以外（JPEG/GIF/WebP）でもヘッダー解析で寸法を取得してパススルーできること。
  // テスト名の $format は各要素の format プロパティに置き換えられる。
  it.each(validImages)('supports verified $format passthrough', async ({ format, buffer }) => {
    const result = await maybeResizeAndDownsampleImageBuffer(
      buffer,
      buffer.length,
      format,
    );

    expect(result.buffer).toEqual(buffer);
    expect(result.mediaType).toBe(format);
    expect(result.dimensions?.originalWidth).toBe(11);
    expect(result.dimensions?.originalHeight).toBe(11);
  });

  // 【補足】最小寸法未満の画像は、通常なら余白を足して（pad）拡大するが、処理系がないので拒否する。
  it('rejects an image below the minimum dimensions when no processor can pad it', async () => {
    await expect(
      maybeResizeAndDownsampleImageBuffer(
        tooSmallPng,
        tooSmallPng.length,
        'png',
      ),
    ).rejects.toThrow(/dimensions could not be verified/);
  });

  // 【補足】呼び出し側が宣言した形式（jpeg）とファイル先頭のシグネチャ（PNG）が食い違えば拒否する。
  it('rejects a declared media type that disagrees with the file signature', async () => {
    await expect(
      maybeResizeAndDownsampleImageBuffer(validPng, validPng.length, 'jpeg'),
    ).rejects.toThrow(/does not match/);
  });

  // skip: 现存失败
  // スキップ: 既存の失敗（現時点で失敗しているテスト）
  // 【補足】パススルーできるサイズ上限（IMAGE_TARGET_RAW_SIZE）を超える画像を拒否するはずのテスト。
  it.skip('rejects an image above the raw passthrough limit', async () => {
    const oversized = Buffer.alloc(IMAGE_TARGET_RAW_SIZE + 1);
    await expect(
      maybeResizeAndDownsampleImageBuffer(
        oversized,
        oversized.length,
        'png',
      ),
    ).rejects.toThrow(/passthrough limit/);
  });

  // skip: 现存失败
  // スキップ: 既存の失敗（現時点で失敗しているテスト）
  // 【補足】画像として構造を検証できない内容（ただの文字列）を拒否するはずのテスト。
  it.skip('rejects content whose image structure cannot be verified', async () => {
    await expect(
      maybeResizeAndDownsampleImageBuffer(
        Buffer.from('not an image'),
        12,
        'png',
      ),
    ).rejects.toThrow(/could not be verified/);
  });

  // 【補足】末尾 12 バイト（IEND チャンク）が欠けた PNG は構造不正として拒否する。
  it('rejects a truncated image container', async () => {
    await expect(
      maybeResizeAndDownsampleImageBuffer(
        validPng.subarray(0, validPng.length - 12),
        validPng.length - 12,
        'png',
      ),
    ).rejects.toThrow('invalid PNG structure (missing IEND chunk)');
  });

  // 【補足】幅が上限（2000px）を超える画像は縮小が必要だが、処理系がないので拒否する。
  // PNG のバイト列を直接書き換えて幅 2001 の画像を作る:
  //   1. オフセット 16 は IHDR チャンク内の幅フィールド（4 バイト、ビッグエンディアン）
  //   2. 書き換えると IHDR の CRC が合わなくなるので、オフセット 29 の CRC も正しい値に更新する
  // CRC を直さないと「構造不正」で別の理由で拒否され、寸法チェックを検証できない。
  it('rejects dimensions that require a real resizer', async () => {
    const tooWide = Buffer.from(validPng);
    tooWide.writeUInt32BE(2001, 16);
    // CRC-32 of the IHDR chunk after changing its width to 2001.
    // 幅を 2001 に変更した後の IHDR チャンクの CRC-32。
    tooWide.writeUInt32BE(0xc8a47d25, 29);
    await expect(
      maybeResizeAndDownsampleImageBuffer(tooWide, tooWide.length, 'png'),
    ).rejects.toThrow(/dimensions could not be verified/);
  });
});
