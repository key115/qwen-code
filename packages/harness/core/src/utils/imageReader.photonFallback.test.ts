/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PhotonImage } from '@silvia-odwyer/photon-node';
import { describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: sharp が読み込めず、Photon（WebAssembly 版の画像処理ライブラリ）に
// フォールバックしたときの imageReader.ts の挙動をテストする。
// imageReader.noSharpBuild.test.ts（Photon も無い）と違い、ここでは Photon が使えるので
// デコードによる完全な検証・JPEG/PNG への再エンコード・縮小が可能になる。
// 対象関数:
//   - maybeResizeAndDownsampleImageBuffer: 寸法・容量の上限に合わせて画像を縮小/圧縮する
//   - processImageBufferWithMediaLimits: LLM API が受け付ける形式（PNG 等）へ変換する
// 【補足】sharp の import を、ネイティブバイナリが無いときと同じエラーで失敗させる。
vi.mock('sharp', () => {
  throw new Error("Cannot open shared library 'sharp-linux-x64.node'");
});

import {
  maybeResizeAndDownsampleImageBuffer,
  processImageBufferWithMediaLimits,
} from './imageReader.js';
import { IMAGE_TARGET_RAW_SIZE } from './constants.js';

// 【補足】11x11 の正しい PNG と、Photon がデコードできる形式（PNG/JPEG/WebP）のテスト画像。
// JPEG は即時実行関数（IIFE）で PNG から変換して作る。下で宣言している createPng を
// ここで呼べるのは、function 宣言が巻き上げ（hoisting）されるため。
const validPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAsAAAALCAYAAACprHcmAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAFklEQVR4nGO4oyHyn1jMMKpYY2iHBgB1vfzgoM5voQAAAABJRU5ErkJggg==',
  'base64',
);
const compatibleImages = [
  {
    format: 'png',
    buffer: validPng,
  },
  {
    format: 'jpeg',
    buffer: (() => {
      const image = PhotonImage.new_from_byteslice(createPng(11, 11));
      try {
        return Buffer.from(image.get_bytes_jpeg(80));
      } finally {
        image.free();
      }
    })(),
  },
  {
    format: 'webp',
    buffer: Buffer.from(
      'UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoLAAsAAUAmJaACdLoB+AADsAD+7/3D/zBK/INzr/+/aXvtL32l/qEAAAA=',
      'base64',
    ),
  },
] as const;

// 【補足】RGBA（1 画素 4 バイト）の赤っぽい単色画像を Photon で PNG にエンコードする。
// PhotonImage は WASM メモリを使うので finally で free() する。
function createPng(width: number, height: number): Buffer {
  const pixels = new Uint8Array(width * height * 4);
  for (let offset = 0; offset < pixels.length; offset += 4) {
    pixels[offset] = 220;
    pixels[offset + 1] = 40;
    pixels[offset + 2] = 20;
    pixels[offset + 3] = 255;
  }
  const image = new PhotonImage(pixels, width, height);
  try {
    return Buffer.from(image.get_bytes());
  } finally {
    image.free();
  }
}

