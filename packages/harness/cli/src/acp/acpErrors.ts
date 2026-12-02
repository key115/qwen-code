/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getErrorMessage as getCoreErrorMessage } from '@qwen-code/core';

/**
 * Extracts a human-readable error message specifically for ACP (IDE) clients.
 * This function recursively parses JSON error blobs that are common in
 * Google API responses but ugly to display in an IDE's UI.
 */
// ACP（IDE）クライアント向けに、人が読みやすいエラーメッセージを取り出す。
// Google API の応答に多い JSON 形式のエラーを再帰的に解析し、
// IDE にそのまま表示しても読みにくい部分を整える。
export function getAcpErrorMessage(error: unknown): string {
  const coreMessage = getCoreErrorMessage(error);
  return extractRecursiveMessage(coreMessage);
}

function extractRecursiveMessage(input: string): string {
  const trimmed = input.trim();

  // Attempt to parse JSON error responses (common in Google API errors)
  // Google API のエラーによく使われる JSON 形式の応答を解析してみる。
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      const next =
        parsed?.error?.message ||
        parsed?.[0]?.error?.message ||
        parsed?.message;

      if (next && typeof next === 'string' && next !== input) {
        return extractRecursiveMessage(next);
      }
    } catch {
      // Fall back to original string if parsing fails
      // 解析できない場合は元の文字列を使う。
    }
  }
  return input;
}
