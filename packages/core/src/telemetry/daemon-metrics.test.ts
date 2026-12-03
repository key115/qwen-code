/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import type {
  Counter,
  Meter,
  Attributes,
  Context,
  Histogram,
  ObservableGauge,
  ObservableResult,
} from '@opentelemetry/api';

// 【補足】このファイルの役割: daemon-metrics.ts（`qwen serve` で起動するデーモン＝HTTP サーバー型の
// 常駐プロセスが出す OpenTelemetry メトリクス）の単体テスト。
// - 計測項目: HTTP リクエスト数・所要時間、プロンプトの待ち時間・処理時間、セッション/チャネルの
//   ライフサイクル、ブリッジのエラー種別、キャンセル数、パイプのメッセージサイズ、各種ゲージ。
// - 記録関数は packages/cli/src/serve/ 配下（server/telemetry.ts, core-runtime.ts, run-qwen-serve.ts）から呼ばれる。
// - 実際の OTel SDK は使わず、@opentelemetry/api をモックして「どの名前・属性で記録されたか」だけを検証する。

// 【補足】ここから下は OTel API のモック群。
// - Counter（増え続ける回数）の add()、Histogram（値の分布）の record() を vi.fn() に差し替える。
// - Mock<(...) => void> は「この関数シグネチャを持つモック」という型指定（ジェネリクス）。
// - ObservableGauge（観測時に現在値を読みに来るゲージ）は addCallback() で登録されたコールバックを
//   gaugeCallbacks に溜め、テストから手動で呼び出せるようにしている。
const mockCounterAddFn: Mock<
  (value: number, attributes?: Attributes, context?: Context) => void
> = vi.fn();
const mockHistogramRecordFn: Mock<
  (value: number, attributes?: Attributes, context?: Context) => void
> = vi.fn();

const mockCreateCounterFn: Mock<(name: string, options?: unknown) => Counter> =
  vi.fn();
const mockCreateHistogramFn: Mock<
  (name: string, options?: unknown) => Histogram
> = vi.fn();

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

// 【補足】`as Partial<Counter> as Counter` は「必要なメソッドだけ持つオブジェクトを Counter 型として扱う」二段キャスト。
// 直接 `as Counter` とすると不足プロパティで型エラーになるため、一度 Partial（全プロパティ省略可）を経由する。
const mockCounterInstance: Counter = {
  add: mockCounterAddFn,
} as Partial<Counter> as Counter;

const mockHistogramInstance: Histogram = {
  record: mockHistogramRecordFn,
} as Partial<Histogram> as Histogram;

const mockMeterInstance: Meter = {
  createCounter: mockCreateCounterFn.mockReturnValue(mockCounterInstance),
  createHistogram: mockCreateHistogramFn.mockReturnValue(mockHistogramInstance),
  createObservableGauge: mockCreateObservableGaugeFn,
} as Partial<Meter> as Meter;

