/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
// 【補足】このファイルの役割: 固定ポリシー（fixed policy）実行中にフック（hook）が停止を要求したとき、
// その停止理由を「現在どのツール呼び出しの中で実行されているか」に応じて正しい持ち主へ報告する仕組み。
// AsyncLocalStorage（Java の ThreadLocal に相当し、async/await をまたいで値を引き継ぐ）で
// 報告用コールバックを非同期コンテキストに保持する。
// - withFixedPolicyHookStop: packages/core/src/core/coreToolScheduler.ts がツール実行をこれで包む。
// - captureFixedPolicyHookStopReporter: ../index.ts と ../tool-result-media.ts が呼び出し時点の
//   報告先を捕まえ、./orchestrator.ts に onHookStop として渡す。

// A fixed-policy scheduler can run inside a tool, inside its media result
// processing, or outside any tool (user input and provider retries).
// 日本語: 固定ポリシーのスケジューラーは、ツールの中、ツールのメディア結果処理の中、または
// どのツールの外（ユーザー入力やプロバイダーの再試行）でも実行されうる。
// 【補足】report は停止理由を受け取ったら true（持ち主が引き受けた）を返す。省略可能なのは、
// スコープ終了後に delete で取り除くため。
interface FixedPolicyHookStopOwner {
  report?: (reason: string) => boolean;
}

const storage = new AsyncLocalStorage<FixedPolicyHookStopOwner>();

// 【補足】report を報告先として登録した非同期スコープ内で run を実行する。run の中（その先の
// await を含む）で captureFixedPolicyHookStopReporter() を呼ぶとこの report が得られる。
export async function withFixedPolicyHookStop<T>(
  report: (reason: string) => boolean,
  run: () => Promise<T>,
): Promise<T> {
  const scope: FixedPolicyHookStopOwner = { report };
  try {
    return await storage.run(scope, run);
  } finally {
    // Detached work must neither retain the scheduler nor stop a later call.
    // 日本語: スコープから切り離された処理（run 終了後も動き続ける非同期処理）がスケジューラーを
    // 保持し続けたり、後の呼び出しを停止させたりしてはならない。
    // 【補足】scope オブジェクト自体は共有されたままなので、report を消すことで以後の報告は false になる。
    delete scope.report;
  }
}

// 【補足】現在の非同期コンテキストの報告先を捕まえて関数として返す。スコープ外なら undefined。
// スコープ終了後に呼ばれた場合は `owner.report?.(...)` が undefined となり `?? false` で false を返す。
export function captureFixedPolicyHookStopReporter() {
  const owner = storage.getStore();
  return owner
    ? (reason: string) => owner.report?.(reason) ?? false
    : undefined;
}
