/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 型が不確かな JSON 値（unknown）から安全にフィールドを読み出すヘルパー群と、
// 応答本文の JSON デコード decodeResponseBody()。JSON.parse の結果は any/unknown なので、Java のように
// 型が保証されない。そのため各関数で typeof による実行時チェックをしてから値を返す。
// 主な呼び出し元: response/customResponse.ts の json()（decodeResponseBody）。client/index.ts から再エクスポートもされる。
import { ClientError, MALFORMED_RESPONSE_CODE } from '../clientError.js';

/** 通用 JSON 字段读取与响应解码。 （汎用的な JSON フィールド読み取りと応答デコード。※この JSDoc はファイル全体の説明だが、位置の都合で recordOrNull に付いている。recordOrNull 自体は「配列でないオブジェクトなら Record として返し、それ以外は null」。） */
export function recordOrNull(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

// 【補足】recordOrNull の null 版ではなく空オブジェクトを返す版（呼び出し側で null チェックを省ける）。
export function asRecord(value: unknown): Record<string, unknown> {
  return recordOrNull(value) ?? {};
}

// 【補足】プロトタイプ由来ではない「自前の」プロパティか。source 自身の hasOwnProperty が上書きされていても
// 正しく動くよう Object.prototype 経由で呼ぶ定番の書き方。
export function hasOwn(source: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(source, key);
}

// 【補足】read* 系: 指定キーの値が期待型なら返し、そうでなければ undefined。readJsonString は空文字も undefined 扱い。
// readNumber は数値に加えて数値文字列（"42" 等）も受け付け、NaN/Infinity は除外する。
export function readJsonString(
  source: Record<string, unknown> | null,
  key: string,
): string | undefined {
  const value = source?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function readBoolean(
  source: Record<string, unknown> | null,
  key: string,
): boolean | undefined {
  const value = source?.[key];
  return typeof value === 'boolean' ? value : undefined;
}

export function readNumber(
  source: Record<string, unknown> | null,
  key: string,
): number | undefined {
  const value = source?.[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

// 【補足】pick* 系: 候補キーを順に試し、最初に有効な値が見つかったものを返す（API ごとにキー名が揺れる場合用。
// 例: pickString(obj, ['request_id', 'requestId'])）。
export function pickString(
  source: Record<string, unknown> | null,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const value = readJsonString(source, key);
    if (value !== undefined) return value;
  }
  return undefined;
}

export function pickBoolean(
  source: Record<string, unknown> | null,
  keys: string[],
): boolean | undefined {
  for (const key of keys) {
    const value = readBoolean(source, key);
    if (value !== undefined) return value;
  }
  return undefined;
}

export function pickNumber(
  source: Record<string, unknown> | null,
  keys: string[],
): number | undefined {
  for (const key of keys) {
    const value = readNumber(source, key);
    if (value !== undefined) return value;
  }
  return undefined;
}

// 【補足】割合を百分率に正規化する: 0〜1 の値は 100 倍し（0.25 → 25）、それ以外はそのまま。小数第 2 位に丸める。
// 未指定は 0。※ちょうど 1 は 100 になる（1% のつもりの入力とは区別できない）点に注意。
export function normalizePercentage(value: number | undefined): number {
  if (value === undefined) return 0;
  const percentage = value >= 0 && value <= 1 ? value * 100 : value;
  return Number(percentage.toFixed(2));
}

// 【補足】空文字なら undefined、JSON として不正なら MALFORMED_RESPONSE_CODE 付き ClientError を投げる。
export function decodeResponseBody(text: string, operation: string): unknown {
  if (text.length === 0) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new ClientError(`${operation} returned an invalid response`, {
      code: MALFORMED_RESPONSE_CODE,
      operation,
      cause: error,
    });
  }
}
