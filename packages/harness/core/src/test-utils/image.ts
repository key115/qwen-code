/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';

// 【補足】このファイルの役割: 画像を扱うテスト（read-file ツールの画像読み込み、マルチモーダル入力、
// 画像サイズ制限など）で使う画像データのフィクスチャを提供する。index.ts から再公開されている。

/**
 * Smallest valid PNG (1x1). Must stay a real PNG — image validation sniffs
 * magic bytes, so a placeholder string will not do.
 *
 * 日本語
 * 有効な最小の PNG（1x1 ピクセル）。画像の検証処理は先頭のマジックバイト（magic bytes: ファイル形式を示す
 * 固定バイト列）を見て判定するので、ダミー文字列では代用できず、本物の PNG である必要がある。
 */
export const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nQAAAABJRU5ErkJggg==';
export const TINY_PNG_BYTES = Buffer.from(TINY_PNG_BASE64, 'base64');

// 【補足】指定サイズのランダムなピクセルから PNG を生成する。画像リサイズや容量上限のテストで、
// 任意の大きさの「本物の」画像が必要なときに使う。
// sharp（画像処理ライブラリ、ネイティブモジュール）は動的 import（await import(...)）で読み込み、
// この関数を使わないテストでは sharp のロードコストがかからないようにしている。
// channels は 3 = RGB、4 = RGBA（アルファ付き）。
export async function createPngBuffer(
  width: number,
  height: number,
  channels: 3 | 4 = 3,
): Promise<Buffer> {
  const sharp = (await import('sharp')).default;
  const pixelCount = width * height * channels;
  const raw = randomBytes(pixelCount);
  return sharp(raw, { raw: { width, height, channels } }).png().toBuffer();
}

// 【補足】createPngBuffer の JPEG 版。JPEG はアルファチャンネルを持たないため常に 3 チャンネル（RGB）。
export async function createJpegBuffer(
  width: number,
  height: number,
): Promise<Buffer> {
  const sharp = (await import('sharp')).default;
  const channels = 3;
  const raw = randomBytes(width * height * channels);
  return sharp(raw, { raw: { width, height, channels } }).jpeg().toBuffer();
}
