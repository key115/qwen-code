/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フック実行のキャンセル（呼び出し元の中断）とタイムアウトを
// 1 つの中断シグナル（AbortSignal）にまとめるユーティリティ関数 createCombinedAbortSignal を提供する。
// hooks/index.ts からは再エクスポートされておらず、本番コードからの import も見当たらない（テストのみが利用）。

/**
 * Create a combined AbortSignal that aborts when either:
 * - The provided external signal is aborted, OR
 * - The timeout is reached
 *
 * @param externalSignal - Optional external AbortSignal to combine （結合する外部の AbortSignal。省略可）
 * @param timeoutMs - Timeout in milliseconds （タイムアウト（ミリ秒））
 * @returns Object containing the combined signal and a cleanup function （結合したシグナルと後片付け関数を持つオブジェクト）
 *
 * 日本語
 * 次のいずれかで中断（abort）される、結合済みの中断シグナル（AbortSignal）を作る:
 * - 渡された外部シグナルが中断された、または
 * - タイムアウトに達した
 * 【注意: 実装との差異】@param は `timeoutMs` と書かれているが、実際の引数は `options?: { timeoutMs?: number }` のオブジェクト。
 * 【補足】使い終わったら必ず cleanup() を呼ぶこと。呼ばないと setTimeout のタイマーや外部シグナルへの
 * リスナーが残り、メモリリークやプロセス終了の遅延につながる。
 * 【推測】現時点で本番コードからの呼び出しは見当たらず（テストのみ）、各フックランナーは独自にタイムアウトを実装している。
 */
export function createCombinedAbortSignal(
  externalSignal?: AbortSignal,
  options?: { timeoutMs?: number },
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();

  const timeoutMs = options?.timeoutMs;

  // Set up timeout
  // タイムアウトを設定する（0 以下や未指定ならタイムアウト無し）。
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs !== undefined && timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
  }

  // Listen to external signal
  // 外部シグナルを監視する（すでに中断済みなら即座に中断する）。
  let abortHandler: (() => void) | undefined;
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      abortHandler = () => {
        controller.abort();
      };
      externalSignal.addEventListener('abort', abortHandler, { once: true });
    }
  }

  const cleanup = () => {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
      timeoutId = undefined;
    }
    if (externalSignal && abortHandler) {
      externalSignal.removeEventListener('abort', abortHandler);
      abortHandler = undefined;
    }
  };

  return { signal: controller.signal, cleanup };
}
