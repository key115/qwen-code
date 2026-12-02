/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import { getErrorMessage } from '@qwen-code/qwen-code-core';

export async function getStartupWarnings(): Promise<string[]> {
  const warningsFilePath = process.env['QWEN_CODE_WARNINGS_FILE'];
  if (!warningsFilePath) return [];

  try {
    await fs.access(warningsFilePath); // Check if file exists（ファイルがあるか確認する。）
    const warningsContent = await fs.readFile(warningsFilePath, 'utf-8');
    const warnings = warningsContent
      .split('\n')
      .filter((line) => line.trim() !== '');
    try {
      await fs.unlink(warningsFilePath);
    } catch {
      warnings.push('Warning: Could not delete temporary warnings file.');
    }
    return warnings;
  } catch (err: unknown) {
    // If fs.access throws, it means the file doesn't exist or is not accessible.
    // This is not an error in the context of fetching warnings, so return empty.
    // Only return an error message if it's not a "file not found" type error.
    // However, the original logic returned an error message for any fs.existsSync failure.
    // To maintain closer parity while making it async, we'll check the error code.
    // ENOENT is "Error NO ENTry" (file not found).
    //
    // 日本語
    // fs.access が例外を投げる場合は、ファイルが存在しないかアクセスできない。
    // 警告の取得という処理ではエラー扱いにせず、空の値を返す。
    // ファイル不在に該当しないエラーの場合だけ、エラーメッセージを返す。
    // 元の実装は fs.existsSync に失敗すると種類を問わずエラーメッセージを返していた。
    // 非同期にしても旧動作に近づけるため、エラーコードを確認する。
    // ENOENT は Error NO ENTry で、ファイルが見つからないことを表す。
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
      return []; // File not found, no warnings to return.（ファイルがなければ返す警告もない。）
    }
    // For other errors (permissions, etc.), return the error message.
    //
    // 日本語
    // 権限など、ほかのエラーの場合はエラーメッセージを返す。
    return [`Error checking/reading warnings file: ${getErrorMessage(err)}`];
  }
}
