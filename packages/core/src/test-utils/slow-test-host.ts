/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 現在のテスト実行ホストが「遅い（混雑した）マシン」かを判定する。
// true のとき、テスト側はタイムアウトや時間予算を引き上げて不安定な失敗を避ける。
// 主な利用元: packages/core/src/agents/runtime/workflow-sandbox.test.ts、packages/core/src/config/config-session-env.test.ts など。

import * as os from 'node:os';

/**
 * RUNNER_NAME identifies the shared ECS pool in ordinary CI, but the
 * review-address verification gate re-runs package tests through an
 * `env -i` child that does not carry it. Fall back to measured contention
 * so the raised slow-host budgets still apply on an overloaded runner:
 * the gate clamps vitest to 25% of the cores, so its own workers never
 * lift the load average to the core count.
 *
 * Mirrors packages/cli/src/test-utils/slow-test-host.ts; keep both in sync.
 *
 * 日本語
 * 通常の CI では環境変数 RUNNER_NAME で共有 ECS プールを識別できるが、レビュー対応の検証ゲートは
 * `env -i`（環境変数を空にして起動）した子プロセスでパッケージのテストを再実行するため、RUNNER_NAME が引き継がれない。
 * そこで実測した混雑度にフォールバックし、過負荷のランナーでも「遅いホスト用に引き上げた予算」が適用されるようにする。
 * なお、ゲートは vitest をコア数の 25% に制限しているので、ゲート自身のワーカーだけで
 * ロードアベレージがコア数まで上がることはない。
 *
 * packages/cli/src/test-utils/slow-test-host.ts と同じ内容。両方を同期させること。
 *
 * 【補足】判定ルール:
 * 1. RUNNER_NAME が 'ecs-qwen-' で始まれば共有プールなので true。
 * 2. それ以外は直近 1 分のロードアベレージ（os.loadavg()[0]）が、利用可能な並列度（≒論理コア数）の半分以上なら true。
 *    例: 64 コアなら負荷 32 以上で「遅い」と判定。
 */
export function isSlowTestHost(): boolean {
  if (process.env['RUNNER_NAME']?.startsWith('ecs-qwen-')) {
    return true;
  }
  return os.loadavg()[0] >= os.availableParallelism() * 0.5;
}
