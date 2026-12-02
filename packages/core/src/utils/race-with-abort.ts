/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 任意の非同期処理と中断シグナル（AbortSignal）を競争（race）させ、
// 中断されたら処理の完了を待たずに即座に reject する小さなユーティリティ。
// 主な呼び出し元: packages/core/src/tools/ls.ts、tools/lsp.ts、tools/enter-worktree.ts、
// services/gitWorktreeService.ts など（ユーザーの Esc/キャンセルに素早く応答するため）。

/** Stop waiting on abort. The operation is responsible for stopping its work. （中断されたら待つのをやめる。処理自体の停止は operation 側の責任。） */
// 【補足】ジェネリクス <T> は Java の <T> と同様に、operation の戻り値型をそのまま返す。
// 注意: これは「待機」をやめるだけで、operation の内部処理は止まらない（バックグラウンドで続行し得る）。
export async function raceWithAbort<T>(
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  // 【補足】シグナルが無ければ単純に処理を待つ。既に中断済みなら operation を開始する前に例外を投げる。
  if (!signal) return operation();
  signal.throwIfAborted();
  const result = operation();

  // 【補足】リスナーを finally で確実に外すため、onAbort を外側の変数に保持しておく。
  // Promise コンストラクタ内で addEventListener した直後に signal.aborted を再確認しているのは、
  // operation() の同期部分の実行中に中断された場合（abort イベントが既に発火済み）にも取りこぼさないため。
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    // 【補足】先に決着した方を採用。中断が先なら signal.reason で reject される。
    return await Promise.race([aborted, result]);
  } finally {
    // 【補足】リスナーを残すと長寿命の AbortSignal でメモリリークになるため必ず解除する。
    signal.removeEventListener('abort', onAbort);
  }
}
