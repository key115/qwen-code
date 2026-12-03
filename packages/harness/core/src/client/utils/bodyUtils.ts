/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: リクエスト本文が再試行時に再送できるかを判定する deriveBodyReplayable() を提供する。
// 呼び出し元: pipeline/valve/resilienceValve.ts の settleResilience()（結果は bodyReplayable として RetryValve が参照）。

/**
 * Whether a request `body` can be re-serialized on a retry: self-contained
 * payloads (strings, params, blobs, form data, byte buffers) are replayable;
 * only a stream — single-read by nature — refuses replay. GET/HEAD carry no
 * meaningful body and are always replayable.
 *
 * 日本語
 * リクエスト本文 `body` を再試行時に再シリアライズ（再送）できるか。自己完結したペイロード
 * （文字列・URLSearchParams・Blob・FormData・バイトバッファ）は再送可能で、本質的に 1 回しか読めない
 * ストリーム（ReadableStream）だけが再送不可。GET/HEAD は意味のある本文を持たないので常に再送可能。
 * 【補足】`typeof Blob !== 'undefined'` の確認は、Blob/FormData がグローバルに無い実行環境でも
 * instanceof が ReferenceError にならないようにするため。
 */
export function deriveBodyReplayable(
  method: string,
  body: BodyInit | undefined | null,
): boolean {
  if (body === undefined || body === null) return true;
  const normalized = method.toUpperCase();
  if (normalized === 'GET' || normalized === 'HEAD') return true;
  if (typeof body === 'string') return true;
  if (body instanceof URLSearchParams) return true;
  if (typeof Blob !== 'undefined' && body instanceof Blob) return true;
  if (typeof FormData !== 'undefined' && body instanceof FormData) return true;
  if (body instanceof ArrayBuffer) return true;
  if (ArrayBuffer.isView(body)) return true;
  return false;
}
