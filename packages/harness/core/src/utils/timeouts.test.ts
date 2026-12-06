/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { normalizePositiveTimeoutMs } from './timeouts.js';

// 【補足】このファイルの役割: ./timeouts.ts の normalizePositiveTimeoutMs() の単体テスト。
// 設定値などから来た unknown 型のタイムアウト値（ミリ秒）を検証し、正の有限数なら number、
// それ以外（0 = 無効化、Infinity、文字列など）は undefined を返す。./fetch.ts などで setTimeout に渡す前の正規化に使う。

describe('normalizePositiveTimeoutMs', () => {
  // 【補足】0・無限大・数値でない値（文字列 '100' も数値に変換せず拒否）は「タイムアウトなし」として undefined になる。
  it('rejects disabled and invalid timeout values', () => {
    expect(normalizePositiveTimeoutMs(0)).toBeUndefined();
    expect(normalizePositiveTimeoutMs(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(normalizePositiveTimeoutMs('100')).toBeUndefined();
  });

  // 【補足】既定では小数をそのまま保つ。{ roundUp: true } 指定時は整数に切り上げ（Math.ceil）、最小 1ms にする。
  // 【推測】切り捨てだと 0.25 が 0 になり「タイムアウトなし」と同じ意味になってしまうため、切り上げを採用している。
  it('preserves timer precision unless integer rounding is requested', () => {
    expect(normalizePositiveTimeoutMs(0.25)).toBe(0.25);
    expect(normalizePositiveTimeoutMs(0.25, { roundUp: true })).toBe(1);
    expect(normalizePositiveTimeoutMs(10.2, { roundUp: true })).toBe(11);
  });
});
