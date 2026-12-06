/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ModelStreamResponse } from '../provider/modelStreamResponse.js';

// 【補足】このファイルの役割: 「待っている Promise」と「中断シグナル（AbortSignal）」を競争させ、
// ユーザーが Esc/Ctrl+C などで中断したら、相手の Promise の完了を待たずに即座に reject するための部品。
// JavaScript の Promise は外から止められない（Java の Future.cancel に相当する仕組みが無い）ため、
// Promise.race（先に決着した方の結果を採用）で「待つのをやめる」形で中断を実現する。
// 主な呼び出し元:
// - protocol/provider/sse-client.ts（SSE ストリーム読み取り中の中断: createAbortRejection）
// - core/model-request-execution.ts（モデル応答取得の中断: raceSingleRequestResponseWithAbortSignal）
// - utils/authConsent.ts、cli/src/framework/*AppFramework.ts など（raceWithAbortSignal）

/**
 * Build a promise that rejects when `signal` aborts. The already-aborted case
 * rejects synchronously without registering a listener; otherwise a one-shot
 * `abort` listener is registered and removed by `cleanup()`.
 *
 * Callers push `promise` into their own `Promise.race` and invoke `cleanup()`
 * once the race settles to detach the listener.
 *
 * 日本語
 * `signal` が中断されたときに reject される Promise を作る。既に中断済みの場合はリスナーを登録せず
 * その場で reject する。そうでなければ 1 回限りの `abort` リスナーを登録し、`cleanup()` で解除する。
 *
 * 呼び出し側は `promise` を自前の `Promise.race` に加え、race が決着したら `cleanup()` を呼んで
 * リスナーを外すこと。
 * 【補足】cleanup を呼ばないと、長寿命の AbortSignal にリスナーが溜まり続けてメモリリークや
 * MaxListenersExceededWarning の原因になる。
 * 戻り値の型 Promise<never> は「決して正常値で解決しない（reject しかしない）」Promise を表す。
 */
export function createAbortRejection(signal: AbortSignal): {
  promise: Promise<never>;
  cleanup(): void;
} {
  let onAbort: (() => void) | undefined;
  const promise = new Promise<never>((_, reject) => {
    // 【補足】中断理由（signal.reason）があればそれを、無ければ標準的な AbortError を reject 理由にする。
    onAbort = () =>
      reject(
        signal.reason ?? new DOMException('Model stream aborted', 'AbortError'),
      );
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return {
    promise,
    cleanup() {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    },
  };
}

/**
 * Reject as soon as `signal` aborts, but keep observing `pending` so a late
 * transport failure is still surfaced after the abort has already won. Returns
 * `pending` unchanged when there is no signal.
 *
 * 日本語
 * `signal` が中断された時点で直ちに reject する。ただし `pending` の監視は続けるので、
 * 中断が先に勝った後に遅れて起きた通信エラーも（未処理の reject として埋もれずに）表に出る。
 * signal が無い場合は `pending` をそのまま返す。
 * 【補足】finally(cleanup) により、どちらが先に決着しても abort リスナーは必ず解除される。
 */
export function raceWithAbortSignal<T>(
  pending: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return pending;
  const { promise, cleanup } = createAbortRejection(signal);
  return Promise.race([pending, promise]).finally(cleanup);
}

// 【補足】モデルへの単発リクエスト（ストリーム応答 ModelStreamResponse を 1 つ返すもの）専用の中断付き待機。
// raceWithAbortSignal との違いは「中断時に、取得済み/取得途中の応答の下位通信もキャンセルする」点。
// 処理の流れ:
// 1. pending が応答を返したら、completed/partial の reject を握りつぶす（未処理 reject 警告の防止）。
// 2. 冪等な（2 回目以降は何もしない）cancel 関数を用意する。
// 3. 応答を受け取った時点で既に中断済みなら、即座に cancel して AbortError を投げる。
// 4. そうでなければ cancel を差し替えた応答オブジェクト（acquired）を返す。
// 5. race が中断で負けた（catch に来た）場合も、後から取得済みになっていた応答を cancel して
//    接続やストリームが開きっぱなしにならないようにする。
export function raceSingleRequestResponseWithAbortSignal(
  pending: Promise<ModelStreamResponse>,
  signal: AbortSignal | undefined,
): Promise<ModelStreamResponse> {
  let acquired: ModelStreamResponse | undefined;
  return raceWithAbortSignal(
    pending.then((response) => {
      void response.completed.catch(() => undefined);
      void response.partial.catch(() => undefined);
      let cancelled = false;
      const cancel = (reason?: unknown): void => {
        if (cancelled) return;
        cancelled = true;
        // A non-cooperative transport must not hold single-request cleanup open.
        // （日本語）協調的でない（cancel に応答しない）通信層が、単発リクエストの後片付けを止めてはならない。
        // 【補足】そのため cancel の Promise は待たず（void）、その失敗も無視する。
        try {
          void Promise.resolve(response.cancel?.(reason)).catch(
            () => undefined,
          );
        } catch {
          // Cancellation is best effort, including responses acquired after abort.
          // （日本語）キャンセルはベストエフォート。中断後に取得された応答に対しても同様。
        }
      };
      if (signal?.aborted) {
        cancel(signal.reason);
        signal.throwIfAborted();
      }
      acquired = {
        events: response.events,
        completed: response.completed,
        partial: response.partial,
        cancel,
      };
      return acquired;
    }),
    signal,
  ).catch((error) => {
    if (signal?.aborted) acquired?.cancel?.(signal.reason);
    throw error;
  });
}
