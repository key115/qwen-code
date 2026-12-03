/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { diag, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import type { Config } from '../config/config.js';
import {
  initializeTelemetry,
  isTelemetrySdkInitialized,
  shutdownTelemetry,
  refreshSessionContext,
} from './sdk.js';
import { resolveHttpOtlpUrl } from './otlp-urls.js';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-grpc';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-grpc';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-grpc';
import { OTLPTraceExporter as OTLPTraceExporterHttp } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPLogExporter as OTLPLogExporterHttp } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPMetricExporter as OTLPMetricExporterHttp } from '@opentelemetry/exporter-metrics-otlp-http';
import { NodeSDK } from '@opentelemetry/sdk-node';

import * as os from 'node:os';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import {
  resetDebugLoggingState,
  setDebugLogSession,
} from '../utils/debugLogger.js';

// 【補足】このファイルの役割: sdk.ts（テレメトリのライフサイクル管理: initializeTelemetry /
// shutdownTelemetry / refreshSessionContext）と、それが動的 import する sdk-impl.ts
// （OpenTelemetry の NodeSDK を組み立てて起動する実装）の単体テスト。otlp-urls.ts の
// resolveHttpOtlpUrl() もここで検証する。
// 主な検証観点:
// 1. OTLP エクスポーター（gRPC / HTTP、シグナル別エンドポイント、出力ファイルモード）の選択と URL
// 2. 遅延初期化（lazy init）の並行制御: 同時呼び出しで 1 回だけ起動、失敗後の再試行、init と shutdown の競合
// 3. 自動スパンへの session.id 付与の優先順位、Resource 属性（service.name/version、予約キーの除去）
// 4. 外部へのトレースコンテキスト伝搬（traceparent ヘッダー）の既定オフ
// 5. HTTP/Undici 計装が OTLP 送信自身を計測して無限ループ（feedback loop）にならないための除外判定
// 6. shutdown のタイムアウト・エラー処理、シェルへのトレース伝搬設定
// OTel のエクスポーター・NodeSDK・計装クラスはすべて vi.mock() で自動モック化し、
// 「どのコンストラクタがどんな引数で呼ばれたか」を観察する（実際の通信やプロセスフックは発生しない）。

// 【補足】vi.mock() のファクトリ（下記 './session-tracing.js'）から参照するため vi.hoisted() で先に作る。
const mockEndAllInteractionSpans = vi.hoisted(() => vi.fn());

// 【補足】文字列を正規表現の中で文字どおりに一致させるため、特殊文字をエスケープする。
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 【補足】デバッグログファイルに書かれる OTEL の 1 行（例: "[WARN] [OTEL] メッセージ"）に一致する
// マッチャーを作る。アクティブなスパンがあれば trace_id/span_id が挟まるので、その部分は任意扱い。
function expectOtelDebugLogLine(
  level: 'ERROR' | 'WARN',
  message: string,
): ReturnType<typeof expect.stringMatching> {
  return expect.stringMatching(
    new RegExp(
      `\\[${level}\\] \\[OTEL\\]( \\[trace_id=[0-9a-f]{32} span_id=[0-9a-f]{16}\\])? ${escapeRegExp(message)}`,
    ),
  );
}

// 【補足】ファクトリなしの vi.mock() はモジュールを自動モック化する（全エクスポートが vi.fn() 相当になる）。
// session-events / session-tracing / tracer は戻り値や呼び出しを検証したいので明示的なファクトリを渡す。
vi.mock('@opentelemetry/exporter-trace-otlp-grpc');
vi.mock('@opentelemetry/exporter-logs-otlp-grpc');
vi.mock('@opentelemetry/exporter-metrics-otlp-grpc');
vi.mock('@opentelemetry/exporter-trace-otlp-http');
vi.mock('@opentelemetry/exporter-logs-otlp-http');
vi.mock('@opentelemetry/exporter-metrics-otlp-http');
vi.mock('@opentelemetry/sdk-node');
vi.mock('@opentelemetry/instrumentation-http');
vi.mock('@opentelemetry/instrumentation-undici');
vi.mock('./gcp-exporters.js');
vi.mock('./log-to-span-processor.js');
vi.mock('./session-events.js', () => ({
  emitSessionEnd: vi.fn(),
  emitSessionStart: vi.fn(),
}));
vi.mock('./session-context.js');
vi.mock('./trace-context.js');
vi.mock('./session-tracing.js', () => ({
  endAllInteractionSpans: mockEndAllInteractionSpans,
}));
vi.mock('./tracer.js', () => ({
  createSessionRootContext: vi.fn((id: string) => ({ __sessionId: id })),
  shouldForceSampled: vi.fn((): boolean => true),
}));

// 【補足】以下の import は上の vi.mock() によりモック版が読み込まれる（vi.mock は巻き上げられるため、
// import の記述位置に関係なくモックが適用される）。
import { LogToSpanProcessor } from './log-to-span-processor.js';
import {
  getCurrentSessionId,
  getSessionIdFromContext,
  setSessionContext,
} from './session-context.js';
import { setShellTracePropagation } from './trace-context.js';
import { createSessionRootContext } from './tracer.js';
import { emitSessionEnd, emitSessionStart } from './session-events.js';
import { extractDaemonHttpTraceContext } from './daemon-tracing.js';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';
import { sessionIdContext } from '../utils/sessionIdContext.js';

/** The getters every describe's mockConfig starts from. （各 describe の mockConfig の土台となる getter 群） */
// 【補足】既定は「テレメトリ有効・gRPC で localhost:4317 へ送信・非対話モード」。
const baseConfig = () => ({
  getTelemetryEnabled: () => true,
  getTelemetryOtlpEndpoint: () => 'http://localhost:4317',
  getTelemetryOtlpProtocol: () => 'grpc',
  getTelemetryOtlpTracesEndpoint: () => undefined,
  getTelemetryOtlpLogsEndpoint: () => undefined,
  getTelemetryOtlpMetricsEndpoint: () => undefined,
  getTelemetryTarget: () => 'local',
  getTelemetryOutfile: () => undefined,
  getTelemetryIncludeSensitiveSpanAttributes: () => false,
  getTelemetryResourceAttributes: () => ({}),
  getTelemetryMetricsIncludeSessionId: () => false,
  getTelemetryResourceAttributeWarnings: () => [],
  getDebugMode: () => false,
  getSessionId: () => 'test-session',
  getCliVersion: () => '1.0.0-test',
  getOutboundCorrelationPropagateTraceContext: () => false,
  isInteractive: () => false,
});

/** Runs `fn` with `vars` set (undefined deletes), then restores them. （環境変数 `vars` を設定（undefined なら削除）して `fn` を実行し、終了後に元へ戻す） */
async function withEnv(
  vars: Record<string, string | undefined>,
  fn: () => Promise<void>,
): Promise<void> {
  const apply = (values: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  };
  const previous = Object.fromEntries(
    Object.keys(vars).map((name) => [name, process.env[name]]),
  );
  apply(vars);
  try {
    await fn();
  } finally {
    apply(previous);
  }
}

/** Runs `fn` with debug-log files on for `sessionId`, then resets logging. （`sessionId` 用のデバッグログファイル出力を有効にして `fn` を実行し、その後ログ状態をリセットする） */
function withDebugLogFile(
  sessionId: string,
  fn: () => Promise<void>,
): Promise<void> {
  return withEnv({ QWEN_DEBUG_LOG_FILE: '1' }, async () => {
    try {
      setDebugLogSession({ getSessionId: () => sessionId });
      await fn();
    } finally {
      setDebugLogSession(null);
      resetDebugLoggingState();
    }
  });
}

