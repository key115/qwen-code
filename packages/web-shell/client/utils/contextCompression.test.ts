/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  formatCompressionTokens,
  parseContextCompressionMeta,
} from './contextCompression';

// 【補足】このファイルの役割: utils/contextCompression.ts の単体テスト。
// `/compress` は会話履歴を LLM に要約させてトークン数を減らす（コンテキスト圧縮）コマンド。
// daemon は ACP（Agent Client Protocol）で英文の結果メッセージを流し、それに付随して
// 構造化メタデータ（phase: progress / noop / notice / done とトークン数）を送る。
// parseContextCompressionMeta() はそのメタデータを防御的に検証して取り出す。daemon は
// Web Shell と別のリリース周期で更新されるため、形式が想定外なら undefined を返し、
// 呼び出し側は従来どおり英文をそのまま表示するフォールバックに回る。
// formatCompressionTokens() はトークン数を UI 言語の桁区切りで整形する。

describe('parseContextCompressionMeta', () => {
  it('reads a progress frame', () => {
    expect(parseContextCompressionMeta({ phase: 'progress' })).toEqual({
      phase: 'progress',
    });
  });

  it('reads a no-op frame', () => {
    expect(parseContextCompressionMeta({ phase: 'noop' })).toEqual({
      phase: 'noop',
    });
  });

  it('reads a notice frame', () => {
    expect(
      parseContextCompressionMeta({ phase: 'notice', instructionsLimit: 2000 }),
    ).toEqual({ phase: 'notice', instructionsLimit: 2000 });
  });

  it.each([
    ['a missing limit', { phase: 'notice' }],
    ['a non-numeric limit', { phase: 'notice', instructionsLimit: '2000' }],
    ['a negative limit', { phase: 'notice', instructionsLimit: -1 }],
  ])('rejects a notice with %s', (_label, value) => {
    expect(parseContextCompressionMeta(value)).toBeUndefined();
  });

  // 【補足】done（完了）フレームは圧縮前後のトークン数と、それぞれが推定値かどうかのフラグ、
  // 任意の警告文を持つ。出力ではそれらを result オブジェクトにまとめ直す。
  it('reads a done frame with explicit estimate flags', () => {
    expect(
      parseContextCompressionMeta({
        phase: 'done',
        originalTokenCount: 263195,
        newTokenCount: 99799,
        originalTokenCountIsEstimated: false,
        newTokenCountIsEstimated: true,
        warning: 'History before the marker was summarized.',
      }),
    ).toEqual({
      phase: 'done',
      result: {
        originalTokenCount: 263195,
        newTokenCount: 99799,
        originalTokenCountIsEstimated: false,
        newTokenCountIsEstimated: true,
        warning: 'History before the marker was summarized.',
      },
    });
  });

  it('treats a missing estimate flag as measured', () => {
    expect(
      parseContextCompressionMeta({
        phase: 'done',
        originalTokenCount: 10,
        newTokenCount: 5,
      }),
    ).toEqual({
      phase: 'done',
      result: {
        originalTokenCount: 10,
        newTokenCount: 5,
        originalTokenCountIsEstimated: false,
        newTokenCountIsEstimated: false,
      },
    });
  });

  // 【補足】不正な入力はすべて undefined（＝メタデータなし扱い）になることを確認する。
  // 'a finite-check dodge' は NaN のように typeof では number だが有限でない値で、
  // 数値チェックをすり抜けないかを見ている。
  it.each([
    ['null', null],
    ['a string', 'done'],
    ['an array', [{ phase: 'done' }]],
    ['an unknown phase', { phase: 'later' }],
    ['a missing phase', { originalTokenCount: 1, newTokenCount: 1 }],
    [
      'a non-numeric count',
      { phase: 'done', originalTokenCount: 'many', newTokenCount: 1 },
    ],
    [
      'a fractional count',
      { phase: 'done', originalTokenCount: 1.5, newTokenCount: 1 },
    ],
    [
      'a negative count',
      { phase: 'done', originalTokenCount: -1, newTokenCount: 1 },
    ],
    ['a finite-check dodge', { phase: 'done', originalTokenCount: NaN }],
  ])('rejects %s', (_label, value) => {
    expect(parseContextCompressionMeta(value)).toBeUndefined();
  });

  it('ignores an empty warning', () => {
    expect(
      parseContextCompressionMeta({
        phase: 'done',
        originalTokenCount: 1,
        newTokenCount: 1,
        warning: '',
      }),
    ).toEqual({
      phase: 'done',
      result: {
        originalTokenCount: 1,
        newTokenCount: 1,
        originalTokenCountIsEstimated: false,
        newTokenCountIsEstimated: false,
      },
    });
  });
});

describe('formatCompressionTokens', () => {
  it('groups thousands for the UI language, not the host locale', () => {
    expect(formatCompressionTokens(263195, false, 'en')).toBe('263,195');
    expect(formatCompressionTokens(263195, false, 'zh-CN')).toBe('263,195');
    expect(formatCompressionTokens(99799, true, 'zh-CN')).toBe('~99,799');
    // A language that groups differently from the host locale: this can only
    // pass if the argument is really what formats the number.
    // （訳）実行環境のロケールと桁区切りが異なる言語（ドイツ語は `.` 区切り）。引数の言語で
    // 本当に整形している場合にだけこのテストは通る。
    // 【補足】第 2 引数 true は推定値を意味し、先頭に `~` が付く（TUI のバナーと同じ表記）。
    expect(formatCompressionTokens(263195, false, 'de')).toBe('263.195');
  });
});
