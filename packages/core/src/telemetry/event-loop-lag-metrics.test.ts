/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type {
  Meter,
  ObservableGauge,
  ObservableResult,
} from '@opentelemetry/api';

// 【補足】このファイルの役割: event-loop-lag-metrics.ts の単体テスト。
// イベントループ遅延（event loop lag: Node.js の単一スレッドが重い同期処理で塞がれ、タイマーや I/O の
// コールバックが予定より遅れて実行される時間）を、OTel の ObservableGauge として公開する仕組みを検証する。
// - デーモン（qwen serve）用 'qwen-code.daemon.event_loop.lag' と ACP エージェント用
//   'qwen-code.acp.event_loop.lag' の 2 種類がある。
// - 呼び出し元: packages/cli/src/serve/run-qwen-serve.ts, packages/cli/src/serve/core-runtime.ts,
//   packages/cli/src/acp-integration/acpAgent.ts。値そのものは event-loop-lag.ts のモニターが計測する。

// 【補足】ゲージのコールバックを gaugeCallbacks に溜め、テストから直接呼べるようにする OTel API のモック。
const gaugeCallbacks: Array<(result: ObservableResult) => void> = [];
const mockObservableGaugeAddCallback = vi.fn(
  (cb: (result: ObservableResult) => void) => {
    gaugeCallbacks.push(cb);
  },
);
const mockCreateObservableGaugeFn: Mock<
  (name: string, options?: unknown) => ObservableGauge
> = vi.fn().mockReturnValue({
  addCallback: mockObservableGaugeAddCallback,
});

const mockMeterInstance: Meter = {
  createObservableGauge: mockCreateObservableGaugeFn,
} as Partial<Meter> as Meter;

vi.mock('@opentelemetry/api', () => ({
  metrics: {
    getMeter: vi.fn().mockReturnValue(mockMeterInstance),
  },
  ValueType: {
    DOUBLE: 2,
  },
  diag: {
    setLogger: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

describe('event loop lag metrics', () => {
  let registerDaemonEventLoopLagGauge: typeof import('./event-loop-lag-metrics.js').registerDaemonEventLoopLagGauge;
  let registerAcpEventLoopLagGauge: typeof import('./event-loop-lag-metrics.js').registerAcpEventLoopLagGauge;

  // 【補足】「同じ役割のゲージは 1 回だけ登録」という状態をモジュール内で持つため、
  // テストごとにモジュールを読み込み直して状態をリセットする。
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    gaugeCallbacks.length = 0;
    const mod = await import('./event-loop-lag-metrics.js');
    registerDaemonEventLoopLagGauge = mod.registerDaemonEventLoopLagGauge;
    registerAcpEventLoopLagGauge = mod.registerAcpEventLoopLagGauge;
  });

  // 【補足】メトリクス名と単位（ms）が仕様どおりであることを確認する。
  it('registers daemon and ACP event loop lag gauges', () => {
    registerDaemonEventLoopLagGauge(() => ({
      meanMs: 1,
      p50Ms: 2,
      p99Ms: 3,
      maxMs: 4,
    }));
    registerAcpEventLoopLagGauge(() => ({
      meanMs: 5,
      p50Ms: 6,
      p99Ms: 7,
      maxMs: 8,
    }));

    expect(mockCreateObservableGaugeFn).toHaveBeenCalledWith(
      'qwen-code.daemon.event_loop.lag',
      expect.objectContaining({ unit: 'ms' }),
    );
    expect(mockCreateObservableGaugeFn).toHaveBeenCalledWith(
      'qwen-code.acp.event_loop.lag',
      expect.objectContaining({ unit: 'ms' }),
    );
  });

  // 【補足】1 つのゲージで平均・中央値（p50）・99 パーセンタイル（p99）・最大値を、stat 属性で区別して報告する。
  it('observes all four stats with stat attributes', () => {
    registerDaemonEventLoopLagGauge(() => ({
      meanMs: 1,
      p50Ms: 2,
      p99Ms: 3,
      maxMs: 4,
    }));
    const result = { observe: vi.fn() };

    gaugeCallbacks[0]!(result as unknown as ObservableResult);

    expect(result.observe).toHaveBeenCalledWith(1, { stat: 'mean' });
    expect(result.observe).toHaveBeenCalledWith(2, { stat: 'p50' });
    expect(result.observe).toHaveBeenCalledWith(3, { stat: 'p99' });
    expect(result.observe).toHaveBeenCalledWith(4, { stat: 'max' });
  });

  // 【補足】同じ役割（ACP）を 2 回登録しても、ゲージは 1 つしか作られない（二重計上の防止）。
  it('does not re-register the same process role twice', () => {
    registerAcpEventLoopLagGauge(() => ({
      meanMs: 1,
      p50Ms: 1,
      p99Ms: 1,
      maxMs: 1,
    }));
    registerAcpEventLoopLagGauge(() => ({
      meanMs: 2,
      p50Ms: 2,
      p99Ms: 2,
      maxMs: 2,
    }));

    expect(mockCreateObservableGaugeFn).toHaveBeenCalledTimes(1);
  });

  // 【補足】値の取得関数が例外を投げても、メトリクス収集側に例外を漏らさない。
  it('swallows snapshot errors from observable callbacks', () => {
    registerDaemonEventLoopLagGauge(() => {
      throw new Error('snapshot failed');
    });

    expect(() =>
      gaugeCallbacks[0]!({ observe: vi.fn() } as unknown as ObservableResult),
    ).not.toThrow();
  });
});
