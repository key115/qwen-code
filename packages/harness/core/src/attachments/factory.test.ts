/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: factory.ts の createAttachmentMessage()（添付オブジェクトを、
// トランスクリプト（会話履歴ファイル）に保存するメッセージへ変換する処理）のテスト。
// 画像や PDF ページは base64 の巨大な文字列を持つことがあるため、アップロード済みで URL がある場合は
// base64 を保存しない（URL で参照できる）ようにしてトランスクリプトの肥大化を防ぐ。
// URL が無い場合は、後で復元できなくなるので base64 を残す。
import { ImageFileAttachment } from './models/file-attachments.js';
import { PDFFileAttachment } from './models/file-attachments.js';
import { describe, expect, it } from 'vitest';
import { createAttachmentMessage } from './factory.js';

describe('createAttachmentMessage', () => {
  // 【補足】アップロード済み（url あり）の画像添付は、保存時に base64 が取り除かれ、
  // それ以外の項目（ファイル名・URL・MIME タイプなど）はそのまま残ることを toEqual（完全一致）で検証する。
  it('does not persist base64 for an uploaded image file attachment', () => {
    const message = createAttachmentMessage(
      new ImageFileAttachment({
        type: 'image_file',
        filename: '/tmp/image.png',
        base64: 'large-base64-payload',
        url: 'https://assets.example.test/image.png',
        mediaType: 'image/png',
        displayPath: 'image.png',
        originalSize: 123,
      }),
    );

    expect(message.attachment).toEqual({
      type: 'image_file',
      filename: '/tmp/image.png',
      url: 'https://assets.example.test/image.png',
      mediaType: 'image/png',
      displayPath: 'image.png',
      originalSize: 123,
    });
  });

  // 【補足】url が無い画像添付は、base64 を残すことを検証する（他に画像の中身を取り戻す手段が無いため）。
  it('keeps base64 for an image file attachment when no uploaded URL exists', () => {
    const message = createAttachmentMessage(
      new ImageFileAttachment({
        type: 'image_file',
        filename: '/tmp/image.png',
        base64: 'fallback-base64-payload',
        mediaType: 'image/png',
        displayPath: 'image.png',
        originalSize: 123,
      }),
    );

    expect(message.attachment).toEqual(
      expect.objectContaining({
        type: 'image_file',
        base64: 'fallback-base64-payload',
      }),
    );
  });

  // 【補足】PDF はページごとに判定することを検証する。
  // 1 ページ目（url あり）は base64 が取り除かれ、2 ページ目（url なし）は base64 が残る。
  it('does not persist base64 for uploaded PDF page images', () => {
    const message = createAttachmentMessage(
      new PDFFileAttachment({
        type: 'pdf_file',
        filename: '/tmp/file.pdf',
        pageCount: 2,
        fileSize: 456,
        displayPath: 'file.pdf',
        pages: [
          {
            base64: 'uploaded-page-base64',
            url: 'https://assets.example.test/page-1.jpg',
            mediaType: 'image/jpeg',
          },
          {
            base64: 'fallback-page-base64',
            mediaType: 'image/jpeg',
          },
        ],
      }),
    );

    expect(message.attachment).toEqual({
      type: 'pdf_file',
      filename: '/tmp/file.pdf',
      pageCount: 2,
      fileSize: 456,
      displayPath: 'file.pdf',
      pages: [
        {
          url: 'https://assets.example.test/page-1.jpg',
          mediaType: 'image/jpeg',
        },
        {
          base64: 'fallback-page-base64',
          mediaType: 'image/jpeg',
        },
      ],
    });
  });
});
