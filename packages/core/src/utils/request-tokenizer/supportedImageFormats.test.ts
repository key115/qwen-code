/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  SUPPORTED_IMAGE_MIME_TYPES,
  PIPELINE_IMAGE_MIME_TYPES,
  getSupportedImageFormatsString,
  getUnsupportedImageFormatWarning,
} from './supportedImageFormats.js';

// 【補足】このファイルの役割: supportedImageFormats.ts の画像 MIME タイプ一覧の単体テスト。
// SUPPORTED_IMAGE_MIME_TYPES（添付として受け付ける広い集合）と PIPELINE_IMAGE_MIME_TYPES（実際にモデル API へ
// 転送してよい狭い集合）の関係と、ユーザー向けに案内する形式一覧の文字列が食い違わないことを固定する。
// 転送できない形式（HEIC/BMP/TIFF）を「対応」と案内すると、ユーザーが添付しても読み取り時（utils/fileUtils.ts）に
// 黙って落とされ、モデルが画像を見られないという分かりにくい不具合になるため。

describe('supportedImageFormats', () => {
  it('forwards only the provider-safe subset to model endpoints', () => {
    // Pin the exact pipeline set: negative-membership assertions alone
    // would still pass for an empty list, letting the advertised contract
    // silently regress to nothing (or drop a forwarded format) while the
    // suite stays green.
    // 転送対象の集合を完全一致で固定する: 「含まれない」ことの検証だけでは空リストでも通ってしまい、
    // 案内している約束（対応形式）が黙って空になったり、転送される形式が抜け落ちたりしても
    // テストが緑のままになってしまうため。
    expect([...PIPELINE_IMAGE_MIME_TYPES].sort()).toEqual(
      [
        'image/gif',
        'image/jpeg',
        'image/jpg',
        'image/png',
        'image/webp',
      ].sort(),
    );
    // The read-path omission gate (#9291) drops everything outside the
    // pipeline set, so the advertised contract must not include it.
    // 読み取り経路の除外ゲート（#9291）は転送対象集合の外にある形式をすべて落とすので、案内する対応形式にも
    // それらを含めてはならない。【補足】さらに、転送対象は必ず受け付け対象の部分集合であることも確認している。
    expect(PIPELINE_IMAGE_MIME_TYPES).not.toContain('image/heic');
    expect(PIPELINE_IMAGE_MIME_TYPES).not.toContain('image/bmp');
    expect(PIPELINE_IMAGE_MIME_TYPES).not.toContain('image/tiff');
    for (const type of PIPELINE_IMAGE_MIME_TYPES) {
      expect(SUPPORTED_IMAGE_MIME_TYPES).toContain(type);
    }
  });

  // 【補足】ユーザー向けの対応形式文字列に HEIC/BMP/TIFF が出ないこと、未対応形式の警告文がその文字列を含むことを確認する。
  it('does not advertise formats the read path always omits', () => {
    const advertised = getSupportedImageFormatsString();
    expect(advertised).not.toMatch(/HEIC/);
    expect(advertised).not.toMatch(/BMP/);
    expect(advertised).not.toMatch(/TIFF/);
    expect(getUnsupportedImageFormatWarning()).toContain(advertised);
  });
});
