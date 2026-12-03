/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: opentui-runtime.ts（OpenTuiRuntime クラス）のテスト。
// OpenTuiRuntime は start-opentui-ui.tsx で 1 回だけ生成され、UI の外側で動く周辺機能
// （JSON イベントの二重出力 DualOutputBridge、ファイル経由の外部入力 RemoteInputWatcher、
// ランタイム状態ファイル（サイドカー）の書き出し、メモリ逼迫監視タイマー）の生成と後始末を担う。
// ここでは各機能が CLI オプションに応じて作られること、失敗しても UI 起動を妨げないこと、
// shutdown で正しい順序で片付けられることを検証する。実ファイル・実 fd を使わないよう全てモックする。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';

// 【補足】モックが生成したインスタンスや呼び出しを記録する共有状態。vi.hoisted() により
// vi.mock() のファクトリ（ファイル先頭へ巻き上げられる）からも参照できる。
// bridgeShouldThrow を true にすると DualOutputBridge のコンストラクタが例外を投げる。
const mockState = vi.hoisted(() => ({
  bridgeInstances: [] as Array<{
    opts: unknown;
    shutdown: ReturnType<typeof vi.fn>;
  }>,
  watcherInstances: [] as Array<{
    path: string;
    shutdown: ReturnType<typeof vi.fn>;
  }>,
  writeRuntimeStatus: vi.fn(async () => {}),
  writeStderrLine: vi.fn(),
  bridgeShouldThrow: false,
}));

vi.mock('../../dualOutput/DualOutputBridge.js', () => ({
  DualOutputBridge: class {
    opts: unknown;
    shutdown: ReturnType<typeof vi.fn>;
    constructor(_config: unknown, target: unknown, meta: unknown) {
      if (mockState.bridgeShouldThrow) {
        throw new Error('bridge boom');
      }
      this.opts = { target, meta };
      this.shutdown = vi.fn(async () => {});
      mockState.bridgeInstances.push({
        opts: this.opts,
        shutdown: this.shutdown,
      });
    }
  },
}));

vi.mock('../../remoteInput/RemoteInputWatcher.js', () => ({
  RemoteInputWatcher: class {
    path: string;
    shutdown: ReturnType<typeof vi.fn>;
    constructor(path: string) {
      this.path = path;
      this.shutdown = vi.fn();
      mockState.watcherInstances.push({ path, shutdown: this.shutdown });
    }
  },
}));

// 【補足】core パッケージは本物を読み込みつつ（importOriginal）、ロガーとサイドカー書き込みだけ差し替える。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    createDebugLogger: () => ({ error: vi.fn(), debug: vi.fn() }),
    writeRuntimeStatus: mockState.writeRuntimeStatus,
  };
});

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStderrLine: mockState.writeStderrLine,
}));

import { OpenTuiRuntime } from './opentui-runtime.js';

// 【補足】OpenTuiRuntime が使う Config のメソッドだけを持つ偽オブジェクト。既定ではオプションが
// 何も指定されていない状態で、overrides で個別に差し替える。`as unknown as Config` は
// 型チェックを通すための二段キャスト（Java の強制キャストに近いが実行時チェックは無い）。
function makeConfig(overrides: Record<string, unknown> = {}): Config {
  const performCheck = vi.fn();
  const config = {
    getJsonFd: () => undefined,
    getJsonFile: () => undefined,
    getInputFile: () => undefined,
    getMemoryPressureMonitor: () => undefined,
    markRuntimeStatusEnabled: vi.fn(),
    getSessionId: () => 'sess-1',
    getTargetDir: () => '/work',
    storage: { getRuntimeStatusPath: () => '/tmp/runtime.json' },
    ...overrides,
    _performCheck: performCheck,
  } as unknown as Config & { _performCheck: ReturnType<typeof vi.fn> };
  return config;
}

beforeEach(() => {
  mockState.bridgeInstances = [];
  mockState.watcherInstances = [];
  mockState.bridgeShouldThrow = false;
  mockState.writeRuntimeStatus.mockClear();
  mockState.writeStderrLine.mockClear();
});

// 【補足】create() が CLI オプション（--json-fd / --json-file / --input-file）に応じて
// 必要な部品だけを生成すること、生成失敗時は null に縮退して警告だけ出すことを確認する。
describe('OpenTuiRuntime.create', () => {
  it('builds a dual-output bridge from --json-fd', () => {
    const config = makeConfig({ getJsonFd: () => 7 });
    const runtime = OpenTuiRuntime.create({ config, version: '1.2.3' });
    expect(runtime.dualOutputBridge).not.toBeNull();
    expect(mockState.bridgeInstances[0]?.opts).toEqual({
      target: { fd: 7 },
      meta: { version: '1.2.3' },
    });
    expect(runtime.remoteInputWatcher).toBeNull();
  });

  it('builds a remote input watcher from --input-file', () => {
    const config = makeConfig({ getInputFile: () => '/in.jsonl' });
    const runtime = OpenTuiRuntime.create({ config, version: '1' });
    expect(runtime.remoteInputWatcher).not.toBeNull();
    expect(mockState.watcherInstances[0]?.path).toBe('/in.jsonl');
  });

  // 【補足】出力先ファイルが開けない等で二重出力が作れなくても、UI 本体は起動を続けるべき。
  // `let runtime!:` の `!` は「後で必ず代入される」と TS に伝える明示的代入アサーション。
  it('degrades to null and warns when a bridge ctor throws', () => {
    mockState.bridgeShouldThrow = true;
    try {
      const config = makeConfig({ getJsonFile: () => '/out.json' });
      let runtime!: OpenTuiRuntime;
      expect(() => {
        runtime = OpenTuiRuntime.create({ config, version: '1' });
      }).not.toThrow();
      expect(runtime.dualOutputBridge).toBeNull();
      expect(mockState.writeStderrLine).toHaveBeenCalledWith(
        expect.stringContaining('dual output disabled'),
      );
    } finally {
      mockState.bridgeShouldThrow = false;
    }
  });
});

