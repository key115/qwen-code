/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: constants.ts の resolveRequestTimeout() の単体テスト。
// 設定値 timeout（ms）を SDK クライアントに渡す値へ変換する規則を固定する:
// 未設定（undefined / null）→ DEFAULT_TIMEOUT、0 以下 → 実質無効化の番兵値（sentinel）
// DISABLED_REQUEST_TIMEOUT_MS、正の値 → そのまま。
// provider/default.ts や provider/dashscope.ts の buildClient() 等が使うため、規則が崩れると
// 「タイムアウト 0 = 無制限」の設定が即時タイムアウトになる等の不具合につながる。
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_TIMEOUT,
  DISABLED_REQUEST_TIMEOUT_MS,
  resolveRequestTimeout,
} from './constants.js';

describe('resolveRequestTimeout', () => {
  it('returns DEFAULT_TIMEOUT when timeout is undefined', () => {
    expect(resolveRequestTimeout(undefined)).toBe(DEFAULT_TIMEOUT);
  });

  it('returns DEFAULT_TIMEOUT when timeout is null', () => {
    expect(resolveRequestTimeout(null)).toBe(DEFAULT_TIMEOUT);
  });

  it('maps 0 to the disabled sentinel', () => {
    expect(resolveRequestTimeout(0)).toBe(DISABLED_REQUEST_TIMEOUT_MS);
  });

  it('maps negative values to the disabled sentinel', () => {
    expect(resolveRequestTimeout(-5)).toBe(DISABLED_REQUEST_TIMEOUT_MS);
  });

  it('passes a positive value through unchanged', () => {
    expect(resolveRequestTimeout(60000)).toBe(60000);
  });
});
