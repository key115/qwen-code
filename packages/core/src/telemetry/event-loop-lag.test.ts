/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type { EventLoopLagMonitorOptions } from './event-loop-lag.js';

// 【補足】このファイルの役割: event-loop-lag.ts の startEventLoopLagMonitor()（イベントループ遅延の計測モニター）の単体テスト。
// - Node.js 標準の perf_hooks.monitorEventLoopDelay() がナノ秒単位のヒストグラムを作り、モニターは
//   それをミリ秒の統計（平均・p50・p99・最大）に変換して snapshot() で返す。値は event-loop-lag-metrics.ts の
//   ゲージから読まれる。
// - 一定間隔ごとに最大遅延をチェックし、閾値（stallThresholdMs、既定 1 秒）を超える「新しい最大値」が出たら
//   onNewMaxStall コールバックで通知する（ストール＝処理の詰まりの検知）。
// - ただし PC のスリープ等でプロセスが停止（suspend）していた期間は「遅延」に見えるが実際は詰まりではない。
//   壁時計（wall clock）が suspendThresholdMs（既定 5 分）以上進んだのに CPU 時間がほとんど進んでいない場合は
//   停止とみなし、ヒストグラムをリセットして通知しない。このサスペンド判定の境界条件が多くのテストの主題。

// 【補足】monitorEventLoopDelay() が返すヒストグラムのモック。値は NaN（サンプル無し）で始め、テストごとに書き換える。
const histogram = vi.hoisted(() => ({
  enable: vi.fn(),
  disable: vi.fn(),
  reset: vi.fn(),
  mean: Number.NaN,
  max: Number.NaN,
  percentile: vi.fn((_percentile: number) => Number.NaN),
}));

vi.mock('node:perf_hooks', () => ({
  monitorEventLoopDelay: vi.fn(() => histogram),
}));

// 【補足】process.cpuUsage()（プロセスが使った CPU 時間）のモック。CPU 時間が進んだかでサスペンドかを見分けるのに使う。
const cpuUsage = vi.hoisted(() => vi.fn());

