/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect } from 'vitest';

// 【補足】このファイルの役割: 「処理時間が○ミリ秒以内」という性能アサーションを、実行環境に応じて
// 有効/無効にするテストヘルパー。共有の CI ホストプール（ECS）では負荷のばらつきが大きく、
// 時間制約のテストが不安定（flaky）になるため、環境変数 QWEN_SKIP_LATENCY_BUDGETS で
// スキップまたは緩和できるようにしている。多数のテスト（例: packages/cli/src/serve/server.test.ts）から使われる。

/** Options for {@link expectWithinLatencyBudget}. （expectWithinLatencyBudget のオプション） */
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
   * 共有プール上でも引き続き検証する、予算（budget）の倍率。処理時間そのものがテスト対象の性質である場合
   * （計算量の上限や、ハングしてはならない close 処理など）に指定する。こうすると共有プール上でも
   * 「実行するだけで何も確認しない」状態にならず、何かしらを検証し続けられる。
   * このホスト群での負荷による遅延は約 5 倍なので、それを十分上回る倍率にしておけば、混雑したホストは
   * 許容しつつ、どんな上限も超えてしまう二次的（quadratic、O(n²)）な性能劣化は検出できる。
   * 結果の上限値はそのレーンの testTimeout より小さくしておくこと。そうしないと先に vitest の
   * タイムアウトで結果が決まってしまう。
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
 * 計測した処理時間がミリ秒単位の予算内に収まることを検証する。ただし共有 ECS プール上は除く。
 *
 * 開発者のマシンで決めた予算はコードの速さを測っている。しかし共有プール上では隣のジョブの負荷を
 * 測ってしまう。同じスイートの同じ 3 分の 1 が、どのホストに割り当たるかだけで 6.7 分にも 36 分にもなり、
 * これだけばらつくと、どの上限値も当たり外れの運任せになる（#10490）。
 * そのため検証はローカルと GitHub ホストのレーン（数値に意味がある環境）では引き続き行う。
 * 切り替え用の環境変数は真偽値として解釈する: '1'・'true'・'yes' ならスキップし、
 * それ以外（'0'・'false'・'' を含む）なら検証を行う。
 * 【補足】スキップ時でも options.poolMultiplier を渡していれば、上限を budgetMs × 倍率 に緩めて検証する。
 */
export function expectWithinLatencyBudget(
  elapsedMs: number,
  budgetMs: number,
  options?: LatencyBudgetOptions,
): void {
  // Parse the switch as a boolean: '0' and 'false' are truthy strings, and a
  // raw truthiness check would read them as "skip" — the opposite of what a
  // maintainer who exports =0 to re-enable budgets intends.
  // 環境変数は真偽値として解釈する。'0' や 'false' も JavaScript では空でない文字列なので truthy（真）になり、
  // 素朴に真偽判定すると「スキップ」と読んでしまう。これは、予算チェックを再び有効にしようと =0 を
  // export したメンテナーの意図と正反対になる。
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
