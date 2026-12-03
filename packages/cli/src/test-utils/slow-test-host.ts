/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';

// 【補足】このファイルの役割: テストを実行しているホストが「遅い（共有で混雑している）」かを判定し、
// それに応じてテストのタイムアウト予算を切り替えるヘルパー。ホスト型承認（hosted approval）系のテストなど、
// ディスク同期（fsync）を伴う処理を待つテストが混雑した CI で不安定にならないようにする。

/**
 * RUNNER_NAME identifies the shared ECS pool in ordinary CI, but the
 * review-address verification gate re-runs package tests through an
 * `env -i` child that does not carry it. Fall back to measured contention
 * so the raised slow-host budgets still apply on an overloaded runner:
 * the gate clamps vitest to 25% of the cores, so its own workers never
 * lift the load average to the core count.
 *
 * 日本語
 * 通常の CI では環境変数 RUNNER_NAME で共有 ECS プールを識別できる。しかしレビュー指摘対応の検証ゲートは
 * パッケージのテストを `env -i`（環境変数を空にする）子プロセス経由で再実行するため、この変数が引き継がれない。
 * そこで実測の混雑度にフォールバックし、過負荷のランナーでも遅いホスト向けの引き上げた予算が適用されるようにする:
 * ゲートは vitest をコア数の 25% に制限しているので、ゲート自身のワーカーだけでロードアベレージが
 * コア数に達することはない。
 * 【補足】判定: RUNNER_NAME が 'ecs-qwen-' で始まる、または 1 分間のロードアベレージが利用可能な並列数の半分以上。
 */
export function isSlowTestHost(): boolean {
  if (process.env['RUNNER_NAME']?.startsWith('ecs-qwen-')) {
    return true;
  }
  return os.loadavg()[0] >= os.availableParallelism() * 0.5;
}

/**
 * Picks a timeout budget: the fast value on an idle host, the slow value on a
 * shared or saturated one. The hosted approval suites wait on a chain of
 * fsync-backed durable writes that can outlast a fixed budget under CI
 * contention (#15176).
 *
 * 日本語
 * タイムアウト予算を選ぶ: 空いているホストなら速い値、共有または飽和したホストなら遅い値を返す。
 * ホスト型承認のテストスイートは、fsync で永続化される書き込みの連鎖を待つため、CI の混雑下では
 * 固定の予算を超えてしまうことがある（#15176）。
 */
export function slowHostBudgetMs(fastMs: number, slowMs: number): number {
  return isSlowTestHost() ? slowMs : fastMs;
}