// 【補足】OTLP/HTTP では信号（traces / logs / metrics）ごとに `/v1/<signal>` というパスへ送る。
// ユーザーが指定したベース URL からその URL を組み立てる規則（末尾スラッシュ、既にフルパスの場合、
// 独自のパス接頭辞、クエリ文字列の保持）を検証する。
describe('resolveHttpOtlpUrl', () => {
  /** Expects `base` to resolve to each given signal's URL. （`base` が各シグナルの URL に解決されることを検証する） */
  const expectUrls = (
    base: string,
    urls: Partial<Record<Parameters<typeof resolveHttpOtlpUrl>[1], string>>,
  ) => {
    for (const [signal, url] of Object.entries(urls)) {
      expect(resolveHttpOtlpUrl(base, signal as keyof typeof urls)).toBe(url);
    }
  };

  it('appends signal path to base collector URL', () => {
    expectUrls('http://collector:4318', {
      traces: 'http://collector:4318/v1/traces',
      logs: 'http://collector:4318/v1/logs',
      metrics: 'http://collector:4318/v1/metrics',
    });
  });

  it('handles trailing slash in base URL', () => {
    expectUrls('http://collector:4318/', {
      traces: 'http://collector:4318/v1/traces',
      logs: 'http://collector:4318/v1/logs',
    });
  });

  it('preserves explicit full signal path URL', () => {
    for (const signal of ['traces', 'logs', 'metrics'] as const) {
      const url = `http://collector:4318/v1/${signal}`;
      expectUrls(url, { [signal]: url });
    }
  });

  it('appends signal path when URL has a non-signal custom path', () => {
    expectUrls('http://collector:4318/custom/prefix', {
      traces: 'http://collector:4318/custom/prefix/v1/traces',
    });
  });

  it('handles HTTPS URLs', () => {
    expectUrls('https://otel.example.com', {
      logs: 'https://otel.example.com/v1/logs',
    });
    expectUrls('https://otel.example.com:4318', {
      metrics: 'https://otel.example.com:4318/v1/metrics',
    });
  });

  it('preserves query strings when appending signal paths', () => {
    expectUrls('https://host/otlp?token=abc', {
      traces: 'https://host/otlp/v1/traces?token=abc',
    });
    expectUrls('https://host/otlp?token=abc&foo=bar', {
      logs: 'https://host/otlp/v1/logs?token=abc&foo=bar',
    });
  });
});