describe('startEventLoopLagMonitor', () => {
  let startEventLoopLagMonitor: typeof import('./event-loop-lag.js').startEventLoopLagMonitor;

  // 【補足】偽タイマー（fake timers）で setInterval と Date.now() を手動で進められるようにする。
  // cpuUsage は既定で常に 0（＝CPU 時間が進まない、サスペンドらしい状態）を返す。
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    cpuUsage.mockReset();
    cpuUsage
      .mockReturnValueOnce({ user: 0, system: 0 })
      .mockReturnValue({ user: 0, system: 0 });
    vi.spyOn(process, 'cpuUsage').mockImplementation(cpuUsage);
    histogram.mean = Number.NaN;
    histogram.max = Number.NaN;
    histogram.percentile.mockReturnValue(Number.NaN);
    ({ startEventLoopLagMonitor } = await import('./event-loop-lag.js'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】tick は監視間隔（10ms）ぶんタイマーを進めてチェック処理を 1 回走らせる。
  // skipWallClock はタイマーを発火させずに壁時計だけを進める（スリープから復帰した状況の再現）。
  const zeroes = { meanMs: 0, p50Ms: 0, p99Ms: 0, maxMs: 0 };
  const tick = () => vi.advanceTimersByTimeAsync(10);
  const skipWallClock = (ms: number) => vi.setSystemTime(Date.now() + ms);

  // Seeds the histogram max (ns) and starts a 10 ms monitor with a stall spy;
  // stallThresholdMs is 1_000 unless `options` overrides it.
  // ヒストグラムの最大値（ナノ秒）を仕込み、ストール通知を監視するスパイ付きで 10ms 間隔のモニターを開始する。
  // `options` で上書きしない限り stallThresholdMs は 1_000。
  // 【補足】Pick<T, 'a' | 'b'> は型 T から指定プロパティだけを取り出したユーティリティ型。
  function startWithMax(
    maxNs: number,
    options: Pick<
      EventLoopLagMonitorOptions,
      'stallThresholdMs' | 'suspendThresholdMs'
    > = {},
    onNewMaxStall: Mock<(maxMs: number) => void> = vi.fn(),
  ) {
    histogram.max = maxNs;
    const monitor = startEventLoopLagMonitor({
      resolutionMs: 10,
      stallThresholdMs: 1_000,
      ...options,
      onNewMaxStall,
    });
    return { monitor, onNewMaxStall };
  }

  // startWithMax, then one tick after an optional wall-clock jump of `gapMs`.
  // startWithMax を呼び、必要なら壁時計を `gapMs` だけ飛ばしてから 1 tick 進める。
  async function afterOneTick(
    maxNs: number,
    {
      gapMs,
      ...options
    }: Parameters<typeof startWithMax>[1] & { gapMs?: number } = {},
  ) {
    const started = startWithMax(maxNs, options);
    if (gapMs !== undefined) skipWallClock(gapMs);
    await tick();
    return started;
  }

  // 【補足】expectReported: 本物のストールとして通知された（リセットなし）。
  // expectSuppressed: サスペンドとみなしてリセットし、通知しなかった。
  function expectReported(onNewMaxStall: Mock, maxMs: number) {
    expect(histogram.reset).not.toHaveBeenCalled();
    expect(onNewMaxStall).toHaveBeenCalledWith(maxMs);
  }

  function expectSuppressed(onNewMaxStall: Mock) {
    expect(histogram.reset).toHaveBeenCalledTimes(1);
    expect(onNewMaxStall).not.toHaveBeenCalled();
  }

  // 【補足】サンプルが無いとヒストグラムは NaN を返すが、メトリクスに NaN を出さないよう 0 に置き換える。
  it('returns finite zeroes before the monitor has samples', () => {
    const monitor = startEventLoopLagMonitor({ resolutionMs: 10 });

    expect(monitor.snapshot()).toEqual(zeroes);

    monitor.dispose();
  });

  // 【補足】ナノ秒 → ミリ秒への変換（12_000_000ns = 12ms）。
  it('converts nanosecond histogram values to milliseconds', () => {
    histogram.mean = 12_000_000;
    histogram.max = 50_000_000;
    histogram.percentile.mockImplementation((percentile: number) =>
      percentile === 50 ? 20_000_000 : 45_000_000,
    );
    const monitor = startEventLoopLagMonitor({ resolutionMs: 10 });

    expect(monitor.snapshot()).toEqual({
      meanMs: 12,
      p50Ms: 20,
      p99Ms: 45,
      maxMs: 50,
    });

    monitor.dispose();
  });

  // 【補足】snapshot() は読むだけの純粋な操作で、CPU 使用量の取得やリセットといったサスペンド判定を行わない。
  // 判定はタイマー（tick）側だけで行う。読み出しの頻度で判定結果が変わらないようにするため。
  it('reads snapshots without advancing suspension detection state', async () => {
    const { monitor, onNewMaxStall } = startWithMax(300_000_000_000, {
      suspendThresholdMs: 300_000,
    });

    skipWallClock(300_000);
    expect(monitor.snapshot().maxMs).toBe(300_000);
    expect(cpuUsage).toHaveBeenCalledOnce();
    expect(histogram.reset).not.toHaveBeenCalled();

    await tick();

    expect(histogram.reset).toHaveBeenCalledOnce();
    expect(onNewMaxStall).not.toHaveBeenCalled();

    monitor.dispose();
  });

  // 【補足】閾値 10ms のとき: 15ms → 通知、12ms（最大値更新なし）→ 通知しない、20ms → 通知。
  // dispose() 後はタイマーが止まるので、それ以上通知されない。
  it('actively reports only new max stalls above threshold', async () => {
    const { monitor, onNewMaxStall } = startWithMax(15_000_000, {
      stallThresholdMs: 10,
    });

    await tick();
    histogram.max = 12_000_000;
    await tick();
    histogram.max = 20_000_000;
    await tick();

    expect(onNewMaxStall).toHaveBeenCalledTimes(2);
    expect(onNewMaxStall).toHaveBeenNthCalledWith(1, 15);
    expect(onNewMaxStall).toHaveBeenNthCalledWith(2, 20);

    monitor.dispose();
    histogram.max = 30_000_000;
    await tick();
    expect(onNewMaxStall).toHaveBeenCalledTimes(2);
  });

  // 【補足】通知コールバックが例外を投げてもモニターは落ちない。
  it('swallows stall callback errors', async () => {
    const throwing = vi.fn((_maxMs: number) => {
      throw new Error('callback failed');
    });
    const { monitor } = startWithMax(
      15_000_000,
      { stallThresholdMs: 10 },
      throwing,
    );

    await tick();
    expect(throwing).toHaveBeenCalledWith(15);

    monitor.dispose();
  });

  // 【補足】壁時計が 10 秒飛び（閾値ちょうど）、CPU 時間が進んでいない → サスペンドと判定してリセット・通知なし。
  it('resets suspended samples without reporting them as stalls', async () => {
    const { monitor, onNewMaxStall } = await afterOneTick(15_000_000_000, {
      suspendThresholdMs: 10_000,
      gapMs: 10_000,
    });

    expectSuppressed(onNewMaxStall);

    monitor.dispose();
  });

  // 【補足】サスペンド直後でも、tick が来るまでは snapshot() は生の値（15 秒）を返し、
  // tick でリセットされた後は 0 に戻ることを確認する。
  it('keeps snapshots pure while suspension filtering runs on the interval', async () => {
    histogram.mean = 15_000_000_000;
    histogram.max = 15_000_000_000;
    histogram.percentile.mockReturnValue(15_000_000_000);
    histogram.reset.mockImplementation(() => {
      histogram.mean = Number.NaN;
      histogram.max = Number.NaN;
      histogram.percentile.mockReturnValue(Number.NaN);
    });
    const monitor = startEventLoopLagMonitor({
      resolutionMs: 10,
      suspendThresholdMs: 10_000,
    });

    skipWallClock(10_000);
    expect(monitor.snapshot()).toEqual({
      meanMs: 15_000,
      p50Ms: 15_000,
      p99Ms: 15_000,
      maxMs: 15_000,
    });
    expect(histogram.reset).not.toHaveBeenCalled();

    await tick();
    expect(histogram.reset).toHaveBeenCalledOnce();
    expect(monitor.snapshot()).toEqual(zeroes);

    monitor.dispose();
  });

  // 【補足】サスペンドでリセットした後は「最大値」の記憶もリセットされるので、前より小さい 5 秒のストールでも通知される。
  it('reports lower stalls after resetting a suspended sample', async () => {
    histogram.reset.mockImplementation(() => {
      histogram.max = Number.NaN;
    });
    const { monitor, onNewMaxStall } = startWithMax(15_000_000_000, {
      suspendThresholdMs: 10_000,
    });

    skipWallClock(10_000);
    await tick();
    histogram.max = 5_000_000_000;
    await tick();

    expect(histogram.reset).toHaveBeenCalledTimes(1);
    expect(onNewMaxStall).toHaveBeenCalledOnce();
    expect(onNewMaxStall).toHaveBeenCalledWith(5_000);

    monitor.dispose();
  });

  // 【補足】遅延 5 秒は閾値 10 秒未満で、壁時計の飛びも無いので本物のストールとして通知する。
  it('reports a real stall below the suspend threshold', async () => {
    const { monitor, onNewMaxStall } = await afterOneTick(5_000_000_000, {
      suspendThresholdMs: 10_000,
    });

    expectReported(onNewMaxStall, 5_000);

    monitor.dispose();
  });

  // 【補足】境界値: 遅延の最大値 299 秒が閾値 300 秒にわずかに届かないので、CPU が進んでいなくても通知する。
  it('reports a low-CPU gap just below the configured suspend threshold', async () => {
    const { monitor, onNewMaxStall } = await afterOneTick(299_000_000_000, {
      suspendThresholdMs: 300_000,
      gapMs: 300_000,
    });

    expectReported(onNewMaxStall, 299_000);

    monitor.dispose();
  });

  // 【補足】suspendThresholdMs 未指定時は既定 5 分（300_000ms）。最大値 300 秒・飛び 600 秒・CPU 0 → サスペンド扱い。
  it('resets a low-CPU sample at the default suspend threshold', async () => {
    const { monitor, onNewMaxStall } = await afterOneTick(300_000_000_000, {
      gapMs: 600_000,
    });

    expectSuppressed(onNewMaxStall);

    monitor.dispose();
  });

  // 【補足】10 分の遅延でも CPU 時間が進んでいれば（重い同期処理で実際に CPU を使っていた）本物のストール。
  it('reports a long active stall when CPU time advanced', async () => {
    cpuUsage
      .mockReset()
      .mockReturnValueOnce({ user: 0, system: 0 })
      .mockReturnValue({ user: 20_000_000, system: 0 });
    const { monitor, onNewMaxStall } = await afterOneTick(600_000_000_000);

    expectReported(onNewMaxStall, 600_000);

    monitor.dispose();
  });

  // 【補足】CPU 使用量が取れない環境では判定できないので、安全側（見逃さない側）に倒して通知する。
  it('reports rather than suppressing when CPU usage is unavailable', async () => {
    cpuUsage.mockImplementation(() => {
      throw new Error('cpu accounting unavailable');
    });
    const { monitor, onNewMaxStall } = await afterOneTick(600_000_000_000);

    expectReported(onNewMaxStall, 600_000);

    monitor.dispose();
  });

  // 【補足】1 回目の tick では CPU が進んでいた（本物のストール）ので通知済み。2 回目の tick は短い間隔で
  // CPU が進んでいないが、ヒストグラムに残っている古い最大値をサスペンドと誤認してリセットしてはいけない。
  it('does not suppress an old histogram max after a short idle check', async () => {
    cpuUsage
      .mockReset()
      .mockReturnValueOnce({ user: 0, system: 0 })
      .mockReturnValueOnce({ user: 20_000_000, system: 0 })
      .mockReturnValue({ user: 20_000_000, system: 0 });
    const { monitor, onNewMaxStall } = startWithMax(600_000_000_000, {
      suspendThresholdMs: 300_000,
    });

    skipWallClock(600_000);
    await tick();
    await tick();

    expect(onNewMaxStall).toHaveBeenCalledOnce();
    expect(histogram.reset).not.toHaveBeenCalled();

    monitor.dispose();
  });
  // 【補足】ヒストグラムへの反映が 1 tick 遅れても、検出した空白を次の tick まで持ち越して正しくサスペンド扱いにする。
  it('suppresses a suspension gap whose histogram max lands one tick late', async () => {
    const { monitor, onNewMaxStall } = startWithMax(Number.NaN, {
      suspendThresholdMs: 10_000,
    });

    skipWallClock(10_000);
    // Tick 1 sees the 10 s gap before the histogram publishes its max.
    // tick 1 は、ヒストグラムが最大値を反映する前に 10 秒の空白（gap）を検出する。
    await tick();
    expect(histogram.reset).not.toHaveBeenCalled();

    // The max lands between ticks; tick 2's carried gap qualifies it.
    // 最大値は tick の間に反映される。tick 2 では、前回から持ち越した空白の記録によってサスペンドと判定される。
    histogram.max = 10_000_000_000;
    await tick();

    expectSuppressed(onNewMaxStall);

    monitor.dispose();
  });

  // 【補足】開始時に計測を有効化し、dispose() で無効化する（計測し続けるオーバーヘッドを残さない）。
  it('enables and disables the underlying histogram', () => {
    const monitor = startEventLoopLagMonitor();

    expect(histogram.enable).toHaveBeenCalledTimes(1);
    monitor.dispose();
    expect(histogram.disable).toHaveBeenCalledTimes(1);
  });
});
