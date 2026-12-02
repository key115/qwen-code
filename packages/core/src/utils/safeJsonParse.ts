/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { jsonrepair } from 'jsonrepair';
import { createDebugLogger } from './debugLogger.js';
// 【補足】このファイルの役割: 壊れているかもしれない JSON 文字列を寛容に解析する。まず通常の JSON.parse を試し、
// 失敗したら jsonrepair ライブラリで修復（末尾カンマ・閉じ括弧の欠落・クォート漏れなど）してから再解析する。
// LLM が生成するツール呼び出しの引数 JSON は不完全なことがあるため、主に各プロバイダーの変換処理で使われる。
// 主な呼び出し元: packages/core/src/core/openaiContentGenerator/converter.ts、
// packages/core/src/core/openaiContentGenerator/streamingToolCallParser.ts、
// packages/core/src/core/anthropicContentGenerator/converter.ts。

const debugLogger = createDebugLogger('JSON_PARSE');

/**
 * Safely parse JSON string with jsonrepair fallback for malformed JSON.
 * This function attempts to parse JSON normally first, and if that fails,
 * it uses jsonrepair to fix common JSON formatting issues before parsing.
 *
 * 日本語
 * 不正な形式の JSON に対して jsonrepair のフォールバック付きで、JSON 文字列を安全に解析する。
 * まず通常どおり JSON の解析を試み、失敗した場合は jsonrepair で一般的な JSON の書式の問題を
 * 修正してから解析する。
 * 【補足】`<T = Record<string, unknown>>` は既定値付きの型パラメーター（ジェネリクス）。
 * 呼び出し側が型を指定しなければ Record<string, unknown> になる。`{} as T` は型アサーションで、
 * 実行時の検査は行わない点に注意（Java のキャストと違い、失敗しても例外にならない）。
 *
 * @param jsonString - The JSON string to parse （解析する JSON 文字列）
 * @param fallbackValue - The value to return if parsing fails completely （解析が完全に失敗した場合に返す値）
 * @returns The parsed object or the fallback value （解析したオブジェクト、またはフォールバック値）
 */
export function safeJsonParse<T = Record<string, unknown>>(
  jsonString: string,
  fallbackValue: T = {} as T,
): T {
  if (!jsonString || typeof jsonString !== 'string') {
    return fallbackValue;
  }

  try {
    // First attempt: try normal JSON.parse
    // 1 回目の試行: 通常の JSON.parse を試す
    return JSON.parse(jsonString) as T;
  } catch (error) {
    try {
      // Second attempt: use jsonrepair to fix common JSON issues
      // 2 回目の試行: jsonrepair を使ってよくある JSON の問題を修正する
      const repairedJson = jsonrepair(jsonString);

      // jsonrepair always returns a string, so we need to parse it
      // jsonrepair は常に文字列を返すので、それを解析する必要がある
      return JSON.parse(repairedJson) as T;
    } catch (repairError) {
      debugLogger.error('Failed to parse JSON even with jsonrepair:', {
        originalError: error,
        repairError,
        jsonString,
      });
      return fallbackValue;
    }
  }
}
