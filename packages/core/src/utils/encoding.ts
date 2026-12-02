/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 文字エンコーディング名が UTF-8 互換（utf8 / ascii / us-ascii）かを判定する。
// "UTF-8" "utf_8" "US-ASCII" などの表記揺れを、小文字化＋英数字以外の除去で正規化してから比較する。
// ASCII は UTF-8 の部分集合なので、UTF-8 としてそのまま読み書きしてよいと判断できる。
// 主な利用箇所: packages/core/src/services/fileSystemService.ts、packages/core/src/utils/fileUtils.ts、
// packages/core/src/services/sync-file-encoding.ts。
export function isUtf8CompatibleEncoding(encoding: string): boolean {
  const lower = encoding.toLowerCase().replace(/[^a-z0-9]/g, '');
  return lower === 'utf8' || lower === 'ascii' || lower === 'usascii';
}
