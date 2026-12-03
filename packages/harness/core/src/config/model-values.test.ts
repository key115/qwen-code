/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: config/model-values.ts の値変換ヘルパーのテスト。
//   - reasoningEffortFromThinkingBudget(): 思考トークン予算（thinking budget）を
//     推論強度（reasoning effort: none/low/medium/high/xhigh/max）に変換する
//   - readNumberCoerce()/readIntegerCoerce(): 設定値の文字列を数値に変換する

import { describe, expect, it } from 'vitest';
import {
  readIntegerCoerce,
  readNumberCoerce,
  reasoningEffortFromThinkingBudget,
} from './model-values.js';

describe('reasoningEffortFromThinkingBudget', () => {
  // 【補足】各段階の境界値（1024/1025、8192/8193 など）を並べ、境界の前後で正しく段階が変わることを確認。
  // `as const` は配列をリテラル型のタプルとして固定し、各要素の型を正確に推論させるための指定。
  it.each([
    [undefined, undefined],
    [0, 'none'],
    [1, 'low'],
    [1024, 'low'],
    [1025, 'medium'],
    [8192, 'medium'],
    [8193, 'high'],
    [24576, 'high'],
    [24577, 'xhigh'],
    [49152, 'xhigh'],
    [49153, 'max'],
  ] as const)('maps %s to %s', (budget, effort) => {
    expect(reasoningEffortFromThinkingBudget(budget)).toBe(effort);
  });
});

describe('numeric coercion', () => {
  // 【補足】JavaScript の Number('') は 0 になってしまうため、空文字や空白のみを
  // 「0」と誤解釈せず undefined（値なし）として扱うことを確認する。%j は値を JSON 表記でテスト名に埋め込む。
  it.each(['', ' ', '\t\n'])('rejects an empty numeric string %j', (value) => {
    expect(readNumberCoerce(value)).toBeUndefined();
    expect(readIntegerCoerce(value)).toBeUndefined();
  });

  // 【補足】前後の空白は許容し、整数版は小数部を切り捨てる（42.5 → 42）ことを確認。
  it('accepts a finite numeric string surrounded by whitespace', () => {
    expect(readNumberCoerce(' 42.5 ')).toBe(42.5);
    expect(readIntegerCoerce(' 42.5 ')).toBe(42);
  });
});
