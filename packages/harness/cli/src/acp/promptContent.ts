/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isSupportedImageMediaType,
  normalizeImageMediaType,
  unsupportedImagePlaceholder,
  type ModelInputContentBlock,
} from '@qwen-code/core';
import type { Part } from '@google/genai';

// 【補足】このファイルの役割: Gemini SDK 形式の Part 配列（@google/genai。CLI 内部のメッセージ表現）を、
// Core のモデル入力用コンテンツブロック（ModelInputContentBlock: text / image）に変換する。
// acpPromptContent.ts の resolveAcpPromptContent() で、ACP クライアントから届いたプロンプトをモデルへ送る形に整える最終段で使われる。

// 【補足】変換規則:
//   1. text を持つ Part → text ブロック
//   2. inlineData（base64 のバイナリ）を持つ Part:
//      - モデルが対応する画像形式 → image ブロック（MIME タイプは正規化）
//      - 非対応の画像形式 → 「非対応画像」のプレースホルダー文字列（text ブロック）
//      - 画像以外のバイナリ → 警告文の text ブロック（モデルに「表現できなかった」ことを伝える）
//   3. それ以外の Part（functionCall 等）は無視して捨てる
// `??` は左辺が null/undefined のときだけ右辺を使う演算子（Null 合体演算子。`||` と違い空文字は置き換えない）。
export function partsToContentBlocks(parts: Part[]): ModelInputContentBlock[] {
  const contentBlocks: ModelInputContentBlock[] = [];

  for (const part of parts) {
    if ('text' in part && typeof part.text === 'string') {
      contentBlocks.push({ type: 'text', text: part.text });
      continue;
    }

    if (
      'inlineData' in part &&
      part.inlineData &&
      typeof part.inlineData.data === 'string'
    ) {
      const mimeType = part.inlineData.mimeType ?? 'application/octet-stream';
      if (isSupportedImageMediaType(mimeType)) {
        contentBlocks.push({
          type: 'image',
          source: {
            type: 'base64',
            mediaType: normalizeImageMediaType(mimeType),
            data: part.inlineData.data,
          },
        });
      } else if (mimeType.startsWith('image/')) {
        contentBlocks.push({
          type: 'text',
          text: unsupportedImagePlaceholder(mimeType),
        });
      } else {
        contentBlocks.push({
          type: 'text',
          text: `[Warning: binary content with MIME type \`${mimeType}\` could not be represented as a supported model input block.]`,
        });
      }
    }
  }

  return contentBlocks;
}
