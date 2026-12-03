/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  boundImageBuffer,
  orientedSize,
  renderImageOverview,
  renderNormalizedImageCrop,
  sniffBoundableImageMime,
} from './image-view.js';

// 【補足】このファイルの役割: image-view.ts（画像を LLM に渡せるサイズへ縮小・切り出しする処理）の
// ユニットテスト。image-view.ts は utils/fileUtils.ts（read_file で画像を読むとき）、
// tools/zoom-image.ts（画像の一部を拡大するツール）、tools/mcp-tool.ts（MCP ツールが返した画像）から使われる。
// 実装の上限値（長辺 1568px、28px パッチ数 1568 個、出力 9 MB）をテスト内でも直接数値で検査している。
// 上限を超える画像をそのままモデルに送ると、トークン浪費や API 側のサイズ超過エラーになるため。
// 画像は sharp（ネイティブ画像処理ライブラリ）で単色画像をその場で生成し、一時ディレクトリに書き出して使う。

// 【補足】基本挙動（縮小・切り出し・バッファ版・エラーコード）を検証するグループ。
describe('image views', () => {
  let root: string;
  // 【補足】中断（abort）されないダミーの中断シグナル（AbortSignal）。API が必須引数として要求するため渡す。
  const signal = new AbortController().signal;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'image-view-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  // 【補足】上限内の小さな画像は拡大も縮小もされず、形式だけ JPEG に変換されることを確認。
  it('keeps a small overview at its oriented source size', async () => {
    const filePath = path.join(root, 'small.png');
    await sharp({
      create: {
        width: 20,
        height: 10,
        channels: 3,
        background: '#306090',
      },
    })
      .png()
      .toFile(filePath);

    const view = await renderImageOverview(filePath, signal);
    const metadata = await sharp(view.bytes).metadata();

    expect(view).toMatchObject({
      mimeType: 'image/jpeg',
      sourceWidth: 20,
      sourceHeight: 10,
      selectedWidth: 20,
      selectedHeight: 10,
      outputWidth: 20,
      outputHeight: 10,
    });
    expect(metadata).toMatchObject({ width: 20, height: 10, format: 'jpeg' });
  });

  // 【補足】4000x2000 の大きな画像が、長辺 1568px 以下・28px パッチ数 1568 個以下・9 MB 以下に
  // 収まるよう縮小されることを確認する（3 つの上限すべてを同時に満たす必要がある）。
  it('bounds a large overview by the shared edge and patch budget', async () => {
    const filePath = path.join(root, 'large.png');
    await sharp({
      create: {
        width: 4000,
        height: 2000,
        channels: 3,
        background: '#804020',
      },
    })
      .png()
      .toFile(filePath);

    const view = await renderImageOverview(filePath, signal);

    expect(Math.max(view.outputWidth, view.outputHeight)).toBeLessThanOrEqual(
      1568,
    );
    expect(
      Math.ceil(view.outputWidth / 28) * Math.ceil(view.outputHeight / 28),
    ).toBeLessThanOrEqual(1568);
    expect(view.bytes.length).toBeLessThanOrEqual(9 * 1024 * 1024);
  });

  // 【補足】正規化座標（0〜1000）で領域を指定して切り出す。400x400 の画像で (0,0)-(25,25) は
  // 400 * 25/1000 = 10px 四方。小さすぎるので最大 8 倍まで拡大され 80x80 で出力される。
  // source* は元画像サイズ、selected* は切り出した領域、output* は実際に出力したサイズ。
  it('may magnify a normalized crop while preserving its source dimensions', async () => {
    const filePath = path.join(root, 'crop.png');
    await sharp({
      create: {
        width: 400,
        height: 400,
        channels: 3,
        background: '#306090',
      },
    })
      .png()
      .toFile(filePath);

    const view = await renderNormalizedImageCrop(
      filePath,
      { x1: 0, y1: 0, x2: 25, y2: 25 },
      signal,
    );
    const metadata = await sharp(view.bytes).metadata();

    expect(view).toMatchObject({
      mimeType: 'image/jpeg',
      sourceWidth: 400,
      sourceHeight: 400,
      selectedWidth: 10,
      selectedHeight: 10,
      outputWidth: 80,
      outputHeight: 80,
    });
    expect(metadata).toMatchObject({ width: 80, height: 80, format: 'jpeg' });
    expect(view.bytes.length).toBeLessThanOrEqual(9 * 1024 * 1024);
  });

  // 【補足】boundImageBuffer はメモリ上の画像（ファイルではなく Buffer）を上限内に収める版。
  // 既に上限内なら null を返し「変換不要＝元のバイト列をそのまま使ってよい」ことを示す。
  it('leaves an in-budget image buffer untouched', async () => {
    const bytes = await sharp({
      create: { width: 200, height: 100, channels: 3, background: '#306090' },
    })
      .png()
      .toBuffer();

    await expect(boundImageBuffer(bytes, 'image/png', signal)).resolves.toBe(
      null,
    );
  });

  it('bounds an oversized image buffer to the shared budget', async () => {
    const bytes = await sharp({
      create: { width: 3840, height: 2160, channels: 3, background: '#804020' },
    })
      .png()
      .toBuffer();

    const view = await boundImageBuffer(bytes, 'image/png', signal);

    // 【補足】`view!` の `!` は非 null アサーション（TypeScript 固有）。直前で null でないことを
    // 検証済みなので、型チェッカーに「null ではない」と伝えている。実行時の動作は変わらない。
    expect(view).not.toBe(null);
    expect(view!.mimeType).toBe('image/jpeg');
    expect(Math.max(view!.outputWidth, view!.outputHeight)).toBeLessThanOrEqual(
      1568,
    );
    expect(
      Math.ceil(view!.outputWidth / 28) * Math.ceil(view!.outputHeight / 28),
    ).toBeLessThanOrEqual(1568);
    expect(view!.bytes.length).toBeLessThan(bytes.length);
  });

  // 【補足】同じ画像をファイル経由（renderImageOverview、read_file が使う）と Buffer 経由
  // （boundImageBuffer、MCP ツール結果などが使う）で処理したとき、出力サイズが一致することを確認。
  // 経路によって画像サイズが変わるとモデルから見た挙動が不統一になるため。
  it('bounds a buffer with the geometry read_file applies', async () => {
    const bytes = await sharp({
      create: { width: 3840, height: 2160, channels: 3, background: '#804020' },
    })
      .png()
      .toBuffer();
    const filePath = path.join(root, 'overview.png');
    await fs.writeFile(filePath, bytes);

    const overview = await renderImageOverview(filePath, signal);
    const bounded = await boundImageBuffer(bytes, 'image/png', signal);

    expect(bounded).not.toBe(null);
    expect({
      outputWidth: bounded!.outputWidth,
      outputHeight: bounded!.outputHeight,
    }).toEqual({
      outputWidth: overview.outputWidth,
      outputHeight: overview.outputHeight,
    });
  });

  // 【補足】エラー系。GIF は対応形式（jpeg/png/webp）外なので code: 'unsupported_image'、
  // 壊れた PNG は 'decode_failed' で reject されること。呼び出し側はこの code で分岐してエラー表示する。
  it('reports unsupported_image for a format the renderer cannot bound', async () => {
    const bytes = await sharp({
      create: { width: 3840, height: 2160, channels: 3, background: '#804020' },
    })
      .gif()
      .toBuffer();

    await expect(
      boundImageBuffer(bytes, 'image/gif', signal),
    ).rejects.toMatchObject({ code: 'unsupported_image' });
  });

  it('reports decode_failed for a corrupt canonical image', async () => {
    const filePath = path.join(root, 'corrupt.png');
    await fs.writeFile(filePath, 'not a real png');

    await expect(renderImageOverview(filePath, signal)).rejects.toMatchObject({
      code: 'decode_failed',
    });
  });
});

