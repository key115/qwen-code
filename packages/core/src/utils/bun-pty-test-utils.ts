/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect } from 'vitest';
import { getPtyBudgetStats, type PtyBudgetStats } from './bun-pty.js';

// 【補足】このファイルの役割: bun-pty.ts（Bun ランタイム用の PTY = 疑似端末バックエンド）のテストで共有する補助関数。
// 利用元: bun-pty.test.ts、bun-pty-failure-order.test.ts。
// - waitFor: 条件が真になるまで 25ms 間隔でポーリングする（非同期イベントの到着待ち用）。
// - cleanupPtys: テスト後に起動した pty をすべて kill し、プロセス全体の予算カウンター
//   （getPtyBudgetStats() の稼働数・保持バイト・書き込みキューバイト）が基準値に戻ることを確認する。
//   予算はモジュール全体で共有される可変状態なので、片付け漏れがあると後続テストが上限エラーで誤って失敗する。

// 【補足】predicate（判定関数）が true を返すまで待つ。timeoutMs を過ぎたら最後にもう一度評価した結果を返す
// （例外は投げない。呼び出し側が expect(...).toBe(true) で判定する）。

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 10_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

// 【補足】live 配列の pty をすべて kill して空にし（splice(0) は配列を空にしつつ中身を返す）、
// 予算カウンターが baseline（既定は全て 0）に戻るまで最大 5 秒待つ。
// kill や検証の失敗は errors に集めてから最後にまとめて投げる。途中で投げると残りの pty が kill されず、
// 次のテストへ漏れてしまうため。複数あれば AggregateError（複数例外をまとめるエラー）にする。
export async function cleanupPtys(
  live: Array<{ kill(): void }>,
  baseline: PtyBudgetStats = {
    activePtys: 0,
    pausedHoldBytes: 0,
    writeQueueBytes: 0,
  },
): Promise<void> {
  const errors: unknown[] = [];
  for (const pty of live.splice(0)) {
    try {
      pty.kill();
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    expect(
      await waitFor(() => {
        const stats = getPtyBudgetStats();
        return (
          stats.activePtys === baseline.activePtys &&
          stats.pausedHoldBytes === baseline.pausedHoldBytes &&
          stats.writeQueueBytes === baseline.writeQueueBytes
        );
      }, 5_000),
      'PTY budgets did not drain after cleanup',
    ).toBe(true);
    expect(getPtyBudgetStats()).toEqual(baseline);
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'PTY cleanup failed');
}
