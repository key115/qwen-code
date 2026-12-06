/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { collectErrorObjects } from './errors.js';

// 【補足】このファイルの役割: リトライ（再試行）までの待ち時間を計算する共通ユーティリティ。
// - calculateExponentialBackoffMs: 上限付き指数バックオフ（exponential backoff）+ ジッター（jitter）の汎用計算
// - nextRetryDelay: エラーに含まれるサーバー指定の待ち時間（Retry-After 相当）を優先し、無ければ既定の指数バックオフを返す
// 主な呼び出し元: provider/impl/customModelInference.ts、event-bus/conversation/model-settled.ts（LLM 呼び出しの再試行）。

// 【補足】calculateExponentialBackoffMs の引数。
// - attempt: 何回目の試行か（1 始まり。1 回目は baseDelayMs そのもの）
// - baseDelayMs / maxBaseDelayMs: 初期待ち時間と、倍々にしたときの上限
// - minJitterFactor / maxJitterFactor: 待ち時間に掛ける乱数倍率の範囲（同時リトライの集中を避けるため）
// - random: テスト用に乱数関数を差し替える口（`?` は省略可能なプロパティ。省略時は Math.random）
export interface ExponentialBackoffOptions {
  attempt: number;
  baseDelayMs: number;
  maxBaseDelayMs: number;
  minJitterFactor: number;
  maxJitterFactor: number;
  random?: () => number;
}

/** Calculate capped exponential backoff, then apply the caller's jitter policy. （上限付きの指数バックオフを計算し、呼び出し側が指定したジッター方針を適用する） */
export function calculateExponentialBackoffMs(
  options: ExponentialBackoffOptions,
): number {
  // 【補足】例: baseDelayMs=500, attempt=3 → 500 * 2^2 = 2000ms（ただし maxBaseDelayMs で頭打ち）。
  const baseDelayMs = Math.min(
    options.baseDelayMs * 2 ** Math.max(0, options.attempt - 1),
    options.maxBaseDelayMs,
  );
  const random = options.random ?? Math.random;
  const jitterFactor =
    options.minJitterFactor +
    random() * (options.maxJitterFactor - options.minJitterFactor);
  return baseDelayMs * jitterFactor;
}

// 【補足】次の再試行までの待ち時間（ミリ秒）を返す。
// 1. エラー（cause チェーン等も collectErrorObjects で展開）を順に見て、retryAfterMs / retry_after_ms /
//    retryAfterSeconds のいずれかを持つものがあればその値を採用する（サーバーが指示した待ち時間を尊重）。
// 2. その値が不正（NaN・負数・安全な整数範囲外）なら undefined を返す。呼び出し側はこれを
//    「妥当な待ち時間が得られなかった」と解釈する【推測】。
// 3. どのエラーにも指定が無ければ、500ms 起点・上限 32 秒・ジッター 1.0〜1.25 倍の指数バックオフを返す。
export function nextRetryDelay(
  error: unknown,
  attempt: number,
): number | undefined {
  for (const record of collectErrorObjects(error)) {
    const value = record as {
      retryAfterMs?: unknown;
      retry_after_ms?: unknown;
      retryAfterSeconds?: unknown;
    };
    // 【補足】`??` は左辺が null/undefined のときだけ右辺を使う演算子（Java の Objects.requireNonNullElse に近い）。
    // キャメルケースとスネークケースの両方の表記を受け付けている。
    const raw = value.retryAfterMs ?? value.retry_after_ms;
    if (raw === undefined && value.retryAfterSeconds === undefined) continue;
    const ms =
      raw !== undefined ? Number(raw) : Number(value.retryAfterSeconds) * 1000;
    return Number.isFinite(ms) &&
      ms >= 0 &&
      Number.isSafeInteger(Math.round(ms))
      ? Math.round(ms)
      : undefined;
  }
  return calculateExponentialBackoffMs({
    attempt,
    baseDelayMs: 500,
    maxBaseDelayMs: 32_000,
    minJitterFactor: 1,
    maxJitterFactor: 1.25,
  });
}
