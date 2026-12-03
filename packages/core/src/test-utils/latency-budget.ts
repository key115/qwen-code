/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テスト内で「処理時間がこのミリ秒以内であること」を検証するアサーションヘルパー。
// CI の共有 ECS プール（他ジョブと CPU を取り合う混雑したマシン）では時間計測がばらつき、テストが不安定（flaky）になる。
// そこで環境変数 QWEN_SKIP_LATENCY_BUDGETS が真のときは検証を省略（または緩和）する。
// 主な利用元: packages/core/src/permissions/classifier.test.ts、packages/cli/src/nonInteractiveCli.test.ts など。
// packages/cli/src/test-utils/latency-budget.ts にも同様のヘルパーがある。

import { expect } from 'vitest';

/** Options for {@link expectWithinLatencyBudget}. （{@link expectWithinLatencyBudget} のオプション） */
export interface LatencyBudgetOptions {
  /**
   * Multiple of the budget still asserted on the shared pool. Pass it when the
   * duration *is* the property under test — a complexity bound, a close that
   * must not hang — so the case keeps asserting something there instead of
   * running and checking nothing. Contention on this fleet is ~5x, so a
   * multiple well above that still catches a quadratic regression, which
   * overruns any bound, while tolerating a busy host. Keep the resulting bound
   * under the lane's testTimeout, or vitest decides the outcome first.
   *
   * 日本語
   * 共有プール上でも検証を続ける場合の「予算の倍率」。所要時間そのものが検証対象のとき
   * （計算量の上限や、ハングしてはいけない close 処理など）に指定する。そうすれば共有プールでも
   * 「実行するだけで何も確認しない」状態にならない。このフリートの混雑は約 5 倍なので、
   * それより十分大きな倍率なら、混雑したホストは許容しつつ、どんな上限も超える二次関数的（quadratic）な
   * 性能劣化は検出できる。倍率をかけた上限はレーンの testTimeout 未満に保つこと。
   * さもないと先に vitest のタイムアウトが結果を決めてしまう。
   * 【補足】例: budgetMs=100, poolMultiplier=20 → 共有プールでは 2000ms 未満なら合格。
   */
  poolMultiplier?: number;
}

/**
 * Assert that a measured duration fits a millisecond budget, except on the
 * shared ECS pool.
 *
 * A budget written on a developer machine measures the code. On the shared
 * pool it measures the neighbours: the same third of the same suite runs in
 * 6.7 minutes or 36 minutes there depending only on which host it lands on,
 * and at that spread every one of these bounds is a coin flip (#10490). The
 * assertion still runs locally and on the GitHub-hosted lanes, which are the
 * environments where the number means something. The switch parses as a
 * boolean: '1', 'true' or 'yes' skips; any other value — including '0',
 * 'false' and '' — enforces.
 *
 * 日本語
 * 計測した所要時間がミリ秒の予算内に収まることを検証する。ただし共有 ECS プール上は除く。
 *
 * 開発者のマシンで決めた予算はコード自体の速さを測るが、共有プールでは「隣のジョブ」の負荷を測ってしまう。
 * 同じスイートの同じ 1/3 が、どのホストに割り当たるかだけで 6.7 分にも 36 分にもなり、
 * このばらつきではどの上限もコイントスと同じになる（#10490）。
 * 数値に意味があるローカル環境と GitHub ホストのレーンでは、引き続き検証を行う。
 * スイッチ（環境変数）は真偽値として解釈する: '1'・'true'・'yes' ならスキップ、
 * それ以外（'0'・'false'・'' を含む）なら検証する。
 *
 * 【補足】処理の流れ:
 * 1. QWEN_SKIP_LATENCY_BUDGETS を小文字化して '1'/'true'/'yes' のどれかか判定。
 * 2. スキップ対象でなければ elapsedMs < budgetMs を検証。
 * 3. スキップ対象でも poolMultiplier があれば elapsedMs < budgetMs * poolMultiplier を検証、無ければ何もしない。
 * 失敗時は vitest の expect が例外を投げ、呼び出し元のテストが失敗する。
 */
export function expectWithinLatencyBudget(
  elapsedMs: number,
  budgetMs: number,
  options?: LatencyBudgetOptions,
): void {
  // Parse the switch as a boolean: '0' and 'false' are truthy strings, and a
  // raw truthiness check would read them as "skip" — the opposite of what a
  // maintainer who exports =0 to re-enable budgets intends.
  // スイッチは真偽値として解釈する。'0' や 'false' は JavaScript では「truthy な文字列」なので、
  // 単純な真偽判定（if (process.env.X)）だと「スキップ」と解釈されてしまう。
  // これは =0 を export して予算チェックを再有効化したいメンテナーの意図と正反対になる。
  // 【補足】`?? ''` は値が undefined/null のときだけ '' を使う Null 合体演算子（Java の Optional.orElse に近い）。
  const skip = ['1', 'true', 'yes'].includes(
    (process.env['QWEN_SKIP_LATENCY_BUDGETS'] ?? '').toLowerCase(),
  );
  if (skip) {
    const multiplier = options?.poolMultiplier;
    if (multiplier === undefined) {
      return;
    }
    expect(elapsedMs).toBeLessThan(budgetMs * multiplier);
    return;
  }
  expect(elapsedMs).toBeLessThan(budgetMs);
}
