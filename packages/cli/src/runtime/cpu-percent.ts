/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Windowed CPU utilization percent from two `process.cpuUsage()` samples over
 * `elapsedMs`, normalized by core count and clamped to [0,100]. Returns 0 when
 * either sample is null or the window is non-positive, so a failed read adds
 * no delta and callers that only advance successful baselines cannot create a
 * phantom spike.
 *
 * 日本語
 * `elapsedMs` の間隔で取った 2 つの `process.cpuUsage()` サンプルから、時間窓あたりの
 * CPU 使用率（%）を計算する。コア数で正規化し、[0,100] の範囲に収める（clamp）。どちらかのサンプルが null か、
 * 時間窓が 0 以下なら 0 を返す。これにより読み取り失敗が差分を生まず、成功したベースラインだけを
 * 進める呼び出し側で「幻のスパイク（phantom spike）」が発生しない。
 *
 * 【補足】このファイルの役割: CPU 使用率計算の共通関数。
 * 呼び出し元: packages/cli/src/serve/run-qwen-serve.ts（デーモンの状態報告）と
 * packages/cli/src/acp-integration/acpAgent.ts。
 * 計算式: cpuUsage はマイクロ秒単位なので elapsedMs*1000 で割り、100 を掛けて %、さらにコア数で割る。
 * 例: 4 コアで 1000ms 間に user+system 合計 2,000,000μs 使えば 2e6/1e6*100/4 = 50%。
 */
export function computeCpuPercent(
  prev: NodeJS.CpuUsage | null,
  cur: NodeJS.CpuUsage | null,
  elapsedMs: number,
  coreCount: number,
): number {
  if (!prev || !cur || elapsedMs <= 0 || coreCount <= 0) return 0;
  const cpuUs = cur.user - prev.user + (cur.system - prev.system);
  return Math.min(
    100,
    Math.max(0, ((cpuUs / (elapsedMs * 1000)) * 100) / coreCount),
  );
}