// 【補足】11x11・32bit の BMP をバイト単位で手作りする。
//   オフセット 0: 'BM' シグネチャ / 2: ファイルサイズ / 10: 画素データ開始位置（54）
//   14: 情報ヘッダーサイズ（40）/ 18,22: 幅・高さ / 26: プレーン数 / 28: ビット深度 / 34: 画素データサイズ
// 画素は BGRA 順なので [20, 40, 220, 255] は赤っぽい色になる。
function createBmp(): Buffer {
  const width = 11;
  const height = 11;
  const pixelBytes = width * height * 4;
  const bmp = Buffer.alloc(54 + pixelBytes);
  bmp.write('BM', 0, 'ascii');
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(height, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(32, 28);
  bmp.writeUInt32LE(pixelBytes, 34);
  for (let offset = 54; offset < bmp.length; offset += 4) {
    bmp.set([20, 40, 220, 255], offset);
  }
  return bmp;
}

describe('imageReader portable WebAssembly fallback', () => {
  // 【補足】上限内の画像は Photon で完全にデコードして正しさを確かめたうえで、元のバイト列を
  // そのまま返す（不要な再エンコードで画質やサイズを変えない）。次の it.each は形式ごとの同じ検証。
  it('fully decodes a compatible image before preserving original bytes', async () => {
    const result = await maybeResizeAndDownsampleImageBuffer(
      validPng,
      validPng.length,
      'png',
    );

    expect(result.buffer).toEqual(validPng);
    expect(result.mediaType).toBe('png');
    expect(result.dimensions?.originalWidth).toBe(11);
    expect(result.dimensions?.originalHeight).toBe(11);
  });

  it.each(compatibleImages)(
    'fully decodes compatible $format input',
    async ({ format, buffer }) => {
      const result = await maybeResizeAndDownsampleImageBuffer(
        buffer,
        buffer.length,
        format,
      );

      expect(result.buffer).toEqual(buffer);
      expect(result.mediaType).toBe(format);
    },
  );

  // 【補足】第 2 引数（元のファイルサイズ）を上限 IMAGE_TARGET_RAW_SIZE より 1 大きく申告し、
  // 圧縮が必要な状況を作る。Photon で再エンコードされ、寸法は変えずにサイズが上限以下になること。
  it('uses WebAssembly encoding when the original size requires compression', async () => {
    const result = await maybeResizeAndDownsampleImageBuffer(
      validPng,
      IMAGE_TARGET_RAW_SIZE + 1,
      'png',
    );
    const decoded = PhotonImage.new_from_byteslice(result.buffer);
    try {
      expect(decoded.get_width()).toBe(11);
      expect(decoded.get_height()).toBe(11);
      expect(result.buffer.length).toBeLessThanOrEqual(IMAGE_TARGET_RAW_SIZE);
    } finally {
      decoded.free();
    }
  });

  // 【補足】幅 2100 は上限 2000 を超えるので縮小される。縦横比を保って高さは 12→11
  // （12 * 2000 / 2100 ≈ 11.4 を切り捨て）になり、元と表示サイズの両方が dimensions に記録される。
  it('resizes dimensions that the raw passthrough cannot accept', async () => {
    const input = createPng(2100, 12);
    const result = await maybeResizeAndDownsampleImageBuffer(
      input,
      input.length,
      'png',
    );

    expect(result.dimensions).toEqual({
      originalWidth: 2100,
      originalHeight: 12,
      displayWidth: 2000,
      displayHeight: 11,
    });
    const decoded = PhotonImage.new_from_byteslice(result.buffer);
    try {
      expect(decoded.get_width()).toBe(2000);
      expect(decoded.get_height()).toBe(11);
    } finally {
      decoded.free();
    }
  });

  // 【補足】極端に横長（4465x19）だと縮小後に短辺が最小寸法を下回り、余白追加（padding）が必要になる。
  // Photon 経路では padding を行えないため、'cannot add padding' で拒否する。
  it('rejects resizing when the portable processor cannot pad the short edge', async () => {
    const input = createPng(4465, 19);

    await expect(
      maybeResizeAndDownsampleImageBuffer(input, input.length, 'png'),
    ).rejects.toThrow(/cannot add padding/);
  });

  // 【補足】多くの LLM API は BMP を受け付けないため PNG に変換する。結果の先頭 8 バイトが
  // PNG シグネチャ（\x89PNG\r\n\x1a\n）であることで、本当に PNG になったかを確認している。
  it('converts BMP input to an API-compatible PNG', async () => {
    const result = await processImageBufferWithMediaLimits(createBmp(), {
      originalMediaType: 'image/bmp',
    });

    expect(result.mediaType).toBe('image/png');
    expect(Buffer.from(result.base64, 'base64').subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
  });

  // 【補足】壊れた PNG は WASM でデコードする前の構造チェックで拒否される（安全側に倒す fail closed）。
  it('fails closed on a truncated container before WebAssembly decoding', async () => {
    await expect(
      maybeResizeAndDownsampleImageBuffer(
        validPng.subarray(0, validPng.length - 12),
        validPng.length - 12,
        'png',
      ),
    ).rejects.toThrow('invalid PNG structure (missing IEND chunk)');
  });
});
