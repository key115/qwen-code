/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { performance } from 'node:perf_hooks';

// 【補足】このファイルの役割: 1 つのテストの中で何度も行う「状態が落ち着く（settle）まで待つ」処理に、
// 待ち時間の上限を配るヘルパー。各待機は waitTimeoutMs を上限としつつ、テスト全体の締め切り
// （testTimeoutMs の 1 秒前）を超えないように残り時間で切り詰める。
// これにより Vitest のテストタイムアウトで強制中断される前に、待機側のアサーションが失敗理由を報告できる。
// 主な利用元: packages/cli/src/serve/hosted-harness-session.test-helper.ts、
// managed-workspace-upload.process.test.ts。
//
// 【補足】戻り値は「呼ぶたびに今使ってよい待ち時間（ms）」を返す関数。最小値は 1ms（締め切り後も 1 回は試せる）。
// performance.now() は単調増加する時計なので、テストが Date.now() をモックしても影響を受けない。
export function createSettleTimeout(
  testTimeoutMs: number,
  waitTimeoutMs: number,
): () => number {
  // Sequential waits share the test deadline, leaving time to report their
  // assertion instead of being interrupted by Vitest's runner timeout.
  // 連続する待機はテストの締め切りを共有する。こうして、Vitest ランナーのタイムアウトで中断されるのではなく、
  // 待機側が自分のアサーション失敗を報告する時間を残す。
  // 【補足】testTimeoutMs が 0（タイムアウト無効）なら締め切りは無限大。そうでなければ 1 秒の余裕を引く。
  const deadline =
    testTimeoutMs === 0
      ? Number.POSITIVE_INFINITY
      : performance.now() + testTimeoutMs - 1_000;

  return () =>
    Math.max(1, Math.min(waitTimeoutMs, deadline - performance.now()));
}
