/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話履歴の 1 メッセージ（Gemini 形式の Content）が
// ツール呼び出し（functionCall）またはツール結果（functionResponse）だけで構成されているかを判定する。
// 主な呼び出し元: packages/core/src/utils/nextSpeakerChecker.ts（直前がツール結果なら次はモデルが話す、と判定する）。

import type { Content } from '@google/genai';

// 【補足】role が 'user' で、全 part が functionResponse（ツール実行結果）なら true。
// Gemini 形式ではツール結果は user ロールのメッセージとして履歴に入る点に注意。
// `!!x` は値を真偽値に変換するイディオム。
export function isFunctionResponse(content: Content): boolean {
  return (
    content.role === 'user' &&
    !!content.parts &&
    content.parts.length > 0 &&
    content.parts.every((part) => !!part.functionResponse)
  );
}

// 【補足】role が 'model' で、全 part が functionCall（モデルからのツール呼び出し要求）なら true。
export function isFunctionCall(content: Content): boolean {
  return (
    content.role === 'model' &&
    !!content.parts &&
    content.parts.length > 0 &&
    content.parts.every((part) => !!part.functionCall)
  );
}
