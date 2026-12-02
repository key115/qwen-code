/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { getLanguageFromFilePath } from '../utils/language-detection.js';

// 【補足】このファイルの役割: テレメトリ用の小さなユーティリティ。
// ツール呼び出しの引数（args）から対象ファイルパスを探し、拡張子などからプログラミング言語名を
// 推定して返す。ファイルの中身は読まない。
// - 'file_path' を優先し、無ければ 'path' を見る（ツールによって引数名が異なるため）。
// - 呼び出し元: packages/core/src/tools/read-file.ts（ファイル読み取り操作のテレメトリ記録時）。
// - 文字列以外・該当キーなしの場合は undefined を返す。
export function getProgrammingLanguage(
  args: Record<string, unknown>,
): string | undefined {
  const filePath = args['file_path'] || args['path'];
  if (typeof filePath === 'string') {
    return getLanguageFromFilePath(filePath);
  }
  return undefined;
}
