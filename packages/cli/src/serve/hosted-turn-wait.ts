/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 任意の Promise（work）を中断シグナル（AbortSignal）付きで待つ小さな
// ヘルパー waitForTurn を提供する。シグナルが中断されると、work の完了を待たずに
// signal.reason で reject する（work 自体はキャンセルされず裏で走り続ける点に注意）。
// 主な呼び出し元: hosted-workspace-tool-turn.ts（ウォームアップやケイパビリティ解決の待機）、
// hosted-hook-session.ts（フック実行の状態待ち）。
// 【補足】手順:
//   1. signal が無ければそのまま work を返す。
//   2. work と「abort で reject する Promise」を Promise.race で競わせる。
//   3. 勝った後も念のため throwIfAborted() で中断済みなら例外にする（work が同時に完了した場合など）。
//   4. finally でリスナーを必ず外し、リーク（listener の残留）を防ぐ。
// <T> はジェネリクス（Java と同様）で、work の結果型をそのまま返す。
export async function waitForTurn<T>(
  work: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return work;
  let onAbort: () => void = () => undefined;
  try {
    const result = await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
