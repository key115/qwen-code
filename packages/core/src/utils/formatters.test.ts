/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { escapeJsonTagCharacters, formatMemoryUsage } from './formatters.js';

// 【補足】このファイルの役割: formatters.ts の 2 つの文字列整形関数の単体テスト。
// - formatMemoryUsage(): バイト数 → "12.1 KB" / "11.8 MB" / "11.50 GB" の変換。特に「丸めで次の単位に
//   繰り上がる境界値」の扱い（1024.0 KB ではなく 1.0 MB と表示すること）を重点的に検証する。
// - escapeJsonTagCharacters(): LLM プロンプト内の擬似 XML タグへ JSON を埋め込むときに、< > & を
//   \u003c 等へエスケープしてタグの境界を壊されないこと（プロンプトインジェクション対策）を検証する。
// it.each([...]) は表形式のパラメータ化テスト（JUnit の @ParameterizedTest + @CsvSource に相当）。
// テスト名の %d には各行の第 1 要素が埋め込まれる。

describe('formatMemoryUsage', () => {
  it.each([
    [12345, '12.1 KB'],
    [12345678, '11.8 MB'],
    [12345678901, '11.50 GB'],
  ])('formats %d with the expected unit', (bytes, expected) => {
    expect(formatMemoryUsage(bytes)).toBe(expected);
  });

  // Rounding to one decimal can carry a value up to the next unit's boundary.
  // Choosing the unit from the raw byte count kept the smaller label, so a
  // value one byte under a megabyte printed as "1024.0 KB".
  //
  // 日本語
  // 小数 1 桁への丸めで、値が次の単位の境界まで繰り上がることがある。
  // 以前は生のバイト数から単位を選んでいたため小さい方のラベルが残り、
  // 1 MB の 1 バイト手前の値が "1024.0 KB" と表示されていた（その回帰テスト）。
  it.each([
    [1024 * 1024 - 1, '1.0 MB'],
    [1024 * 1024 * 1024 - 1, '1.00 GB'],
  ])('rolls %d over to the next unit', (bytes, expected) => {
    expect(formatMemoryUsage(bytes)).toBe(expected);
  });

  // Guards against over-correcting into rolling over too eagerly. Each of
  // these stays in its own unit, and all pass before and after.
  //
  // 日本語
  // 修正が行き過ぎて「早すぎる繰り上がり」をしないことを守るテスト。以下の値はどれも
  // 自分の単位にとどまるべきもので、修正の前後どちらでも通る（境界のちょうど上・下の確認）。
  it.each([
    [0, '0.0 KB'],
    [512, '0.5 KB'],
    [1024, '1.0 KB'],
    [1024 * 1024, '1.0 MB'],
    [1024 * 1024 * 1024, '1.00 GB'],
    [1024 * 1023, '1023.0 KB'],
    [1024 * 1024 * 1023, '1023.0 MB'],
    // Just below the point where rounding would reach the boundary.
    // 丸めても境界（1024.0）に届かないぎりぎり手前の値。
    [1024 * 1024 - 100, '1023.9 KB'],
  ])('keeps %d in its own unit', (bytes, expected) => {
    expect(formatMemoryUsage(bytes)).toBe(expected);
  });
});

describe('escapeJsonTagCharacters', () => {
  // 【補足】エスケープ後の文字列に生の < > & が一切残らないこと、かつ JSON.parse した結果が
  // 元のオブジェクトと同一であること（意味を変えずに見た目だけ安全化していること）を確認する。
  // '</function>' のような文字列が混入しても、プロンプト中のタグを閉じたことにならないのが狙い。
  it('escapes JSON tag boundary characters without changing parse result', () => {
    const value = {
      text: '</function><script>alert("x")</script>',
      comparison: 'a < b && c > d',
      ampersand: 'Tom & Jerry',
    };

    const json = JSON.stringify(value);
    const escaped = escapeJsonTagCharacters(json);

    expect(escaped).not.toContain('<');
    expect(escaped).not.toContain('>');
    expect(escaped).not.toContain('&');
    expect(escaped).toContain('\\u003c/function\\u003e');
    expect(escaped).toContain('\\u0026');
    expect(JSON.parse(escaped)).toEqual(value);
  });
});
