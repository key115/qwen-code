/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: latency-budget.ts の expectWithinLatencyBudget() のテスト。
// 環境変数 QWEN_SKIP_LATENCY_BUDGETS の値ごとに「予算を強制するか／スキップするか／緩和するか」が
// 意図どおり切り替わることを確認する。ここが壊れると CI で不安定なテストが再発したり、
// 逆に性能劣化を見逃したりするため、境界的な値（''、'0'、'false'）も含めて検証している。

import { afterEach, describe, expect, it } from 'vitest';

import { expectWithinLatencyBudget } from './latency-budget.js';

describe('expectWithinLatencyBudget', () => {
  // 【補足】各テストで環境変数を書き換えるので、後続テストへ影響しないよう毎回削除して元に戻す。
  afterEach(() => {
    delete process.env['QWEN_SKIP_LATENCY_BUDGETS'];
  });

  // 【補足】環境変数が未設定（ローカル・GitHub ホスト環境）なら予算どおり検証され、超過で例外になることを確認。
  it('enforces the budget where the number means something', () => {
    delete process.env['QWEN_SKIP_LATENCY_BUDGETS'];
    expect(() => expectWithinLatencyBudget(10, 100)).not.toThrow();
    expect(() => expectWithinLatencyBudget(1762, 1000)).toThrow();
  });

  it('skips the budget on the shared pool', () => {
    // The pool runs identical work 5x apart depending on which host it lands
    // on (#10490), so a bound measured there is a coin flip, not a signal.
    // 共有プールでは同じ処理でもホスト次第で 5 倍の差が出る（#10490）。そこで測った上限は
    // 意味のあるシグナルではなくコイントスなので、'1' のときは超過しても例外にならないことを確認する。
    process.env['QWEN_SKIP_LATENCY_BUDGETS'] = '1';
    expect(() => expectWithinLatencyBudget(1762, 1000)).not.toThrow();
  });

  it('treats an empty value as not set', () => {
    // The workflow renders '' on the hosted lanes rather than omitting the key.
    // ワークフローは GitHub ホストのレーンでキーを省略せず '' を設定するため、'' を「未設定」と同じ扱い（＝検証する）にする。
    process.env['QWEN_SKIP_LATENCY_BUDGETS'] = '';
    expect(() => expectWithinLatencyBudget(1762, 1000)).toThrow();
  });

  it('treats values that read as off as enforcing', () => {
    // '0' and 'false' are truthy strings; a raw truthiness gate would skip
    // every budget for them — the opposite of the boolean reflex.
    // '0' と 'false' は truthy な文字列なので、単純な真偽判定だとすべての予算をスキップしてしまう。
    // これは「0/false ならオフ」という直感と正反対なので、これらの値では検証が行われることを確認する。
    for (const value of ['0', 'false']) {
      process.env['QWEN_SKIP_LATENCY_BUDGETS'] = value;
      expect(() => expectWithinLatencyBudget(1762, 1000)).toThrow();
    }
  });

  it('keeps asserting on the pool when the duration is the property', () => {
    // 19 of the 34 quarantined sites keep a relaxed bound instead of
    // skipping. The test is not "has no other expect()" — that reading was
    // too narrow, and it left complexity guards asserting only things a
    // quadratic regression still satisfies (a 1.5s busy-spin mutant in
    // budgetGapDisclosures passed every surviving assertion). The test is
    // whether the duration *is* the property: a complexity or ReDoS bound, a
    // close that must not hang. Those keep a bound wide enough for a
    // 5x-contended host and far too tight for a quadratic regression — 20x
    // where the lane allows it and the bound still sits under the
    // regression's own cost; a lower multiple where a shorter per-test
    // timeout or the regression's own cost decides the outcome first.
    //
    // 日本語
    // 隔離対象となった 34 か所のうち 19 か所は、スキップせず緩めた上限を維持している。
    // 判断基準は「他に expect() が無いか」ではない。その読み方は狭すぎて、計算量ガードのテストに
    // 二次関数的な劣化でも満たせるアサーションしか残らなかった（budgetGapDisclosures に 1.5 秒の
    // ビジースピンを入れたミュータントが、残った全アサーションを通過した）。
    // 基準は「所要時間そのものが検証対象か」であり、計算量や ReDoS の上限、ハングしてはならない close などが該当する。
    // それらは 5 倍混雑したホストには十分広く、二次関数的劣化には狭すぎる上限を保つ。
    // レーンが許し、上限が劣化自体のコストより小さいなら 20 倍、より短いテストタイムアウトや
    // 劣化自体のコストが先に結果を決めるなら、それより低い倍率にする。
    // 【補足】ここでは 100ms×20=2000ms が上限なので、1500ms は合格、2500ms は失敗になることを確認している。
    process.env['QWEN_SKIP_LATENCY_BUDGETS'] = '1';
    expect(() =>
      expectWithinLatencyBudget(1500, 100, { poolMultiplier: 20 }),
    ).not.toThrow();
    expect(() =>
      expectWithinLatencyBudget(2500, 100, { poolMultiplier: 20 }),
    ).toThrow();
  });

  it('keeps the full bound off the pool even when poolMultiplier is passed', () => {
    // The multiplier relaxes only the pool lane. Applied unconditionally, it
    // would widen every local and hosted bound too — so off the pool the
    // option must not move the bound: 1500 breaches the 100 ms budget but
    // sits inside 100 × 20.
    // 倍率で緩めるのは共有プールのレーンだけ。無条件に適用すると、ローカルや GitHub ホストの上限まで
    // 広がってしまう。そのため共有プール以外ではオプションが上限を動かしてはならない:
    // 1500 は 100ms の予算を超えるが、100 × 20 の範囲内に収まる値なので、これが失敗することを確認する。
    delete process.env['QWEN_SKIP_LATENCY_BUDGETS'];
    expect(() =>
      expectWithinLatencyBudget(1500, 100, { poolMultiplier: 20 }),
    ).toThrow();
  });
});
