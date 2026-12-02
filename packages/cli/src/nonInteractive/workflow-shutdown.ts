/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WorkflowRunRegistry } from '@qwen-code/qwen-code-core/agents/workflow-run-registry.js';

// 【補足】このファイルの役割: 非対話モード終了時に、実行中のワークフロー（workflow run）を中断し、
// 各ランナーが状態保存やチェックポイント削除を終えるのを最大 2 秒だけ待つ。
// 主な呼び出し元: packages/cli/src/nonInteractiveCli.ts（エラー処理・終了処理）、
// packages/cli/src/nonInteractive/session.ts（SDK セッションの終了処理）。

// 【補足】キャンセル後に完了を待つ猶予時間（ミリ秒）。これを超えたら待たずに先へ進む。
const WORKFLOW_CANCEL_SETTLE_MS = 2_000;
// 【補足】同じ completion Promise に対する待機ウィンドウを共有するためのキャッシュ。
// WeakMap なのでキーの Promise が不要になれば GC で自動的に消える。
// 終了処理が二重に呼ばれても（下記コメント参照）タイマーを重複して作らず、同じ期限を共有できる。
const shutdownWindows = new WeakMap<Promise<unknown>, Promise<void>>();

// 【補足】completion の完了（成功・失敗どちらでも）か 2 秒経過の早い方で resolve する Promise を返す。
// finally でタイマーを解除し、プロセス終了を妨げないようにする。
function waitWithinShutdownWindow(completion: Promise<unknown>): Promise<void> {
  const existing = shutdownWindows.get(completion);
  if (existing) return existing;

  let timer: NodeJS.Timeout | undefined;
  const window = Promise.race([
    completion.then(
      () => undefined,
      () => undefined,
    ),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, WORKFLOW_CANCEL_SETTLE_MS);
    }),
  ]).finally(() => clearTimeout(timer));
  shutdownWindows.set(completion, window);
  return window;
}

/** Let cancelled runners persist their status and remove their checkpoints. （キャンセルしたランナーが状態を保存し、チェックポイントを削除できるようにする。） */
export async function cancelAndSettleWorkflowRuns(
  workflows: WorkflowRunRegistry,
): Promise<void> {
  // 【補足】abortAll() の前に completion を集めておく（中断後は一覧から消える可能性があるため【推測】）。
  // `?? []` と flatMap の組み合わせで、ハンドルが無いエントリーを除外している。
  const settling = workflows
    .list()
    .flatMap((entry) => workflows.getHandle(entry.runId)?.completion ?? []);
  workflows.abortAll();
  // A fatal SDK turn can reach both the error handler and session teardown.
  // 致命的な SDK ターンでは、エラーハンドラーとセッション終了処理の両方からここに到達しうる
  // （そのため shutdownWindows で待機を共有している）。
  await Promise.all(settling.map(waitWithinShutdownWindow));
}
