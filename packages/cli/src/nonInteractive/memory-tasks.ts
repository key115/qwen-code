/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LlmClient } from '@qwen-code/qwen-code-core/core/client.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

// 【補足】このファイルの役割: 非対話モード（qwen -p ... や SDK セッション）の終了前に、
// LlmClient がバックグラウンドで走らせている「メモリタスク」（会話から記憶を抽出・保存する非同期処理など）
// の完了を待つ。ただし中断シグナルや EOF 期限が来たら待つのを打ち切る。
// 主な呼び出し元: packages/cli/src/nonInteractiveCli.ts の runNonInteractive()、
// packages/cli/src/nonInteractive/session.ts（SDK セッションの終了処理）。
const debugLogger = createDebugLogger('NON_INTERACTIVE_CLI');

/**
 * 【補足】保留中のメモリタスクの完了を待つ。
 * - client: LlmClient のうち必要な 2 メソッドだけを要求する。`Pick<T, K>` は型 T から指定キーだけを
 *   抜き出した型を作る TypeScript のユーティリティ型で、テストでモックを作りやすくする意図。
 * - signal: 全体の中断シグナル（AbortSignal）。発火したら待機をやめ、AbortError を投げる。
 * - memoryWaitStopSignal: 任意。発火したら待機をやめるが例外は投げずに戻る
 *   （session.ts ではセッション EOF 後の待機期限として使われる）。
 * 処理の流れ:
 * 1. 対象 Promise を取得し、空なら即終了。
 * 2. 各 Promise の成功/失敗どちらでも pending から削除する settled を作る（allSettled なので reject しない）。
 * 3. stopped（いずれかのシグナルで resolve される Promise）と Promise.race で競争させる。
 * 4. finally で、完了済みのものだけを client の追跡リストから取り除く（未完了は残して後で再度待てるようにする）。
 */
export async function waitForPendingMemoryTasks(
  client: Pick<
    LlmClient,
    'getPendingMemoryTaskPromises' | 'removePendingMemoryTaskPromises'
  >,
  signal: AbortSignal,
  memoryWaitStopSignal?: AbortSignal,
): Promise<void> {
  const promises = client.getPendingMemoryTaskPromises();
  if (promises.length === 0) return;

  const pending = new Set(promises);
  const settled = Promise.allSettled(
    promises.map((promise) =>
      promise.then(
        () => {
          pending.delete(promise);
        },
        () => {
          pending.delete(promise);
        },
      ),
    ),
  );
  // 【補足】`!`（確定代入アサーション）は「Promise コンストラクタ内で必ず代入される」ことを
  // コンパイラに伝える構文。Promise の executor は同期的に実行されるので直後には代入済みになる。
  let stopWaiting!: () => void;
  const stopped = new Promise<void>((resolve) => {
    stopWaiting = resolve;
  });
  signal.addEventListener('abort', stopWaiting, { once: true });
  memoryWaitStopSignal?.addEventListener('abort', stopWaiting, { once: true });
  try {
    if (signal.aborted || memoryWaitStopSignal?.aborted) {
      stopWaiting();
    } else {
      debugLogger.debug(
        `[runNonInteractive] Waiting for ${promises.length} tracked memory task(s)`,
      );
    }
    await Promise.race([settled, stopped]);
  } finally {
    signal.removeEventListener('abort', stopWaiting);
    memoryWaitStopSignal?.removeEventListener('abort', stopWaiting);
    // Stopping a wait does not cancel its unfinished tasks.
    // 待機を打ち切っても、未完了のタスク自体はキャンセルされない。
    client.removePendingMemoryTaskPromises(
      promises.filter((promise) => !pending.has(promise)),
    );
  }
  // 【補足】全体中断の場合は呼び出し元に中断を伝播させるため例外（AbortError）を投げる。
  if (signal.aborted) {
    debugLogger.debug(
      '[runNonInteractive] Abandoned memory wait after abort; tasks may still be running',
    );
    signal.throwIfAborted();
  }
  // 【補足】EOF 期限による打ち切りは正常系として扱い、ログだけ残して戻る。
  if (pending.size > 0 && memoryWaitStopSignal?.aborted) {
    debugLogger.debug(
      `[runNonInteractive] Stopped waiting at the session EOF deadline; ${pending.size} tracked memory task(s) may still be running`,
    );
    return;
  }
  debugLogger.debug('[runNonInteractive] Tracked memory tasks settled');
}
