/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';

import { expectWithinLatencyBudget } from './latency-budget.js';

// 【補足】このファイルの役割: latency-budget.ts の expectWithinLatencyBudget() が、環境変数
// QWEN_SKIP_LATENCY_BUDGETS の値に応じて「厳密に検証／スキップ／倍率で緩和」を正しく切り替えるかを検証する。
// 例として 1762ms の計測値を 1000ms の予算で判定し、例外（アサーション失敗）が出るかどうかで結果を見る。
describe('expectWithinLatencyBudget', () => {
  // 【補足】テスト間で環境変数の設定が漏れないよう、毎回削除する。
  afterEach(() => {
    delete process.env['QWEN_SKIP_LATENCY_BUDGETS'];
  });

  // 【補足】環境変数が未設定（ローカル・GitHub ホストのレーン）なら予算どおり厳密に判定されること。
  it('enforces the budget where the number means something', () => {
    delete process.env['QWEN_SKIP_LATENCY_BUDGETS'];
    expect(() => expectWithinLatencyBudget(10, 100)).not.toThrow();
    expect(() => expectWithinLatencyBudget(1762, 1000)).toThrow();
  });

  it('skips the budget on the shared pool', () => {
    // The pool runs identical work 5x apart depending on which host it lands
    // on (#10490), so a bound measured there is a coin flip, not a signal.
    // 共有プールでは同じ処理でも割り当たるホスト次第で 5 倍も時間が変わる（#10490）ため、
    // そこで測った上限は意味のある信号ではなく運任せになる。
    process.env['QWEN_SKIP_LATENCY_BUDGETS'] = '1';
    expect(() => expectWithinLatencyBudget(1762, 1000)).not.toThrow();
  });

  it('treats an empty value as not set', () => {
    // The workflow renders '' on the hosted lanes rather than omitting the key.
    // ワークフローは GitHub ホストのレーンで、キーを省略するのではなく空文字 '' を設定するため。
    process.env['QWEN_SKIP_LATENCY_BUDGETS'] = '';
    expect(() => expectWithinLatencyBudget(1762, 1000)).toThrow();
  });

  it('treats values that read as off as enforcing', () => {
    // '0' and 'false' are truthy strings; a raw truthiness gate would skip
    // every budget for them — the opposite of the boolean reflex.
    // '0' や 'false' は（空でない文字列なので）truthy。素朴な真偽判定ではこれらで全予算をスキップしてしまい、
    // 「0/false はオフ」という真偽値としての直感と正反対になる。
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
    // 隔離された 34 箇所のうち 19 箇所は、スキップせずに緩めた上限を保っている。判断基準は
    // 「他に expect() が無いか」ではない。その解釈は狭すぎて、計算量のガードが二次的な劣化でも
    // 満たせてしまうことしか検証しなくなっていた（budgetGapDisclosures に 1.5 秒のビジーループを
    // 仕込んだミュータントが、残った全アサーションを通過した）。基準は「処理時間そのものがテスト対象の
    // 性質か」: 計算量や ReDoS（正規表現の過剰バックトラック）の上限、ハングしてはならない close 処理など。
    // それらは 5 倍混雑したホストには十分広く、二次的劣化には狭すぎる上限を保つ。レーンが許し、上限が
    // 劣化時のコストより下にある場合は 20 倍。テストごとのタイムアウトが短い、または劣化時のコストが先に
    // 結果を決めてしまう場合はより低い倍率にする。
    // 【補足】ここでは 100ms × 20 = 2000ms が上限なので、1500ms は合格、2500ms は失敗になる。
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
    // 倍率が緩めるのは共有プールのレーンだけ。無条件に適用すると、ローカルや GitHub ホストの上限まで
    // 広がってしまう。だから共有プール外ではこのオプションで上限が動いてはならない:
    // 1500 は 100ms の予算を超えるが、100 × 20 の範囲内には収まる（それでも失敗すべき）。
    delete process.env['QWEN_SKIP_LATENCY_BUDGETS'];
    expect(() =>
      expectWithinLatencyBudget(1500, 100, { poolMultiplier: 20 }),
    ).toThrow();
  });
});
