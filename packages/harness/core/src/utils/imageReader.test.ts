/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import {
  decodeBase64ImageData,
  maybeResizeAndDownsampleImageBuffer,
  processImageBufferWithMediaLimits,
  processImageBufferWithTokenBudget,
  readImageWithMediaLimits,
  type ImageReadResult,
} from './imageReader.js';
import { createJpegBuffer, createPngBuffer } from '../test-utils/index.js';

// 【補足】このファイルの役割: imageReader.ts の主要機能を、本物の sharp を使って総合的にテストする。
// imageReader.ts は LLM に送る画像（Read ツールで読んだ画像、添付画像、MCP ツールの画像出力）を
// 「API が受け付ける形式・寸法・容量」に収める処理を担う。呼び出し元は tools/read-file.ts、
// input/image-pipeline.ts、mcp/tools/mcp-tool.ts など。主な検証対象:
//   - processImageBufferWithMediaLimits: 寸法上限（2000px）・最小寸法・容量の制限に合わせる
//   - processImageBufferWithTokenBudget: さらにトークン予算（maxTokens）に収まるよう圧縮する
//   - PNG の構造検証（CRC・IEND・チャンク長）と Base64 の厳格なデコード
//   - observation: 処理の計測値（テレメトリ用）

// 【補足】画像のトークン数の見積もり（Base64 文字数 × 0.125）。テスト内で予算内かを確かめるための近似式で、
// 実装側の見積もりと同じ係数を使っている【推測】。
function estimatedImageTokens(result: ImageReadResult): number {
  return Math.ceil(result.base64.length * 0.125);
}

// 【補足】幅 3024 で寸法上限を超えるが、8x8 ブロック単位の 16 色の縞模様なので PNG 圧縮が効き
// ファイルサイズは小さい画像を作る。「元画像はトークン予算内だが、寸法制限のための縮小で
// 予算を超えてしまう」という微妙なケースを再現するために使う（下の 'keeps media dimension limits...'）。
async function createLowColorOversizedPng(): Promise<Buffer> {
  const width = 3024;
  const height = 1542;
  const channels = 3;
  const raw = Buffer.alloc(width * height * channels);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * channels;
      const band = ((x >> 3) + (y >> 3)) % 16;
      raw[offset] = band * 16;
      raw[offset + 1] = (band * 7) % 256;
      raw[offset + 2] = (band * 13) % 256;
    }
  }

  return sharp(raw, { raw: { width, height, channels } }).png().toBuffer();
}

