/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP（Agent Client Protocol）クライアント（Zed などの IDE/エディタ）へ返す
// エラーメッセージを整形する小さなユーティリティ。
// acpServer.ts（JSON-RPC の RequestError(500, ...) 生成時）と acpSessionHost.ts（プロンプト処理失敗時）から呼ばれる。
// `getErrorMessage as getCoreErrorMessage` は import 時の別名付け（同名関数との衝突回避・意味の明確化）。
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

// 【補足】文字列が JSON っぽければパースし、error.message / [0].error.message / message の順に
// 内側のメッセージを取り出して再帰する。例:
//   '{"error":{"message":"{\"error\":{\"message\":\"Quota exceeded\"}}"}}' → 'Quota exceeded'
// 停止条件: JSON でない、パース失敗、取り出したメッセージが文字列でない、または入力と同一（無限再帰の防止）。
// `parsed?.error?.message` のオプショナルチェーン（?.）は途中が null/undefined なら例外を投げずに undefined を返す。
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