describe('Telemetry SDK', () => {
  let mockConfig: Config;

  // 【補足】各テスト後に shutdownTelemetry() を呼び、sdk.ts のモジュールレベル状態
  // （初期化済みフラグや進行中 Promise）をリセットしてテスト間の干渉を防ぐ。
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCurrentSessionId).mockReturnValue(undefined);
    vi.mocked(getSessionIdFromContext).mockReturnValue(undefined);
    mockConfig = baseConfig() as unknown as Config;
  });

  afterEach(async () => {
    vi.mocked(getCurrentSessionId).mockReturnValue(undefined);
    await shutdownTelemetry();
  });

  /** Stubs mockConfig getters to return the given values. （mockConfig の getter を指定値を返すようスタブ化する） */
  const stub = (values: Partial<Record<keyof Config, unknown>>) => {
    for (const [getter, value] of Object.entries(values)) {
      vi.spyOn(
        mockConfig as unknown as Record<string, () => unknown>,
        getter,
      ).mockReturnValue(value);
    }
  };
  /** OTLP over HTTP with `endpoint` as the base, plus any other stubs. （`endpoint` をベースにした OTLP/HTTP 設定と、追加のスタブを適用する） */
  const viaHttp = (
    endpoint: string,
    values: Partial<Record<keyof Config, unknown>> = {},
  ) =>
    stub({
      getTelemetryOtlpProtocol: 'http',
      getTelemetryOtlpEndpoint: endpoint,
      ...values,
    });
  const TRACES_ONLY = {
    getTelemetryOtlpTracesEndpoint: 'http://traces-host/token/api/otlp/traces',
  };
  const NO_SIGNAL_ENDPOINTS = {
    getTelemetryOtlpTracesEndpoint: undefined,
    getTelemetryOtlpLogsEndpoint: undefined,
    getTelemetryOtlpMetricsEndpoint: undefined,
  };

  // 【補足】モック化した NodeSDK コンストラクタに最初に渡されたオプション（resource, spanProcessors 等）を取り出す。
  // `!` は非 null アサーション（「ここでは undefined でない」とコンパイラに伝える）。
  const sdkOptions = () => vi.mocked(NodeSDK).mock.calls[0]![0]!;
  function getResourceAttributes(): Record<string, string> {
    return (sdkOptions().resource as { attributes: Record<string, string> })
      .attributes;
  }

  /** Initializes, then starts a span via the session-id span processor. （初期化後、session.id を付与するスパンプロセッサ経由でスパンを開始する） */
  // 【補足】HTTP 計装などが自動生成するスパンに session.id 属性を付けるプロセッサ（spanProcessors[0]）の
  // onStart を、偽のスパンで直接呼び出す。run 引数で AsyncLocalStorage 等のコンテキスト内実行を差し込める。
  async function startSessionSpan(
    attributes: Record<string, unknown> = {},
    run: (start: () => void) => void = (start) => start(),
  ) {
    await initializeTelemetry(mockConfig);
    const { spanProcessors } = sdkOptions() as {
      spanProcessors?: Array<{
        onStart: (span: unknown, parentContext: unknown) => void;
      }>;
    };
    const span = {
      attributes,
      setAttribute: vi.fn((key: string, value: unknown) => {
        attributes[key] = value;
      }),
    };
    run(() => spanProcessors![0]!.onStart(span, ROOT_CONTEXT));
    return span;
  }

  // 【補足】以下 3 つは session.id の決定順序の検証: Context 上の ID ＞ リクエスト単位の
  // sessionIdContext（AsyncLocalStorage）＞ グローバルな現在セッション ID。既に session.id を
  // 持つスパンは上書きしない。デーモンで複数セッションを並行処理しても取り違えないために重要。
  it('stamps automatic spans from scoped context before the global session', async () => {
    vi.mocked(getSessionIdFromContext).mockReturnValue('scoped-session');
    vi.mocked(getCurrentSessionId).mockReturnValue('stale-session');

    const span = await startSessionSpan();

    expect(span.setAttribute).toHaveBeenCalledWith(
      'session.id',
      'scoped-session',
    );
  });

  it('does not overwrite an explicit automatic-span session', async () => {
    vi.mocked(getSessionIdFromContext).mockReturnValue('scoped-session');

    const span = await startSessionSpan({ 'session.id': 'explicit-session' });

    expect(span.setAttribute).not.toHaveBeenCalled();
  });

  it('uses the per-request session before the global session', async () => {
    vi.mocked(getSessionIdFromContext).mockReturnValue(undefined);
    vi.mocked(getCurrentSessionId).mockReturnValue('stale-session');

    const span = await startSessionSpan({}, (start) =>
      sessionIdContext.run('request-session', start),
    );

    expect(span.setAttribute).toHaveBeenCalledWith(
      'session.id',
      'request-session',
    );
  });

  /** Expects the HTTP trace, log and metric exporters' URLs. （HTTP のトレース・ログ・メトリクス各エクスポーターの URL を検証する） */
  const expectHttpUrls = (traces: string, logs: string, metrics: string) => {
    expect(OTLPTraceExporterHttp).toHaveBeenCalledWith({ url: traces });
    expect(OTLPLogExporterHttp).toHaveBeenCalledWith({ url: logs });
    expect(OTLPMetricExporterHttp).toHaveBeenCalledWith({ url: metrics });
  };

  it('should use gRPC exporters when protocol is grpc', async () => {
    await initializeTelemetry(mockConfig);

    for (const Exporter of [
      OTLPTraceExporter,
      OTLPLogExporter,
      OTLPMetricExporter,
    ]) {
      expect(Exporter).toHaveBeenCalledWith({
        url: 'http://localhost:4317',
        compression: 'gzip',
      });
    }
    expect(NodeSDK.prototype.start).toHaveBeenCalled();
    expect(NodeSDK).toHaveBeenCalledWith(
      expect.objectContaining({ autoDetectResources: false }),
    );
  });

  // 【補足】スパン属性値の長さ上限（OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT が優先、無効なら
  // OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT、どちらも無ければ無制限 Infinity）を SDK に明示的に渡すことを確認する。
  // 列は [ケース名, スパン用の値, 汎用の値, 期待される上限]。
  it.each([
    ['unset limits', undefined, undefined, Infinity],
    ['span-specific priority', '256', '512', 256],
    ['invalid span-specific fallback', 'invalid', '384', 384],
    ['zero span-specific value', '0', '256', 0],
    ['negative span-specific value', '-1', '256', -1],
  ])(
    'pins the %s OTel attribute limit in the SDK',
    async (_name, spanLimit, generalLimit, expected) => {
      const env = {
        OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT: spanLimit,
        OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT: generalLimit,
      };
      await withEnv(env, async () => {
        await initializeTelemetry(mockConfig);

        expect(NodeSDK).toHaveBeenCalledWith(
          expect.objectContaining({
            spanLimits: { attributeValueLengthLimit: expected },
          }),
        );
      });
    },
  );

  // 【補足】initializeTelemetry() は起動を遅延させ、進行中の Promise を共有する「シングルフライト」構成。
  // 並行呼び出し・起動失敗・shutdown との競合でも、SDK の二重起動やリーク、後続処理の詰まりが起きないことを検証する。
  describe('lazy init lifecycle', () => {
    it('shares a single in-flight init across concurrent callers', async () => {
      await Promise.all([
        initializeTelemetry(mockConfig),
        initializeTelemetry(mockConfig),
      ]);

      expect(NodeSDK).toHaveBeenCalledTimes(1);
      expect(NodeSDK.prototype.start).toHaveBeenCalledTimes(1);
      // One shared init means one settle-time catch-up, even with concurrent
      // callers.
      // 初期化が 1 本に共有されるので、並行呼び出しがあっても SDK 安定後の追い付き処理（catch-up）は 1 回だけ。
      expect(emitSessionStart).toHaveBeenCalledTimes(1);
      expect(emitSessionStart).toHaveBeenCalledWith('test-session');
    });

    // 【補足】session.start は SDK の start() 後に発行されること（そうでないとログが出力先に届かない）を、
    // mock.invocationCallOrder（モック呼び出しの全体通し番号）の大小で確認する。
    it('emits the initial session start after the SDK settles', async () => {
      await initializeTelemetry(mockConfig);

      expect(emitSessionStart).toHaveBeenCalledWith('test-session');
      expect(
        vi.mocked(emitSessionStart).mock.invocationCallOrder[0],
      ).toBeGreaterThan(
        vi.mocked(NodeSDK.prototype.start).mock.invocationCallOrder[0],
      );
    });

    it('installs the daemon fallback propagator when the SDK initializes', async () => {
      // daemon-tracing.test.ts covers the pre-init state (no parent context).
      // This proves the other half: after init the sdk-impl chunk has injected
      // the W3C fallback, so inbound HTTP extraction finds a remote parent
      // though the global propagator stays a no-op (NodeSDK is mocked).
      // daemon-tracing.test.ts は初期化前の状態（親コンテキストなし）を扱う。こちらは残り半分を証明する:
      // 初期化後は sdk-impl チャンクが W3C のフォールバック伝搬器を注入しているので、グローバル伝搬器が
      // no-op のまま（NodeSDK はモック）でも、受信 HTTP からの抽出でリモートの親が見つかる。
      await initializeTelemetry(mockConfig);

      const extracted = extractDaemonHttpTraceContext({
        traceparent: `00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`,
      });
      expect(trace.getSpanContext(extracted!)?.traceId).toBe('3'.repeat(32));
      expect(trace.getSpanContext(extracted!)?.isRemote).toBe(true);
    });

    // 【補足】OTEL_*_EXPORTER 環境変数は NodeSDK に独自のエクスポーターを追加させてしまうため、
    // sdk.ts は start() の間だけそれらを一時的に消し、終了後に元へ戻す。その挙動を検証するための値。
    const exporterEnv = {
      OTEL_TRACES_EXPORTER: 'console',
      OTEL_LOGS_EXPORTER: 'none',
      OTEL_METRICS_EXPORTER: 'otlp',
    } as const;
    const exporterNames = Object.keys(exporterEnv) as Array<
      keyof typeof exporterEnv
    >;

    it('ignores external exporter selectors while starting explicit exporters', async () => {
      await withEnv(exporterEnv, async () => {
        expect(isTelemetrySdkInitialized()).toBe(false);
        let startCalled = false;
        const observedDuringStart: Record<string, string | undefined> = {};
        vi.mocked(NodeSDK.prototype.start).mockImplementationOnce(() => {
          startCalled = true;
          for (const name of exporterNames) {
            observedDuringStart[name] = process.env[name];
          }
        });

        await initializeTelemetry(mockConfig);
        expect(startCalled).toBe(true);
        // Assert here, not inside the mocked start(): initializeTelemetry
        // catches start() failures, so an assertion thrown there would be
        // swallowed as an init failure and the test would still pass.
        // 検証はモックの start() 内ではなくここで行う: initializeTelemetry は start() の失敗を捕捉するので、
        // そこで投げたアサーション失敗は初期化失敗として握りつぶされ、テストが誤って通ってしまう。
        for (const name of exporterNames) {
          expect(observedDuringStart[name]).toBeUndefined();
          expect(process.env[name]).toBe(exporterEnv[name]);
        }
      });
    });

    it('restores external exporter selectors when sdk.start() throws', async () => {
      await withEnv(exporterEnv, async () => {
        vi.mocked(NodeSDK.prototype.start).mockImplementationOnce(() => {
          throw new Error('start failed');
        });

        await initializeTelemetry(mockConfig);
        expect(isTelemetrySdkInitialized()).toBe(false);
        for (const name of exporterNames) {
          expect(process.env[name]).toBe(exporterEnv[name]);
        }
      });
    });

    it('clears the in-flight promise so a failed init can be retried', async () => {
      vi.mocked(NodeSDK.prototype.start).mockImplementationOnce(() => {
        throw new Error('start failed');
      });

      // A failed init must resolve (never reject) and leave telemetry off so a
      // later call can retry rather than reusing a poisoned single-flight promise.
      // 初期化失敗は reject せず resolve し、テレメトリをオフのままにする。そうすることで、
      // 失敗済み（汚染された）シングルフライト Promise を再利用せず、後の呼び出しで再試行できる。
      await expect(initializeTelemetry(mockConfig)).resolves.toBeUndefined();
      expect(isTelemetrySdkInitialized()).toBe(false);

      // The retry succeeds: reaching `initialized === true` requires the
      // continuation to have run `sdk.start()` again on a fresh SDK.
      // 再試行は成功する: `initialized === true` になるには、新しい SDK で `sdk.start()` が再度実行されている必要がある。
      await initializeTelemetry(mockConfig);
      expect(isTelemetrySdkInitialized()).toBe(true);
    });

    it('waits for an in-flight init before shutting down', async () => {
      // Regression guard for the shutdown/init race: shutdown must not no-op
      // past a not-yet-set `telemetryInitialized` and leak a started SDK whose
      // buffered spans/logs never flush.
      // shutdown と init の競合に対する回帰防止: まだ `telemetryInitialized` が立っていないからと
      // shutdown が何もせず素通りすると、起動済みの SDK がリークし、バッファ中のスパン/ログが永遠に送られない。
      const initPromise = initializeTelemetry(mockConfig);
      const shutdownPromise = shutdownTelemetry();

      await Promise.all([initPromise, shutdownPromise]);

      expect(NodeSDK.prototype.start).toHaveBeenCalledTimes(1);
      expect(NodeSDK.prototype.shutdown).toHaveBeenCalledTimes(1);
      expect(isTelemetrySdkInitialized()).toBe(false);
    });

    it('clears the shutdown promise when it races an init that fails to start', async () => {
      vi.mocked(NodeSDK.prototype.start).mockImplementationOnce(() => {
        throw new Error('start failed');
      });

      const initPromise = initializeTelemetry(mockConfig);
      const shutdownPromise = shutdownTelemetry();
      await Promise.all([initPromise, shutdownPromise]);
      expect(isTelemetrySdkInitialized()).toBe(false);

      // The no-op shutdown above resolved without an SDK; it must not leave a
      // stale shutdown promise that short-circuits a later real teardown.
      // 上の shutdown は SDK なしで何もせず完了した。そのとき古い shutdown Promise を残すと、
      // 後の本当の終了処理が短絡（素通り）されてしまうので、残してはならない。
      await initializeTelemetry(mockConfig);
      await shutdownTelemetry();
      expect(NodeSDK.prototype.shutdown).toHaveBeenCalledTimes(1);
      expect(isTelemetrySdkInitialized()).toBe(false);
    });

    // 【補足】終了時は、進行中のインタラクションスパンを 'cancelled' で閉じ、session.end を発行してから
    // SDK を shutdown する順序であることを確認する（逆順だと最後のデータが送信されない）。
    it('ends the active session before the SDK shuts down', async () => {
      vi.mocked(getCurrentSessionId).mockReturnValueOnce('active-session');
      await initializeTelemetry(mockConfig);

      await shutdownTelemetry();

      expect(mockEndAllInteractionSpans).toHaveBeenCalledWith('cancelled');
      expect(emitSessionEnd).toHaveBeenCalledWith('active-session');
      const shutdownOrder = vi.mocked(NodeSDK.prototype.shutdown).mock
        .invocationCallOrder[0];
      expect(
        mockEndAllInteractionSpans.mock.invocationCallOrder[0],
      ).toBeLessThan(shutdownOrder);
      expect(
        vi.mocked(emitSessionEnd).mock.invocationCallOrder[0],
      ).toBeLessThan(shutdownOrder);
    });

    it('does not end a session at shutdown when no session context exists', async () => {
      await initializeTelemetry(mockConfig);

      await shutdownTelemetry();

      expect(emitSessionEnd).not.toHaveBeenCalled();
    });
  });

  // 【補足】OTel 内部の診断（diag.error / diag.warn。例: コレクターに接続できない）は、
  // TUI の画面を汚さないよう console ではなくデバッグログファイルへ書くことを確認する。
  // fs の mkdir/appendFile 等をスパイして実ファイルは作らず、書き込み内容とファイル名（セッション ID 入り）を検証する。
  // 書き込みは非同期なので vi.waitFor() で 3 回の appendFile を待つ。
  it('should route OpenTelemetry diagnostics to debug log instead of console output', async () => {
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const consoleWarnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => {});
    const mkdirSpy = vi.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
    const appendFileSpy = vi
      .spyOn(fs, 'appendFile')
      .mockResolvedValue(undefined);
    const unlinkSpy = vi.spyOn(fs, 'unlink').mockResolvedValue(undefined);
    const symlinkSpy = vi.spyOn(fs, 'symlink').mockResolvedValue(undefined);
    const sessionId = '11111111-2222-4333-8444-555555555555';
    const exportFailure =
      'Error: PeriodicExportingMetricReader: metrics export failed (error Error: connect ECONNREFUSED)';
    try {
      await withDebugLogFile(sessionId, async () => {
        diag.error(JSON.stringify({ message: exportFailure }));
        diag.error('A different OpenTelemetry diagnostic');
        diag.warn('An OpenTelemetry warning');

        await vi.waitFor(() => {
          expect(appendFileSpy).toHaveBeenCalledTimes(3);
        });

        expect(consoleErrorSpy).not.toHaveBeenCalled();
        expect(consoleWarnSpy).not.toHaveBeenCalled();
        expect(mkdirSpy).toHaveBeenCalled();
        for (const [level, message] of [
          ['ERROR', `{"message":"${exportFailure}"}`],
          ['ERROR', 'A different OpenTelemetry diagnostic'],
          ['WARN', 'An OpenTelemetry warning'],
        ] as const) {
          expect(appendFileSpy).toHaveBeenCalledWith(
            expect.stringContaining(sessionId),
            expectOtelDebugLogLine(level, message),
            'utf8',
          );
        }
      });
    } finally {
      consoleErrorSpy.mockRestore();
      consoleWarnSpy.mockRestore();
      mkdirSpy.mockRestore();
      appendFileSpy.mockRestore();
      unlinkSpy.mockRestore();
      symlinkSpy.mockRestore();
    }
  });

  it('should use HTTP exporters with signal-specific paths when protocol is http', async () => {
    viaHttp('http://localhost:4318', { getTelemetryEnabled: true });

    await initializeTelemetry(mockConfig);

    expectHttpUrls(
      'http://localhost:4318/v1/traces',
      'http://localhost:4318/v1/logs',
      'http://localhost:4318/v1/metrics',
    );
    expect(NodeSDK.prototype.start).toHaveBeenCalled();
    expect(NodeSDK).toHaveBeenCalledWith(
      expect.objectContaining({ autoDetectResources: false }),
    );
  });

  it('should parse gRPC endpoint correctly', async () => {
    stub({ getTelemetryOtlpEndpoint: 'https://my-collector.com' });
    await initializeTelemetry(mockConfig);
    expect(OTLPTraceExporter).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://my-collector.com' }),
    );
  });

  it('should append signal paths to HTTP endpoint', async () => {
    viaHttp('https://my-collector.com');
    await initializeTelemetry(mockConfig);
    expect(OTLPTraceExporterHttp).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://my-collector.com/v1/traces' }),
    );
    expect(OTLPLogExporterHttp).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://my-collector.com/v1/logs' }),
    );
    expect(OTLPMetricExporterHttp).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://my-collector.com/v1/metrics' }),
    );
  });

  it('should use per-signal endpoint overrides when provided', async () => {
    viaHttp('http://default-collector:4318', {
      getTelemetryOtlpTracesEndpoint: 'http://traces-collector:4318/v1/traces',
    });

    await initializeTelemetry(mockConfig);

    // Traces uses its override; logs and metrics append paths to the base.
    // traces は個別指定の URL を使い、logs と metrics はベース URL にパスを付け足す。
    expectHttpUrls(
      'http://traces-collector:4318/v1/traces',
      'http://default-collector:4318/v1/logs',
      'http://default-collector:4318/v1/metrics',
    );
  });

  it('should use per-signal overrides without base endpoint', async () => {
    // Logs has no override and no base endpoint.
    // logs には個別指定もベースのエンドポイントも無い。
    viaHttp('', {
      ...TRACES_ONLY,
      getTelemetryOtlpMetricsEndpoint:
        'http://metrics-host/token/api/otlp/metrics',
    });

    await initializeTelemetry(mockConfig);

    // Traces and metrics use per-signal override
    // traces と metrics はシグナル別の個別指定を使う
    expect(OTLPTraceExporterHttp).toHaveBeenCalledWith({
      url: 'http://traces-host/token/api/otlp/traces',
    });
    expect(OTLPMetricExporterHttp).toHaveBeenCalledWith({
      url: 'http://metrics-host/token/api/otlp/metrics',
    });
    // Logs falls back to LogToSpanProcessor (bridges logs → spans)
    // logs は LogToSpanProcessor（ログをスパンに変換して送る橋渡し）にフォールバックする
    // 【補足】ログ用の送信先が無くても、ログイベントをトレースとして traces 側に流すことで情報を失わない。
    expect(OTLPLogExporterHttp).not.toHaveBeenCalled();
    expect(LogToSpanProcessor).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ includeSensitiveSpanAttributes: false }),
    );
    expect(NodeSDK.prototype.start).toHaveBeenCalled();
  });

  it('passes sensitive span attribute config to the log-to-span bridge', async () => {
    viaHttp('', {
      ...TRACES_ONLY,
      getTelemetryIncludeSensitiveSpanAttributes: true,
    });

    await initializeTelemetry(mockConfig);

    expect(LogToSpanProcessor).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ includeSensitiveSpanAttributes: true }),
    );
  });

  /** The options the last LogToSpanProcessor was constructed with. （最後に生成された LogToSpanProcessor のオプション） */
  const logToSpanOptions = () =>
    vi.mocked(LogToSpanProcessor).mock.calls.at(-1)?.[1] as {
      diagnosticsSink?: (m: string) => void;
    };

  // 【補足】対話モード（TUI）では LogToSpanProcessor の診断出力先（diagnosticsSink）をデバッグログに向け、
  // 画面表示を崩さないことを確認する。
  it('in interactive mode, routes log-to-span diagnostics through the OTEL debug logger to avoid TUI pollution', async () => {
    viaHttp('', { ...TRACES_ONLY, isInteractive: true });
    const mkdirSpy = vi.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
    const appendFileSpy = vi
      .spyOn(fs, 'appendFile')
      .mockResolvedValue(undefined);
    try {
      await withDebugLogFile('log-to-span-sink-test', async () => {
        await initializeTelemetry(mockConfig);

        const opts = logToSpanOptions();
        expect(typeof opts.diagnosticsSink).toBe('function');

        opts.diagnosticsSink?.('[LogToSpan] sink wiring smoke test');

        await vi.waitFor(() => {
          expect(appendFileSpy).toHaveBeenCalledWith(
            expect.stringContaining('log-to-span-sink-test'),
            expectOtelDebugLogLine(
              'WARN',
              '[LogToSpan] sink wiring smoke test',
            ),
            'utf8',
          );
        });
      });
    } finally {
      mkdirSpy.mockRestore();
      appendFileSpy.mockRestore();
    }
  });

  it('in non-interactive mode, leaves diagnostics on the default stderr sink so CI/scripts see export failures', async () => {
    viaHttp('', { ...TRACES_ONLY, isInteractive: false });

    await initializeTelemetry(mockConfig);

    // No explicit sink → processor falls back to its default (stderr).
    // sink を明示しない → プロセッサは既定の出力先（stderr）にフォールバックする。
    expect(logToSpanOptions().diagnosticsSink).toBeUndefined();

    // End-to-end: a real processor with no sink must report a failed export
    // on stderr, not drop it silently.
    // エンドツーエンド確認: sink を持たない本物のプロセッサは、エクスポート失敗を黙って捨てずに stderr へ報告しなければならない。
    // 【補足】vi.importActual() でモックではない実装を取り出し、必ず失敗する偽エクスポーターと組み合わせる。
    const { LogToSpanProcessor: RealProcessor } = await vi.importActual<
      typeof import('./log-to-span-processor.js')
    >('./log-to-span-processor.js');
    const failingExporter = {
      export: (
        _spans: unknown,
        cb: (r: { code: number; error?: Error }) => void,
      ) => cb({ code: 1, error: new Error('boom') }),
      shutdown: () => Promise.resolve(),
      forceFlush: () => Promise.resolve(),
    };
    const realProcessor = new RealProcessor(
      failingExporter as unknown as ConstructorParameters<
        typeof RealProcessor
      >[0],
      { flushIntervalMs: 60000 },
    );
    const stderrWrite = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      realProcessor.onEmit({
        body: 'event',
        hrTime: [1000, 0] as [number, number],
        attributes: { 'event.name': 'event' },
      } as unknown as Parameters<typeof realProcessor.onEmit>[0]);
      await realProcessor.forceFlush();
      expect(stderrWrite).toHaveBeenCalledWith(
        '[LogToSpan] export failed: code=1 error="boom"\n',
      );
    } finally {
      stderrWrite.mockRestore();
      await realProcessor.shutdown();
    }
  });

  // 【補足】gRPC ではシグナル別エンドポイントだけの構成をサポートしないため、警告を出して起動自体をスキップする。
  it('should warn and skip startup for gRPC per-signal endpoints without base endpoint', async () => {
    const diagWarnSpy = vi.spyOn(diag, 'warn').mockImplementation(() => {});
    try {
      stub({
        getTelemetryOtlpProtocol: 'grpc',
        getTelemetryOtlpEndpoint: '',
        ...TRACES_ONLY,
      });

      await initializeTelemetry(mockConfig);

      expect(diagWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Telemetry SDK startup was skipped'),
      );
      expect(NodeSDK.prototype.start).not.toHaveBeenCalled();
      expect(isTelemetrySdkInitialized()).toBe(false);
    } finally {
      diagWarnSpy.mockRestore();
    }
  });

  // 【補足】metricReaders を空配列で明示することで、NodeSDK が環境変数から既定のメトリクス送信を
  // 勝手に構成しないようにしている【推測】。
  it('explicitly disables metrics when no HTTP metrics endpoint is configured', async () => {
    viaHttp('', {
      getTelemetryOtlpTracesEndpoint: 'http://traces-host/v1/traces',
    });

    await initializeTelemetry(mockConfig);

    expect(NodeSDK).toHaveBeenCalledWith(
      expect.objectContaining({ metricReaders: [] }),
    );
  });

  // 【補足】出力ファイル（outfile）指定時はファイルへ書き出すエクスポーターを使い、OTLP は一切使わない。
  it('should not use OTLP exporters when telemetryOutfile is set', async () => {
    stub({ getTelemetryOutfile: path.join(os.tmpdir(), 'test.log') });
    await initializeTelemetry(mockConfig);

    expect(OTLPTraceExporter).not.toHaveBeenCalled();
    expect(OTLPLogExporter).not.toHaveBeenCalled();
    expect(OTLPMetricExporter).not.toHaveBeenCalled();
    expect(OTLPTraceExporterHttp).not.toHaveBeenCalled();
    expect(OTLPLogExporterHttp).not.toHaveBeenCalled();
    expect(OTLPMetricExporterHttp).not.toHaveBeenCalled();
    expect(NodeSDK.prototype.start).toHaveBeenCalled();
    expect(NodeSDK).toHaveBeenCalledWith(
      expect.objectContaining({ autoDetectResources: false }),
    );
  });

  // 【補足】SIGTERM/SIGINT/exit に非同期の終了ハンドラを登録しないこと。終了処理は呼び出し側
  // （CLI やデーモン）が明示的に shutdownTelemetry() を呼んで行う設計【推測】。
  it('should not register async process shutdown handlers', async () => {
    const processOnSpy = vi.spyOn(process, 'on');
    try {
      await initializeTelemetry(mockConfig);

      for (const signal of ['SIGTERM', 'SIGINT', 'exit']) {
        expect(processOnSpy).not.toHaveBeenCalledWith(
          signal,
          expect.any(Function),
        );
      }
    } finally {
      processOnSpy.mockRestore();
    }
  });

  it('should mark telemetry uninitialized after shutdown', async () => {
    await initializeTelemetry(mockConfig);

    await shutdownTelemetry();

    expect(isTelemetrySdkInitialized()).toBe(false);
  });

  it('should set service.version to the application version, not Node.js version', async () => {
    await initializeTelemetry(mockConfig);

    const resource = getResourceAttributes();
    expect(resource['service.version']).toBe('1.0.0-test');
    expect(resource['service.version']).not.toBe(process.version);
  });

  // 【補足】SDK の shutdown が永遠に終わらない（決して解決しない Promise）場合でも、10 秒のタイムアウトで
  // 打ち切って警告し、終了処理が CLI の終了を止めないことを偽タイマーで確認する。
  it('should complete shutdown within timeout when SDK shutdown hangs', async () => {
    vi.useFakeTimers();
    const shutdownSpy = vi
      .spyOn(NodeSDK.prototype, 'shutdown')
      .mockReturnValue(new Promise<void>(() => {}));
    const diagWarnSpy = vi.spyOn(diag, 'warn').mockImplementation(() => {});
    try {
      await initializeTelemetry(mockConfig);

      const shutdownPromise = shutdownTelemetry();
      // Advance past the 10s timeout
      // 10 秒のタイムアウトを越えるまで時間を進める
      await vi.advanceTimersByTimeAsync(10_000);
      await shutdownPromise;

      expect(isTelemetrySdkInitialized()).toBe(false);
      expect(diagWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Telemetry shutdown timed out'),
      );
    } finally {
      shutdownSpy.mockRestore();
      diagWarnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('should complete shutdown normally when SDK resolves before timeout', async () => {
    const shutdownSpy = vi
      .spyOn(NodeSDK.prototype, 'shutdown')
      .mockResolvedValue();
    try {
      await initializeTelemetry(mockConfig);

      await shutdownTelemetry();

      expect(isTelemetrySdkInitialized()).toBe(false);
    } finally {
      shutdownSpy.mockRestore();
    }
  });

  it('should log error when sdk.shutdown() rejects', async () => {
    const shutdownSpy = vi
      .spyOn(NodeSDK.prototype, 'shutdown')
      .mockReturnValue(Promise.reject(new Error('shutdown failed')));
    const diagErrorSpy = vi.spyOn(diag, 'error').mockImplementation(() => {});
    try {
      await initializeTelemetry(mockConfig);

      await shutdownTelemetry();

      expect(isTelemetrySdkInitialized()).toBe(false);
      expect(diagErrorSpy).toHaveBeenCalledWith(
        'Error shutting down SDK:',
        expect.any(Error),
      );
    } finally {
      shutdownSpy.mockRestore();
      diagErrorSpy.mockRestore();
    }
  });

  it('should fall back to "unknown" when getCliVersion returns undefined', async () => {
    stub({ getCliVersion: undefined });
    await initializeTelemetry(mockConfig);

    expect(getResourceAttributes()['service.version']).toBe('unknown');
  });

  // 【補足】Resource（全テレメトリに付く共通メタデータ）の組み立てを検証する。
  // service.name はユーザー指定が優先（空や空白のみなら既定値）、service.version と session.id は
  // ユーザー指定を無視する。session.id を Resource に載せると全メトリクスに付いてカーディナリティが爆発するため。
  describe('Resource attributes', () => {
    /** Initializes with `userAttributes` (if given); returns the Resource's. （`userAttributes` があれば設定して初期化し、Resource の属性を返す） */
    const resourceWith = async (userAttributes?: Record<string, string>) => {
      if (userAttributes) {
        stub({ getTelemetryResourceAttributes: userAttributes });
      }
      await initializeTelemetry(mockConfig);
      return getResourceAttributes();
    };

    it('does not place session.id on the Resource', async () => {
      expect((await resourceWith())['session.id']).toBeUndefined();
    });

    it('always sets service.name and service.version from runtime', async () => {
      const attrs = await resourceWith();
      expect(attrs['service.name']).toBe('qwen-code');
      expect(attrs['service.version']).toBe('1.0.0-test');
    });

    it('attaches user-provided resource attributes', async () => {
      const attrs = await resourceWith({ team: 'platform', env: 'prod' });
      expect(attrs['team']).toBe('platform');
      expect(attrs['env']).toBe('prod');
    });

    it('user-provided service.name wins over default', async () => {
      const attrs = await resourceWith({ 'service.name': 'qwen-code-ci' });
      expect(attrs['service.name']).toBe('qwen-code-ci');
    });

    it('user-provided service.version is ignored (runtime value wins)', async () => {
      const attrs = await resourceWith({ 'service.version': '99.0.0-fake' });
      expect(attrs['service.version']).toBe('1.0.0-test');
    });

    it('empty-string service.name from settings falls back to default', async () => {
      // Reviewer caught: `??` would let "" pass; `||` correctly falls back
      // so backends never see a blank service name.
      // レビューで指摘: `??` では "" が通ってしまう。`||` なら正しくフォールバックするので、
      // バックエンドが空のサービス名を受け取ることはない。
      const attrs = await resourceWith({ 'service.name': '' });
      expect(attrs['service.name']).toBe('qwen-code');
    });

    it('whitespace-only service.name from settings falls back to default', async () => {
      // Reviewer caught: plain `||` lets `" "` through; `.trim() ||
      // SERVICE_NAME` also covers whitespace (the env path yields it via `%20`).
      // レビューで指摘: 単なる `||` では `" "` が通ってしまう。`.trim() || SERVICE_NAME` なら空白のみも扱える
      // （環境変数経由では `%20` のデコードで空白のみの値が生じうる）。
      const attrs = await resourceWith({ 'service.name': '   ' });
      expect(attrs['service.name']).toBe('qwen-code');
    });

    // 【補足】resource-attributes.ts で蓄積された警告があれば、起動時にコンソールへ要約を 1 回出す
    // （diag.warn はデバッグログにしか出ずユーザーが気付けないため）。無ければ何も出さない。
    it('emits a console summary when resource-attribute warnings are present', async () => {
      const consoleWarnSpy = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => {});
      try {
        stub({
          getTelemetryResourceAttributeWarnings: [
            'OTEL_RESOURCE_ATTRIBUTES cannot override reserved key "service.version"; ignoring',
            'Skipping malformed OTEL_RESOURCE_ATTRIBUTES entry: "bogus"',
          ],
        });
        await initializeTelemetry(mockConfig);
        const header = consoleWarnSpy.mock.calls[0]?.[0] ?? '';
        expect(header).toContain('2 resource attribute issue');
        expect(
          consoleWarnSpy.mock.calls.some((c) =>
            String(c[0]).includes('reserved key'),
          ),
        ).toBe(true);
      } finally {
        consoleWarnSpy.mockRestore();
      }
    });

    it('no console output when warnings list is empty', async () => {
      const consoleWarnSpy = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => {});
      try {
        await initializeTelemetry(mockConfig);
        expect(consoleWarnSpy).not.toHaveBeenCalled();
      } finally {
        consoleWarnSpy.mockRestore();
      }
    });

    it('user-provided session.id is stripped (defense-in-depth)', async () => {
      // A caller bypassing resolveTelemetrySettings() feeds raw input into
      // Config; session.id on the Resource would leak onto every data point.
      // resolveTelemetrySettings() を経由しない呼び出し元は生の入力を Config に入れてしまう。
      // Resource に session.id が載ると全データポイントに漏れ出すので、ここでも除去する（多層防御）。
      const attrs = await resourceWith({ 'session.id': 'spoofed', team: 'x' });
      expect(attrs['session.id']).toBeUndefined();
      expect(attrs['team']).toBe('x');
    });
  });

  // 【補足】LLM API など外部への HTTP リクエストに traceparent ヘッダーを付けるかどうかの切り替え。
  // 既定では何も注入しない no-op の伝搬器（TextMapPropagator）を設定し、利用者が明示的に有効化
  // （propagateTraceContext=true）したときだけ SDK 既定の W3C 伝搬器を使う。
  describe('Outbound trace-context propagation gate', () => {
    function getTextMapPropagator(): unknown {
      return (sdkOptions() as { textMapPropagator?: unknown })
        .textMapPropagator;
    }

    it('installs a no-op TextMapPropagator by default (propagateTraceContext=false)', async () => {
      // Per PR #4390 R4 split, traceparent is NOT written onto the outbound
      // wire: inject() must be a no-op so Undici's propagation.inject(carrier)
      // writes nothing into outgoing request headers.
      // PR #4390 R4 の分割方針により、traceparent は外向き通信に書き込まない:
      // inject() は no-op でなければならず、Undici の propagation.inject(carrier) は送信リクエストのヘッダーに何も書かない。
      await initializeTelemetry(mockConfig);
      const propagator = getTextMapPropagator() as
        | { inject: (...args: unknown[]) => void; fields: () => string[] }
        | undefined;
      expect(propagator).toBeDefined();
      expect(typeof propagator!.inject).toBe('function');
      // fields() is empty → no headers to clear / no propagator state.
      // fields() は空 → 消すべきヘッダーも伝搬器の状態も無い。
      expect(propagator!.fields()).toEqual([]);
      // inject is a no-op — does not throw, does not mutate the carrier.
      // inject は no-op — 例外を投げず、carrier（ヘッダーの入れ物）も変更しない。
      const carrier: Record<string, string> = { existing: 'h' };
      expect(() =>
        propagator!.inject({} as never, carrier, {} as never),
      ).not.toThrow();
      expect(carrier).toEqual({ existing: 'h' });
    });

    it('uses the SDK default propagator when propagateTraceContext=true (operator opt-in)', async () => {
      stub({ getOutboundCorrelationPropagateTraceContext: true });
      await initializeTelemetry(mockConfig);
      // Omitted from NodeSDK options → the SDK installs its default W3C
      // trace-context + baggage CompositePropagator. Asserted as absence at
      // the constructor because sdk-node (which builds it) is auto-mocked.
      // NodeSDK のオプションから省略 → SDK が既定の W3C trace-context + baggage の CompositePropagator を設定する。
      // それを組み立てる sdk-node は自動モックなので、コンストラクタ引数に「無いこと」で検証する。
      expect(getTextMapPropagator()).toBeUndefined();
    });
  });

  // 【補足】HTTP 計装（node:http 用の HttpInstrumentation と、fetch/undici 用の UndiciInstrumentation）の設定を検証する。
  // 核心は「OTLP エクスポーター自身の送信リクエストは計装から除外する」こと。除外しないと、
  // 送信するたびにクライアントスパンが生まれ、それをまた送信して…という無限ループ（feedback loop）になる。
  // 一方で LLM プロバイダーへの通信は計装対象のままにする必要がある。
  // URL 照合はオリジン完全一致 + パスのセグメント境界で行い、ポート・ホスト名・パスの接頭辞の取り違えを防ぐ。
  describe('Instrumentations', () => {
    const COLLECTOR = 'http://collector.example.com:4318';
    const OPENAI = ['https://api.openai.com', '/v1/chat/completions'] as const;

    /**
     * Initializes (over HTTP to `endpoint` when given); returns Undici's
     * ignoreRequestHook as (origin, path).
     *
     * 日本語
     * （`endpoint` が指定されれば HTTP で）初期化し、Undici の ignoreRequestHook を
     * (origin, path) を受け取る関数として返す。
     */
    const undiciIgnores = async (...http: [] | Parameters<typeof viaHttp>) => {
      if (http.length) viaHttp(...http);
      await initializeTelemetry(mockConfig);
      const config = vi.mocked(UndiciInstrumentation).mock.calls[0]![0]! as {
        ignoreRequestHook: (req: { origin: string; path: string }) => boolean;
      };
      return (origin: string, path: string) =>
        config.ignoreRequestHook({ origin, path });
    };

    /** Initializes over HTTP; returns HttpInstrumentation's outgoing hook. （HTTP で初期化し、HttpInstrumentation の送信リクエスト除外フックを返す） */
    const httpIgnores = async (endpoint: string) => {
      viaHttp(endpoint);
      await initializeTelemetry(mockConfig);
      const config = vi.mocked(HttpInstrumentation).mock.calls[0]![0]! as {
        ignoreOutgoingRequestHook: (req: {
          protocol?: string;
          host?: string;
          hostname?: string;
          port?: string | number;
          path: string;
        }) => boolean;
      };
      return (req: Parameters<typeof config.ignoreOutgoingRequestHook>[0]) =>
        config.ignoreOutgoingRequestHook(req);
    };

    it('registers both HttpInstrumentation and UndiciInstrumentation', async () => {
      await initializeTelemetry(mockConfig);
      const instrumentations = (sdkOptions().instrumentations ??
        []) as unknown[];
      // The mocks make HttpInstrumentation / UndiciInstrumentation auto-mocked
      // classes; instance-of checks against the mocked class still work.
      // モックにより HttpInstrumentation / UndiciInstrumentation は自動モックのクラスになるが、
      // そのモッククラスに対する instanceof 判定はそのまま機能する。
      expect(
        instrumentations.some((i) => i instanceof HttpInstrumentation),
      ).toBe(true);
      expect(
        instrumentations.some((i) => i instanceof UndiciInstrumentation),
      ).toBe(true);
    });

    it('UndiciInstrumentation receives ignoreRequestHook that skips configured OTLP endpoints', async () => {
      const ignores = await undiciIgnores(COLLECTOR);
      // Configured OTLP endpoint must be skipped to avoid feedback loops.
      // 設定済みの OTLP エンドポイントは、無限ループを避けるため除外されなければならない。
      expect(ignores(COLLECTOR, '/v1/traces')).toBe(true);
      // Non-OTLP URLs (e.g. an LLM provider) must be traced.
      // OTLP 以外の URL（例: LLM プロバイダー）は計測されなければならない。
      expect(
        ignores(
          'https://dashscope.aliyuncs.com',
          '/compatible-mode/v1/chat/completions',
        ),
      ).toBe(false);
    });

    it('ignoreRequestHook is a pure no-op when no OTLP endpoint is configured', async () => {
      stub({
        getTelemetryOtlpEndpoint: '',
        ...NO_SIGNAL_ENDPOINTS,
        getTelemetryOutfile: '/tmp/x',
      });
      const ignores = await undiciIgnores();
      // No OTLP endpoint → nothing to ignore. Returning false means every
      // request gets a client span (the desired behavior in outfile mode).
      // OTLP エンドポイントが無い → 除外対象も無い。false を返すので全リクエストにクライアントスパンが付く
      // （出力ファイルモードで望ましい挙動）。
      expect(ignores(...OPENAI)).toBe(false);
    });

    it('ignoreRequestHook handles per-signal endpoint configuration', async () => {
      const ignores = await undiciIgnores('', {
        getTelemetryOtlpTracesEndpoint:
          'http://traces.example.com:4318/v1/traces',
        getTelemetryOtlpLogsEndpoint: 'http://logs.example.com:4318/v1/logs',
      });
      // Traces and logs endpoints match verbatim; an unrelated host does not.
      // traces と logs のエンドポイントはそのまま一致し、無関係なホストは一致しない。
      expect(ignores('http://traces.example.com:4318', '/v1/traces')).toBe(
        true,
      );
      expect(ignores('http://logs.example.com:4318', '/v1/logs')).toBe(true);
      expect(ignores(...OPENAI)).toBe(false);
    });

    it('ignoreRequestHook strips query string from incoming path for matching', async () => {
      // OTel SDK may append query params to OTLP requests; we still want
      // those to be ignored.
      // OTel SDK は OTLP リクエストにクエリパラメータを付けることがあるが、それらも除外したい。
      const ignores = await undiciIgnores(COLLECTOR);
      expect(ignores(COLLECTOR, '/v1/traces?token=secret')).toBe(true);
    });

    it('ignoreRequestHook strips #fragment from incoming path for matching', async () => {
      const ignores = await undiciIgnores(COLLECTOR);
      expect(ignores(COLLECTOR, '/v1/traces#fragment')).toBe(true);
    });

    it('ignoreRequestHook normalizes endpoint config quoted in settings.json', async () => {
      // Quoted settings.json values (`"otlpEndpoint": "\"http://...\""`) would
      // otherwise miss the prefix match and reintroduce the feedback loop.
      // Per PR review feedback.
      // settings.json で引用符付きの値（`"otlpEndpoint": "\"http://...\""`）を書かれると、
      // そのままでは接頭辞一致に失敗し、無限ループが再発してしまう。PR レビューの指摘による対応。
      const ignores = await undiciIgnores(`"${COLLECTOR}"`);
      expect(ignores(COLLECTOR, '/v1/traces')).toBe(true);
    });

    it('ignoreRequestHook strips #fragment from configured endpoint', async () => {
      const ignores = await undiciIgnores(`${COLLECTOR}/v1/traces#anchor`);
      expect(ignores(COLLECTOR, '/v1/traces')).toBe(true);
    });

    it('ignoreRequestHook does NOT bleed across port boundary (4318 vs 43180)', async () => {
      // A naive `url.startsWith(prefix)` would match `http://host:43180/...`
      // against prefix `http://host:4318`; origin comparison is exact, so a
      // different port must not match.
      // 素朴な `url.startsWith(prefix)` だと接頭辞 `http://host:4318` が `http://host:43180/...` に一致してしまう。
      // オリジン比較は完全一致なので、異なるポートは一致してはならない。
      const ignores = await undiciIgnores(COLLECTOR);
      expect(ignores(`${COLLECTOR}0`, '/v1/traces')).toBe(false);
    });

    it('ignoreRequestHook does NOT bleed across hostname boundary (otlp vs otlp.evil)', async () => {
      // Hostname suffix collision: origin comparison is exact, so prefix
      // `https://otlp.example.com` must NOT match `...example.com.evil.net`.
      // ホスト名の接尾辞衝突: オリジン比較は完全一致なので、接頭辞 `https://otlp.example.com` は
      // `...example.com.evil.net` に一致してはならない。
      const ignores = await undiciIgnores('https://otlp.example.com');
      expect(ignores('https://otlp.example.com.evil.net', '/v1/traces')).toBe(
        false,
      );
    });

    it('ignoreRequestHook does NOT bleed across path-segment boundary (/v1 vs /v1foo)', async () => {
      // Prefix `http://host/v1` must NOT match `http://host/v1foo/x`.
      // 接頭辞 `http://host/v1` は `http://host/v1foo/x` に一致してはならない（パスはセグメント単位で比較）。
      const ignores = await undiciIgnores(`${COLLECTOR}/v1`);
      expect(ignores(COLLECTOR, '/v1foo/x')).toBe(false);
      // Sanity: same-origin match still works.
      // 健全性確認: 同一オリジンでの一致は引き続き機能する。
      expect(ignores(COLLECTOR, '/v1/traces')).toBe(true);
    });

    it('normalizeOtlpPrefix rejects unparseable URLs entirely (no dangerous "http" fallback)', async () => {
      // Critical fix: the old catch fallback turned a typo like `"http"` into
      // prefix `"http"`, which startsWith-matched every outbound request and
      // silently disabled all instrumentation. Now: undefined + diag warning.
      // 重要な修正: 以前の catch 時のフォールバックは `"http"` のような誤記を接頭辞 `"http"` にしてしまい、
      // それが全ての送信リクエストに startsWith で一致して、計装を黙って全部無効化していた。
      // 現在は undefined を返し diag で警告する。
      const warnSpy = vi.spyOn(diag, 'warn').mockImplementation(() => {});
      const ignores = await undiciIgnores(
        'not-a-valid-url',
        NO_SIGNAL_ENDPOINTS,
      );
      // No prefix → hook is a no-op, so outbound LLM requests are NOT masked
      // (the old "http" fallback masked everything).
      // 接頭辞なし → フックは no-op なので、LLM への送信リクエストは隠されない
      // （以前の "http" フォールバックは全てを隠していた）。
      expect(ignores(...OPENAI)).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('not a valid URL'),
      );
      warnSpy.mockRestore();
    });

    it('HttpInstrumentation also receives ignoreOutgoingRequestHook for OTLP exporter', async () => {
      // The OTLP HTTP exporter uses node:http (HttpInstrumentation, NOT
      // undici); without this guard every upload batch makes a parasitic
      // client span → feedback loop. PR #4390 review feedback.
      // OTLP の HTTP エクスポーターは node:http を使う（undici ではなく HttpInstrumentation の対象）。
      // このガードが無いと、送信バッチごとに寄生的なクライアントスパンが生まれ無限ループになる。PR #4390 のレビュー指摘。
      const ignores = await httpIgnores(COLLECTOR);
      // OTLP upload to configured collector → skipped.
      // 設定済みコレクターへの OTLP 送信 → 除外される。
      expect(
        ignores({
          protocol: 'http:',
          host: 'collector.example.com:4318',
          hostname: 'collector.example.com',
          port: 4318,
          path: '/v1/traces',
        }),
      ).toBe(true);
      // Unrelated LLM endpoint → traced.
      // 無関係な LLM エンドポイント → 計測される。
      expect(
        ignores({
          protocol: 'https:',
          host: 'dashscope.aliyuncs.com',
          hostname: 'dashscope.aliyuncs.com',
          path: '/compatible-mode/v1/chat/completions',
        }),
      ).toBe(false);
    });

    it('matches default-port requests against a portless prefix (URL.origin parity)', async () => {
      // Regression: `URL.origin` drops `:80`, but the hook's manual
      // `${proto}://${host}${portPart}` kept it, so prefix and request origin
      // diverged → guard bypassed → feedback loop. PR #4390 review (wenshao).
      // 回帰防止: `URL.origin` は `:80` を省くが、フックが手作業で組み立てる `${proto}://${host}${portPart}` は
      // それを残していたため、接頭辞とリクエストのオリジンが食い違い → ガードがすり抜け → 無限ループ。
      const ignores = await httpIgnores('http://collector.example.com');
      // Default port HTTP request to portless prefix → must match.
      // 既定ポートへの HTTP リクエストは、ポート無しの接頭辞に一致しなければならない。
      expect(
        ignores({
          protocol: 'http:',
          hostname: 'collector.example.com',
          port: 80,
          path: '/v1/traces',
        }),
      ).toBe(true);
    });

    it('fails open when req.protocol is missing (no silent HTTPS guard bypass)', async () => {
      // Regression: the old `|| 'http'` fallback bucketed HTTPS requests
      // without `req.protocol` as HTTP, so HTTPS OTLP endpoints never matched
      // → guard bypassed → unbounded feedback loop. Now missing proto → false
      // → instrumented (worst case an observable parasitic span).
      // PR #4390 review feedback (wenshao).
      // 回帰防止: 以前の `|| 'http'` フォールバックは `req.protocol` を持たない HTTPS リクエストを
      // HTTP として扱ったため、HTTPS の OTLP エンドポイントに一致せず → ガードがすり抜け → 際限ない無限ループ。
      // 現在はプロトコル不明 → false → 計測される（最悪でも観測可能な寄生スパンが 1 つ増えるだけ）。
      // 【補足】「フェイルオープン」= 判断できないときは除外しない側に倒す設計。
      const ignores = await httpIgnores('https://collector.example.com:4318');
      expect(
        ignores({
          // protocol intentionally omitted
          // protocol は意図的に省略している
          hostname: 'collector.example.com',
          port: 4318,
          path: '/v1/traces',
        }),
      ).toBe(false);
    });

    it('strips port from req.host fallback to avoid `host:port:port` URL reject', async () => {
      // Without `req.hostname`, `req.host` may carry `:port` already;
      // appending `:${req.port}` gave `http://collector:4318:4318`, which URL
      // rejects → silent guard bypass. Unreachable today (otlp-exporter-base
      // always sets `hostname`) but the fallback must be correct.
      // PR #4390 review feedback (wenshao).
      // `req.hostname` が無いと `req.host` が既に `:port` を含むことがあり、そこへ `:${req.port}` を足すと
      // `http://collector:4318:4318` になって URL が拒否 → ガードが黙ってすり抜ける。現状では到達しない
      // （otlp-exporter-base は常に `hostname` を設定する）が、フォールバックも正しくなければならない。
      const ignores = await httpIgnores(COLLECTOR);
      expect(
        ignores({
          protocol: 'http:',
          // hostname intentionally absent; host carries the port already
          // hostname は意図的に省略。host が既にポートを含んでいる
          host: 'collector.example.com:4318',
          port: 4318,
          path: '/v1/traces',
        }),
      ).toBe(true);
    });

    it('normalizeOtlpPrefix strips asymmetric quotes for parity with parseOtlpEndpoint', async () => {
      // parseOtlpEndpoint (line 109) strips asymmetric quotes with
      // /^["']|["']$/g; normalizeOtlpPrefix stripped only symmetric ones, so a
      // settings.json typo like `"value'` connected the exporter while the
      // guard got undefined → parasitic-span loop. PR #4390 review (wenshao).
      // parseOtlpEndpoint（109 行目）は /^["']|["']$/g で非対称な引用符も除去するが、normalizeOtlpPrefix は
      // 対称なものしか除去していなかった。そのため settings.json の `"value'` のような誤記で、エクスポーターは
      // 接続できるのにガードは undefined になり → 寄生スパンのループが起きていた。
      // 【補足】行番号「line 109」は当時のもの。現在 parseOtlpEndpoint 相当の処理は sdk-impl.ts にある。
      const ignores = await undiciIgnores(
        `"${COLLECTOR}'`,
        NO_SIGNAL_ENDPOINTS,
      );
      // Asymmetric-quoted endpoint normalized → guard matches OTLP traffic.
      // 非対称な引用符付きエンドポイントも正規化され → ガードが OTLP 通信に一致する。
      expect(ignores(COLLECTOR, '/v1/traces')).toBe(true);
    });
  });
});