describe('imageReader', () => {
  // 【補足】observation（計測値）の検証。縮小不要な画像ではデコードしただけでは圧縮回数
  // （compression_attempts）に数えず 0 のまま、元と保持後のバイト数が同じであること。
  it('measures media processing without counting a pixel decode as compression', async () => {
    const original = await createPngBuffer(100, 100);
    const result = await processImageBufferWithMediaLimits(original);
    expect(result.observation).toMatchObject({ original_bytes: original.length, retained_bytes: original.length, original_width: 100, original_height: 100, compression_attempts: 0 });
    expect(result.observation?.['compression_duration_ms']).toBeGreaterThanOrEqual(0);
  });

  // 【補足】実際に縮小（4000px → 2000px 以下）して再エンコードした場合は 1 回以上数え、
  // retained_bytes が出力のバイト数と一致すること。
  it('counts an actual resize encode and measures resulting bytes', async () => {
    const original = await createPngBuffer(4000, 1000);
    const result = await processImageBufferWithMediaLimits(original);
    expect(result.observation?.['compression_attempts']).toBeGreaterThanOrEqual(1);
    expect(result.observation?.['retained_bytes']).toBe(Buffer.from(result.base64, 'base64').length);
    expect(result.observation?.['original_width']).toBe(4000);
    expect(result.observation?.['retained_width']).toBeLessThan(4000);
  });
  // 【補足】SVG（XML テキスト）は画像として API に送らず拒否する。対応形式は PNG/JPEG/GIF/WebP のみ。
  it('rejects SVG data instead of forwarding it as an image', async () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><circle cx="5" cy="5" r="4"/></svg>',
    );

    await expect(
      maybeResizeAndDownsampleImageBuffer(svg, svg.length, 'svg'),
    ).rejects.toThrow('supported formats are PNG, JPEG, GIF, and WebP');
  });

  describe('PNG container integrity', () => {
    // Synthetic blue pixels and minimal embedded XML; no customer content.
    // The broken export has an invalid metadata CRC and a truncated ending.
    //
    // 日本語
    // 合成した青い画素と最小限の埋め込み XML のみで、顧客のデータは含まない。
    // 壊れた方のエクスポートは、メタデータの CRC が不正で、末尾が切り詰められている。
    // 【補足】fixtures/ 配下の実ファイルを読み込む。import.meta.url はこのテストファイル自身の URL
    // （Java の getClass().getResource に近い使い方）。
    const valid = readFileSync(new URL('./fixtures/embedded-valid.png', import.meta.url));
    const broken = readFileSync(new URL('./fixtures/embedded-broken.png', import.meta.url));

    // 【補足】sharp は画素をデコードできてしまう（寛容）が、imageReader は zTXt チャンクの CRC 不一致を
    // 独自に検出して拒否する。壊れたファイルを LLM API に送ってエラーになるのを防ぐため。
    it('rejects embedded metadata corruption even when Sharp can decode the pixels', async () => {
      await expect(sharp(broken).raw().toBuffer()).resolves.toBeInstanceOf(Buffer);
      await expect(processImageBufferWithMediaLimits(broken)).rejects.toThrow(
        'Unable to read image: invalid PNG structure (CRC mismatch in zTXt chunk). Use a valid image file before retrying.',
      );
    });

    // 【補足】正しい PNG はメタデータ付きでも再エンコードせず、1 バイトも変えずに返す。
    it('preserves a valid PNG with embedded metadata byte for byte', async () => {
      const result = await readImageWithMediaLimits(
        fileURLToPath(new URL('./fixtures/embedded-valid.png', import.meta.url)),
      );
      expect(Buffer.from(result.base64, 'base64')).toEqual(valid);
    });

    // 【補足】PNG 構造の各種破損パターンを検出できること:
    //   1. 末尾の IEND チャンクが無い
    //   2. IHDR の CRC だけ壊す（バイト 29 のビットを 1 つ反転、IEND は完全）
    //   3. 先頭チャンクの長さ（オフセット 8）を 0xffffffff にしてデータ長を超えさせる
    //   4. IEND の後ろに余計なデータがある
    it.each([
      {
        name: 'missing IEND',
        bytes: valid.subarray(0, valid.length - 12),
        reason: 'missing IEND chunk',
      },
      {
        name: 'invalid chunk CRC with a complete IEND',
        bytes: (() => {
          const bytes = Buffer.from(valid);
          bytes[29] = bytes[29]! ^ 1;
          return bytes;
        })(),
        reason: 'CRC mismatch in IHDR chunk',
      },
      {
        name: 'chunk extending beyond the available bytes',
        bytes: (() => {
          const bytes = Buffer.from(valid);
          bytes.writeUInt32BE(0xffffffff, 8);
          return bytes;
        })(),
        reason: 'incomplete IHDR chunk',
      },
      {
        name: 'trailing data after IEND',
        bytes: Buffer.concat([valid, Buffer.from('trailing')]),
        reason: 'unexpected data after IEND chunk',
      },
    ])('rejects $name before returning image content', async ({ bytes, reason }) => {
      await expect(processImageBufferWithMediaLimits(bytes)).rejects.toThrow(
        `invalid PNG structure (${reason})`,
      );
    });
  });

  // 【補足】decodeBase64ImageData: 外部（MCP サーバーや API 入力）から来た Base64 画像を厳格にデコードする。
  // Node の Buffer.from(x, 'base64') は不正文字を黙って無視するため、独自に検証している。
  it('decodes canonical base64 image input', () => {
    const bytes = Buffer.from('image bytes');
    expect(decodeBase64ImageData(bytes.toString('base64'))).toEqual(bytes);
  });

  // 【補足】許容する揺れ: 空白・改行の混入、末尾 '=' パディングの省略、URL 安全な base64url（'-' '_'）。
  // [0xfb, 0xff] は通常の Base64 では '+' '/' を含むバイト列で、base64url との違いを確かめるために選んでいる。
  it('normalizes whitespace, omitted padding, and base64url image input', () => {
    const textBytes = Buffer.from('image bytes');
    const unpadded = textBytes.toString('base64').replace(/=+$/, '');
    expect(decodeBase64ImageData(` \t${unpadded.slice(0, 4)}\n${unpadded.slice(4)}\r`)).toEqual(
      textBytes,
    );

    const urlSafeBytes = Buffer.from([0xfb, 0xff]);
    expect(
      decodeBase64ImageData(urlSafeBytes.toString('base64url')),
    ).toEqual(urlSafeBytes);
  });

  // 【補足】拒否すべき入力: 空・空白のみ、Base64 以外の文字、長さ 1 余りの不正な長さ、
  // パディング数の誤り、余分な '='、そして 'Zh=='（末尾の未使用ビットが 0 でない非正規形）。
  // 非正規形を許すと同じバイト列に複数の表現が生まれるため厳格に拒否している。
  it.each([
    ['', /must not be empty/],
    [' \n\r\t', /must not be empty/],
    ['not*base64', /outside the base64 alphabet/],
    ['A', /invalid base64 padding/],
    ['Zg=', /invalid base64 padding/],
    ['Zg===', /outside the base64 alphabet/],
    ['Zh==', /non-canonical base64 padding bits/],
  ])('rejects invalid image base64 %j', (data, message) => {
    expect(() => decodeBase64ImageData(data)).toThrow(message);
  });

  // 【補足】すでに中断済みの AbortSignal（中断シグナル）を渡すと、ファイルを読まずに
  // 中断理由（abortReason）そのもので reject すること。ユーザーが Esc でキャンセルした後に
  // 無駄な I/O をしないための確認。存在しないパスを渡しているのは「読んでいない」ことの証明。
  it('stops before reading when the caller is already aborted', async () => {
    const controller = new AbortController();
    const abortReason = new Error('cancel image read');
    controller.abort(abortReason);

    await expect(
      readImageWithMediaLimits(
        '/path/that/should/not/be-read.png',
        undefined,
        controller.signal,
      ),
    ).rejects.toBe(abortReason);
  });

  // 【補足】寸法・容量の制限だけを適用する関数のテスト（トークン予算は考慮しない）。
  describe('processImageBufferWithMediaLimits', () => {
    // 【補足】制限内の 900x900 画像は再圧縮されず、Base64 が元画像と完全一致する。
    it('does not apply token-budget compression to images within media limits', async () => {
      const imageBuffer = await createPngBuffer(900, 900);
      const originalBase64 = imageBuffer.toString('base64');

      const result = await processImageBufferWithMediaLimits(imageBuffer, {
        originalMediaType: 'image/png',
      });

      expect(result.mediaType).toBe('image/png');
      expect(result.originalSize).toBe(imageBuffer.length);
      expect(result.base64).toBe(originalBase64);
      expect(result.dimensions).toMatchObject({
        originalWidth: 900,
        originalHeight: 900,
        displayWidth: 900,
        displayHeight: 900,
      });
    });

    // 【補足】4465x19 を幅 2000 に縮小すると高さが約 8.5px になり最小寸法を下回るので、
    // 余白（padding）を足して高さ 11 にする。sharp が使えるのでここでは成功する
    // （Photon 経路では拒否される: imageReader.photonFallback.test.ts 参照）。
    it('pads an extremely wide image after resizing so the short edge remains valid', async () => {
      const imageBuffer = await createPngBuffer(4465, 19);

      const result = await processImageBufferWithMediaLimits(imageBuffer, {
        originalMediaType: 'image/png',
      });
      const outputMetadata = await sharp(
        Buffer.from(result.base64, 'base64'),
      ).metadata();

      expect(outputMetadata.width).toBe(2000);
      expect(outputMetadata.height).toBe(11);
      expect(result.dimensions).toEqual({
        originalWidth: 4465,
        originalHeight: 19,
        displayWidth: 2000,
        displayHeight: 11,
      });
    });

    // 【補足】縮小不要でも、元から短辺（高さ 10）がモデルの最小値未満なら 11 まで余白を足す。
    it('pads an original image whose short edge is below the model minimum', async () => {
      const imageBuffer = await createPngBuffer(2000, 10);

      const result = await processImageBufferWithMediaLimits(imageBuffer, {
        originalMediaType: 'image/png',
      });
      const outputMetadata = await sharp(
        Buffer.from(result.base64, 'base64'),
      ).metadata();

      expect(outputMetadata.width).toBe(2000);
      expect(outputMetadata.height).toBe(11);
    });

    // 【補足】JPEG の終端マーカー（末尾 2 バイトの EOI）を削ると、ヘッダーは読めても画素は不完全。
    // メタデータだけでなく画素まで検証して拒否することを確認する。
    it('rejects an image whose metadata is readable but pixel data is truncated', async () => {
      const completeJpeg = await createJpegBuffer(10, 10);
      const jpegWithoutEndMarker = completeJpeg.subarray(
        0,
        completeJpeg.length - 2,
      );

      await expect(
        processImageBufferWithMediaLimits(jpegWithoutEndMarker, {
          originalMediaType: 'image/jpeg',
        }),
      ).rejects.toThrow('Invalid or unsupported image data');
    });

    // 【補足】特別な厳格オプションを指定しなくても、画像でないバイト列は既定で拒否される。
    it('rejects non-image bytes without an explicit strict-validation option', async () => {
      await expect(
        processImageBufferWithMediaLimits(Buffer.from('not an image'), {
          originalMediaType: 'image/jpeg',
        }),
      ).rejects.toThrow('Invalid or unsupported image data');
    });
  });

  // 【補足】寸法制限に加えて、LLM のコンテキストを圧迫しないようトークン予算（maxTokens）にも収める関数のテスト。
  describe('processImageBufferWithTokenBudget', () => {
    it('rejects empty image buffers', async () => {
      await expect(
        processImageBufferWithTokenBudget(Buffer.alloc(0)),
      ).rejects.toThrow('Image data is empty');
    });

    // 【補足】予算が十分大きくても、寸法上限（2000px）は必ず守られること。
    it('resizes images that exceed model dimension limits', async () => {
      const imageBuffer = await createPngBuffer(2200, 120);

      const result = await processImageBufferWithTokenBudget(imageBuffer, {
        maxTokens: 1_000_000,
        originalMediaType: 'image/png',
      });

      expect(result.mediaType).toBe('image/png');
      expect(result.originalSize).toBe(imageBuffer.length);
      expect(result.dimensions).toMatchObject({
        originalWidth: 2200,
        originalHeight: 120,
      });
      expect(result.dimensions?.displayWidth).toBeLessThanOrEqual(2000);
      expect(result.base64.length).toBeGreaterThan(0);
    });

    // 【補足】予算 2000 トークンを超える画像は圧縮され、見積もりトークン数が予算以下になること。
    // 予算による圧縮では寸法情報（dimensions）は付かない（undefined）。
    it('compresses images that exceed the token budget', async () => {
      const imageBuffer = await createPngBuffer(900, 900);
      const originalBase64 = imageBuffer.toString('base64');

      const result = await processImageBufferWithTokenBudget(imageBuffer, {
        maxTokens: 2000,
        originalMediaType: 'image/png',
      });

      expect(result.originalSize).toBe(imageBuffer.length);
      expect(result.base64.length).toBeLessThan(originalBase64.length);
      expect(estimatedImageTokens(result)).toBeLessThanOrEqual(2000);
      expect(result.dimensions).toBeUndefined();
    });

    // 【補足】回帰テスト。前提条件として次の 3 点を最初に確認している:
    //   1. 元画像は幅 2000 超（寸法制限に掛かる）
    //   2. 寸法制限だけで縮小した結果は予算（25000）を超える（再エンコードでサイズが増える）
    //   3. 元画像そのものは予算以内
    // この状況でも、トークン予算処理の結果が「予算内」かつ「寸法 2000 以下」の両方を満たすこと。
    // 「元画像は予算内だから寸法制限を飛ばす」といった誤りを防ぐ。
    it('keeps media dimension limits when token-budget compression also runs', async () => {
      const maxTokens = 25000;
      const imageBuffer = await createLowColorOversizedPng();
      const originalMetadata = await sharp(imageBuffer).metadata();
      const mediaLimited = await processImageBufferWithMediaLimits(imageBuffer, {
        originalMediaType: 'image/png',
      });

      expect(originalMetadata.width).toBeGreaterThan(2000);
      expect(estimatedImageTokens(mediaLimited)).toBeGreaterThan(maxTokens);
      expect(
        Math.ceil(imageBuffer.toString('base64').length * 0.125),
      ).toBeLessThanOrEqual(maxTokens);

      const result = await processImageBufferWithTokenBudget(imageBuffer, {
        maxTokens,
        originalMediaType: 'image/png',
      });
      const outputMetadata = await sharp(
        Buffer.from(result.base64, 'base64'),
      ).metadata();

      expect(estimatedImageTokens(result)).toBeLessThanOrEqual(maxTokens);
      expect(outputMetadata.width).toBeLessThanOrEqual(2000);
      expect(outputMetadata.height).toBeLessThanOrEqual(2000);
    });

    // 【補足】予算処理の前に画像としての妥当性を検証し、不正データは拒否すること。
    it('rejects invalid image bytes before token-budget processing', async () => {
      await expect(
        processImageBufferWithTokenBudget(Buffer.from('not an image'), {
          maxTokens: 25000,
          originalMediaType: 'image/png',
        }),
      ).rejects.toThrow('Invalid or unsupported image data');
    });
  });
});
