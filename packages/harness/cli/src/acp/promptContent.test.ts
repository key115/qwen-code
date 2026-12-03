/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { BRAND_NAME, type Config } from '@qwen-code/core';
import { resolveAcpPromptContent } from './acpPromptContent.js';
import { partsToContentBlocks } from './promptContent.js';

// 【補足】このファイルの役割: ACP クライアント（IDE）から届いたプロンプト内容をモデル入力へ変換する処理のテスト。
//   - acpPromptContent.ts の resolveAcpPromptContent(): ACP の ContentBlock（text / image / audio / resource 等）を解決する。
//   - promptContent.ts の partsToContentBlocks(): Gemini SDK 形式の Part 配列をモデル入力ブロック（text / image）にする。

// 【補足】音声（audio）プロンプトは非対応なので、ブランド名（BRAND_NAME）入りの分かりやすいメッセージで
// reject されること。どのランタイムが拒否したのかを利用者が判別できるようにするため。
it('identifies the selected runtime when rejecting ACP audio prompts', async () => {
  await expect(
    resolveAcpPromptContent({
      message: [{ type: 'audio', data: 'YXVkaW8=', mimeType: 'audio/wav' }],
      signal: new AbortController().signal,
      config: {} as Config,
      sendUpdate: vi.fn(),
      requestPermission: vi.fn(),
    }),
  ).rejects.toThrow(`Audio prompts are not supported by the selected ${BRAND_NAME} runtime.`);
});

describe('partsToContentBlocks', () => {
  // 【補足】モデルが扱えるラスター画像（PNG 等）は、base64 データのまま image ブロックになること。
  it('keeps supported raster image data as an image block', () => {
    expect(
      partsToContentBlocks([
        { inlineData: { data: 'aW1hZ2U=', mimeType: 'image/png' } },
      ]),
    ).toEqual([
      {
        type: 'image',
        source: {
          type: 'base64',
          mediaType: 'image/png',
          data: 'aW1hZ2U=',
        },
      },
    ]);
  });

  // 【補足】SVG はモデル API が画像として受け付けない形式なので、画像を黙って捨てたり API エラーにしたりせず、
  // 「非対応画像を省略した（対応形式は PNG/JPEG/GIF/WebP）」という text ブロックに置き換えること。
  // これでモデルも画像が省かれたことを把握できる。
  it('represents SVG image data as an unsupported-image warning', () => {
    expect(
      partsToContentBlocks([
        { inlineData: { data: 'PHN2Zz4=', mimeType: 'image/svg+xml' } },
      ]),
    ).toEqual([
      {
        type: 'text',
        text: '[Unsupported image omitted: image/svg+xml. Supported formats are PNG, JPEG, GIF, and WebP.]',
      },
    ]);
  });
});
