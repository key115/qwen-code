/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';

// 【補足】このファイルの役割: テスト用ヘルパー。「既に終了して回収（reap）済みのプロセス ID」を
// 1 つ返す。scripts/tests/verify-pr-vm-lifecycle.test.js と verify-pr-vm-runner.test.js が、
// 「片付け済みのワーカープロセス」を表すフィクスチャ（テストデータ）の PID として使う。
// テストファイルではない（.test.js ではない）ので vitest の収集対象にはならない。

/**
 * Returns the PID of a throwaway child that has already exited and been waited
 * for, so it is neither alive nor an unreaped zombie.
 *
 * Fixtures standing in for a torn-down worker must not hardcode a numeric PID:
 * the Linux runners use the full 4194304-entry PID space and recycle it, so any
 * constant is periodically held by a real process and a live-PID guard then
 * fails the round closed. macOS never reuses these constants because its PID
 * ceiling is lower, which is why the collision only shows up on Linux CI.
 *
 * 日本語
 * 既に終了し、親が wait 済みの使い捨て子プロセスの PID を返す。したがってその PID は生存中でも、
 * 回収されていないゾンビ（zombie）プロセスでもない。
 *
 * 片付け済みのワーカーを模すフィクスチャでは、数値の PID をハードコードしてはならない:
 * Linux ランナーは 4194304 個の PID 空間をすべて使い、再利用もするので、どんな定数もいずれ
 * 実在のプロセスに使われることがあり、そのとき「生存 PID ガード」がラウンドを安全側（失敗）に
 * 倒してしまう。macOS は PID の上限が低いためこうした定数を再利用しない。衝突が Linux CI でしか
 * 起きないのはそのため。
 * 【補足】spawnSync（同期的な子プロセス起動）は子の終了を待ってから戻るので、戻った時点で
 * 子は回収済み。ただし直後に OS が同じ PID を別プロセスに割り当てる可能性はゼロではない。
 * 起動失敗や非 0 終了はフィクスチャとして信用できないため例外にする。
 */
export function reapedPid() {
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], {
    stdio: 'ignore',
  });
  if (child.error || child.status !== 0 || !Number.isInteger(child.pid)) {
    throw new Error(
      `reapedPid: throwaway child failed: ${child.error?.message ?? `exit status ${child.status}`}`,
    );
  }
  return child.pid;
}
