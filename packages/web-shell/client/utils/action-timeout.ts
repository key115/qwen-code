/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 任意の Promise にタイムアウトを付けるユーティリティ。
// UI 操作（モデル変更、ゴール操作など）でデーモンからの応答が返ってこないときに、
// ボタンが「処理中」のまま固まらないよう一定時間でエラーにする。
// 主な呼び出し元: components/managed/use-managed-model-change.ts、components/dialogs/GoalsDialog.tsx。

// 【補足】既定のタイムアウトは 30 秒（`30_000` の `_` は数値リテラルの桁区切りで、Java と同じ書き方）。
const DEFAULT_ACTION_TIMEOUT_MS = 30_000;

// 【補足】仕組み:
// 1. Promise.race で「元の promise」と「timeoutMs 後に reject する promise」を競わせ、
//    先に決着した方の結果を返す。
// 2. finally で必ず clearTimeout し、元の処理が先に終わったときにタイマーが残らないようにする。
// 注意: タイムアウトしても元の処理自体は中断されない（キャンセルには AbortSignal が別途必要）。
// エラーメッセージは「<message> after 30000ms」の形になる。
export async function withActionTimeout<T>(
  promise: Promise<T>,
  message: string,
  timeoutMs: number = DEFAULT_ACTION_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${message} after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
