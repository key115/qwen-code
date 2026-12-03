/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: metrics.ts（OpenTelemetry のメトリクス＝カウンター/ヒストグラムの生成と記録）の単体テスト。
// metrics.ts の initializeMetrics() は SDK 初期化（sdk-impl.ts）から呼ばれて計器（instrument）を作り、
// record*Metrics() 系関数は loggers.ts などから呼ばれて値を記録する。
// @opentelemetry/api をモックし、Meter が返すカウンター/ヒストグラムの add()/record() に
// 「どの値が・どの属性（attributes）付きで」渡されたかを検証する。
// 重要な観点は「カーディナリティ（cardinality）」: 属性値の種類が増えるほど時系列（time series）が増え、
// 監視基盤のコストや性能を圧迫するため、call_id や session.id などの高カーディナリティ属性は既定で付けない。
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import type {
  Counter,
  Meter,
  Attributes,
  Context,
  Histogram,
} from '@opentelemetry/api';
import type { Config } from '../config/config.js';
import {
  FileOperation,
  MemoryMetricType,
  ToolExecutionPhase,
  ApiRequestPhase,
} from './metrics.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { ToolResultSizeEvent, type GoalStateEvent } from './types.js';

// 【補足】Counter.add() / Histogram.record() の呼び出しを記録するモック関数。
// 全カウンター・全ヒストグラムがこの同じ関数を共有するので、どの計器から呼ばれたかは区別せず値と属性だけを検証する。
const mockCounterAddFn: Mock<
  (value: number, attributes?: Attributes, context?: Context) => void
> = vi.fn();
const mockHistogramRecordFn: Mock<
  (value: number, attributes?: Attributes, context?: Context) => void
> = vi.fn();

// 【補足】Meter.createCounter() / createHistogram() のモック。どの名前の計器が作られたかを検証できる。
const mockCreateCounterFn: Mock<(name: string, options?: unknown) => Counter> =
  vi.fn();
const mockCreateHistogramFn: Mock<
  (name: string, options?: unknown) => Histogram
> = vi.fn();

const mockCounterInstance: Counter = {
  add: mockCounterAddFn,
} as Partial<Counter> as Counter;

const mockHistogramInstance: Histogram = {
  record: mockHistogramRecordFn,
} as Partial<Histogram> as Histogram;

// 【補足】`as Partial<Meter> as Meter` は、必要なメソッドだけ持つオブジェクトを Meter 型として扱うための二段キャスト
// （TypeScript は構造的型付けなので、足りないメンバーがあると直接 as できない場合がある）。
const mockMeterInstance: Meter = {
  createCounter: mockCreateCounterFn.mockReturnValue(mockCounterInstance),
  createHistogram: mockCreateHistogramFn.mockReturnValue(mockHistogramInstance),
} as Partial<Meter> as Meter;

// 【補足】@opentelemetry/api の代替モジュールを作るファクトリ。metrics.getMeter() / ValueType / diag だけを用意する。
function originalOtelMockFactory() {
  return {
    metrics: {
      getMeter: vi.fn(),
    },
    ValueType: { INT: 1, DOUBLE: 2 },
    diag: { setLogger: vi.fn(), warn: vi.fn() },
  } as const;
}

// 【補足】自動モック（automock）。実際の差し替え内容は beforeEach 内の vi.doMock() で毎回与え直す。
vi.mock('@opentelemetry/api');

// 【補足】最小限の Config モック。session.id をメトリクス属性に含めない（既定）設定にしている。
const mockConfig = {
  getSessionId: () => 'test-session-id',
  getTelemetryEnabled: () => true,
  getTelemetryMetricsIncludeSessionId: () => false,
} as unknown as Config;

/** Expects exactly `calls`, in order, as [value, attributes] pairs. （`calls` が [値, 属性] の組として、この順番で、過不足なく呼ばれたことを確認する） */
const expectCalls = (mock: Mock, calls: Array<[number, Attributes]>) => {
  expect(mock).toHaveBeenCalledTimes(calls.length);
  calls.forEach(([value, attrs], i) =>
    expect(mock).toHaveBeenNthCalledWith(i + 1, value, attrs),
  );
};

