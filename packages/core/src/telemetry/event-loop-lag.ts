/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { monitorEventLoopDelay } from 'node:perf_hooks';

// 【補足】このファイルの役割: Node.js のイベントループ遅延（タイマーが予定時刻からどれだけ遅れて実行されたか）を
// perf_hooks.monitorEventLoopDelay のヒストグラムで計測するモニターを提供する。
// - 同期処理が長時間 CPU を占有すると遅延が大きくなり、ストール（stall）として onNewMaxStall で通知する。
// - ノート PC のスリープなどでホストが停止していた時間は「CPU を使っていない長い空白」として判別し、
//   ストール扱いしない（ヒストグラムをリセットする）。
// 主な利用元: packages/cli/src/acp-integration/acpAgent.ts（ACP 子プロセス。ストール時に stderr へ
// `[perf] acp agent event loop stall` を出し、packages/channels/base/src/AcpBridge.ts がそれを読んで
// 閾値超過なら子プロセスを再起動させる）、packages/cli/src/serve/run-qwen-serve.ts（デーモン。core-runtime.ts 経由）。統計値は event-loop-lag-metrics.ts でメトリクス化される。

// 【補足】遅延統計のスナップショット（ミリ秒）。平均・中央値・99 パーセンタイル・最大。
export interface EventLoopLagSnapshot {
  meanMs: number;
  p50Ms: number;
  p99Ms: number;
  maxMs: number;
}

// 【補足】モニターのハンドル。snapshot() で現在の統計を読み、dispose() で計測を停止する。
export interface EventLoopLagMonitor {
  snapshot(): EventLoopLagSnapshot;
  dispose(): void;
}

// 【補足】モニターの設定。resolutionMs: 計測・チェック間隔、stallThresholdMs: ストールとみなす最大遅延、
// onNewMaxStall: 閾値以上で最大値を更新したときのコールバック。
export interface EventLoopLagMonitorOptions {
  resolutionMs?: number;
  stallThresholdMs?: number;
  /**
   * Consider a long scheduling gap to be host suspension only when process CPU
   * time stayed below this fraction of the gap. Default: 1%.
   * （長いスケジューリングの空白をホストのサスペンド（スリープ等）とみなすのは、その間のプロセス CPU 時間が
   * 空白の長さのこの割合未満に留まった場合だけ。既定: 1%。）
   */
  suspendCpuRatio?: number;
  /** Minimum event-loop gap eligible for host-suspension filtering. （ホストのサスペンドとして除外対象になるイベントループ空白の最小長） */
  suspendThresholdMs?: number;
  onNewMaxStall?: (maxMs: number) => void;
}

const DEFAULT_RESOLUTION_MS = 20;
const DEFAULT_STALL_THRESHOLD_MS = 1_000;
/**
 * Default minimum gap treated as host suspension. Kept at or below the ACP
 * bridge stall-kill threshold (`ACP_EVENT_LOOP_STALL_RESTART_MS`) so a low-CPU
 * sleep gap is always filtered before it can be reported as a kill-eligible
 * stall.
 *
 * 日本語
 * ホストのサスペンドとして扱う空白の既定の最小長（5 分）。ACP ブリッジのストールによる強制終了の閾値
 * （`ACP_EVENT_LOOP_STALL_RESTART_MS`）以下に保っているので、CPU 使用の少ないスリープの空白は、
 * 強制終了の対象となるストールとして報告される前に必ず除外される。
 */
export const DEFAULT_EVENT_LOOP_SUSPEND_THRESHOLD_MS = 5 * 60 * 1_000;
const DEFAULT_SUSPEND_CPU_RATIO = 0.01;
// 【補足】ヒストグラムの値はナノ秒単位なのでミリ秒に変換する係数。
const NS_PER_MS = 1_000_000;