// 【補足】vi.mock はモジュール読み込みを差し替える仕組みで、ファイル先頭へ自動的に巻き上げ（hoist）られる。
// daemon-metrics.ts が metrics.getMeter() を呼ぶと上のモック Meter が返る。diag（OTel の診断ログ）も無効化する。
vi.mock('@opentelemetry/api', () => ({
  metrics: {
    getMeter: vi.fn().mockReturnValue(mockMeterInstance),
  },
  ValueType: {
    INT: 1,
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

describe('Daemon Metrics', () => {
  let dm: typeof import('./daemon-metrics.js');

  // 【補足】daemon-metrics.ts は「初期化済みか」をモジュール内の変数で持つため、
  // vi.resetModules() でモジュールキャッシュを捨て、毎回 import し直して未初期化状態から始める。
  // 動的 import（await import(...)）を使うのはこのためで、`typeof import(...)` はそのモジュールの型。
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    gaugeCallbacks.length = 0;

    mockCreateCounterFn.mockReturnValue(mockCounterInstance);
    mockCreateHistogramFn.mockReturnValue(mockHistogramInstance);

    dm = await import('./daemon-metrics.js');
  });

  /** Initializes the instruments, then forgets any add/record calls so far. （計測器を初期化し、それまでの add/record 呼び出し記録を消す） */
  function initialize() {
    dm.initializeDaemonMetrics();
    mockCounterAddFn.mockClear();
    mockHistogramRecordFn.mockClear();
  }

  /** Feeds every registered gauge callback one shared result. （登録済みのゲージコールバックすべてに、共有の結果オブジェクトを 1 つ渡して呼ぶ） */
  function runGaugeCallbacks() {
    const mockResult = { observe: vi.fn() };
    for (const cb of gaugeCallbacks) {
      cb(mockResult as unknown as ObservableResult);
    }
    return mockResult;
  }

  // 【補足】メトリクス名・単位（ms, By=バイト）が仕様どおりに作られること、2 回目の初期化で二重登録しないことを確認する。
  // メトリクス名はダッシュボードやアラートが参照するので、変わると監視が壊れる。
  describe('initializeDaemonMetrics', () => {
    it('creates counters and histograms', () => {
      dm.initializeDaemonMetrics();

      expect(mockCreateCounterFn).toHaveBeenCalledWith(
        'qwen-code.daemon.http.request.count',
        expect.objectContaining({ description: expect.any(String) }),
      );
      expect(mockCreateHistogramFn).toHaveBeenCalledWith(
        'qwen-code.daemon.http.request.duration',
        expect.objectContaining({ unit: 'ms' }),
      );
      expect(mockCreateHistogramFn).toHaveBeenCalledWith(
        'qwen-code.daemon.prompt.queue_wait',
        expect.objectContaining({ unit: 'ms' }),
      );
      expect(mockCreateHistogramFn).toHaveBeenCalledWith(
        'qwen-code.daemon.prompt.duration',
        expect.objectContaining({ unit: 'ms' }),
      );
      expect(mockCreateHistogramFn).toHaveBeenCalledWith(
        'qwen-code.daemon.pipe.message_bytes',
        expect.objectContaining({ unit: 'By' }),
      );
      for (const name of [
        'qwen-code.daemon.session.lifecycle',
        'qwen-code.daemon.channel.lifecycle',
        'qwen-code.daemon.bridge.error.count',
        'qwen-code.daemon.cancel.count',
      ]) {
        expect(mockCreateCounterFn).toHaveBeenCalledWith(
          name,
          expect.any(Object),
        );
      }
    });

    it('does not re-initialize on second call', () => {
      dm.initializeDaemonMetrics();
      const callCount = mockCreateCounterFn.mock.calls.length;
      dm.initializeDaemonMetrics();
      expect(mockCreateCounterFn.mock.calls.length).toBe(callCount);
    });
  });

  // 【補足】テレメトリ無効時など初期化前に記録関数が呼ばれても、例外を出さず何もしないことを確認する。
  describe('recording functions before initialization', () => {
    it('are no-ops before init', () => {
      dm.recordDaemonHttpRequest(100, 'POST /session/:id/prompt', 200);
      dm.recordDaemonSessionLifecycle('spawn');
      dm.recordDaemonCancel();
      dm.recordDaemonPipeMessage('inbound', 1024);
      expect(mockCounterAddFn).not.toHaveBeenCalled();
      expect(mockHistogramRecordFn).not.toHaveBeenCalled();
    });
  });

  // 【補足】HTTP リクエストの記録。カウンターにはステータスを '2xx' のようなクラスにまとめて付け、
  // ヒストグラムには route と runtime_path（リクエスト時にランタイムを起動したか等。既定 'none'）を付ける。
  // ステータスコードや ID をそのまま属性にすると値の種類が爆発する（高カーディナリティ）ので、route は ':id' 形式。
  describe('recordDaemonHttpRequest', () => {
    it('records counter with status_class and histogram with route', () => {
      initialize();
      dm.recordDaemonHttpRequest(42, 'POST /session/:id/prompt', 201);

      expect(mockCounterAddFn).toHaveBeenCalledWith(1, {
        route: 'POST /session/:id/prompt',
        status_class: '2xx',
      });
      expect(mockHistogramRecordFn).toHaveBeenCalledWith(42, {
        route: 'POST /session/:id/prompt',
        runtime_path: 'none',
      });
    });

    it('adds the deferred runtime path to the duration histogram', () => {
      initialize();
      dm.recordDaemonHttpRequest(
        42,
        'POST /session',
        201,
        'started_on_request',
      );

      expect(mockHistogramRecordFn).toHaveBeenCalledWith(42, {
        route: 'POST /session',
        runtime_path: 'started_on_request',
      });
    });

    it('computes status_class correctly for 4xx and 5xx', () => {
      initialize();

      dm.recordDaemonHttpRequest(10, 'DELETE /session/:id', 404);
      expect(mockCounterAddFn).toHaveBeenCalledWith(1, {
        route: 'DELETE /session/:id',
        status_class: '4xx',
      });

      mockCounterAddFn.mockClear();
      dm.recordDaemonHttpRequest(5, 'POST /session', 500);
      expect(mockCounterAddFn).toHaveBeenCalledWith(1, {
        route: 'POST /session',
        status_class: '5xx',
      });
    });
  });

  describe('recordDaemonSessionLifecycle', () => {
    it('records with action attribute', () => {
      initialize();
      dm.recordDaemonSessionLifecycle('spawn');
      expect(mockCounterAddFn).toHaveBeenCalledWith(1, { action: 'spawn' });
    });
  });

  // 【補足】チャネル（デーモンと子プロセス間の通信路）の開始/終了。expected は「想定どおりの終了か」で、未指定なら属性自体を付けない。
  describe('recordDaemonChannelLifecycle', () => {
    it('records with action and expected attributes', () => {
      initialize();
      dm.recordDaemonChannelLifecycle('exit', false);
      expect(mockCounterAddFn).toHaveBeenCalledWith(1, {
        action: 'exit',
        expected: false,
      });
    });

    it('omits expected when undefined', () => {
      initialize();
      dm.recordDaemonChannelLifecycle('spawn');
      expect(mockCounterAddFn).toHaveBeenCalledWith(1, { action: 'spawn' });
    });
  });

  describe('recordDaemonPromptQueueWait', () => {
    it('records histogram value', () => {
      initialize();
      dm.recordDaemonPromptQueueWait(150);
      expect(mockHistogramRecordFn).toHaveBeenCalledWith(150);
    });
  });

  describe('recordDaemonPromptDuration', () => {
    it('records histogram value', () => {
      initialize();
      dm.recordDaemonPromptDuration(5000);
      expect(mockHistogramRecordFn).toHaveBeenCalledWith(5000);
    });
  });

  // 【補足】ブリッジ（デーモンとエージェント実行部の橋渡し）のエラーを error_type 属性付きで数える。
  // 既知のエラー名だけをそのまま使い、それ以外や Error 以外の throw 値は 'unknown' にまとめる
  // （任意の文字列を属性にすると種類が無制限に増えるため）。
  describe('recordDaemonBridgeError', () => {
    const recordErrorNamed = (name: string, message: string) => {
      const err = new Error(message);
      err.name = name;
      dm.recordDaemonBridgeError(err);
    };

    it('normalizes known error types', () => {
      initialize();
      recordErrorNamed('SessionNotFoundError', 'not found');
      expect(mockCounterAddFn).toHaveBeenCalledWith(1, {
        error_type: 'SessionNotFoundError',
      });
    });

    it.each(['SessionRestoreTimeoutError', 'BridgeChannelQuarantinedError'])(
      'keeps %s a distinct label rather than "unknown"',
      (name) => {
        // These are the restore-timeout 504 and cleanup-quarantine 503 classes.
        // Dropping either from the known set silently collapses them into
        // `unknown`, which is exactly the signal the restore work adds them for.
        //
        // 日本語
        // これらはセッション復元タイムアウト（HTTP 504）と、後始末中の隔離（quarantine、HTTP 503）のエラー種別。
        // どちらかを既知リストから外すと黙って `unknown` にまとめられてしまうが、
        // それはまさに復元機能の作業でこれらを追加して区別したかったシグナルそのもの。
        initialize();
        recordErrorNamed(name, 'restore lifecycle');
        expect(mockCounterAddFn).toHaveBeenCalledWith(1, { error_type: name });
      },
    );

    it('normalizes unknown error types to "unknown"', () => {
      initialize();
      recordErrorNamed('RandomCustomError', 'something');
      expect(mockCounterAddFn).toHaveBeenCalledWith(1, {
        error_type: 'unknown',
      });
    });

    it('handles non-Error throws', () => {
      initialize();
      dm.recordDaemonBridgeError('string error');
      expect(mockCounterAddFn).toHaveBeenCalledWith(1, {
        error_type: 'unknown',
      });
    });
  });

  describe('recordDaemonCancel', () => {
    it('increments counter', () => {
      initialize();
      dm.recordDaemonCancel();
      expect(mockCounterAddFn).toHaveBeenCalledWith(1);
    });
  });

  describe('recordDaemonPipeMessage', () => {
    it('records pipe message bytes with direction', () => {
      initialize();
      dm.recordDaemonPipeMessage('outbound', 2048);
      expect(mockHistogramRecordFn).toHaveBeenCalledWith(2048, {
        direction: 'outbound',
      });
    });
  });

  // 【補足】ゲージ（アクティブなセッション数・SSE 接続数・ヒープ使用量）は、メトリクス収集のたびに
  // 呼び出し側が渡した getter 関数で現在値を読む方式。登録が 1 回だけであることと、
  // getter が例外を投げてもコールバックが握りつぶす（メトリクス収集がデーモンを落とさない）ことを確認する。
  describe('registerDaemonGaugeCallbacks', () => {
    it('creates 3 observable gauges', () => {
      dm.registerDaemonGaugeCallbacks({
        sessionCount: () => 5,
        sseCount: () => 3,
        heapUsed: () => 100_000_000,
      });

      expect(mockCreateObservableGaugeFn).toHaveBeenCalledTimes(3);
      expect(mockCreateObservableGaugeFn).toHaveBeenCalledWith(
        'qwen-code.daemon.session.active',
        expect.any(Object),
      );
      expect(mockCreateObservableGaugeFn).toHaveBeenCalledWith(
        'qwen-code.daemon.sse.active',
        expect.any(Object),
      );
      expect(mockCreateObservableGaugeFn).toHaveBeenCalledWith(
        'qwen-code.daemon.process.heap_used',
        expect.objectContaining({ unit: 'bytes' }),
      );
    });

    it('gauge callbacks invoke the provided getters', () => {
      const sessionCount = vi.fn().mockReturnValue(7);
      const sseCount = vi.fn().mockReturnValue(2);
      const heapUsed = vi.fn().mockReturnValue(50_000_000);

      dm.registerDaemonGaugeCallbacks({ sessionCount, sseCount, heapUsed });

      const mockResult = runGaugeCallbacks();

      expect(sessionCount).toHaveBeenCalled();
      expect(sseCount).toHaveBeenCalled();
      expect(heapUsed).toHaveBeenCalled();
      expect(mockResult.observe).toHaveBeenCalledWith(7);
      expect(mockResult.observe).toHaveBeenCalledWith(2);
      expect(mockResult.observe).toHaveBeenCalledWith(50_000_000);
    });

    it('does not re-register on second call', () => {
      dm.registerDaemonGaugeCallbacks({
        sessionCount: () => 1,
        sseCount: () => 0,
        heapUsed: () => 0,
      });
      const callCount = mockCreateObservableGaugeFn.mock.calls.length;
      dm.registerDaemonGaugeCallbacks({
        sessionCount: () => 2,
        sseCount: () => 0,
        heapUsed: () => 0,
      });
      expect(mockCreateObservableGaugeFn.mock.calls.length).toBe(callCount);
    });

    it('gauge callbacks swallow exceptions', () => {
      dm.registerDaemonGaugeCallbacks({
        sessionCount: () => {
          throw new Error('boom');
        },
        sseCount: () => 0,
        heapUsed: () => 0,
      });

      expect(runGaugeCallbacks).not.toThrow();
    });
  });
});