describe('Telemetry Metrics', () => {
  // Fresh module per case (vi.resetModules), so its instruments start unset.
  // テストごとに新しいモジュールを読み込む（vi.resetModules）ので、計器は未初期化の状態から始まる。
  // 【補足】metrics.ts は計器をモジュールレベル変数に保持するため、前のテストの初期化状態を持ち越さないようにしている。
  // `typeof import('./metrics.js')` は「動的 import したモジュールの型」を表す TypeScript の書き方。
  let m: typeof import('./metrics.js');

  // 【補足】各テスト前に: モジュールキャッシュを破棄 → @opentelemetry/api を差し替え → metrics.js を読み直し → モックの呼び出し履歴をクリア。
  beforeEach(async () => {
    vi.resetModules();
    vi.doMock('@opentelemetry/api', () => {
      const actualApi = originalOtelMockFactory();
      (actualApi.metrics.getMeter as Mock).mockReturnValue(mockMeterInstance);
      return actualApi;
    });

    m = await import('./metrics.js');

    const otelApiModule = await import('@opentelemetry/api');

    mockCounterAddFn.mockClear();
    mockCreateCounterFn.mockClear();
    mockCreateHistogramFn.mockClear();
    mockHistogramRecordFn.mockClear();
    (otelApiModule.metrics.getMeter as Mock).mockClear();

    (otelApiModule.metrics.getMeter as Mock).mockReturnValue(mockMeterInstance);
    mockCreateCounterFn.mockReturnValue(mockCounterInstance);
    mockCreateHistogramFn.mockReturnValue(mockHistogramInstance);
  });

  /** Initializes metrics, then forgets the instrument calls that made. （メトリクスを初期化し、その過程で発生した計器呼び出し（セッション数カウント等）を履歴から消す） */
  const init = <C extends Config>(config: C = mockConfig as C): C => {
    m.initializeMetrics(config);
    mockCounterAddFn.mockClear();
    mockHistogramRecordFn.mockClear();
    return config;
  };

  /** On fresh metrics, `record(mockConfig, value, attrs)` records `expected`. （初期化直後に `record(mockConfig, value, attrs)` を呼ぶと、ヒストグラムに `expected` 属性で記録されることを確認する） */
  const expectHistogram = <A>(
    record: (config: Config, value: number, attrs: A) => void,
    value: number,
    attrs: NoInfer<A>,
    expected: Attributes = attrs as Attributes,
  ) => {
    init();
    record(mockConfig, value, attrs);
    expect(mockHistogramRecordFn).toHaveBeenCalledWith(value, expected);
  };

  // 【補足】ツール結果サイズのメトリクスは 4 つの値（raw 等の phase 別）をヒストグラムに記録するが、
  // call_id や session.id のような呼び出し・セッションごとに異なる属性は既定では付けない（時系列の爆発を防ぐ）。
  it('records raw/injected size without call/session cardinality by default', () => {
    init();
    m.recordToolResultSizeMetrics(
      mockConfig,
      new ToolResultSizeEvent(
        'shell',
        'native',
        'injection',
        100,
        20,
        25,
        5,
        true,
        20,
        'batch',
        'private-call',
        'private-prompt',
      ),
    );
    expect(mockHistogramRecordFn).toHaveBeenCalledTimes(4);
    expect(mockHistogramRecordFn).toHaveBeenCalledWith(100, {
      function_name: 'shell',
      tool_type: 'native',
      truncated: true,
      phase: 'raw',
    });
    for (const [, attrs] of mockHistogramRecordFn.mock.calls) {
      expect(attrs).not.toHaveProperty('call_id');
      expect(attrs).not.toHaveProperty('session.id');
    }
  });

  // 【補足】ツール呼び出し回数カウンターと所要時間ヒストグラムの記録。
  describe('recordToolCallMetrics', () => {
    const config = makeFakeConfig({ sessionId: 'test-session-id' });

    // 【補足】status（成功/エラー/キャンセル等の最終状態）はカウンターの属性にだけ付け、所要時間ヒストグラムには function_name だけを付ける。
    it('records an explicit terminal status only on the counter', () => {
      m.initializeMetrics(config);
      const attrs = {
        function_name: 'read_file',
        success: false,
        status: 'cancelled',
        tool_type: 'native',
      } as const;

      m.recordToolCallMetrics(config, 25, attrs);

      expect(mockCounterAddFn).toHaveBeenCalledWith(1, attrs);
      expect(mockHistogramRecordFn).toHaveBeenCalledWith(25, {
        function_name: 'read_file',
      });
    });

    // 【補足】status を渡さない古い呼び出し元のために、success: false から status: 'error' を補完する（後方互換）。
    it('derives status from success for legacy callers', () => {
      m.initializeMetrics(config);

      m.recordToolCallMetrics(config, 10, {
        function_name: 'legacy_tool',
        success: false,
      });

      expect(mockCounterAddFn).toHaveBeenCalledWith(1, {
        function_name: 'legacy_tool',
        success: false,
        status: 'error',
      });
    });
  });

  // 【補足】会話履歴の圧縮（コンテキストウィンドウ節約のための要約）のメトリクス。圧縮前後のトークン数を属性に持つ。
  describe('recordChatCompressionMetrics', () => {
    const tokens = { tokens_after: 100, tokens_before: 200 };

    // 【補足】initializeMetrics() 前（テレメトリ無効時など）は何も記録しない。
    it('does not record metrics if not initialized', () => {
      m.recordChatCompressionMetrics(makeFakeConfig({}), tokens);

      expect(mockCounterAddFn).not.toHaveBeenCalled();
    });

    // 【補足】初期化後は tokens_before / tokens_after を属性としてカウンターに 1 加算する。
    it('records token compression with the correct attributes', () => {
      const config = makeFakeConfig({ sessionId: 'test-session-id' });
      m.initializeMetrics(config);

      m.recordChatCompressionMetrics(config, tokens);

      expect(mockCounterAddFn).toHaveBeenCalledWith(1, tokens);
    });
  });

  // 【補足】メモリー想起（memory recall: 保存済みメモから関連文書を選んでプロンプトに含める処理）のメトリクス。
  describe('recordMemoryRecallMetrics', () => {
    // 【補足】selector_skipped は実験用の属性。呼び出し元が指定しない限り属性に含めないこと。docs_selected は属性ではなく値側に使われる。
    it('omits the selector_skipped dimension unless the caller sets it', () => {
      init();

      m.recordMemoryRecallMetrics(mockConfig, 42, {
        strategy: 'heuristic',
        docs_selected: 1,
      });
      m.recordMemoryRecallMetrics(mockConfig, 7, {
        strategy: 'heuristic',
        docs_selected: 0,
        selector_skipped: true,
      });

      // An existing series must not gain the dimension — not even as a
      // constant `false` — or every deployment with the experiment off
      // splits the time series. Exact-attribute assertions, since a spy on
      // this public API is what replaces it for logger-level tests.
      // 既存の時系列にこの次元（dimension＝属性キー）を追加してはならない — 定数の `false` としてでも駄目。
      // そうすると実験を無効にしている全環境で時系列が分裂してしまう。ロガー単位のテストではこの公開 API への
      // スパイが代役になるので、ここでは属性を完全一致で検証する。
      expectCalls(mockCounterAddFn, [
        [1, { strategy: 'heuristic' }],
        [1, { strategy: 'heuristic', selector_skipped: true }],
      ]);
      expectCalls(mockHistogramRecordFn, [
        [42, { strategy: 'heuristic' }],
        [7, { strategy: 'heuristic', selector_skipped: true }],
      ]);
    });

    // 【補足】明示的に false を渡した場合は属性として残すこと（実験の対照群として区別するため）。
    it('keeps an explicit selector_skipped: false as the control series', () => {
      // The ablation's control arm: with the experiment on, a recall whose
      // selector ran must carry the dimension set to false — a truthiness
      // check would drop it and mix the control series into the
      // no-dimension (experiment-off) one.
      // アブレーション実験（ablation: 機能を外して効果を測る実験）の対照群: 実験有効時にセレクターが実行された想起は
      // この次元を false として持たなければならない。真偽値判定（truthiness check）で書くと false が落ちてしまい、
      // 対照群の系列が「次元なし（実験無効）」の系列に混ざってしまう。
      init();

      m.recordMemoryRecallMetrics(mockConfig, 9, {
        strategy: 'heuristic',
        docs_selected: 1,
        selector_skipped: false,
      });

      expectCalls(mockCounterAddFn, [
        [1, { strategy: 'heuristic', selector_skipped: false }],
      ]);
      expectCalls(mockHistogramRecordFn, [
        [9, { strategy: 'heuristic', selector_skipped: false }],
      ]);
    });
  });

  // 【補足】Goal（長時間タスクの目標）の状態遷移メトリクス。遷移回数カウンターと、
  // 終了系の遷移（complete / blocked / usage_limited）でのみ記録するトークン消費量・ターン数ヒストグラムを検証する。
  describe('recordGoalStateMetrics', () => {
    // 【補足】ヒストグラムを名前ごとに区別して検証するため、createHistogram をフックして名前→record スパイの Map を作る。
    // （各スパイは共通の mockHistogramRecordFn にも転送するので、全体の呼び出し有無も確認できる）
    const histogramSpies = new Map<string, Mock>();
    beforeEach(() => {
      histogramSpies.clear();
      mockCreateHistogramFn.mockImplementation((name: string) => {
        const record = vi.fn((...args: Parameters<Histogram['record']>) =>
          mockHistogramRecordFn(...args),
        );
        histogramSpies.set(name, record);
        return { record } as Histogram;
      });
    });

    // 【補足】GoalStateEvent の既定値を持つファクトリ。fields で必要な項目だけ上書きする。
    const goalEvent = (fields: Partial<GoalStateEvent>): GoalStateEvent => ({
      'event.name': 'goal_state',
      'event.timestamp': '2025-01-01T00:00:00.000Z',
      cause: 'create',
      goal_id: 'g-1',
      revision: 1,
      ...fields,
    });
    const tokensHistogram = () =>
      histogramSpies.get('qwen-code.goal.tokens_used');
    const turnsHistogram = () =>
      histogramSpies.get('qwen-code.goal.turn_count');

    // 【補足】初期化前は何も記録しない。
    it('records nothing before metrics are initialized', () => {
      m.recordGoalStateMetrics(
        makeFakeConfig({}),
        goalEvent({ cause: 'complete', tokens_used: 10, turn_count: 1 }),
      );

      expect(mockCounterAddFn).not.toHaveBeenCalled();
      expect(mockHistogramRecordFn).not.toHaveBeenCalled();
    });

    // 【補足】初期化時に Goal 用のカウンターと 2 つのヒストグラムが、単位とバケット境界（explicitBucketBoundaries）付きで登録される。
    // バケット境界は分布を集計する区切り値で、大規模な Goal（数億トークン）まで扱えるよう広く取っている。
    it('registers the Goal counter and histograms', () => {
      m.initializeMetrics(makeFakeConfig({}));

      expect(mockCreateCounterFn).toHaveBeenCalledWith(
        'qwen-code.goal.transition.count',
        expect.anything(),
      );
      expect(mockCreateHistogramFn).toHaveBeenCalledWith(
        'qwen-code.goal.tokens_used',
        expect.objectContaining({
          unit: '{token}',
          advice: {
            explicitBucketBoundaries: [
              1_000, 10_000, 100_000, 500_000, 1_000_000, 5_000_000, 10_000_000,
              30_000_000, 100_000_000, 300_000_000, 600_000_000,
            ],
          },
        }),
      );
      expect(mockCreateHistogramFn).toHaveBeenCalledWith(
        'qwen-code.goal.turn_count',
        expect.objectContaining({
          unit: '{turn}',
          advice: {
            explicitBucketBoundaries: [
              1, 5, 10, 25, 50, 100, 250, 500, 1_000, 5_000, 10_000, 25_000,
              50_000,
            ],
          },
        }),
      );
    });

    // 【補足】遷移カウンターの属性は cause と status のような種類が限られた値だけ。
    it('counts a transition by its bounded attributes only', () => {
      // Goal id and revision are per-Goal; on a metric each Goal would open a
      // new time series.
      // Goal id と revision は Goal ごとに異なる値なので、メトリクスの属性にすると Goal ごとに新しい時系列ができてしまう。
      const config = init(makeFakeConfig({ sessionId: 'test-session-id' }));

      m.recordGoalStateMetrics(
        config,
        goalEvent({
          cause: 'pause',
          status: 'paused',
          turn_count: 3,
          tokens_used: 500,
        }),
      );

      expect(mockCounterAddFn).toHaveBeenCalledWith(1, {
        cause: 'pause',
        status: 'paused',
      });
      // A pause is not an outcome, so nothing is recorded as spend.
      // 一時停止（pause）は結果（outcome）ではないので、消費量としては何も記録しない。
      expect(mockHistogramRecordFn).not.toHaveBeenCalled();
    });

    // 【補足】it.each はパラメーター化テスト（JUnit の @ParameterizedTest 相当）。%s に各値が入る。
    // 終了系の遷移ではトークン消費量とターン数をヒストグラムに記録する。usage_limited の場合は limit_kind 属性も付く。
    it.each(['complete', 'blocked', 'usage_limited'] as const)(
      'records spend and turns on %s',
      (cause) => {
        const config = init(makeFakeConfig({ sessionId: 'test-session-id' }));
        const limitAttributes =
          cause === 'usage_limited'
            ? { limit_kind: 'time_budget' as const }
            : {};

        m.recordGoalStateMetrics(
          config,
          goalEvent({
            cause,
            status: cause,
            ...limitAttributes,
            turn_count: 12,
            tokens_used: 45_000,
          }),
        );

        const attrs = { cause, ...limitAttributes };
        expect(mockCounterAddFn).toHaveBeenCalledWith(1, {
          ...attrs,
          status: cause,
        });
        expect(tokensHistogram()).toHaveBeenCalledWith(45_000, attrs);
        expect(turnsHistogram()).toHaveBeenCalledWith(12, attrs);
      },
    );

    // 【補足】終了系以外の遷移（作成・編集・一時停止・再開など）はカウンターだけを加算し、消費量ヒストグラムには記録しない。
    it.each([
      'create',
      'replace',
      'edit',
      'pause',
      'resume',
      'clear',
      'verifier_reject',
    ] as const)('records no outcome figure on %s', (cause) => {
      const config = init(makeFakeConfig({}));
      m.recordGoalStateMetrics(
        config,
        goalEvent({ cause, tokens_used: 45_000, turn_count: 12 }),
      );
      expect(mockCounterAddFn).toHaveBeenCalledWith(1, { cause });
      expect(mockHistogramRecordFn).not.toHaveBeenCalled();
    });

    // 【補足】再開された Goal が再び停止するたびに、その時点の累積値（差分ではない）をそのまま記録する。
    it('records cumulative observations on each stop of a resumed Goal', () => {
      const config = makeFakeConfig({});
      m.initializeMetrics(config);
      for (const [tokens_used, turn_count] of [
        [30_000_000, 2],
        [60_000_000, 4],
      ]) {
        m.recordGoalStateMetrics(
          config,
          goalEvent({
            cause: 'usage_limited',
            limit_kind: 'token_budget',
            tokens_used,
            turn_count,
          }),
        );
      }
      const attributes = { cause: 'usage_limited', limit_kind: 'token_budget' };
      expect(tokensHistogram()?.mock.calls).toEqual([
        [30_000_000, attributes],
        [60_000_000, attributes],
      ]);
      expect(turnsHistogram()?.mock.calls).toEqual([
        [2, attributes],
        [4, attributes],
      ]);
    });

    // 【補足】0 も有効な値として記録する（真偽値判定で 0 を落とさないことの確認）。
    it('records zero spend and turns on an outcome', () => {
      const config = makeFakeConfig({});
      m.initializeMetrics(config);

      m.recordGoalStateMetrics(
        config,
        goalEvent({
          cause: 'complete',
          status: 'complete',
          tokens_used: 0,
          turn_count: 0,
        }),
      );

      expectCalls(mockHistogramRecordFn, [
        [0, { cause: 'complete' }],
        [0, { cause: 'complete' }],
      ]);
    });
  });

  // 【補足】トークン使用量カウンター。type は input / output / thought（思考）/ cache の種別。
  describe('recordTokenUsageMetrics', () => {
    const input = { model: 'gemini-pro', type: 'input' } as const;

    it('should not record metrics if not initialized', () => {
      m.recordTokenUsageMetrics(mockConfig, 100, input);
      expect(mockCounterAddFn).not.toHaveBeenCalled();
    });

    // 【補足】init() を使わず直接初期化しているので、最初の [1, {}] は初期化時のセッション数カウンターの加算。
    it('should record token usage with the correct attributes', () => {
      m.initializeMetrics(mockConfig);
      m.recordTokenUsageMetrics(mockConfig, 100, input);
      expectCalls(mockCounterAddFn, [
        [1, {}],
        [100, { model: 'gemini-pro', type: 'input' }],
      ]);
    });

    // 【補足】トークン使用量を記録し、同じ値・属性でカウンターに加算されたことを確認するヘルパー。
    const expectTokens = (
      tokens: number,
      model: string,
      type: 'input' | 'output' | 'thought' | 'cache',
    ) => {
      m.recordTokenUsageMetrics(mockConfig, tokens, { model, type });
      expect(mockCounterAddFn).toHaveBeenCalledWith(tokens, { model, type });
    };

    it('should record token usage for different types', () => {
      init();
      expectTokens(50, 'gemini-pro', 'output');
      expectTokens(25, 'gemini-pro', 'thought');
      expectTokens(75, 'gemini-pro', 'cache');
    });

    it('should handle different models', () => {
      init();
      expectTokens(200, 'gemini-ultra', 'input');
    });
  });

  // 【補足】ツール実行結果カウンター（属性は実行状態とツール種別のみ）。
  describe('recordToolExecutionMetrics', () => {
    it('does not record before metrics are initialized', () => {
      m.recordToolExecutionMetrics(mockConfig, {
        execution_status: 'unknown',
        tool_type: 'native',
      });

      expect(mockCounterAddFn).not.toHaveBeenCalled();
    });

    // 【補足】専用カウンター qwen-code.tool.execution.count を使い、低カーディナリティの属性だけを付ける。
    it('uses a dedicated low-cardinality counter', () => {
      init();
      const attrs = { execution_status: 'error', tool_type: 'mcp' } as const;

      m.recordToolExecutionMetrics(mockConfig, attrs);

      expect(mockCreateCounterFn).toHaveBeenCalledWith(
        'qwen-code.tool.execution.count',
        expect.any(Object),
      );
      expect(mockCounterAddFn).toHaveBeenCalledWith(1, attrs);
    });

    // 【補足】session.id を含める設定をオプトインした場合だけ、共通属性として session.id がマージされる。
    it('merges common attributes when session id is opted in', () => {
      const configWithSession = init({
        ...mockConfig,
        getTelemetryMetricsIncludeSessionId: () => true,
      } as unknown as Config);

      m.recordToolExecutionMetrics(configWithSession, {
        execution_status: 'success',
        tool_type: 'native',
      });

      expect(mockCounterAddFn).toHaveBeenCalledWith(1, {
        'session.id': 'test-session-id',
        execution_status: 'success',
        tool_type: 'native',
      });
    });
  });

  // 【補足】ファイル操作（作成/読み取り/更新）のカウンター。
  describe('recordFileOperationMetric', () => {
    const created = {
      operation: FileOperation.CREATE,
      lines: 10,
      mimetype: 'text/plain',
      extension: 'txt',
    };

    it('should not record metrics if not initialized', () => {
      m.recordFileOperationMetric(mockConfig, created);
      expect(mockCounterAddFn).not.toHaveBeenCalled();
    });

    // 【補足】最初の [1, {}] は初期化時のセッション数カウンター。
    it('should record file creation with all attributes', () => {
      m.initializeMetrics(mockConfig);
      m.recordFileOperationMetric(mockConfig, created);

      expectCalls(mockCounterAddFn, [
        [1, {}],
        [1, { ...created }],
      ]);
    });

    // 'should record file operation without diffStat' was an exact duplicate
    // of the diffStat row below.
    // 'should record file operation without diffStat' は下の diffStat の行と完全に重複していたので削除した。
    // 【補足】以下の it.each は「渡した属性がそのままカウンターの属性になる」ことを複数パターンで確認する。
    it.each([
      [
        'should record file read with minimal attributes',
        { operation: FileOperation.READ },
      ],
      [
        'should record file update with some attributes',
        { operation: FileOperation.UPDATE, mimetype: 'application/javascript' },
      ],
      [
        'should record minimal file operation when optional parameters are undefined',
        { ...created, operation: FileOperation.UPDATE },
      ],
      [
        'should not include diffStat attributes when diffStat is not provided',
        { operation: FileOperation.UPDATE },
      ],
    ])('%s', (_title, attrs) => {
      init();
      m.recordFileOperationMetric(mockConfig, attrs);
      expect(mockCounterAddFn).toHaveBeenCalledWith(1, { ...attrs });
    });
  });

  // 【補足】性能監視用メトリクス群。ほとんどはヒストグラムに値を記録し、属性がそのまま（または details を展開して）付くことを確認する。
  describe('Performance Monitoring Metrics', () => {
    describe('recordStartupPerformance', () => {
      it('should not record metrics when performance monitoring is disabled', () => {
        // Telemetry off disables performance monitoring.
        // テレメトリ無効時は性能監視も無効になる。
        const mockConfigDisabled = init({
          ...mockConfig,
          getTelemetryEnabled: () => false,
        } as unknown as Config);

        m.recordStartupPerformance(mockConfigDisabled, 100, {
          phase: 'settings_loading',
          details: { auth_type: 'gemini' },
        });

        expect(mockHistogramRecordFn).not.toHaveBeenCalled();
      });

      // 【補足】details オブジェクトの中身は属性のトップレベルに展開される。
      it('should record startup performance with phase and details', () => {
        const details = {
          auth_type: 'gemini',
          telemetry_enabled: true,
          settings_sources: 2,
        };
        expectHistogram(
          m.recordStartupPerformance,
          150,
          { phase: 'settings_loading', details },
          { phase: 'settings_loading', ...details },
        );
      });

      it('should record startup performance without details', () => {
        expectHistogram(m.recordStartupPerformance, 50, { phase: 'cleanup' });
      });

      it('should handle floating-point duration values from performance.now()', () => {
        // A realistic performance.now() value.
        // performance.now() が返しうる現実的な値（小数）。
        expectHistogram(
          m.recordStartupPerformance,
          123.45678,
          {
            phase: 'total_startup',
            details: { is_tty: true, has_question: false },
          },
          { phase: 'total_startup', is_tty: true, has_question: false },
        );
      });
    });

    describe('recordMemoryUsage', () => {
      // 【補足】MemoryMetricType の列挙値（HEAP_USED 等）は 'heap_used' のような文字列属性として記録される。
      it('should record memory usage for different memory types', () => {
        expectHistogram(
          m.recordMemoryUsage,
          15728640,
          { memory_type: MemoryMetricType.HEAP_USED, component: 'startup' },
          { memory_type: 'heap_used', component: 'startup' },
        );
      });

      it('should record memory usage for all memory metric types', () => {
        init();
        const rows = [
          [31457280, MemoryMetricType.HEAP_TOTAL, 'api_call'],
          [2097152, MemoryMetricType.EXTERNAL, 'tool_execution'],
          [41943040, MemoryMetricType.RSS, 'memory_monitor'],
        ] as const;
        for (const [bytes, memory_type, component] of rows) {
          m.recordMemoryUsage(mockConfig, bytes, { memory_type, component });
        }

        expectCalls(mockHistogramRecordFn, [
          [31457280, { memory_type: 'heap_total', component: 'api_call' }],
          [2097152, { memory_type: 'external', component: 'tool_execution' }],
          [41943040, { memory_type: 'rss', component: 'memory_monitor' }],
        ]);
      });

      it('should record memory usage without component', () => {
        expectHistogram(
          m.recordMemoryUsage,
          15728640,
          { memory_type: MemoryMetricType.HEAP_USED },
          { memory_type: 'heap_used' },
        );
      });
    });

    describe('recordCpuUsage', () => {
      it('should record CPU usage percentage', () => {
        expectHistogram(m.recordCpuUsage, 85.5, {
          component: 'tool_execution',
        });
      });

      it('should record CPU usage without component', () => {
        expectHistogram(m.recordCpuUsage, 42.3, {});
      });
    });

    // 【補足】ツール実行待ちキューの長さ。0 も記録されること。
    describe('recordToolQueueDepth', () => {
      it('should record tool queue depth', () => {
        init();
        m.recordToolQueueDepth(mockConfig, 3);
        expect(mockHistogramRecordFn).toHaveBeenCalledWith(3, {});
      });

      it('should record zero queue depth', () => {
        init();
        m.recordToolQueueDepth(mockConfig, 0);
        expect(mockHistogramRecordFn).toHaveBeenCalledWith(0, {});
      });
    });

    // 【補足】ツール実行の段階別（検証/準備/実行/結果処理）所要時間。
    describe('recordToolExecutionBreakdown', () => {
      it('should record tool execution breakdown for all phases', () => {
        expectHistogram(
          m.recordToolExecutionBreakdown,
          25,
          { function_name: 'Read', phase: ToolExecutionPhase.VALIDATION },
          { function_name: 'Read', phase: 'validation' },
        );
      });

      it('should record execution breakdown for different phases', () => {
        init();
        for (const [ms, phase] of [
          [50, ToolExecutionPhase.PREPARATION],
          [1500, ToolExecutionPhase.EXECUTION],
          [75, ToolExecutionPhase.RESULT_PROCESSING],
        ] as const) {
          m.recordToolExecutionBreakdown(mockConfig, ms, {
            function_name: 'Bash',
            phase,
          });
        }

        expectCalls(mockHistogramRecordFn, [
          [50, { function_name: 'Bash', phase: 'preparation' }],
          [1500, { function_name: 'Bash', phase: 'execution' }],
          [75, { function_name: 'Bash', phase: 'result_processing' }],
        ]);
      });
    });

    describe('recordTokenEfficiency', () => {
      it('should record token efficiency metrics', () => {
        expectHistogram(m.recordTokenEfficiency, 0.85, {
          model: 'gemini-pro',
          metric: 'cache_hit_rate',
          context: 'api_request',
        });
      });

      it('should record token efficiency without context', () => {
        expectHistogram(m.recordTokenEfficiency, 125.5, {
          model: 'gemini-pro',
          metric: 'tokens_per_operation',
        });
      });
    });

    // 【補足】LLM API リクエストの段階別（準備/ネットワーク/応答処理/トークン処理）所要時間。
    describe('recordApiRequestBreakdown', () => {
      it('should record API request breakdown for all phases', () => {
        expectHistogram(
          m.recordApiRequestBreakdown,
          15,
          { model: 'gemini-pro', phase: ApiRequestPhase.REQUEST_PREPARATION },
          { model: 'gemini-pro', phase: 'request_preparation' },
        );
      });

      it('should record API request breakdown for different phases', () => {
        init();
        for (const [ms, phase] of [
          [250, ApiRequestPhase.NETWORK_LATENCY],
          [100, ApiRequestPhase.RESPONSE_PROCESSING],
          [50, ApiRequestPhase.TOKEN_PROCESSING],
        ] as const) {
          m.recordApiRequestBreakdown(mockConfig, ms, {
            model: 'gemini-pro',
            phase,
          });
        }

        expectCalls(mockHistogramRecordFn, [
          [250, { model: 'gemini-pro', phase: 'network_latency' }],
          [100, { model: 'gemini-pro', phase: 'response_processing' }],
          [50, { model: 'gemini-pro', phase: 'token_processing' }],
        ]);
      });
    });

    describe('recordPerformanceScore', () => {
      it('should record performance score with category and baseline', () => {
        expectHistogram(m.recordPerformanceScore, 85.5, {
          category: 'memory_efficiency',
          baseline: 80.0,
        });
      });

      it('should record performance score without baseline', () => {
        expectHistogram(m.recordPerformanceScore, 92.3, {
          category: 'overall_performance',
        });
      });
    });

    // 【補足】性能劣化（regression）の記録。カウンターに 1 加算し、基準値があれば変化率（%）もヒストグラムに記録する。
    describe('recordPerformanceRegression', () => {
      const regression = (
        metric: string,
        current_value: number,
        baseline_value: number,
        severity: 'low' | 'medium' | 'high',
      ) => ({ metric, current_value, baseline_value, severity });

      it('should record performance regression with baseline comparison', () => {
        init();
        const attrs = regression('startup_time', 1200, 1000, 'medium');

        m.recordPerformanceRegression(mockConfig, attrs);

        expect(mockCounterAddFn).toHaveBeenCalledWith(1, { ...attrs });
        // Baseline comparison histogram: a 20% increase.
        // 基準値との比較ヒストグラム: 20% 増加（1000 → 1200）。
        expect(mockHistogramRecordFn).toHaveBeenCalledWith(20, { ...attrs });
      });

      it('should handle zero baseline value gracefully', () => {
        init();
        const attrs = regression('memory_usage', 100, 0, 'high');

        m.recordPerformanceRegression(mockConfig, attrs);

        // The counter still records; a zero baseline skips the comparison.
        // カウンターは記録されるが、基準値が 0 なら比較（0 除算になる）はスキップされる。
        expect(mockCounterAddFn).toHaveBeenCalledWith(1, { ...attrs });
        expect(mockHistogramRecordFn).not.toHaveBeenCalled();
      });

      it('should record different severity levels', () => {
        init();
        const low = regression('api_latency', 500, 400, 'low');
        const high = regression('cpu_usage', 90, 70, 'high');

        m.recordPerformanceRegression(mockConfig, low);
        m.recordPerformanceRegression(mockConfig, high);

        expect(mockCounterAddFn).toHaveBeenNthCalledWith(1, 1, { ...low });
        expect(mockCounterAddFn).toHaveBeenNthCalledWith(2, 1, { ...high });
      });
    });

    describe('recordBaselineComparison', () => {
      /** `value` is the recorded percentage change, (current - base) / base. （`value` は記録される変化率 (current - base) / base を % にした値） */
      const expectComparison = (
        value: number,
        attrs: Parameters<typeof m.recordBaselineComparison>[1],
      ) => {
        init();
        m.recordBaselineComparison(mockConfig, attrs);
        expect(mockHistogramRecordFn).toHaveBeenCalledWith(value, { ...attrs });
      };

      it('should record baseline comparison with percentage change', () => {
        // (120 - 100) / 100 * 100 = 20%
        // (120 - 100) / 100 * 100 = 20%（増加）
        expectComparison(20, {
          metric: 'memory_usage',
          current_value: 120,
          baseline_value: 100,
          category: 'performance_tracking',
        });
      });

      it('should handle negative percentage change (improvement)', () => {
        // (800 - 1000) / 1000 * 100 = -20%
        // (800 - 1000) / 1000 * 100 = -20%（負の値＝改善）
        expectComparison(-20, {
          metric: 'startup_time',
          current_value: 800,
          baseline_value: 1000,
          category: 'optimization',
        });
      });

      // 【補足】基準値 0 のときは記録せず、OTel の diag.warn で警告を出す。vi.importMock でモック版モジュールを取得して diag.warn をスパイする。
      it('should skip recording when baseline is zero', async () => {
        const mockedModule = (await vi.importMock('@opentelemetry/api')) as {
          diag: { warn: ReturnType<typeof vi.fn> };
        };
        const diagSpy = vi.spyOn(mockedModule.diag, 'warn');
        init();

        m.recordBaselineComparison(mockConfig, {
          metric: 'new_metric',
          current_value: 50,
          baseline_value: 0,
          category: 'testing',
        });

        expect(diagSpy).toHaveBeenCalledWith(
          'Baseline value is zero, skipping comparison.',
        );
        expect(mockHistogramRecordFn).not.toHaveBeenCalled();
      });
    });
  });

  // 【補足】属性のカーディナリティ制御の検証。
  describe('metric attribute cardinality controls', () => {
    // 【補足】メモリー想起の配送（delivery）メトリクスは、種類の限られた属性（phase 等）だけを付けて記録される。
    it('records memory recall delivery with low-cardinality attributes', () => {
      const config = init(makeFakeConfig({ sessionId: 'cardinality-test' }));
      const expectedAttrs = {
        phase: 'refined',
        delivery_point: 'discarded',
        discard_reason: 'reset',
        strategy: 'model',
      } as const;

      m.recordMemoryRecallDeliveryMetrics(config, 42, { ...expectedAttrs });

      expect(mockCounterAddFn).toHaveBeenCalledWith(1, expectedAttrs);
      expect(mockHistogramRecordFn).toHaveBeenCalledWith(42, expectedAttrs);
    });

    /** Records one compression on `config`; returns the counter attributes. （`config` で圧縮を 1 回記録し、カウンターに付いた属性を返す） */
    const compressionAttrs = (config: Config): Attributes => {
      init(config);
      m.recordChatCompressionMetrics(config, {
        tokens_after: 1,
        tokens_before: 2,
      });
      return mockCounterAddFn.mock.calls[0]?.[1] ?? {};
    };

    // 【補足】既定では session.id を属性に含めない（セッションごとに時系列が増えるのを防ぐ）。
    it('omits session.id from metric attributes by default', () => {
      const attrs = compressionAttrs(
        makeFakeConfig({ sessionId: 'cardinality-test' }),
      );
      expect(attrs).not.toHaveProperty('session.id');
    });

    // 【補足】設定 telemetry.metrics.includeSessionId を true にした場合だけ含める。
    it('includes session.id when telemetry.metrics.includeSessionId is true', () => {
      const attrs = compressionAttrs(
        makeFakeConfig({
          sessionId: 'cardinality-test',
          telemetry: { metrics: { includeSessionId: true } },
        }),
      );
      expect(attrs['session.id']).toBe('cardinality-test');
    });
  });

  // 【補足】チャネル（Slack 等の外部チャット連携）経由のメモリー想起メトリクス。Config を受け取らない点が他と異なる。
  describe('recordChannelMemoryRecallMetrics', () => {
    it('does not record before metrics are initialized', () => {
      m.recordChannelMemoryRecallMetrics({
        durationMs: 12,
        cache: 'hit',
        result: 'selected',
        selectedCount: 2,
      });

      expect(mockCounterAddFn).not.toHaveBeenCalled();
      expect(mockHistogramRecordFn).not.toHaveBeenCalled();
    });

    // 【補足】属性は cache（hit/miss）と result だけ。session.id などの機密・高カーディナリティ情報は含めない。
    // 所要時間と選択件数は別々のヒストグラムに記録される（1 回目: durationMs、2 回目: selectedCount）。
    it('records only bounded recall outcome attributes', () => {
      init(makeFakeConfig({ sessionId: 'secret-session' }));

      m.recordChannelMemoryRecallMetrics({
        durationMs: 12.5,
        cache: 'miss',
        result: 'revision_unstable',
        selectedCount: 1,
      });

      const attributes = { cache: 'miss', result: 'revision_unstable' };
      expect(mockCounterAddFn).toHaveBeenCalledWith(1, attributes);
      expect(mockHistogramRecordFn).toHaveBeenNthCalledWith(
        1,
        12.5,
        attributes,
      );
      expect(mockHistogramRecordFn).toHaveBeenNthCalledWith(2, 1, attributes);
      expect(Object.keys(mockCounterAddFn.mock.calls[0]![1]!).sort()).toEqual([
        'cache',
        'result',
      ]);
    });

    // 【補足】初期化時にチャネル用の専用計器（カウンター 1 つ、ヒストグラム 2 つ）が作られる。
    it('initializes dedicated channel memory recall instruments', () => {
      m.initializeMetrics(makeFakeConfig({}));

      expect(mockCreateCounterFn).toHaveBeenCalledWith(
        'qwen-code.channel.memory.recall.count',
        expect.any(Object),
      );
      expect(mockCreateHistogramFn).toHaveBeenCalledWith(
        'qwen-code.channel.memory.recall.duration',
        expect.objectContaining({ unit: 'ms' }),
      );
      expect(mockCreateHistogramFn).toHaveBeenCalledWith(
        'qwen-code.channel.memory.recall.selected_count',
        expect.any(Object),
      );
    });
  });
});
