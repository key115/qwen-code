/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: config/modelRequestConfig.ts の再試行回数設定のテスト。
// 「retries（再試行回数）」と「attempts（初回を含む試行回数）」の関係
// （attempts = retries + 1）と、normalizeMaxAttempts() に製品側の上限がないことを確認する。

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CHAT_MODEL_MAX_ATTEMPTS,
  DEFAULT_CHAT_MODEL_MAX_RETRIES,
  normalizeMaxAttempts,
} from './modelRequestConfig.js';

describe('model request attempt configuration', () => {
  it('allows four retries by default', () => {
    expect(DEFAULT_CHAT_MODEL_MAX_RETRIES).toBe(4);
    expect(DEFAULT_CHAT_MODEL_MAX_ATTEMPTS).toBe(5);
  });

  // 【補足】ユーザーが大きな試行回数を設定しても勝手に切り詰めないこと（安全な整数の上限まで許す）を検証。
  it('does not impose a product-level maximum', () => {
    expect(normalizeMaxAttempts(20)).toBe(20);
    expect(normalizeMaxAttempts(Number.MAX_SAFE_INTEGER)).toBe(
      Number.MAX_SAFE_INTEGER,
    );
  });
});
