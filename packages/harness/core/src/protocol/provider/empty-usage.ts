/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { NonNullableUsage } from '../schemas/common.js';

// 【補足】このファイルの役割: LLM API のトークン使用量（usage: 入力/出力トークン数、prompt cache の
// 読み書きトークン数など）の「空の初期値」と、cache 系の数値がプロバイダーから実際に報告されたのかを
// 記録する目印（マーカー）の付け外しを提供する。
// - cloneUsage(): ストリーミング応答の使用量を積み上げる際の初期値として使われる（./index.ts から公開）。
// - isCacheRead/WriteUsageAvailable(): ./usage-converter.ts が使用量を合算するときに参照する。
// 「0 トークン」と「プロバイダーが値を返さなかった（不明）」を区別するのが目的。区別しないと、
// cache 非対応プロバイダーで「cache ヒット 0」と誤表示される。

/**
 * Zero-initialized usage object with all fields set to their default values.
 * Used as the base for `cloneUsage()` so every emitted usage is fully populated.
 *
 * 日本語
 * すべての項目を既定値（0 等）で初期化した使用量オブジェクト。`cloneUsage()` の元として使い、
 * 出力される使用量が常に全項目を持つようにする。
 */
export const EMPTY_USAGE: Readonly<NonNullableUsage> = {
  input_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens: 0,
  server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
  service_tier: 'standard',
  cache_creation: {
    ephemeral_1h_input_tokens: 0,
    ephemeral_5m_input_tokens: 0,
  },
  inference_geo: '',
  iterations: [],
  speed: 'standard',
};

const CACHE_READ_USAGE_AVAILABLE_PROPERTY = 'cache_read_usage_available';
const CACHE_WRITE_USAGE_AVAILABLE_PROPERTY = 'cache_write_usage_available';

// 【補足】使用量オブジェクトに「cache の値が利用可能か」を示す隠しプロパティを付ける。
// Object.defineProperty で enumerable: false（列挙されない）にしているので、JSON.stringify や
// スプレッド構文 `{...usage}` のコピーには現れない。つまりワイヤー出力に余計な項目を混ぜずに、
// プロセス内だけで使えるメタ情報として持てる。
function markCacheUsageAvailability<T extends object>(
  usage: T,
  property: string,
  available: boolean,
): T {
  Object.defineProperty(usage, property, {
    value: available,
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return usage;
}

export function markCacheReadUsageAvailable<T extends object>(
  usage: T,
  available: boolean,
): T {
  return markCacheUsageAvailability(
    usage,
    CACHE_READ_USAGE_AVAILABLE_PROPERTY,
    available,
  );
}

export function markCacheWriteUsageAvailable<T extends object>(
  usage: T,
  available: boolean,
): T {
  return markCacheUsageAvailability(
    usage,
    CACHE_WRITE_USAGE_AVAILABLE_PROPERTY,
    available,
  );
}

// 【補足】cache 系の値が利用可能かを判定する:
// 1. オブジェクトでなければ false
// 2. マーカー（隠しプロパティ）が真偽値で付いていればそれに従う
// 3. マーカーが無ければ、値の項目（例: cache_read_input_tokens）を自身が持っているかで判断する
//    （Object.hasOwn はプロトタイプを辿らない所有プロパティの確認）
function isCacheUsageFieldAvailable(
  usage: unknown,
  marker: string,
  valueField: string,
): boolean {
  if (!usage || typeof usage !== 'object') return false;
  const record = usage as Record<string, unknown>;
  const marked = record[marker];
  if (typeof marked === 'boolean') return marked;
  return Object.hasOwn(record, valueField);
}

export function isCacheReadUsageAvailable(usage: unknown): boolean {
  return isCacheUsageFieldAvailable(
    usage,
    CACHE_READ_USAGE_AVAILABLE_PROPERTY,
    'cache_read_input_tokens',
  );
}

export function isCacheWriteUsageAvailable(usage: unknown): boolean {
  return isCacheUsageFieldAvailable(
    usage,
    CACHE_WRITE_USAGE_AVAILABLE_PROPERTY,
    'cache_creation_input_tokens',
  );
}

/**
 * Create a mutable deep clone of `EMPTY_USAGE`.
 * Nested objects are shallow-copied so mutations don't leak to the constant.
 *
 * 日本語
 * `EMPTY_USAGE` の書き換え可能な複製を作る。
 * ネストしたオブジェクトも 1 段ずつコピーするので、変更が定数側に漏れない。
 * 【補足】スプレッド `{...EMPTY_USAGE}` だけでは server_tool_use などの内側オブジェクトが共有され、
 * 片方の加算が定数を書き換えてしまう（Java の浅いコピーと同じ問題）。
 * 初期状態では cache の読み書きとも「利用不可（値未報告）」のマーカーを付ける。
 */
export function cloneUsage(): NonNullableUsage {
  const usage = {
    ...EMPTY_USAGE,
    server_tool_use: { ...EMPTY_USAGE.server_tool_use },
    cache_creation: { ...EMPTY_USAGE.cache_creation },
    iterations: [...EMPTY_USAGE.iterations],
  };
  markCacheReadUsageAvailable(usage, false);
  markCacheWriteUsageAvailable(usage, false);
  return usage;
}
