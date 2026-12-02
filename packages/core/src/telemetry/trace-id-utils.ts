/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OTel 形式の traceId/spanId（16 進文字列）を生成する小さなユーティリティ。
// 主な利用箇所: packages/core/src/telemetry/log-to-span-processor.ts（ログをスパンに変換する際の ID 採番）、
// packages/core/src/telemetry/tracer.ts（セッション由来の traceId で外部スパンを作る処理）。
import { createHash } from 'node:crypto';

/**
 * Derive a deterministic 32-char hex traceId from a session ID.
 * Uses SHA-256 truncated to 128 bits to match the OTel trace ID format.
 * Shared by LogToSpanProcessor and debugLogger for consistent correlation.
 *
 * 日本語
 * セッション ID から決定的（同じ入力なら常に同じ結果）な 32 文字の 16 進 traceId を導出する。
 * OTel の traceId 形式（128 ビット）に合わせるため、SHA-256 を 128 ビットに切り詰めて使う。
 * LogToSpanProcessor と debugLogger で共有し、同じセッションのログ・スパンを一貫して関連付ける。
 * 【補足】ランダム生成ではないため、プロセス再起動後も同じセッションなら同じ traceId になる。
 */
export function deriveTraceId(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 32);
}

// 【補足】ランダムな 8 バイト（16 桁 16 進）の spanId を生成する。
// ここでの `crypto` は import したものではなく Node.js/ブラウザのグローバル Web Crypto API。
export function randomSpanId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// 【補足】指定文字数のランダム 16 進文字列を生成する（1 バイト = 2 文字なので切り上げてから slice で切り詰める）。
// 例: セッション ID が無いときのフォールバック traceId（randomHexString(32)）に使われる。
export function randomHexString(length: number): string {
  const bytes = new Uint8Array(Math.ceil(length / 2));
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, length);
}
