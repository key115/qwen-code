/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import process from 'node:process';
import type { HeapInfo } from 'node:v8';

// 【補足】このファイルの役割: memoryDiagnostics.ts の collectMemoryDiagnostics のテスト。
// この関数は Node.js プロセスのメモリ状況（ヒープ使用量、V8 統計、RSS、開いているハンドル・ファイル
// ディスクリプタ数など）を集め、メモリリークの兆候（risks）を判定してレポートにする。
// 呼び出し元は services/memoryDiagnosticsDumper.ts や CLI の /doctor コマンド（cli/src/ui/commands/doctorCommand.ts）。
// 長時間動くエージェントのメモリリーク調査用なので、
//   - 計測値の取り出し・単位変換が正しいこと
//   - 各リスク判定のしきい値（誤検知しない／見逃さない）
//   - 一部の計測（プローブ）が使えない OS でも失敗せず null や 0 で続行すること
//   - 遅いプローブを待つ前に独立したプローブを並行して開始すること
// を検証する。実際のプロセス値は環境で変わるため、各計測関数（probe）はオプションで差し替え可能になっており、
// テストでは固定値を返す関数を注入している（依存性注入: DI）。

// 【補足】vi.hoisted で、vi.mock のファクトリ（ファイル先頭へ巻き上げられて先に実行される）からも
// 参照できるモックを作る。debugLogger.debug の呼び出しで「プローブが使えなかった」ことのログを検証する。
const debugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
}));

vi.mock('./debugLogger.js', () => ({
  createDebugLogger: () => debugLogger,
}));

import {
  collectMemoryDiagnostics,
  type MemoryDiagnosticsOptions,
} from './memoryDiagnostics.js';

const MB = 1024 * 1024;

/** memoryUsage probe; defaults are the small baseline heap most cases use. （memoryUsage プローブ。既定値は、ほとんどのケースで使う小さな基準ヒープ） */
// 【補足】引数で一部の値だけ上書きできる「関数を返す関数」。Partial<T> は全プロパティ省略可能な型。
const memoryUsage =
  (overrides: Partial<NodeJS.MemoryUsage> = {}) =>
  () => ({
    heapUsed: 100,
    heapTotal: 200,
    rss: 300,
    external: 10,
    arrayBuffers: 5,
    ...overrides,
  });

/** heapStatistics probe matching the baseline memoryUsage by default. （既定では基準の memoryUsage と整合する値を返す heapStatistics プローブ。v8.getHeapStatistics() の代わり） */
const heapStatistics =
  (overrides: Partial<HeapInfo> = {}) =>
  (): HeapInfo => ({
    heap_size_limit: 1_000,
    total_heap_size: 200,
    total_heap_size_executable: 0,
    total_physical_size: 200,
    used_heap_size: 100,
    malloced_memory: 0,
    peak_malloced_memory: 0,
    does_zap_garbage: 0,
    number_of_native_contexts: 1,
    number_of_detached_contexts: 0,
    total_available_size: 900,
    total_global_handles_size: 0,
    used_global_handles_size: 0,
    external_memory: 10,
    ...overrides,
  });

/** resourceUsage probe: 10/20 CPU time, the given maxRSS, all counters 0. （resourceUsage プローブ: CPU 時間は 10/20、maxRSS は引数の値、他のカウンタはすべて 0） */
const resourceUsage = (maxRSS: number) => () => ({
  userCPUTime: 10,
  systemCPUTime: 20,
  maxRSS,
  sharedMemorySize: 0,
  unsharedDataSize: 0,
  unsharedStackSize: 0,
  minorPageFault: 0,
  majorPageFault: 0,
  swappedOut: 0,
  fsRead: 0,
  fsWrite: 0,
  ipcSent: 0,
  ipcReceived: 0,
  signalsCount: 0,
  voluntaryContextSwitches: 0,
  involuntaryContextSwitches: 0,
});

// 【補足】子プロセスを含むプロセスツリー全体の RSS を返すプローブの固定値。
// unavailable / unavailableAsync は「この OS では使えない」プローブを模して例外を投げる。
const processTree = () => ({
  rootPid: 123,
  processCount: 3,
  rootRSS: 10 * MB,
  treeRSS: 25 * MB,
});

const unavailable = () => {
  throw new Error('not available');
};
const unavailableAsync = async () => unavailable();

/** Collects with the baseline heap probes unless `options` overrides them. （`options` で上書きしない限り、基準のヒーププローブで収集する） */
// 【補足】withRisk(type) は「risks 配列に指定 type のリスクが含まれる」ことを表すマッチャー。
// `.not.toEqual(withRisk(...))` で「含まれない」ことの検証にも使う。
const collect = (options: MemoryDiagnosticsOptions = {}) =>
  collectMemoryDiagnostics({
    memoryUsage: memoryUsage(),
    heapStatistics: heapStatistics(),
    ...options,
  });

