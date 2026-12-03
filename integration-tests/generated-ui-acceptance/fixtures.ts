/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Fixture data and expected results for the #14019 acceptance cases.
 *
 * The issue states results (CNY 924 / 154, 964.85, 137.84 / 137.83,
 * 6739.20 / 10483.20 / 14227.20) without inputs. The inputs below are chosen
 * so that the stated rules reproduce those figures; the expected values are
 * computed from the rules, and `fixtures.test.ts` checks the computation
 * against the issue's numbers. A checker never compares against a literal that
 * the rule did not produce.
 *
 * 日本語
 * #14019 の受け入れケースで使うフィクスチャ（テスト用の入力データ）と期待結果。
 *
 * issue には結果（CNY 924 / 154、964.85、137.84 / 137.83、6739.20 / 10483.20 / 14227.20）だけが
 * 書かれていて入力が無い。以下の入力は、記載されたルールでそれらの数値が再現されるように選んだもの。
 * 期待値はルールから計算し、`fixtures.test.ts` がその計算結果を issue の数値と照合する。
 * チェッカーは、ルールから導かれていないリテラル値と比較することは決してない。
 *
 * 【補足】このファイルの役割: Generated UI（モデルが生成する対話的 UI カード）の受け入れ評価
 * （integration-tests/generated-ui-acceptance/、README.md 参照）で、割り勘計算（bill splitter）と
 * 料金プラン比較（comparator）の正解値を求める関数を提供する。金額はすべて整数の「セント（分）」単位で扱い、
 * 浮動小数点の丸め誤差を避ける（丸めと分配は money.ts の roundCents / splitCents）。
 * 主な利用者: cases.ts（生成された画面の値を検査するチェック）と fixtures.test.ts。
 */

import { roundCents, splitCents } from './money.js';

// 【補足】割り勘ケースの入力。
export interface BillInputs {
  /** Food subtotal in cents. （料理の小計。セント単位。） */
  subtotal: number;
  people: number;
  /** Discount in cents, applied before the service fee. （割引額。セント単位で、サービス料より先に適用する。） */
  discount: number;
  /** Service fee in percent of the discounted subtotal. （サービス料。割引後の小計に対するパーセント。） */
  serviceRate: number;
}

// 【補足】画面の初期値（900 元、6 人、60 元引き、10%）→ 合計 924.00、1 人 154.00。
export const BILL_DEFAULTS: BillInputs = {
  subtotal: 90_000,
  people: 6,
  discount: 6_000,
  serviceRate: 10,
};

// 【補足】ユーザーが値を変えた後のシナリオ（7 人、61 元引き、15%）→ 合計 964.85、
// 端数のため 4 人が 137.84、3 人が 137.83。
export const BILL_SCENARIO: BillInputs = {
  subtotal: 90_000,
  people: 7,
  discount: 6_100,
  serviceRate: 15,
};

/** Total in cents: (subtotal - discount) * (1 + rate), rounded once. （合計（セント）: (小計 - 割引) × (1 + 料率) を計算し、丸めは最後に 1 回だけ行う。） */
export function billTotal(inputs: BillInputs): number {
  return roundCents(
    ((inputs.subtotal - inputs.discount) * (100 + inputs.serviceRate)) / 100,
  );
}

/** Per-person shares in cents; leftover cents go to the first people. （1 人あたりの負担額（セント）。割り切れない端数のセントは先頭の人から順に割り当てる。） */
export function billShares(inputs: BillInputs): number[] {
  return splitCents(billTotal(inputs), inputs.people);
}

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列。
export type Plan = 'basic' | 'pro' | 'team';
export const PLANS: readonly Plan[] = ['basic', 'pro', 'team'];

/** List price per seat per month, in cents. （1 席・1 か月あたりの定価。セント単位。） */
export const PLAN_PRICES: Record<Plan, number> = {
  basic: 3_900,
  pro: 6_900,
  team: 9_900,
};

/** Annual billing discount in percent; it applies to plan prices only. （年払いの割引率（%）。プラン料金にのみ適用される。） */
export const ANNUAL_DISCOUNT = 20;
/** Support add-on per seat per month, in cents, never discounted. （サポートオプションの 1 席・1 か月あたりの料金。セント単位で、割引されない。） */
export const SUPPORT_PRICE = 1_200;

export interface ComparatorInputs {
  seats: number;
  billing: 'monthly' | 'annual';
  support: boolean;
}

// 【補足】比較ケースのシナリオ（13 席、年払い、サポート付き）と、その中で選ぶプラン（team）。
export const COMPARATOR_SCENARIO: ComparatorInputs = {
  seats: 13,
  billing: 'annual',
  support: true,
};
export const COMPARATOR_SELECTED_PLAN: Plan = 'team';

/** What the customer actually pays per billing period, in cents. （請求期間ごとに顧客が実際に支払う額。セント単位。） */
// 【補足】計算例（basic, 13 席, 年払い, サポート付き）: 席・月数 = 13 × 12 = 156、
// プラン料金 = 3900 × 156 × 80 / 100 = 486720、サポート = 1200 × 156 = 187200、合計 673920（= 6739.20）。
export function comparatorPayment(
  plan: Plan,
  inputs: ComparatorInputs,
): number {
  const seatMonths = inputs.seats * (inputs.billing === 'annual' ? 12 : 1);
  const planCost =
    (PLAN_PRICES[plan] *
      seatMonths *
      (inputs.billing === 'annual' ? 100 - ANNUAL_DISCOUNT : 100)) /
    100;
  const supportCost = inputs.support ? SUPPORT_PRICE * seatMonths : 0;
  return roundCents(planCost + supportCost);
}

/** Monthly equivalent of the period payment, in cents. （期間ごとの支払額を月額に換算した値。セント単位。） */
// 【補足】年払いなら支払額 ÷ 12 を丸めたもの、月払いなら支払額そのもの。
// 「実際の支払額」と「月額換算」を別の値として表示できるかが比較ケースの検査ポイント。
export function comparatorMonthlyEquivalent(
  plan: Plan,
  inputs: ComparatorInputs,
): number {
  const payment = comparatorPayment(plan, inputs);
  return inputs.billing === 'annual' ? roundCents(payment / 12) : payment;
}
