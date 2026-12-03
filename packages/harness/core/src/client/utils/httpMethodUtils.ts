/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: HTTP メソッドが既定で冪等（再送して安全）とみなせるかを判定する。
// 呼び出し元: pipeline/valve/resilienceValve.ts の resolvePreset()（冪等なら安全読み取りプリセットを選ぶ）。

/**
 * 只认无副作用的方法。PUT/DELETE 按 RFC 幂等，但实际对端常带版本号或
 * 计数副作用，重发并不安全，所以不列入默认幂等。
 *
 * 日本語
 * 副作用の無いメソッドだけを冪等と認める。PUT/DELETE は RFC 上は冪等だが、実際の相手側は
 * バージョン番号やカウンターなどの副作用を伴うことが多く、再送は安全でないため既定の冪等には含めない。
 */
export function isIdempotentMethod(method: string): boolean {
  const normalized = method.toUpperCase();
  return (
    normalized === 'GET' ||
    normalized === 'HEAD' ||
    normalized === 'OPTIONS' ||
    normalized === 'TRACE'
  );
}
