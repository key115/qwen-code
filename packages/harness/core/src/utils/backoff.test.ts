/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: backoff.ts（リトライ待ち時間の計算）の単体テスト。
// - calculateExponentialBackoffMs: 指数バックオフ（exponential backoff）に上限とジッター（jitter: ランダムな揺らぎ）を掛ける
// - nextRetryDelay: エラーに Retry-After 相当の値があればそれを優先し、なければ指数バックオフを使う
// nextRetryDelay は provider/impl/customModelInference.ts や event-bus/conversation/model-settled.ts で、
// LLM 呼び出し失敗時の再試行待ち時間を決めるのに使われる。
import { describe, expect, it, vi } from 'vitest';
import { calculateExponentialBackoffMs, nextRetryDelay } from './backoff.js';

describe('calculateExponentialBackoffMs', () => {
  // 【補足】ジッターを掛ける「前」に基準遅延が上限で頭打ちになることを確認する。
  // 例1: attempt=20 なら 500*2^19 は巨大だが上限 30,000 に丸められ、random=0・係数 0.5 で 15,000。
  // 例2: 上限 32,000、random=1・係数 1.25 で 40,000（ジッター後は上限を超えてよい）。
  it('caps the exponential base before applying caller-defined jitter', () => {
    expect(
      calculateExponentialBackoffMs({
        attempt: 20,
        baseDelayMs: 500,
        maxBaseDelayMs: 30_000,
        minJitterFactor: 0.5,
        maxJitterFactor: 1,
        random: () => 0,
      }),
    ).toBe(15_000);
    expect(
      calculateExponentialBackoffMs({
        attempt: 20,
        baseDelayMs: 500,
        maxBaseDelayMs: 32_000,
        minJitterFactor: 1,
        maxJitterFactor: 1.25,
        random: () => 1,
      }),
    ).toBe(40_000);
  });
});

describe('nextRetryDelay', () => {
  // 【補足】エラーに明示的な待ち時間（retryAfterMs / cause.retry_after_ms / retryAfterSeconds）があれば
  // その値をそのまま使うことを確認する。cause のネストも探索され、0 も有効値として扱われる。
  // %j は it.each のテスト名に引数を JSON で埋め込む書式。
  it.each([
    [{ retryAfterMs: 10 }, 10],
    [{ cause: { retry_after_ms: 20 } }, 20],
    [{ retryAfterSeconds: 1.5 }, 1500],
    [{ retryAfterMs: 0 }, 0],
  ])('honors an explicit retry delay: %j', (error, expected) => {
    expect(nextRetryDelay(error, 1)).toBe(expected);
  });

  // 【補足】Retry-After が不正値（NaN・無限大・負数・安全整数を超える値・文字列）の場合は、
  // 指数バックオフに置き換えず undefined を返す（＝呼び出し側でリトライしない判断材料にする）ことを確認する。
  it.each([NaN, Infinity, -1, Number.MAX_SAFE_INTEGER + 1, 'invalid'])(
    'does not replace an unusable Retry-After %s with exponential backoff',
    (retryAfterMs) => {
      expect(nextRetryDelay({ retryAfterMs }, 1)).toBeUndefined();
    },
  );

  // 【補足】Retry-After がない通常エラーでは、500ms 起点・上限 32,000ms・係数 1〜1.25 の指数バックオフになることを確認する。
  // Math.random を spyOn で固定値にして結果を決定的（deterministic）にし、finally で必ず元に戻す。
  it('uses the same capped jitter policy when Retry-After is absent', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      expect(nextRetryDelay(new Error('transient'), 1)).toBe(500);
      expect(nextRetryDelay(new Error('transient'), 2)).toBe(1000);
      expect(nextRetryDelay(new Error('transient'), 20)).toBe(32_000);
      random.mockReturnValue(1);
      expect(nextRetryDelay(new Error('transient'), 20)).toBe(40_000);
    } finally {
      random.mockRestore();
    }
  });
});
