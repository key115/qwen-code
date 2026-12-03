/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { SUPPORTED_IMAGE_MIME_TYPES } from '@qwen-code/qwen-code-core';
import {
  escapePath,
  splitMessageContentForImages,
  SUPPORTED_PASTED_IMAGE_MIME_TYPES,
} from './imageSupport.js';

// 【補足】このファイルの役割:
// - imageSupport.ts の定数と、メッセージ本文から画像参照を取り出す処理を検証する。
// - imageSupport.ts は Webview（ブラウザ）でも動くよう core に依存せず、対応画像形式のリストを複製して持っている。
//   テストは Node.js 上で動くので、ここでは core を import して本物と比較できる。

// 【補足】複製した対応画像形式リストが core の SUPPORTED_IMAGE_MIME_TYPES と一致し続けることを確認する。
// ずれると、Webview では貼り付けを許可したのに CLI 側で拒否される、といった不整合が起きる。
describe('imageSupport constants', () => {
  it('keeps the browser-safe pasted image list aligned with core-supported formats', () => {
    expect(SUPPORTED_PASTED_IMAGE_MIME_TYPES).toEqual(
      new Set(SUPPORTED_IMAGE_MIME_TYPES),
    );
  });
});

// 【補足】本文中の `@<エスケープ済みパス>` 形式の画像参照を取り出す処理のテスト。
describe('splitMessageContentForImages', () => {
  // 【補足】空白を含むパスは escapePath() で "My\ Images" のようにエスケープされて本文に埋め込まれる。
  // 取り出す際にエスケープを元に戻し、元のファイルパスが得られること、本文側からは参照が除かれることを確認する。
  it('restores escaped image paths with spaces back to their original file path', () => {
    const imagePath = '/tmp/My Images/pasted image.png';
    const escapedImageReference = `@${escapePath(imagePath)}`;

    const result = splitMessageContentForImages(
      `Please inspect this screenshot.\n\n${escapedImageReference}`,
    );

    expect(result.text).toBe('Please inspect this screenshot.');
    expect(result.imagePaths).toEqual([imagePath]);
  });
});
