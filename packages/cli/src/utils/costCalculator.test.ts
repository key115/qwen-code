/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { billableOutputTokens, calculateCost } from './costCalculator.js';

describe('calculateCost', () => {
  it('calculates cost correctly with both input and output pricing', () => {
    const cost = calculateCost({
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      pricing: {
        inputPerMillionTokens: 0.3,
        outputPerMillionTokens: 1.2,
      },
    });

    // 1M input tokens * $0.30/M = $0.30
    // 1M output tokens * $1.20/M = $1.20
    // Total = $1.50
    //
    // 日本語
    // 入力 100 万トークン × $0.30／100 万トークン = $0.30
    // 出力 100 万トークン × $1.20／100 万トークン = $1.20
    // 合計 = $1.50
    expect(cost).toBe(1.5);
  });

  it('returns null when pricing is not defined', () => {
    const cost = calculateCost({
      inputTokens: 1000,
      outputTokens: 500,
      pricing: undefined,
    });

    expect(cost).toBeNull();
  });

  it('handles only input pricing', () => {
    const cost = calculateCost({
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      pricing: {
        inputPerMillionTokens: 0.3,
      },
    });

    // 1M input tokens * $0.30/M = $0.30
    // No output pricing, so outputCost = 0
    // Total = $0.30
    //
    // 日本語
    // 入力 100 万トークン × $0.30／100 万トークン = $0.30
    // 出力単価が未設定なので outputCost = 0
    // 合計 = $0.30
    expect(cost).toBe(0.3);
  });

  it('handles only output pricing', () => {
    const cost = calculateCost({
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      pricing: {
        outputPerMillionTokens: 1.2,
      },
    });

    // No input pricing, so inputCost = 0
    // 1M output tokens * $1.20/M = $1.20
    // Total = $1.20
    //
    // 日本語
    // 入力単価が未設定なので inputCost = 0
    // 出力 100 万トークン × $1.20／100 万トークン = $1.20
    // 合計 = $1.20
    expect(cost).toBe(1.2);
  });

  it('returns null for zero tokens when pricing is defined', () => {
    const cost = calculateCost({
      inputTokens: 0,
      outputTokens: 0,
      pricing: {
        inputPerMillionTokens: 0.3,
        outputPerMillionTokens: 1.2,
      },
    });

    expect(cost).toBeNull();
  });

  it('returns zero rather than null for a model priced at zero', () => {
    const cost = calculateCost({
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      pricing: {
        inputPerMillionTokens: 0,
        outputPerMillionTokens: 0,
      },
    });

    expect(cost).toBe(0);
  });

  it('returns a number when only one side is priced at zero', () => {
    expect(
      calculateCost({
        inputTokens: 1_000_000,
        outputTokens: 0,
        pricing: { inputPerMillionTokens: 0, outputPerMillionTokens: 1.2 },
      }),
    ).toBe(0);
    expect(
      calculateCost({
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        pricing: { inputPerMillionTokens: 0, outputPerMillionTokens: 1.2 },
      }),
    ).toBe(1.2);
  });

  // Guards against over-correcting. `null` still has to mean "nothing to
  // report", or the stats table would print `$0.0000` for models the user
  // never priced and for models with no recorded usage. Both pass before and
  // after the fix.
  //
  // 日本語
  // 修正の行き過ぎを防ぐ。`null` は引き続き報告対象なしを表す必要がある。
  // そうでなければ統計表には、単価未設定のモデルや利用記録のないモデルでも
  // `$0.0000` と表示されてしまう。どちらのケースも修正前後で
  // テストが通る。
  it('keeps null for an unpriced model regardless of token counts', () => {
    expect(
      calculateCost({
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        pricing: {},
      }),
    ).toBeNull();
    expect(
      calculateCost({
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        pricing: undefined,
      }),
    ).toBeNull();
  });

  it('keeps null for an unused model even when it is priced at zero', () => {
    expect(
      calculateCost({
        inputTokens: 0,
        outputTokens: 0,
        pricing: { inputPerMillionTokens: 0, outputPerMillionTokens: 0 },
      }),
    ).toBeNull();
  });

  it('handles partial tokens correctly', () => {
    const cost = calculateCost({
      inputTokens: 500_000,
      outputTokens: 250_000,
      pricing: {
        inputPerMillionTokens: 0.3,
        outputPerMillionTokens: 1.2,
      },
    });

    // 500K input tokens * $0.30/M = $0.15
    // 250K output tokens * $1.20/M = $0.30
    // Total = $0.45
    //
    // 日本語
    // 入力 50 万トークン × $0.30／100 万トークン = $0.15
    // 出力 25 万トークン × $1.20／100 万トークン = $0.30
    // 合計 = $0.45
    expect(cost).toBeCloseTo(0.45);
  });

  it('returns null when pricing object is empty', () => {
    const cost = calculateCost({
      inputTokens: 1000,
      outputTokens: 500,
      pricing: {},
    });

    expect(cost).toBeNull();
  });

  it('returns null when pricing has null/undefined values', () => {
    const cost = calculateCost({
      inputTokens: 1000,
      outputTokens: 500,
      pricing: {
        inputPerMillionTokens: undefined,
        outputPerMillionTokens: undefined,
      },
    });

    expect(cost).toBeNull();
  });

  it('handles very small token counts', () => {
    const cost = calculateCost({
      inputTokens: 1,
      outputTokens: 1,
      pricing: {
        inputPerMillionTokens: 1.0,
        outputPerMillionTokens: 2.0,
      },
    });

    // 1 token * $1.0/M = $0.000001
    // 1 token * $2.0/M = $0.000002
    // Total = $0.000003
    //
    // 日本語
    // 1 トークン × $1.0／100 万トークン = $0.000001
    // 1 トークン × $2.0／100 万トークン = $0.000002
    // 合計 = $0.000003
    expect(cost).toBeCloseTo(0.000003, 10);
  });

  it('handles very large token counts', () => {
    const cost = calculateCost({
      inputTokens: 1_000_000_000, // 1B tokens（10 億トークン）
      outputTokens: 500_000_000,
      pricing: {
        inputPerMillionTokens: 0.3,
        outputPerMillionTokens: 1.2,
      },
    });

    // 1B input tokens * $0.30/M = $300
    // 500M output tokens * $1.20/M = $600
    // Total = $900
    //
    // 日本語
    // 入力 10 億トークン × $0.30／100 万トークン = $300
    // 出力 5 億トークン × $1.20／100 万トークン = $600
    // 合計 = $900
    expect(cost).toBe(900);
  });

  it('handles zero input tokens with output pricing', () => {
    const cost = calculateCost({
      inputTokens: 0,
      outputTokens: 1_000_000,
      pricing: {
        outputPerMillionTokens: 1.2,
      },
    });

    expect(cost).toBe(1.2);
  });

  it('handles zero output tokens with input pricing', () => {
    const cost = calculateCost({
      inputTokens: 1_000_000,
      outputTokens: 0,
      pricing: {
        inputPerMillionTokens: 0.3,
      },
    });

    expect(cost).toBe(0.3);
  });

  it('handles fractional pricing', () => {
    const cost = calculateCost({
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      pricing: {
        inputPerMillionTokens: 0.123456,
        outputPerMillionTokens: 0.654321,
      },
    });

    expect(cost).toBeCloseTo(0.777777, 6);
  });

  it('rounds to 4 decimal places in display format', () => {
    const cost = calculateCost({
      inputTokens: 123_456,
      outputTokens: 789_012,
      pricing: {
        inputPerMillionTokens: 0.3,
        outputPerMillionTokens: 1.2,
      },
    });

    // 123,456 * $0.30/M = $0.0370368
    // 789,012 * $1.20/M = $0.9468144
    // Total = $0.9838512
    //
    // 日本語
    // 合計 = $0.9838512
    expect(cost).toBeCloseTo(0.9838512, 7);
    // Verify the toFixed(4) formatting that the UI uses
    //
    // 日本語
    // UI が使う toFixed(4) の表示形式を検証する。
    expect(cost?.toFixed(4)).toBe('0.9839');
  });
});

