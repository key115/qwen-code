/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseRetryAfterMs, readRetryAfterHeaderMs } from './retry-after.js';

// 【補足】このファイルの役割: retry-after.ts のテスト。HTTP の Retry-After ヘッダー
// （サーバーが「何秒後に再試行してよいか」を示す）をミリ秒に変換する関数を検証する。
// ヘッダーは「秒数」か「HTTP 日付」の 2 形式があり、どちらにも対応する。
// tools/web-fetch.ts などが 429/503 応答時の待ち時間決定に使う。
describe('Retry-After parsing', () => {
  // 【補足】秒数形式（delta-seconds）の場合、'12' は 12 秒＝ 12000 ミリ秒に変換される。
  it('parses delta-seconds', () => {
    expect(parseRetryAfterMs('12')).toBe(12_000);
  });

  // 【補足】HTTP 日付形式: 第 2 引数の現在時刻（now）との差を返す。テストで時刻を固定するため now を注入できる。
  it('parses HTTP dates relative to the supplied clock', () => {
    const now = Date.parse('2026-07-10T00:00:00.000Z');
    expect(
      parseRetryAfterMs('Fri, 10 Jul 2026 00:00:05 GMT', now),
    ).toBe(5000);
  });

  // 【補足】解釈できない文字列や、ミリ秒換算で安全な整数範囲を超える巨大値は undefined。
  // Headers オブジェクトからの読み取りは大文字小文字を区別しない。
  it('rejects malformed values and reads headers case-insensitively', () => {
    expect(parseRetryAfterMs('later')).toBeUndefined();
    expect(parseRetryAfterMs(String(Number.MAX_SAFE_INTEGER))).toBeUndefined();
    expect(readRetryAfterHeaderMs(new Headers({ 'Retry-After': '3' }))).toBe(
      3000,
    );
  });
});
