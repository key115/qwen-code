/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tokenizer.ts の estimateTextTokenUnits()（文字数ベースのトークン推定）の単体テスト。
// この推定値は output-adapter.ts が REPL 出力を約 1 万トークンに切り詰める判定に使うため、
// 「ASCII は 4 文字 ≒ 1 トークン」「非 ASCII は 1 文字 ≒ 1.1 トークン」という係数と、
// 整数単位（トークン × 20）で返すという契約が崩れていないことを確認する。
import { describe, expect, it } from 'vitest';
import {
  estimateTextTokenUnits,
  TOKEN_ESTIMATE_UNITS_PER_TOKEN,
} from './tokenizer.js';

// 【補足】「単位」をトークン数に戻すヘルパー（単位 ÷ 20）。期待値をトークン数で書けるようにするため。
const tokens = (text: string) =>
  estimateTextTokenUnits(text) / TOKEN_ESTIMATE_UNITS_PER_TOKEN;

describe('estimateTextTokenUnits', () => {
  it('returns 0 for empty input', () => {
    expect(estimateTextTokenUnits('')).toBe(0);
  });

  it('estimates ASCII at ~4 chars per token', () => {
    expect(tokens('x'.repeat(400))).toBe(100);
  });

  it('estimates non-ASCII at ~1.1 tokens per char', () => {
    expect(tokens('中'.repeat(100))).toBeCloseTo(110, 5);
  });

  it('handles mixed ASCII and non-ASCII additively', () => {
    const mixed = `${'a'.repeat(40)}${'中'.repeat(10)}`;
    // 40 ascii * 5 + 10 non-ascii * 22 = 200 + 220 = 420 units
    // （ASCII 40 文字 × 5 ＋ 非 ASCII 10 文字 × 22 ＝ 200 ＋ 220 ＝ 420 単位になる）
    expect(estimateTextTokenUnits(mixed)).toBe(420);
  });

  // 【補足】ストリーミング出力のチャンクごとの推定値を足し合わせても誤差が出ないよう、
  // 戻り値が必ず整数であることを確認する。
  it('returns integer units so estimates accumulate without float drift', () => {
    for (const sample of ['a', '中', 'a中b', '😀']) {
      expect(Number.isInteger(estimateTextTokenUnits(sample))).toBe(true);
    }
  });

  it('counts a surrogate pair as its two code units', () => {
    // '😀' is 2 UTF-16 code units, both >= 0x80 -> 2 * 22 = 44
    // （'😀' は UTF-16 で 2 コード単位（サロゲートペア）で、どちらも 0x80 以上なので 2 × 22 ＝ 44）
    expect(estimateTextTokenUnits('😀')).toBe(44);
  });

  // 【補足】output-adapter.ts は二分探索で「上限内に収まる最長の接頭辞」を探すため、
  // 文字列が長くなるほど推定値が必ず増える（単調増加）ことが前提になる。
  it('is monotonic in input length', () => {
    let previous = 0;
    for (let i = 1; i <= 50; i++) {
      const current = estimateTextTokenUnits('a'.repeat(i));
      expect(current).toBeGreaterThan(previous);
      previous = current;
    }
  });
});
