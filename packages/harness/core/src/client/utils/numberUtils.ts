/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: タイムアウト（ミリ秒）や試行回数など「正の整数であるべき値」の判定・検証。
// 呼び出し元: pipeline/valve/resilienceValve.ts の validateSettledResilience()。
import { ClientError } from '../clientError.js';

/** 正整数：用于毫秒预算、重试次数这类离散量。 （正の整数か。ミリ秒の予算や再試行回数のような離散量に使う。戻り値型 `value is number` は型ガード（type guard）で、true のとき呼び出し側で value が number に絞り込まれる。） */
export function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/** 校验正整数预算：未声明（undefined）跳过，非法值直接抛错。 （正の整数の予算を検証する。未宣言（undefined）なら検査を飛ばし、不正値なら即座に ClientError を投げる。） */
export function validatePositiveInteger(
  value: number | undefined,
  key: string,
): void {
  if (value !== undefined && !isPositiveInteger(value)) {
    throw new ClientError(`${key} must be a positive integer`);
  }
}