// 【補足】サイドカー = セッション ID・作業ディレクトリ・バージョンを書いたランタイム状態ファイル
// （外部ツールが実行中セッションを見つけるためのもの【推測】）。書き込み成功時だけ
// markRuntimeStatusEnabled() を呼び、失敗しても例外を外へ出さない（ベストエフォート）ことを確認する。
describe('OpenTuiRuntime.writeRuntimeSidecar', () => {
  it('writes the sidecar and arms runtime status', async () => {
    const config = makeConfig();
    const runtime = OpenTuiRuntime.create({ config, version: '9' });
    await runtime.writeRuntimeSidecar();
    expect(mockState.writeRuntimeStatus).toHaveBeenCalledWith(
      '/tmp/runtime.json',
      { sessionId: 'sess-1', workDir: '/work', qwenVersion: '9' },
    );
    expect(config.markRuntimeStatusEnabled).toHaveBeenCalledTimes(1);
  });

  it('swallows sidecar failures (best-effort)', async () => {
    const config = makeConfig();
    mockState.writeRuntimeStatus.mockRejectedValueOnce(new Error('ro fs'));
    const runtime = OpenTuiRuntime.create({ config, version: '9' });
    await expect(runtime.writeRuntimeSidecar()).resolves.toBeUndefined();
    expect(config.markRuntimeStatusEnabled).not.toHaveBeenCalled();
  });
});

// 【補足】メモリ逼迫監視（MemoryPressureMonitor）を一定間隔で performCheck() するタイマー。
// フェイクタイマー（vi.useFakeTimers）で時間を進めて、30 秒ごとに 1 回呼ばれること、
// 2 回 start しても同じタイマーが返る（二重起動しない＝冪等）ことを確認する。
describe('OpenTuiRuntime pressure monitor', () => {
  it('returns undefined and arms nothing without a monitor', () => {
    const runtime = OpenTuiRuntime.create({
      config: makeConfig(),
      version: '1',
    });
    expect(runtime.startPressureMonitor()).toBeUndefined();
  });

  it('ticks performCheck on the interval and is idempotent', () => {
    vi.useFakeTimers();
    try {
      const performCheck = vi.fn();
      const config = makeConfig({
        getMemoryPressureMonitor: () => ({ performCheck }),
      });
      const runtime = OpenTuiRuntime.create({ config, version: '1' });
      const first = runtime.startPressureMonitor();
      const second = runtime.startPressureMonitor();
      expect(first).toBeDefined();
      expect(second).toBe(first);
      vi.advanceTimersByTime(30_000);
      expect(performCheck).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

// 【補足】終了時の後始末の順序を検証する: (1) 監視タイマー停止と最後のメモリ回収チェック、
// (2) 外部入力ウォッチャー停止、(3) 二重出力ブリッジ停止。order 配列に呼ばれた順を記録して比較する。
describe('OpenTuiRuntime.shutdown', () => {
  it('clears the timer, reclaims, and tears the bridges down in order', async () => {
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      const performCheck = vi.fn(() => order.push('check'));
      const config = makeConfig({
        getMemoryPressureMonitor: () => ({ performCheck }),
        getInputFile: () => '/in.jsonl',
        getJsonFd: () => 5,
      });
      const runtime = OpenTuiRuntime.create({ config, version: '1' });
      runtime.startPressureMonitor();
      const watcherShutdown =
        mockState.watcherInstances[0]!.shutdown.mockImplementation(() =>
          order.push('watcher'),
        );
      const bridgeShutdown =
        mockState.bridgeInstances[0]!.shutdown.mockImplementation(async () => {
          order.push('bridge');
        });
      void watcherShutdown;
      void bridgeShutdown;

      await runtime.shutdown();
      // Advancing after shutdown must not resurrect the cleared interval.
      // shutdown 後に時間を進めても、停止済みのインターバルが再び動いてはならない。
      vi.advanceTimersByTime(60_000);

      // Final reclaim + watchers, in the declared order.
      // 最後の回収チェックとウォッチャー類の停止が、宣言された順序で行われる。
      expect(order).toEqual(['check', 'watcher', 'bridge']);
      // Only the shutdown reclaim ran; the interval was cleared.
      // 呼ばれたのは shutdown 時の回収 1 回だけで、インターバルは解除されている。
      expect(performCheck).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
