/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Utilities for hierarchical AbortController management.
 *
 * Child controllers allow per-tool cancellation without aborting the
 * entire session. When the parent signal fires, all children are aborted;
 * aborting a child does NOT propagate upward.
 *
 * 日本語
 * 階層的な中断コントローラー（AbortController）を扱うユーティリティ。
 * 子コントローラーを使うと、セッション全体を止めずにツール単位でキャンセルできる。
 * 親のシグナルが発火すると子はすべて中断されるが、子の中断は親へは伝播しない（一方向）。
 */

// 【補足】このファイルの役割: 上記の親子 AbortController と、エラー判定の小さな関数群。
// 主な利用元: tool-executor/streaming/streaming-tool-executor.ts（ツール 1 件ごとの子コントローラー作成）、
// codemode/scope.ts、event-bus/conversation/*.ts・hooks/hookRunner.ts（toError）。
// AbortController/AbortSignal は Node.js/ブラウザ標準のキャンセル機構で、Java の
// Future.cancel() や Thread.interrupt() に近い役割をイベント通知で実現する。

import { isAbortError } from '../utils/errors.js';

const NOOP = () => {};

// 【補足】catch した値（JS では Error 以外も throw できるため unknown 型）を必ず Error に変換する。
export function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * Checks signal.aborted first (covers non-DOMException aborts),
 * then falls back to isAbortError for DOMException/AbortError cases.
 *
 * 日本語
 * まず signal.aborted を確認し（DOMException 以外による中断もカバー）、
 * 次に DOMException/AbortError の場合のために isAbortError で判定する。
 * 【補足】「エラーで失敗した」のか「ユーザー等がキャンセルした」のかを区別するために使う。
 */
export function isCancelledError(
  error: unknown,
  signal?: AbortSignal,
): boolean {
  if (signal?.aborted) return true;
  return isAbortError(error);
}

// 【補足】親シグナルに連動する子 AbortController を作る。
//   1. 親が既に中断済みなら、子も同じ理由（reason）で即中断して返す。
//   2. そうでなければ親の 'abort' イベントにリスナーを登録し、親が中断されたら子も中断する。
//   3. 戻り値の cleanup() でリスナーを外す。ツール完了後に呼ばないと、長寿命の親シグナルに
//      リスナーが溜まり続けてメモリリークになる。
export function createChildAbortController(parentSignal: AbortSignal): {
  controller: AbortController;
  cleanup: () => void;
} {
  const child = new AbortController();

  if (parentSignal.aborted) {
    child.abort(parentSignal.reason);
    return { controller: child, cleanup: NOOP };
  }

  const onParentAbort = () => {
    child.abort(parentSignal.reason);
  };

  parentSignal.addEventListener('abort', onParentAbort, { once: true });

  const cleanup = () => {
    parentSignal.removeEventListener('abort', onParentAbort);
  };

  return { controller: child, cleanup };
}