// 【補足】refreshSessionContext() はセッション切替時（config/config.ts の startNewSession()）に呼ばれ、
// 新しいセッション ID でルートトレースコンテキストを作り直して session-context.ts に保存する。
// 初期化前は何もしないこと、失敗しても例外を外へ出さないことも検証する。
describe('refreshSessionContext', () => {
  let mockConfig: Config;

  beforeEach(() => {
    vi.clearAllMocks();
    // This describe's config has no sensitive-span-attributes getter.
    // この describe の config には機微なスパン属性用の getter を持たせない。
    // 【補足】分割代入で該当プロパティを取り除き（_omitted は未使用変数）、残りを ...fields に集めている。
    const { getTelemetryIncludeSensitiveSpanAttributes: _omitted, ...fields } =
      baseConfig();
    mockConfig = fields as unknown as Config;
  });

  afterEach(async () => {
    await shutdownTelemetry();
  });

  it('should update session context when telemetry is initialized', async () => {
    await initializeTelemetry(mockConfig);

    refreshSessionContext('new-session-id');

    expect(createSessionRootContext).toHaveBeenCalledWith('new-session-id');
    expect(setSessionContext).toHaveBeenCalledWith(
      { __sessionId: 'new-session-id' },
      'new-session-id',
    );
  });

  it('should be a no-op when telemetry is not initialized', () => {
    // Do NOT call initializeTelemetry — telemetryInitialized remains false
    // initializeTelemetry を呼ばない — telemetryInitialized は false のまま
    refreshSessionContext('some-session');

    expect(createSessionRootContext).not.toHaveBeenCalled();
    expect(setSessionContext).not.toHaveBeenCalled();
  });

  it('should not throw when refreshing session context fails', async () => {
    await initializeTelemetry(mockConfig);
    vi.clearAllMocks();
    vi.mocked(createSessionRootContext).mockImplementationOnce(() => {
      throw new Error('session context failed');
    });

    expect(() => refreshSessionContext('bad-session')).not.toThrow();

    expect(createSessionRootContext).toHaveBeenCalledWith('bad-session');
    expect(setSessionContext).not.toHaveBeenCalled();
  });
});

// 【補足】シェルツールで起動する子プロセスへトレースコンテキスト（TRACEPARENT 環境変数等）を
// 引き継ぐかどうかの設定が、初期化時に config に従って有効化され、終了時に false へ戻されることを検証する。
describe('shell trace propagation wiring', () => {
  let mockConfig: Config;

  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig = baseConfig() as unknown as Config;
  });

  afterEach(async () => {
    await shutdownTelemetry();
  });

  it('sets shell trace propagation on init based on config', async () => {
    const config = {
      ...mockConfig,
      getOutboundCorrelationPropagateTraceContext: () => true,
    } as unknown as Config;

    await initializeTelemetry(config);

    expect(setShellTracePropagation).toHaveBeenCalledWith(true);
  });

  it('resets shell trace propagation on shutdown', async () => {
    await initializeTelemetry(mockConfig);
    vi.mocked(setShellTracePropagation).mockClear();

    await shutdownTelemetry();

    expect(setShellTracePropagation).toHaveBeenCalledWith(false);
  });
});
