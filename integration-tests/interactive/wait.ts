/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: interactive/ 配下の TUI 統合テスト群が共有する「待ち」ヘルパー。
// 実際の CLI を擬似端末（PTY）上で起動して画面出力を検査するテストでは、描画が非同期に
// 進むため「条件が真になるまで一定間隔でポーリングし、期限を過ぎたら失敗させる」処理が必要になる。
// 例: tui-input-ownership.test.ts / tui-session-recovery.test.ts などが createUntil() を使う。
// 待ち時間のポリシーをここに一元化することで、CI 環境だけ待ち時間を伸ばす調整を 1 か所で行える。

// 【補足】指定ミリ秒だけ待つ Promise。Java の Thread.sleep() と違いスレッドをブロックせず、
// setTimeout のコールバックでイベントループに制御を戻したまま待つ。
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A shared ECS host runs several Actions runners beside each other, and a
// hosted macOS VM is slower still, so a budget that is generous on a dev
// machine can expire mid-repaint in CI. Scaling keeps the local signal tight
// and gives the pool room without turning a stuck UI into a pass: every
// caller still fails on the same assertion, only later.
//
// 日本語
// 共有の ECS ホストでは複数の GitHub Actions ランナーが同居して動き、ホスト型の macOS VM は
// さらに遅い。そのため開発機では十分な待ち時間でも、CI では画面の再描画途中で期限切れになり得る。
// 待ち時間を倍率で伸ばすことで、ローカルでは素早く失敗を検知しつつ CI には余裕を与える。
// ただし固まった UI を合格にしてしまうわけではない: どの呼び出し元も同じアサーションで
// 失敗するが、失敗するタイミングが遅くなるだけである。
// 【補足】環境変数 CI が 'true'（GitHub Actions が自動で設定）のときだけ 3 倍にする。
const CI_MULTIPLIER = process.env['CI'] === 'true' ? 3 : 1;

// 【補足】ローカル想定のミリ秒値を CI 倍率で伸ばして返す。テスト側で個別のタイムアウト値
// （例: vitest の it(..., timeout)）を CI に合わせて伸ばしたいときにも使われる。
export function scaledWait(localMs: number): number {
  return localMs * CI_MULTIPLIER;
}

/**
 * Builds the polling helper each interactive suite used to declare for
 * itself, so the whole family shares one wait policy. `localBudget` is what a
 * dev machine needs; CI multiplies it.
 *
 * 日本語
 * 各インタラクティブテストスイートが以前は個別に定義していたポーリング用ヘルパーを
 * 生成する関数。これにより全スイートが同じ待機ポリシーを共有する。`localBudget` は
 * 開発機で必要な待ち時間（ミリ秒）で、CI ではこれに倍率が掛かる。
 *
 * 【補足】戻り値は until(check, label, budget?) 関数（クロージャ）。使い方の例:
 *   const until = createUntil(10_000);
 *   await until(() => screen().includes('Ready'), 'prompt never appeared');
 * 処理の流れ:
 *   1. deadline = 現在時刻 + budget（省略時は scaledWait(localBudget)）を計算する。
 *   2. check() が true を返すまで 50ms 間隔で呼び続ける（同期/非同期どちらの check も可）。
 *   3. 期限を過ぎても false なら label をメッセージにした Error を投げ、テストを失敗させる。
 */
export function createUntil(localBudget: number) {
  return async function until(
    check: () => boolean | Promise<boolean>,
    label: string,
    budget = scaledWait(localBudget),
  ): Promise<void> {
    const deadline = Date.now() + budget;
    while (!(await check())) {
      if (Date.now() >= deadline) throw new Error(label);
      await sleep(50);
    }
  };
}
