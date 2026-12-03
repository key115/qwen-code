/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: trace-id-utils.ts の ID 生成関数のテスト。
// OpenTelemetry（OTel）では traceId = 32 桁（128 ビット）、spanId = 16 桁（64 ビット）の小文字 16 進文字列が規格。
// 形式が崩れると OTLP エクスポーターやトレース表示ツール（Jaeger 等）で弾かれるため、桁数と文字種を検証する。
// - deriveTraceId: セッション ID から決定的に traceId を作る（同じセッションのログ・スパンを同じトレースにまとめるため）。
//   log-to-span-processor.ts や tracer.ts から使われる。
// - randomSpanId / randomHexString: 乱数による ID 生成。
import { describe, it, expect } from 'vitest';
import {
  deriveTraceId,
  randomSpanId,
  randomHexString,
} from './trace-id-utils.js';

describe('deriveTraceId', () => {
  it('returns a 32-char hex string', () => {
    const traceId = deriveTraceId('test-session-id');
    expect(traceId).toHaveLength(32);
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  // 【補足】決定的（deterministic）であること＝同じ入力なら毎回同じ出力。これが崩れると
  // 同一セッションのスパンが別々のトレースに分散してしまう。
  it('is deterministic for the same session ID', () => {
    const id = 'stable-session-id';
    expect(deriveTraceId(id)).toBe(deriveTraceId(id));
  });

  it('produces different trace IDs for different session IDs', () => {
    expect(deriveTraceId('session-a')).not.toBe(deriveTraceId('session-b'));
  });
});

describe('randomSpanId', () => {
  it('returns a 16-char hex string', () => {
    const spanId = randomSpanId();
    expect(spanId).toHaveLength(16);
    expect(spanId).toMatch(/^[0-9a-f]{16}$/);
  });

  it('returns different values on each call', () => {
    expect(randomSpanId()).not.toBe(randomSpanId());
  });
});

// 【補足】randomHexString は「必要バイト数を切り上げて乱数生成 → 16 進化 → 指定長に切り詰め」る実装。
// 奇数長（15 など）ではバイト数が 1 文字分余るため、その切り詰めが正しいか（2 件目）を特に確認している。
describe('randomHexString', () => {
  it('returns a string of the requested length', () => {
    expect(randomHexString(32)).toHaveLength(32);
    expect(randomHexString(16)).toHaveLength(16);
  });

  it('handles odd lengths correctly', () => {
    expect(randomHexString(15)).toHaveLength(15);
    expect(randomHexString(7)).toHaveLength(7);
  });

  it('returns only hex characters', () => {
    expect(randomHexString(32)).toMatch(/^[0-9a-f]+$/);
  });
});
