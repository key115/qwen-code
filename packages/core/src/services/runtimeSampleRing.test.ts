/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';
import { RuntimeSampleRing } from './memoryPressureMonitor.js';

// 【補足】このファイルの役割: memoryPressureMonitor.ts の RuntimeSampleRing（直近 60 件の
// メモリ使用量・CPU 使用率のサンプルを保持するリングバッファ）の単体テスト。
// このリングは MemoryPressureMonitor がメモリ逼迫を検知したとき、直前の推移をダンプ/テレメトリに
// 載せるために使う。CPU 使用率は「前回サンプルからの CPU 時間の差分 ÷ 経過時間 ÷ コア数」で計算するため、
// 時刻（Date.now）や CPU 時間（process.cpuUsage）を vi.spyOn で差し替えて、
// 同一ミリ秒での連続呼び出し・値の上限クランプ・cpuUsage の例外といった境界条件を決定的に検証している。

describe('RuntimeSampleRing', () => {
  let ring: RuntimeSampleRing;

  beforeEach(() => {
    ring = new RuntimeSampleRing();
  });

  // 【補足】各テストで仕込んだ spyOn（Date.now / process.cpuUsage の差し替え）を元に戻す。
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】渡したメモリ値がそのままサンプルに写され、タイムスタンプと CPU 使用率も付くことを確認。
  it('records a sample with correct memory fields', () => {
    const mem = {
      rss: 500_000_000,
      heapUsed: 300_000_000,
      heapTotal: 400_000_000,
      external: 10_000_000,
      arrayBuffers: 5_000_000,
    };

    const sample = ring.record(mem);

    expect(sample.rss).toBe(500_000_000);
    expect(sample.heapUsed).toBe(300_000_000);
    expect(sample.heapTotal).toBe(400_000_000);
    expect(sample.external).toBe(10_000_000);
    expect(sample.ts).toBeGreaterThan(0);
    expect(typeof sample.cpuPercent).toBe('number');
  });

  it('computes cpuPercent as a normalized percentage', () => {
    const mem = {
      rss: 100,
      heapUsed: 50,
      heapTotal: 80,
      external: 10,
      arrayBuffers: 0,
    };

    // First call establishes baseline
    // 1 回目の呼び出しで基準値（ベースライン）を作る
    ring.record(mem);

    // Wait a bit to get nonzero elapsed
    // 経過時間が 0 にならないよう少し待つ（実際には Date.now を 100ms 先に差し替えて代用）
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 100);
    const sample = ring.record(mem);

    // cpuPercent should be a finite number (exact value depends on real CPU work)
    // cpuPercent は有限の数値であるべき（正確な値は実際の CPU 負荷次第なので範囲だけ確認する）
    expect(Number.isFinite(sample.cpuPercent)).toBe(true);
    expect(sample.cpuPercent).toBeGreaterThanOrEqual(0);
  });

  it('reuses the previous cpuPercent but captures fresh memory on a same-ms tick', () => {
    const mem = {
      rss: 100,
      heapUsed: 50,
      heapTotal: 80,
      external: 10,
      arrayBuffers: 0,
    };

    const fixedNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow);

    const first = ring.record(mem);

    // Same timestamp, but memory has moved. cpuPercent can't be recomputed with
    // zero elapsed time, so it stays at the previous value — but the memory
    // fields must reflect the fresh snapshot, since the caller reports them.
    //
    // 日本語
    // タイムスタンプは同じだがメモリ値は変化している。経過時間 0 では cpuPercent を再計算できないので
    // 前回値のままになる。ただしメモリ項目は最新のスナップショットを反映しなければならない
    // （呼び出し側がその値を報告に使うため）。
    const grownMem = { ...mem, rss: 999, heapUsed: 777 };
    const second = ring.record(grownMem);

    expect(second.cpuPercent).toBe(first.cpuPercent);
    expect(second.rss).toBe(999);
    expect(second.heapUsed).toBe(777);
    expect(second).not.toBe(first);
  });

  it('records a sample even when the very first call lands on the same ms', () => {
    const mem = {
      rss: 123,
      heapUsed: 50,
      heapTotal: 80,
      external: 10,
      arrayBuffers: 0,
    };

    // Pin time to the ring's construction instant so the first record() hits the
    // elapsed <= 0 branch with an empty buffer. The sample must still be stored,
    // otherwise the first hard/critical dump would miss it.
    //
    // 日本語
    // 時刻をリング生成時と同じ瞬間に固定し、バッファが空の状態で初回 record() が elapsed <= 0 の
    // 分岐に入るようにする。それでもサンプルは保存されなければならない。
    // そうでないと最初の hard/critical（メモリ逼迫レベル）のダンプにこのサンプルが載らない。
    const fixedNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
    const localRing = new RuntimeSampleRing();

    const sample = localRing.record(mem);

    expect(sample.cpuPercent).toBe(0);
    expect(sample.rss).toBe(123);
    expect(localRing.getAll()).toHaveLength(1);
  });

  it('accumulates the CPU delta from a same-tick sample into the next sample', () => {
    const mem = {
      rss: 100,
      heapUsed: 50,
      heapTotal: 80,
      external: 10,
      arrayBuffers: 0,
    };

    let mockCpu = { user: 0, system: 0 };
    vi.spyOn(process, 'cpuUsage').mockImplementation(() => ({ ...mockCpu }));
    let mockTime = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => mockTime);

    // Construct under mocked time so the baseline is deterministic:
    // prevCpuUsage = {0, 0}, prevSampleTime = 1000.
    // 時刻を差し替えた状態でリングを生成し、基準値を決定的にする:
    // prevCpuUsage = {0, 0}、prevSampleTime = 1000。
    const localRing = new RuntimeSampleRing();

    mockTime = 1100;
    mockCpu = { user: 4000, system: 4000 }; // 8ms CPU over 100ms （100ms の間に CPU 8ms。cpuUsage はマイクロ秒単位）
    const first = localRing.record(mem);

    // Same ms tick (elapsed = 0): the 8ms of CPU accrued since `first`
    // must NOT be consumed — prevCpuUsage/prevSampleTime stay untouched.
    // 同じミリ秒のティック（elapsed = 0）: `first` 以降に溜まった CPU 8ms を
    // ここで消費してはならない ― prevCpuUsage/prevSampleTime は更新されないままにする。
    mockCpu = { user: 8000, system: 8000 };
    const second = localRing.record(mem);
    expect(second).toEqual(first);

    mockTime = 1200;
    mockCpu = { user: 12000, system: 12000 };
    const third = localRing.record(mem);

    // 16ms of CPU (8ms from the skipped tick + 8ms after) over 100ms = 16%,
    // normalized by core count. A regression that updates prevCpuUsage in the
    // elapsed <= 0 branch would yield only 8% / cores here.
    // Mirror getCpuCoreCount()'s resolution order so the assertion holds
    // regardless of which API the implementation reads.
    //
    // 日本語
    // 100ms の間に CPU 16ms（スキップされたティックの 8ms + その後の 8ms）= 16%、それをコア数で正規化する。
    // elapsed <= 0 の分岐で prevCpuUsage を更新してしまう退行（regression）があると、ここは 8% / コア数にしかならない。
    // 実装がどの API でコア数を読んでも成り立つよう、getCpuCoreCount() と同じ優先順でコア数を求めている。
    const coreCount = os.availableParallelism?.() ?? os.cpus().length ?? 1;
    expect(third.cpuPercent).toBeCloseTo(16 / coreCount, 2);
  });

  // 【補足】容量（60 件）を超えて 65 件記録すると、古いものから捨てられて 60 件に収まることを確認。
  it('evicts oldest sample when exceeding buffer size', () => {
    const mem = {
      rss: 100,
      heapUsed: 50,
      heapTotal: 80,
      external: 10,
      arrayBuffers: 0,
    };

    // Mock time must start AFTER the ring's construction time to ensure elapsed > 0.
    // elapsed > 0 を保証するため、差し替える時刻はリング生成時刻より後から始める必要がある。
    // 【補足】呼ばれるたびに 1 秒ずつ進む時計にしている。
    let mockTime = Date.now() + 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      mockTime += 1000;
      return mockTime;
    });

    for (let i = 0; i < 65; i++) {
      ring.record(mem);
    }

    const all = ring.getAll();
    expect(all.length).toBe(60);
  });

  // 【補足】getAll() が内部配列そのものではなくコピーを返すこと（外部から内部状態を壊せないこと）を確認。
  it('getAll returns a copy that does not affect internal state', () => {
    const mem = {
      rss: 100,
      heapUsed: 50,
      heapTotal: 80,
      external: 10,
      arrayBuffers: 0,
    };

    let mockTime = Date.now() + 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      mockTime += 1000;
      return mockTime;
    });

    ring.record(mem);
    ring.record(mem);

    const snapshot = ring.getAll();
    expect(snapshot.length).toBe(2);

    snapshot.length = 0;
    expect(ring.getAll().length).toBe(2);
  });

  // 【補足】reset() で保持サンプルがすべて消えることを確認。
  it('reset clears all samples', () => {
    const mem = {
      rss: 100,
      heapUsed: 50,
      heapTotal: 80,
      external: 10,
      arrayBuffers: 0,
    };

    let mockTime = Date.now() + 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      mockTime += 1000;
      return mockTime;
    });

    ring.record(mem);
    ring.record(mem);
    expect(ring.getAll().length).toBe(2);

    ring.reset();
    expect(ring.getAll().length).toBe(0);
  });

  it('survives process.cpuUsage() throwing during construction and record()', () => {
    vi.spyOn(process, 'cpuUsage').mockImplementation(() => {
      throw new Error('/proc/self/stat unavailable');
    });

    // Constructor calls safeCpuUsage() for the initial baseline — must not throw.
    // コンストラクタは初期基準値のために safeCpuUsage() を呼ぶ ― 例外を投げてはならない。
    // 【補足】/proc が読めない制限付きコンテナなどで process.cpuUsage() が失敗するケースを想定。
    const restrictedRing = new RuntimeSampleRing();

    let mockTime = Date.now() + 100;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      mockTime += 100;
      return mockTime;
    });

    const mem = {
      rss: 500_000_000,
      heapUsed: 300_000_000,
      heapTotal: 400_000_000,
      external: 10_000_000,
      arrayBuffers: 5_000_000,
    };

    // record() also calls safeCpuUsage() — must not throw.
    // record() も safeCpuUsage() を呼ぶ ― 例外を投げてはならない（CPU 使用率は 0 扱いになる）。
    const sample = restrictedRing.record(mem);
    expect(sample.rss).toBe(500_000_000);
    expect(sample.cpuPercent).toBe(0);

    // reset() calls safeCpuUsage() for the new baseline — must not throw.
    // reset() も新しい基準値のために safeCpuUsage() を呼ぶ ― 例外を投げてはならない。
    expect(() => restrictedRing.reset()).not.toThrow();
  });

  it('clamps cpuPercent at 100 when CPU bursting exceeds wall-clock × cores', () => {
    const coreCount = os.availableParallelism?.() ?? os.cpus().length ?? 1;

    let mockCpu = { user: 0, system: 0 };
    vi.spyOn(process, 'cpuUsage').mockImplementation(() => ({ ...mockCpu }));
    let mockTime = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => mockTime);

    const localRing = new RuntimeSampleRing();

    // Advance 100ms but report enough CPU-time to exceed 100% per core.
    // 100ms = 100_000µs wall-clock. For 100% on N cores we'd need
    // N * 100_000µs of CPU. Report 2× that to trigger the clamp.
    //
    // 日本語
    // 100ms 進めるが、1 コアあたり 100% を超える CPU 時間を報告する。
    // 100ms = 実時間 100_000µs。N コアで 100% にするには N * 100_000µs の CPU 時間が要る。
    // その 2 倍を報告して上限クランプ（100 に丸める処理）を発動させる。
    mockTime = 1100;
    const excessiveCpuUs = coreCount * 100_000 * 2;
    mockCpu = { user: excessiveCpuUs, system: 0 };

    const mem = {
      rss: 100,
      heapUsed: 50,
      heapTotal: 80,
      external: 10,
      arrayBuffers: 0,
    };
    const sample = localRing.record(mem);

    expect(sample.cpuPercent).toBe(100);
  });
});