// 【補足】orientedSize: EXIF の向き情報（orientation）を考慮した「表示上の」幅・高さを求める関数。
// スマホ写真などは画素を横向きで保存し、EXIF で「90 度回転して表示」と指示していることがある。
// sharp のバージョン差（0.34 以上は autoOrient を返す／未満は orientation 値のみ）を両方扱えるかを検証する。
// orientation 1〜4 は回転なし／反転のみなので縦横そのまま、5〜8 は 90 度回転を含むので縦横が入れ替わる。
describe('orientedSize', () => {
  it('prefers metadata.autoOrient when present (sharp >= 0.34)', () => {
    expect(
      orientedSize({
        width: 60,
        height: 100,
        autoOrient: { width: 100, height: 60 },
      }),
    ).toEqual({ width: 100, height: 60 });
  });

  it('keeps stored axes for orientations 1-4 when autoOrient is missing (sharp < 0.34)', () => {
    for (const orientation of [1, 2, 3, 4]) {
      expect(
        orientedSize({
          width: 100,
          height: 60,
          orientation,
        }),
      ).toEqual({ width: 100, height: 60 });
    }
  });

  it('swaps stored axes for orientations 5-8 when autoOrient is missing (sharp < 0.34)', () => {
    for (const orientation of [5, 6, 7, 8]) {
      expect(
        orientedSize({
          width: 100,
          height: 60,
          orientation,
        }),
      ).toEqual({ width: 60, height: 100 });
    }
  });

  it('falls back to stored size when neither autoOrient nor orientation is present', () => {
    expect(orientedSize({ width: 320, height: 240 })).toEqual({
      width: 320,
      height: 240,
    });
  });
});