// 【補足】モニターを開始する。resolutionMs ごとに checkHistogram() を実行し、
//  1. 前回チェックからの経過時間と CPU 使用率を計算
//  2. 経過時間が長く CPU 使用率が低い（＝サスペンドだった）空白の直後に、その空白程度の最大遅延が
//     新たに記録されていれば、ヒストグラムをリセットしてストールとして報告しない
//  3. それ以外で最大遅延が閾値以上かつ過去の報告値を超えたら onNewMaxStall を呼ぶ
// setInterval のタイマーは unref() しているので、これだけが残ってもプロセス終了を妨げない。
export function startEventLoopLagMonitor(
  options: EventLoopLagMonitorOptions = {},
): EventLoopLagMonitor {
  const resolutionMs = positiveFiniteOrDefault(
    options.resolutionMs,
    DEFAULT_RESOLUTION_MS,
  );
  const stallThresholdMs = positiveFiniteOrDefault(
    options.stallThresholdMs,
    DEFAULT_STALL_THRESHOLD_MS,
  );
  const suspendThresholdMs = positiveFiniteOrDefault(
    options.suspendThresholdMs,
    DEFAULT_EVENT_LOOP_SUSPEND_THRESHOLD_MS,
  );
  const suspendCpuRatio = fractionOrDefault(
    options.suspendCpuRatio,
    DEFAULT_SUSPEND_CPU_RATIO,
  );
  const histogram = monitorEventLoopDelay({ resolution: resolutionMs });
  histogram.enable();

  let disposed = false;
  let lastReportedMaxMs = 0;
  let lastObservedMaxMs = 0;
  let lastCheckTimeMs = Date.now();
  let lastCpuUsage = safeCpuUsage();
  let pendingSuspendGapMs = 0;
  const readMaxMs = () => nsToMs(histogram.max);
  const checkHistogram = () => {
    if (disposed) return;
    const nowMs = Date.now();
    const cpuUsage = safeCpuUsage();
    const elapsedMs = Math.max(0, nowMs - lastCheckTimeMs);
    const maxMs = readMaxMs();
    const newMaxMs = maxMs > lastObservedMaxMs ? maxMs : 0;
    const cpuRatio = calculateCpuRatio(lastCpuUsage, cpuUsage, elapsedMs);
    lastCheckTimeMs = nowMs;
    if (cpuUsage) lastCpuUsage = cpuUsage;
    lastObservedMaxMs = maxMs;
    const isLowCpuGap =
      elapsedMs >= suspendThresholdMs &&
      cpuRatio !== undefined &&
      cpuRatio <= suspendCpuRatio;
    // The histogram's own libuv timer can land the gap one tick after ours,
    // so a low-CPU gap stays eligible for one further check.
    // ヒストグラム自身の libuv タイマーは、こちらのチェックより 1 tick 遅れて空白を記録することがあるので、
    // CPU 使用の少ない空白はもう 1 回分のチェックまで除外の対象として持ち越す。
    const suspendGapMs = isLowCpuGap ? elapsedMs : pendingSuspendGapMs;
    pendingSuspendGapMs = isLowCpuGap ? elapsedMs : 0;
    if (
      newMaxMs >= suspendThresholdMs &&
      suspendGapMs >= suspendThresholdMs &&
      newMaxMs <= suspendGapMs * 1.5
    ) {
      histogram.reset();
      lastObservedMaxMs = 0;
      lastReportedMaxMs = 0;
      pendingSuspendGapMs = 0;
      return;
    }
    if (
      options.onNewMaxStall &&
      maxMs >= stallThresholdMs &&
      maxMs > lastReportedMaxMs
    ) {
      lastReportedMaxMs = maxMs;
      try {
        options.onNewMaxStall(maxMs);
      } catch {
        /* event loop monitoring must not break the process */
        /* イベントループの監視がプロセスを壊してはならない */
      }
    }
  };
  const interval = setInterval(checkHistogram, resolutionMs);
  interval.unref();

  return {
    snapshot(): EventLoopLagSnapshot {
      return {
        meanMs: nsToMs(histogram.mean),
        p50Ms: nsToMs(histogram.percentile(50)),
        p99Ms: nsToMs(histogram.percentile(99)),
        maxMs: readMaxMs(),
      };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearInterval(interval);
      histogram.disable();
    },
  };
}

// 【補足】process.cpuUsage()（ユーザー/システム CPU 時間、マイクロ秒）を例外なしで取得する。
function safeCpuUsage(): NodeJS.CpuUsage | undefined {
  try {
    return process.cpuUsage();
  } catch {
    return undefined;
  }
}

// 【補足】経過時間（ミリ秒）のうち CPU を使っていた割合。CPU 時間はマイクロ秒なので elapsedMs * 1000 で割る。
// マルチスレッドでは 1 を超えうる。計算できなければ undefined。
function calculateCpuRatio(
  previous: NodeJS.CpuUsage | undefined,
  current: NodeJS.CpuUsage | undefined,
  elapsedMs: number,
): number | undefined {
  if (!previous || !current || elapsedMs <= 0) return undefined;
  const cpuMicroseconds =
    current.user - previous.user + (current.system - previous.system);
  return Math.max(0, cpuMicroseconds / (elapsedMs * 1_000));
}

function nsToMs(value: number): number {
  return Number.isFinite(value) ? value / NS_PER_MS : 0;
}

// 【補足】オプション値の検証ヘルパー。正の有限数（または 0〜1 の割合）でなければ既定値を使う。
function positiveFiniteOrDefault(value: number | undefined, fallback: number) {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function fractionOrDefault(value: number | undefined, fallback: number) {
  return value !== undefined &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
    ? value
    : fallback;
}
