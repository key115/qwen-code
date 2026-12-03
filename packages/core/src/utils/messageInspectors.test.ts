/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { describe, expect, it } from 'vitest';
import { isFunctionCall, isFunctionResponse } from './messageInspectors.js';

// 【補足】このファイルの役割: messageInspectors.ts のテスト。会話履歴の 1 メッセージ（Gemini 形式の Content）が
//   - isFunctionResponse: ユーザー側（role: 'user'）の、全パートがツール実行結果（functionResponse）のターンか
//   - isFunctionCall: モデル側（role: 'model'）の、全パートがツール呼び出し（functionCall）のターンか
// を判定する関数を検証する。Tool Calling では「モデルがツール呼び出しを返す → 実行結果を user ロールで返す」
// を繰り返すので、履歴の整形・圧縮時に「本物のユーザー入力」とツール結果のターンを区別するのに使う。
// 重要な境界ケースは parts が空配列のとき（下のコメント参照）。

describe('isFunctionResponse', () => {
  it('is true when every user part is a function response', () => {
    const content: Content = {
      role: 'user',
      parts: [{ functionResponse: { name: 'f', response: {} } }],
    };
    expect(isFunctionResponse(content)).toBe(true);
  });

  it('is false when a user part is not a function response', () => {
    const content: Content = { role: 'user', parts: [{ text: 'hi' }] };
    expect(isFunctionResponse(content)).toBe(false);
  });

  it('is false for a user message with no parts', () => {
    // [].every(...) is vacuously true, so an empty user turn would otherwise be
    // misread as a function-response turn — it carries no function responses.
    // [].every(...) は要素がないと無条件に true になる（空真: vacuous truth）ため、対策しないと
    // 空のユーザーターンがツール結果のターンと誤判定されてしまう。実際には関数レスポンスを 1 つも含んでいない。
    expect(isFunctionResponse({ role: 'user', parts: [] })).toBe(false);
  });
});

describe('isFunctionCall', () => {
  it('is true when every model part is a function call', () => {
    const content: Content = {
      role: 'model',
      parts: [{ functionCall: { name: 'f', args: {} } }],
    };
    expect(isFunctionCall(content)).toBe(true);
  });

  // 【補足】isFunctionResponse と同じく、空の parts は「ツール呼び出しのターン」とみなさないこと。
  it('is false for a model message with no parts', () => {
    expect(isFunctionCall({ role: 'model', parts: [] })).toBe(false);
  });
});