const withRisk = (type: string) =>
  expect.arrayContaining([expect.objectContaining({ type })]);

describe('collectMemoryDiagnostics', () => {
  afterEach(() => {
    debugLogger.debug.mockReset();
    vi.restoreAllMocks();
  });

  // 【補足】全プローブに値を与えた総合テスト。各値がレポートの所定の項目に入ること、
  // maxRSS が KiB からバイトへ換算されること、時系列データが無いので memoryGrowthRate 項目が無いことを確認。
  // 値は意図的に「危険」な設定（ヒープ上限ぎりぎり、切り離されたコンテキスト 1 個、ハンドル 300、
  // fd 501、malloc 80MB）にしており、5 種類のリスクがすべて検出されることも確認する。
  it('captures memory, V8, resource, handle, fd, smaps, and risk data', async () => {
    const diagnostics = await collect({
      now: () => new Date('2026-05-01T10:00:00.000Z'),
      sessionId: 'session-123',
      qwenVersion: '0.15.6',
      memoryUsage: memoryUsage({
        heapUsed: 32 * MB,
        heapTotal: 40 * MB,
        rss: 100 * MB,
        external: 700,
        arrayBuffers: 300,
      }),
      heapStatistics: heapStatistics({
        heap_size_limit: 40 * MB,
        total_heap_size: 40 * MB,
        total_physical_size: 40 * MB,
        used_heap_size: 32 * MB,
        malloced_memory: 80 * MB,
        peak_malloced_memory: 90 * MB,
        number_of_native_contexts: 2,
        number_of_detached_contexts: 1,
        total_available_size: 400,
        external_memory: 700,
      }),
      heapSpaceStatistics: () => [
        {
          space_name: 'old_space',
          space_size: 1_000,
          space_used_size: 800,
          space_available_size: 200,
          physical_space_size: 1_000,
        },
      ],
      resourceUsage: resourceUsage(6),
      uptimeSeconds: () => 60,
      activeHandles: () => 300,
      activeRequests: () => 3,
      openFileDescriptors: async () => 501,
      smapsRollup: async () => 'Rss: 5000 kB',
      processTree: unavailableAsync,
      platform: 'linux',
      nodeVersion: 'v20.19.0',
    });

    expect(diagnostics).toMatchObject({
      timestamp: '2026-05-01T10:00:00.000Z',
      sessionId: 'session-123',
      qwenVersion: '0.15.6',
      uptimeSeconds: 60,
      memoryUsage: {
        heapUsed: 32 * MB,
        heapTotal: 40 * MB,
        rss: 100 * MB,
        external: 700,
        arrayBuffers: 300,
      },
      v8HeapStats: {
        heapSizeLimit: 40 * MB,
        totalHeapSize: 40 * MB,
        usedHeapSize: 32 * MB,
        mallocedMemory: 80 * MB,
        peakMallocedMemory: 90 * MB,
        detachedContexts: 1,
        nativeContexts: 2,
      },
      v8HeapSpaces: [
        { name: 'old_space', size: 1_000, used: 800, available: 200 },
      ],
      resourceUsage: {
        maxRSS: 6 * 1024,
        maxRSSRaw: 6,
        maxRSSUnit: 'KiB',
        userCPUTime: 10,
        systemCPUTime: 20,
      },
      processTree: null,
      activeHandles: 300,
      activeRequests: 3,
      openFileDescriptors: 501,
      smapsRollup: 'Rss: 5000 kB',
      platform: 'linux',
      nodeVersion: 'v20.19.0',
    });

    expect('memoryGrowthRate' in diagnostics).toBe(false);

    expect(diagnostics.analysis.risks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'heap-pressure' }),
        expect.objectContaining({ type: 'detached-contexts' }),
        expect.objectContaining({ type: 'active-handles' }),
        expect.objectContaining({ type: 'fd-leak' }),
        expect.objectContaining({ type: 'native-memory-pressure' }),
      ]),
    );

    const nativeRisk = diagnostics.analysis.risks.find(
      (risk) => risk.type === 'native-memory-pressure',
    );
    expect(nativeRisk?.message).toContain('80.0 MB');
    expect(nativeRisk?.message).toContain('32.0 MB');
    expect(diagnostics.analysis.recommendation).toBe(
      '5 potential leak indicator(s) found.',
    );
    expect(diagnostics.analysis.recommendation).not.toContain('WARNING:');
  });

  it('does not flag native pressure when malloced memory is below the absolute floor', async () => {
    const diagnostics = await collect({
      memoryUsage: memoryUsage({
        heapUsed: 1_600,
        heapTotal: 2_000,
        rss: 5_000,
        external: 700,
        arrayBuffers: 300,
      }),
      heapStatistics: heapStatistics({
        heap_size_limit: 2_000,
        total_heap_size: 2_000,
        total_physical_size: 2_000,
        used_heap_size: 1_600,
        // 32 MB malloced, well above 2× the tiny heap but below the 64 MB
        // floor — should not flag as a leak indicator.
        // malloc 済みメモリは 32 MB。小さなヒープの 2 倍は優に超えるが、64 MB の下限値には届かないので、
        // リーク兆候として検出してはいけない。
        // 【補足】比率だけで判定すると小さなプロセスで誤検知するため、絶対量の下限も設けている。
        malloced_memory: 32 * MB,
        peak_malloced_memory: 32 * MB,
        total_available_size: 400,
        external_memory: 700,
      }),
      activeHandles: () => 0,
      activeRequests: () => 0,
    });

    expect(diagnostics.analysis.risks).not.toEqual(
      withRisk('native-memory-pressure'),
    );
  });

  it('does not flag active-handles below the 256 threshold', async () => {
    const diagnostics = await collect({
      activeHandles: () => 200,
      activeRequests: () => 0,
    });
    expect(diagnostics.analysis.risks).not.toEqual(withRisk('active-handles'));
  });

  // 【補足】process.resourceUsage().maxRSS は KiB 単位で返るため、他の値と揃えてバイトに換算し、
  // 元の値（maxRSSRaw）と単位（maxRSSUnit）も残すことを確認。
  it('normalizes resourceUsage maxRSS from KiB to bytes', async () => {
    const diagnostics = await collect({
      resourceUsage: resourceUsage(4_096),
      platform: 'darwin',
      nodeVersion: 'v20.19.0',
    });

    expect(diagnostics.resourceUsage.maxRSS).toBe(4_096 * 1024);
    expect(diagnostics.resourceUsage.maxRSSRaw).toBe(4_096);
    expect(diagnostics.resourceUsage.maxRSSUnit).toBe('KiB');
  });

  it('includes process tree RSS when the optional probe is available', async () => {
    const diagnostics = await collect({
      resourceUsage: resourceUsage(4_096),
      processTree: async () => processTree(),
      platform: 'darwin',
      nodeVersion: 'v20.19.0',
    });
    expect(diagnostics.processTree).toEqual(processTree());
  });

  // 【補足】/proc を持たない macOS や Windows では fd 数や smaps_rollup（Linux 固有のメモリ詳細）が取れない。
  // そうしたプローブが例外を投げても全体は失敗せず、該当項目が null になり、
  // 原因をデバッグログに残すことを確認する。診断機能自体が落ちると調査ができなくなるため。
  it('treats unsupported optional probes as unavailable instead of failing', async () => {
    const diagnostics = await collect({
      heapSpaceStatistics: unavailable,
      activeHandles: () => 0,
      activeRequests: () => 0,
      openFileDescriptors: unavailableAsync,
      smapsRollup: unavailableAsync,
    });

    expect(diagnostics.v8HeapSpaces).toBeNull();
    expect(diagnostics.openFileDescriptors).toBeNull();
    expect(diagnostics.smapsRollup).toBeNull();
    expect(diagnostics.analysis.risks).toEqual([]);
    expect(diagnostics.analysis.recommendation).toBe(
      'No obvious leak indicators detected.',
    );
    expect(diagnostics.analysis.recommendation).not.toContain('heap snapshot');
    for (const probe of [
      'heapSpaceStatistics',
      'openFileDescriptors',
      'smapsRollup',
    ]) {
      expect(debugLogger.debug).toHaveBeenCalledWith(
        expect.stringContaining(probe),
        expect.any(Error),
      );
    }
  });

  it('treats active handle and request probe failures as zero counts', async () => {
    const diagnostics = await collect({
      activeHandles: () => {
        throw new Error('handles unavailable');
      },
      activeRequests: () => {
        throw new Error('requests unavailable');
      },
    });

    expect(diagnostics.activeHandles).toBe(0);
    expect(diagnostics.activeRequests).toBe(0);
    expect(diagnostics.analysis.risks).toEqual([]);
  });

  // 【補足】既定のプローブは Node.js の非公開 API（process._getActiveHandles / _getActiveRequests）を使う。
  // 将来の Node.js で消えた場合を想定してそれらを一時的に undefined にし、0 件として扱いつつ
  // デバッグログを残すことを確認する。finally で必ず元に戻し、他のテストへ影響させない。
  // `typeof process & {...}` は交差型（intersection type）で、process の型に非公開メソッドの定義を足している。
  it('logs unavailable Node.js internal active probes before returning zero counts', async () => {
    const internals = process as typeof process & {
      _getActiveHandles?: () => unknown[];
      _getActiveRequests?: () => unknown[];
    };
    const originalGetActiveHandles = internals._getActiveHandles;
    const originalGetActiveRequests = internals._getActiveRequests;
    internals._getActiveHandles = undefined;
    internals._getActiveRequests = undefined;

    try {
      const diagnostics = await collect();

      expect(diagnostics.activeHandles).toBe(0);
      expect(diagnostics.activeRequests).toBe(0);
      for (const probe of ['activeHandles', 'activeRequests']) {
        expect(debugLogger.debug).toHaveBeenCalledWith(
          expect.stringContaining(probe),
          expect.any(Error),
        );
      }
    } finally {
      internals._getActiveHandles = originalGetActiveHandles;
      internals._getActiveRequests = originalGetActiveRequests;
    }
  });

  // 【補足】プローブを 1 つずつ順番に await すると、遅いもの（fd 数の取得など）の分だけ全体が遅くなる。
  // fd 数のプローブを「外から resolve するまで終わらない Promise」にしておき、
  // マイクロタスク 1 回分（await Promise.resolve()）進めた時点で、他のプローブ（smaps・ヒープ空間）が
  // 既に開始済みであることを確認する。つまり実装が並行に開始してから待っていることの検証。
  it('starts independent optional probes before awaiting slow probes', async () => {
    let resolveFileDescriptors: ((count: number) => void) | undefined;
    const fileDescriptors = new Promise<number>((resolve) => {
      resolveFileDescriptors = resolve;
    });
    let smapsStarted = false;
    let heapSpacesStarted = false;

    const diagnosticsPromise = collect({
      heapSpaceStatistics: () => {
        heapSpacesStarted = true;
        return [];
      },
      activeHandles: () => 0,
      activeRequests: () => 0,
      openFileDescriptors: () => fileDescriptors,
      smapsRollup: async () => {
        smapsStarted = true;
        return 'Rss: 300 kB';
      },
    });

    await Promise.resolve();
    expect(smapsStarted).toBe(true);
    expect(heapSpacesStarted).toBe(true);

    resolveFileDescriptors?.(4);
    const diagnostics = await diagnosticsPromise;

    expect(diagnostics.openFileDescriptors).toBe(4);
    expect(diagnostics.smapsRollup).toBe('Rss: 300 kB');
  });

  it('flags unusually high active requests', async () => {
    const diagnostics = await collect({ activeRequests: () => 101 });
    expect(diagnostics.analysis.risks).toEqual(withRisk('active-requests'));
  });

  // 【補足】以下 2 つは RSS（プロセス全体の物理メモリ）と JS ヒープの差に関する判定。
  // Node.js は JS ヒープ以外にもコード・ネイティブライブラリ等で数十 MB を使うので、
  // RSS 50MB 程度の通常の差は native-memory-pressure にしない。一方、RSS 800MB に対してヒープ 50MB のような
  // 大きな差は rss-heap-gap として検出し、メッセージに RSS 値を含めること。
  it('does not flag native pressure from normal RSS overhead alone', async () => {
    const diagnostics = await collect({
      memoryUsage: memoryUsage({
        heapUsed: 5 * MB,
        heapTotal: 8 * MB,
        rss: 50 * MB,
      }),
      heapStatistics: heapStatistics({
        heap_size_limit: 512 * MB,
        total_heap_size: 8 * MB,
        total_physical_size: 8 * MB,
        used_heap_size: 5 * MB,
        malloced_memory: 512 * 1024,
        peak_malloced_memory: MB,
        total_available_size: 500 * MB,
      }),
    });

    expect(diagnostics.analysis.risks).not.toEqual(
      withRisk('native-memory-pressure'),
    );
  });

  it('flags RSS that is much larger than JS heap with a high floor', async () => {
    const diagnostics = await collect({
      memoryUsage: memoryUsage({
        heapUsed: 50 * MB,
        heapTotal: 64 * MB,
        rss: 800 * MB,
      }),
      heapStatistics: heapStatistics({
        heap_size_limit: 512 * MB,
        total_heap_size: 64 * MB,
        total_physical_size: 64 * MB,
        used_heap_size: 50 * MB,
        malloced_memory: 512 * 1024,
        peak_malloced_memory: MB,
        total_available_size: 450 * MB,
      }),
      activeHandles: () => 0,
      activeRequests: () => 0,
    });

    expect(diagnostics.analysis.risks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'rss-heap-gap',
          message: expect.stringContaining('800.0 MB'),
        }),
      ]),
    );
  });
});
