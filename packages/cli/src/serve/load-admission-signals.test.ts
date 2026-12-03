/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: load-admission.ts の createLoadAdmissionMonitor() が、テスト用の
// readSignals を渡さなかったとき（＝本番の既定動作）に使う「実際の信号読み取り」部分の単体テスト。
// node:os（loadavg / cpus）と node:perf_hooks（monitorEventLoopDelay）をモックに差し替え、
// CPU 負荷比率とイベントループ遅延 p99 の計算方法、ヒストグラムの有効化・リセット・無効化のタイミングを確認する。
// ロジック（ヒステリシス等）側のテストは load-admission.test.ts にあり、こちらは信号の取り方に特化している。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createLoadAdmissionMonitor,
  LOAD_ADMISSION_SAMPLE_MS,
} from './load-admission.js';

// 【補足】monitorEventLoopDelay() が返すヒストグラムの偽物。percentile() は常に 5_000_000 ナノ秒（= 5ms）を返す。
// vi.mock のファクトリはファイル先頭に巻き上げられるため、参照する変数は vi.hoisted() で先に作る。
const histogram = vi.hoisted(() => ({
  enable: vi.fn(),
  reset: vi.fn(),
  disable: vi.fn(),
  percentile: vi.fn(() => 5_000_000),
}));

vi.mock('node:perf_hooks', () => ({
  monitorEventLoopDelay: vi.fn(() => histogram),
}));

// 【補足】node:os の偽物。loadavg の 1 分平均 4、ホストのコア数（cpus().length）2、
// コンテナのクォータを反映する availableParallelism() も 2 を既定とする。
// `import os from 'node:os'`（default import）と名前付き import の両方に対応するため、default と展開の両方で返す。
const osMock = vi.hoisted(() => ({
  loadavg: vi.fn(() => [4, 2, 1]),
  cpus: vi.fn(() => new Array(2)),
  availableParallelism: vi.fn(() => 2),
}));

vi.mock('node:os', () => ({
  default: osMock,
  ...osMock,
}));

describe('load admission default signal reader', () => {
  // 【補足】サンプリングは setInterval で動くため偽タイマーを使い、advanceTimersByTime で時間を進めて tick を起こす。
  // モックの呼び出し回数・戻り値はテストごとに初期状態へ戻す。
  beforeEach(() => {
    vi.useFakeTimers();
    histogram.enable.mockClear();
    histogram.reset.mockClear();
    histogram.disable.mockClear();
    histogram.percentile.mockClear();
    osMock.loadavg.mockReturnValue([4, 2, 1]);
    osMock.cpus.mockReturnValue(new Array(2));
    osMock.availableParallelism.mockReturnValue(2);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】生成時にヒストグラムを有効化し、1 tick 後のスナップショットで
  // loadRatio = loadavg[0] ÷ コア数、eventLoopLagP99Ms = p99（ナノ秒）÷ 1_000_000 になっていることを確認する。
  it('enables the histogram and converts ns p99 to ms over the core count', () => {
    const monitor = createLoadAdmissionMonitor();
    expect(histogram.enable).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    const snapshot = monitor.snapshot();
    // loadavg[0] / host cores = 4 / 2.
    // 日本語: loadavg[0] ÷ ホストのコア数 = 4 ÷ 2。
    expect(snapshot.loadRatio).toBe(2);
    // percentile(99) = 5_000_000 ns = 5 ms.
    // 日本語: percentile(99) = 5_000_000 ナノ秒 = 5 ミリ秒。
    expect(snapshot.eventLoopLagP99Ms).toBe(5);
    expect(histogram.percentile).toHaveBeenCalledWith(99);
    monitor.dispose();
  });

  // 【補足】分母はコンテナのクォータ（availableParallelism = 2）ではなく、ホストのコア数（64）であることを確認する。
  // loadavg はホスト全体の値なので、分母をクォータにすると 8 ÷ 2 = 4 となり誤って過負荷と判定されてしまう。
  it('divides host load by host cores, not the container quota', () => {
    // A 2-CPU quota on a busy 64-core host: the ratio must stay host-scoped
    // or the gate latches into permanent refusals while the daemon is idle.
    // 日本語: 忙しい 64 コアのホスト上で 2 CPU のクォータを持つ場合。比率はホスト単位のままでなければならない。
    // さもないとデーモンが暇なのに、ゲートが恒久的な拒否状態に張り付いてしまう。
    osMock.loadavg.mockReturnValue([8, 8, 8]);
    osMock.cpus.mockReturnValue(new Array(64));
    osMock.availableParallelism.mockReturnValue(2);
    const monitor = createLoadAdmissionMonitor();
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS * 4);
    const snapshot = monitor.snapshot();
    expect(snapshot.loadRatio).toBe(0.125);
    expect(snapshot.overloaded).toBe(false);
    monitor.dispose();
  });

  // 【補足】tick ごとに reset() を呼び、p99 が起動以来の累計ではなく直近 2 秒区間の値になることを確認する（3 tick → 3 回）。
  it('resets the histogram every tick so p99 stays window-scoped', () => {
    const monitor = createLoadAdmissionMonitor();
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS * 3);
    expect(histogram.reset).toHaveBeenCalledTimes(3);
    monitor.dispose();
  });

  // 【補足】dispose() でヒストグラムを無効化し、タイマーも止まる（その後時間を進めても reset 回数が増えない）ことを確認する。
  // 止まらないとデーモン終了後も計測が続き、リソースが解放されない。
  it('disables the histogram on dispose and stops sampling', () => {
    const monitor = createLoadAdmissionMonitor();
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS);
    monitor.dispose();
    expect(histogram.disable).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(LOAD_ADMISSION_SAMPLE_MS * 3);
    expect(histogram.reset).toHaveBeenCalledTimes(1);
  });
});
