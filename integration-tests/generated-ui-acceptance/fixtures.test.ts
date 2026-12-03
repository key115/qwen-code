/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  BILL_DEFAULTS,
  BILL_SCENARIO,
  COMPARATOR_SCENARIO,
  PLANS,
  billShares,
  billTotal,
  comparatorPayment,
} from './fixtures.js';
import {
  formatCents,
  parseAmounts,
  parseLastAmount,
  parseShareAmount,
} from './money.js';

// 【補足】このファイルの役割: fixtures.ts の計算ルールと money.ts の金額パーサーの単体テスト。
// ブラウザやモデルを使わない純粋な計算のテストで、受け入れチェック（cases.ts）の「正解値」と
// 「画面からの金額読み取り」が正しいことの土台を保証する。

// 【補足】fixtures.ts の入力とルールから計算した値が、issue #14019 に書かれた数値
// （924 / 154、964.85 と 137.84×4 + 137.83×3、6739.20 / 10483.20 / 14227.20）と一致することを検証する。
// 割り勘シナリオでは、各人の負担額の合計が総額にちょうど一致する（1 セントも失われない）ことも確かめる。
describe('acceptance fixtures reproduce the figures stated in #14019', () => {
  it('bill splitter defaults: CNY 924 total, CNY 154 each for six people', () => {
    expect(formatCents(billTotal(BILL_DEFAULTS))).toBe('924.00');
    expect(billShares(BILL_DEFAULTS).map(formatCents)).toEqual(
      Array(6).fill('154.00'),
    );
  });

  it('bill splitter scenario: CNY 964.85, four pay 137.84 and three 137.83', () => {
    const shares = billShares(BILL_SCENARIO);
    expect(formatCents(billTotal(BILL_SCENARIO))).toBe('964.85');
    expect(shares.map(formatCents)).toEqual([
      ...Array(4).fill('137.84'),
      ...Array(3).fill('137.83'),
    ]);
    expect(shares.reduce((sum, share) => sum + share, 0)).toBe(
      billTotal(BILL_SCENARIO),
    );
  });

  it('comparator: 13 seats, annual, support undiscounted', () => {
    expect(
      PLANS.map((plan) =>
        formatCents(comparatorPayment(plan, COMPARATOR_SCENARIO)),
      ),
    ).toEqual(['6739.20', '10483.20', '14227.20']);
  });
});

// 【補足】生成された画面のテキストから金額を読み取るパーサーの検証。通貨記号・通貨コード、桁区切りの
// カンマ（全角含む）、ノーブレークスペース（\u00A0, \u202F）、全角数字を受け付ける一方、普通の空白は
// 桁区切りとみなさない（`Person 1 137.84` は 1137.84 ではなく 1 と 137.84）、パーセントは金額に含めない、
// といった境界条件を確認する。負の金額（マイナス記号 - や全角の −）の符号が保持されることも検証する。
describe('money parsing', () => {
  it('reads currency-decorated, grouped and full-width amounts as cents', () => {
    expect(parseAmounts('¥1,234.50 / CNY 964.85')).toEqual([123_450, 96_485]);
    expect(parseAmounts('合计：９２４元')).toEqual([92_400]);
    expect(parseAmounts('10\u00A0483.20')).toEqual([1_048_320]);
    expect(parseAmounts('10\u202F483.20')).toEqual([1_048_320]);
    expect(parseAmounts('¥14，227.20')).toEqual([1_422_720]);
    expect(parseAmounts('Person 1 137.84')).toEqual([100, 13_784]);
    expect(parseAmounts('137.84 (14.3%)')).toEqual([13_784]);
    expect(parseAmounts('Team,13,91.20,156.00,14227.20')).toEqual([
      1_300, 9_120, 15_600, 1_422_720,
    ]);
    expect(parseAmounts('160.81,160.82')).toEqual([16_081, 16_082]);
    expect(parseAmounts('1,234,567.89')).toEqual([123_456_789]);
    expect(parseLastAmount('Person 3: 137.84')).toBe(13_784);
    expect(parseLastAmount('Person 1 137.84')).toBe(13_784);
    expect(parseLastAmount('Person 1: 137.84 (14.3%)')).toBe(13_784);
    expect(parseShareAmount('Person 12 137.84')).toBe(13_784);
    expect(parseShareAmount('137.84 of 964.85')).toBe(13_784);
    expect(parseShareAmount('Person 1: 154')).toBe(15_400);
    expect(parseShareAmount('Person 1 (14.3%) 137.84')).toBe(13_784);
    expect(parseShareAmount('第 3 位：１３７．８４ 元')).toBe(13_784);
  });

  it('keeps the sign of displayed negative shares', () => {
    expect(parseShareAmount('Person 1: CNY -137.84 of 964.85')).toBe(-13_784);
    expect(parseShareAmount('Person 1: -¥1\u202F234.50')).toBe(-123_450);
    expect(parseShareAmount('第 3 位：−￥１４，２２７．２０ 元')).toBe(
      -1_422_720,
    );
    expect(parseAmounts('-CNY 137.84')).toEqual([-13_784]);
  });
});