describe('billableOutputTokens', () => {
  it('derives total - prompt when reasoning sits inside candidates', () => {
    // OpenAI-style: total already counts the reasoning in `candidates`.
    //
    // 日本語
    // OpenAI 形式。合計の `candidates` に推論トークンがすでに含まれる。
    expect(
      billableOutputTokens({
        prompt: 100_000,
        candidates: 150_000,
        thoughts: 120_000,
        total: 250_000,
      }),
    ).toBe(150_000);
  });

  it('derives total - prompt when thoughts are disjoint from candidates', () => {
    // Gemini-style: the derivation must equal candidates + thoughts exactly.
    //
    // 日本語
    // Gemini 形式。算出値は candidates と thoughts の和に厳密に一致する必要がある。
    expect(
      billableOutputTokens({
        prompt: 100_000,
        candidates: 50_000,
        thoughts: 120_000,
        total: 270_000,
      }),
    ).toBe(170_000);
  });

  it('refuses a derived figure above the band (operand did not survive)', () => {
    // A total-only record: prompt never arrived, so the whole total -- mostly
    // input -- would otherwise be billed at the output rate.
    //
    // 日本語
    // 合計だけのレコード。プロンプトの使用量が届いていないので、そのままでは
    // 入力が大半を占める合計全体が出力単価で課金される。
    expect(
      billableOutputTokens({
        prompt: 0,
        candidates: 0,
        thoughts: 0,
        total: 250_000,
      }),
    ).toBe(0);
    // A cached-only prompt coerces prompt to 0 while total keeps the cache:
    // derived 52_000 against a band of [10_000, 12_000].
    //
    // 日本語
    // キャッシュ分しか報告されないプロンプトは使用量を 0 に補うが、合計にはキャッシュ分が残る。
    // 算出値は 52_000 で、許容範囲は [10_000, 12_000]。
    expect(
      billableOutputTokens({
        prompt: 0,
        candidates: 10_000,
        thoughts: 2_000,
        total: 52_000,
      }),
    ).toBe(12_000);
  });

  it('refuses a derived figure below the band (short total)', () => {
    // One total-less event among complete ones subtracts an unreported prompt
    // from the other events' output: derived 180_000 < candidates 190_000.
    //
    // 日本語
    // 完全なイベントに合計なしのイベントが 1 件交じると、報告されていないプロンプトの使用量を
    // ほかのイベントの出力から引く。算出値は 180_000 で、candidates の 190_000 を下回る。
    expect(
      billableOutputTokens({
        prompt: 110_000,
        candidates: 190_000,
        thoughts: 0,
        total: 290_000,
      }),
    ).toBe(190_000);
  });

  it('keeps the band lower bound inclusive', () => {
    // derived === candidates exactly: the aggregate counts no thoughts beyond
    // candidates, so it is still trustworthy and must not fall through to the
    // sum (which would bill 170_000 here). The upper bound needs no such leg:
    // at derived === candidates + thoughts both paths return the same value.
    //
    // 日本語
    // derived === candidates が成立する場合、集計は candidates 以外の
    // thoughts を加算していない。算出値を信頼できるので、
    // 合算（ここでは 170_000 を課金）に切り替えてはいけない。上限側には対応する検証は不要。
    // derived === candidates + thoughts では、どちらの経路でも同じ値が返る。
    expect(
      billableOutputTokens({
        prompt: 100_000,
        candidates: 50_000,
        thoughts: 120_000,
        total: 150_000,
      }),
    ).toBe(50_000);
  });

  it('keeps candidates + thoughts when no usable total is reported', () => {
    // Summing is the only fallback that keeps a disjoint provider's reasoning
    // billable, whatever the relative size of the two counts.
    //
    // 日本語
    // candidates と thoughts を別々に報告するプロバイダーでは、両者の大小にかかわらず
    // 推論トークンを課金対象にできる代替手段は合算だけ。
    expect(
      billableOutputTokens({
        prompt: 100_000,
        candidates: 150_000,
        thoughts: 120_000,
        total: 0,
      }),
    ).toBe(270_000);
    expect(
      billableOutputTokens({
        prompt: 100_000,
        candidates: 50_000,
        thoughts: 120_000,
        total: 0,
      }),
    ).toBe(170_000);
  });
});
