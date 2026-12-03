/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: resolveMaxOutputTokens（./output-tokens.ts）のテスト。
// 設定やサーバー応答から得た「最大出力トークン数」（モデルが 1 回の応答で生成できる上限）を
// 正の安全な整数に正規化し、不正値なら既定の 32_000 を使う関数。
// 値は LLM リクエストの max_tokens に使われるため、0 や NaN が渡ると応答が生成されない等の不具合になる。
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  resolveMaxOutputTokens,
} from './output-tokens.js';

describe('resolveMaxOutputTokens', () => {
  // 【補足】既定値が 2 進の 32768 ではなく 10 進の 32_000 であることを固定する。
  it('uses a decimal 32k default', () => {
    expect(DEFAULT_MAX_OUTPUT_TOKENS).toBe(32_000);
  });

  // 【補足】不正値の網羅（パラメータ化テスト）: 未設定・0 以下・小数・NaN・無限大・
  // 安全な整数の範囲（Number.MAX_SAFE_INTEGER = 2^53-1）を超える値・数値に見えない文字列・
  // boolean・オブジェクト・配列は、すべて既定値 32_000 になる。
  it.each([
    undefined,
    null,
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    '',
    ' ',
    '0',
    '-1',
    '1.5',
    'invalid',
    true,
    {},
    [],
  ])('defaults invalid value %j', (value) => {
    expect(resolveMaxOutputTokens(value)).toBe(DEFAULT_MAX_OUTPUT_TOKENS);
  });

  // 【補足】正の整数はそのまま使う。文字列でも前後の空白付き（' 16384 '）や指数表記（'1e4' = 10000）なら
  // 数値に変換して受け入れる（設定ファイルや環境変数から文字列で来る場合を想定）。
  it.each([1, 16_384, Number.MAX_SAFE_INTEGER, '16384', ' 16384 ', '1e4'])(
    'preserves positive safe-integer value %j',
    (value) => {
      expect(resolveMaxOutputTokens(value)).toBe(Number(value));
    },
  );
});