describe('image views with EXIF orientation', () => {
  let root: string;
  const signal = new AbortController().signal;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'image-view-exif-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  // Stored pixels are 100x60 but EXIF orientation 6 rotates the displayed
  // image to 60x100. The view must be sized and cropped in oriented space.
  //
  // 日本語
  // 保存されている画素は 100x60 だが、EXIF の orientation 6 により表示上は 60x100 に回転する。
  // ビューのサイズ計算と切り出しは、回転後（表示上）の座標系で行わなければならない。
  // 【補足】回転前の座標で切り出すと、モデルが見ている画像と違う場所を切り抜いてしまう。
  async function writeRotatedJpeg(name: string): Promise<string> {
    const filePath = path.join(root, name);
    await sharp({
      create: {
        width: 100,
        height: 60,
        channels: 3,
        background: '#306090',
      },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toFile(filePath);
    return filePath;
  }

  it('reports oriented source size for an EXIF-rotated overview', async () => {
    const filePath = await writeRotatedJpeg('exif-overview.jpg');

    const view = await renderImageOverview(filePath, signal);

    expect(view).toMatchObject({
      sourceWidth: 60,
      sourceHeight: 100,
      selectedWidth: 60,
      selectedHeight: 100,
      outputWidth: 60,
      outputHeight: 100,
    });
  });

  it('crops an EXIF-rotated image in oriented coordinates', async () => {
    const filePath = await writeRotatedJpeg('exif-crop.jpg');

    // Oriented size is 60x100, so this selects the 30x50 top-left quadrant.
    // 表示上のサイズは 60x100 なので、(0,0)-(500,500) は左上 1/4 の 30x50 を選ぶことになる。
    // 【補足】30x50 は小さいため 8 倍に拡大され、出力は 240x400 になる。
    const view = await renderNormalizedImageCrop(
      filePath,
      { x1: 0, y1: 0, x2: 500, y2: 500 },
      signal,
    );

    expect(view).toMatchObject({
      sourceWidth: 60,
      sourceHeight: 100,
      selectedWidth: 30,
      selectedHeight: 50,
      outputWidth: 240,
      outputHeight: 400,
    });
    const metadata = await sharp(view.bytes).metadata();
    expect(metadata).toMatchObject({ width: 240, height: 400 });
  });
});

// 【補足】sniffBoundableImageMime: 拡張子や申告 MIME を信用せず、先頭バイト（マジックバイト）から
// 画像形式を判定する。縮小処理で扱える PNG/JPEG/WebP のみ MIME を返し、GIF・SVG・PDF・空データは null。
describe('sniffBoundableImageMime', () => {
  it('reads the formats the renderer can output from their magic bytes', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const webp = Buffer.from('RIFF\0\0\0\0WEBP', 'latin1');
    expect(sniffBoundableImageMime(png)).toBe('image/png');
    expect(sniffBoundableImageMime(jpeg)).toBe('image/jpeg');
    expect(sniffBoundableImageMime(webp)).toBe('image/webp');
  });

  it('rejects formats the renderer cannot output and non-images', () => {
    expect(sniffBoundableImageMime(Buffer.from('GIF89a', 'latin1'))).toBe(null);
    expect(sniffBoundableImageMime(Buffer.from('<svg xmlns=', 'latin1'))).toBe(
      null,
    );
    expect(sniffBoundableImageMime(Buffer.from('%PDF-1.7', 'latin1'))).toBe(
      null,
    );
    expect(sniffBoundableImageMime(Buffer.alloc(0))).toBe(null);
  });
});
