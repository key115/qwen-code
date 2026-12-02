/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Light facade of the telemetry SDK split (issue #4748).
 *
 * Hot-path modules (`loggers.ts`, `session-tracing.ts`) statically gate every
 * telemetry call on `isTelemetrySdkInitialized()`, so this module must stay
 * cheap: its only runtime `@opentelemetry/*` dependency is `@opentelemetry/api`.
 * All heavy SDK assembly (NodeSDK, instrumentations, and — one level further
 * down, per configured protocol — the OTLP exporter chains) lives in
 * `sdk-impl.ts` and is loaded via dynamic `import()` only when telemetry is
 * actually enabled.
 *
 * 日本語
 * テレメトリ SDK 分割（issue #4748）の軽量ファサード。
 *
 * ホットパスのモジュール（`loggers.ts`、`session-tracing.ts`）は、すべてのテレメトリ呼び出しを
 * 静的 import した `isTelemetrySdkInitialized()` で判定するため、このモジュールは軽量でなければ
 * ならない: 実行時の `@opentelemetry/*` 依存は `@opentelemetry/api` だけ。重い SDK の組み立て
 * （NodeSDK、計装（instrumentation）、さらにその下で、設定されたプロトコルごとの OTLP
 * エクスポーター群）はすべて `sdk-impl.ts` にあり、テレメトリが実際に有効なときだけ動的
 * `import()` で読み込まれる。
 *
 * 【補足】このファイルの役割: テレメトリのライフサイクル（初期化・セッション切替・終了・
 * メトリクスのフラッシュ）を管理する公開 API。
 * - initializeTelemetry(): packages/cli/src/startup/startup-prefetch.ts（CLI 起動時の遅延タスク）、
 *   packages/cli/src/acp-integration/acpAgent.ts、packages/cli/src/serve/run-qwen-serve.ts から呼ばれる。
 * - shutdownTelemetry(): packages/cli/src/nonInteractiveCli.ts の終了時やデーモン終了時に呼ばれる。
 * - 状態（sdk / telemetryInitialized など）はモジュールレベル変数で持つシングルトン構成。
 */

import { DiagLogLevel, diag } from '@opentelemetry/api';
import type { DiagLogger } from '@opentelemetry/api';
import type { NodeSDK } from '@opentelemetry/sdk-node';
import type { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import type { TelemetryRuntimeConfig } from './runtime-config.js';
import { initializeMetrics } from './metrics.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { createSessionRootContext } from './tracer.js';
import { getCurrentSessionId, setSessionContext } from './session-context.js';
import { setShellTracePropagation } from './trace-context.js';
import { endAllInteractionSpans } from './session-tracing.js';
import { emitSessionEnd, emitSessionStart } from './session-events.js';

// 【補足】OTel 内部の診断ログ（diag）を、qwen-code のデバッグロガー（'OTEL' タグ）へ流す
// アダプター。verbose は対応するレベルが無いので debug に寄せている。
function createTelemetryDiagLogger(): DiagLogger {
  const debugLogger = createDebugLogger('OTEL');
  return {
    error: (message, ...args) => debugLogger.error(message, ...args),
    warn: (message, ...args) => debugLogger.warn(message, ...args),
    info: (message, ...args) => debugLogger.info(message, ...args),
    debug: (message, ...args) => debugLogger.debug(message, ...args),
    verbose: (message, ...args) => debugLogger.debug(message, ...args),
  };
}

// For troubleshooting, set the log level to DiagLogLevel.DEBUG.
// OTel SDK diagnostics must not write to console because console output can be
// surfaced in user-visible UI. Keep diagnostics in the debug log instead.
//
// 日本語
// トラブルシューティング時はログレベルを DiagLogLevel.DEBUG にする。
// OTel SDK の診断出力はコンソールに書いてはならない（コンソール出力はユーザーに見える UI に
// 表示されうるため）。代わりにデバッグログに残す。
// 【補足】この行はモジュール読み込み時（import 時）に一度だけ実行される副作用。
diag.setLogger(createTelemetryDiagLogger(), DiagLogLevel.WARN);

// Ceiling for sdk.shutdown() when called directly (e.g. non-interactive mode).
// In interactive mode, runExitCleanup() imposes its own tighter per-function
// (2s) and overall (5s) timeouts, so this value is effectively unreachable there.
//
// 日本語
// sdk.shutdown() を直接呼んだ場合（例: 非対話モード）の上限時間。
// 対話モードでは runExitCleanup() が独自に、より厳しい関数単位（2 秒）と全体（5 秒）の
// タイムアウトを課すため、そちらではこの値に実質到達しない。
const SHUTDOWN_TIMEOUT_MS = 10_000;

// 【補足】モジュールレベルの状態:
// - sdk: 起動済みの NodeSDK インスタンス
// - telemetryInitialized: 起動完了フラグ（ホットパスはこれだけを見る）
// - telemetryInitPromise / telemetryShutdownPromise: 同時呼び出しを 1 本にまとめるための進行中 Promise
// - activeMetricReader: forceFlushMetrics() 用に保持するメトリクスリーダー
let sdk: NodeSDK | undefined;
let telemetryInitialized = false;
let telemetryInitPromise: Promise<void> | undefined;
let telemetryShutdownPromise: Promise<void> | undefined;
let activeMetricReader: PeriodicExportingMetricReader | undefined;

const OTEL_EXPORTER_ENV_VARS = [
  'OTEL_TRACES_EXPORTER',
  'OTEL_LOGS_EXPORTER',
  'OTEL_METRICS_EXPORTER',
] as const;

// 【補足】NodeSDK.start() の間だけ OTEL_*_EXPORTER 環境変数を一時的に削除し、終了後に元へ戻す。
// （typeof OTEL_EXPORTER_ENV_VARS)[number] は `as const` 配列の要素型（3 つの文字列リテラルの
// ユニオン）を取り出す TypeScript の書き方。
function startSdkWithExplicitExporters(currentSdk: NodeSDK): void {
  const previousValues = new Map<
    (typeof OTEL_EXPORTER_ENV_VARS)[number],
    string | undefined
  >();
  for (const name of OTEL_EXPORTER_ENV_VARS) {
    previousValues.set(name, process.env[name]);
    delete process.env[name];
  }

  try {
    // qwen-code supplies explicit exporters for every enabled signal. Prevent
    // sdk-node's OTEL_*_EXPORTER auto-configuration from constructing a second
    // exporter (the bundled CLI intentionally omits those packages).
    // qwen-code は有効な全信号に対して明示的にエクスポーターを渡している。sdk-node の
    // OTEL_*_EXPORTER による自動構成が 2 つ目のエクスポーターを作らないようにする
    // （バンドル版 CLI はそれらのパッケージを意図的に含めていない）。
    currentSdk.start();
  } finally {
    for (const name of OTEL_EXPORTER_ENV_VARS) {
      const previousValue = previousValues.get(name);
      if (previousValue === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previousValue;
      }
    }
  }
}

export function isTelemetrySdkInitialized(): boolean {
  return telemetryInitialized;
}

export function initializeTelemetry(
  config: TelemetryRuntimeConfig,
): Promise<void> {
  if (telemetryInitialized || !config.getTelemetryEnabled()) {
    return Promise.resolve();
  }
  // Single-flight: concurrent callers share one in-flight init. The promise
  // is cleared in `finally` so a failed dynamic import can be retried, while
  // a successful init keeps returning early via `telemetryInitialized`.
  telemetryInitPromise ??= (async () => {
    const debugLogger = createDebugLogger('OTEL');
    try {
      // The heavy SDK assembly is loaded on demand so disabled-telemetry
      // processes — notably the ACP child on the daemon cold-start path —
      // never pay the module-load cost. `startTelemetrySdk` in turn loads
      // only the configured OTLP protocol chain (issue #7264). Both dynamic
      // imports stay inside the try so a chunk-load failure degrades telemetry
      // rather than rejecting — the daemon runtime awaits this without a catch.
      const { startTelemetrySdk } = await import('./sdk-impl.js');
      if (telemetryInitialized) return;
      const started = await startTelemetrySdk(config);
      if (!started) return;
      sdk = started.sdk;
      startSdkWithExplicitExporters(sdk);
      debugLogger.debug('OpenTelemetry SDK started successfully.');
      telemetryInitialized = true;
      activeMetricReader = started.metricReader;
      const sessionId = config.getSessionId();
      setSessionContext(createSessionRootContext(sessionId), sessionId);
      // Unconditional catch-up: in every init mode `logStartSession` can run
      // before the SDK settles and get dropped by its initialization gate,
      // while shutdown still emits `session.end`. The session-events guard
      // dedupes the race-won case.
      emitSessionStart(sessionId);
      setShellTracePropagation(
        config.getOutboundCorrelationPropagateTraceContext(),
      );
      initializeMetrics(config);
    } catch (error) {
      debugLogger.error('Error starting OpenTelemetry SDK:', error);
    }
  })().finally(() => {
    telemetryInitPromise = undefined;
  });
  return telemetryInitPromise;
}

/**
 * Refresh the session context with a new session ID.
 * Must be called whenever the session changes (e.g. /clear, /resume)
 * so that SessionIdSpanProcessor stamps spans with the correct session.id.
 */
export function refreshSessionContext(sessionId: string): void {
  if (!telemetryInitialized) return;
  try {
    setSessionContext(createSessionRootContext(sessionId), sessionId);
  } catch (error) {
    createDebugLogger('OTEL').warn('Failed to refresh session context:', error);
  }
}

export function shutdownTelemetry(): Promise<void> {
  if (telemetryShutdownPromise) {
    return telemetryShutdownPromise;
  }
  // A fire-and-forget init (config bootstrap, startup prefetch) may still be
  // in flight. When nothing is initializing and nothing is initialized this is
  // a no-op; otherwise wait for that init inside the shutdown promise so we
  // tear down — and flush — whatever it registers, instead of racing past the
  // synchronous `telemetryInitialized` flag and leaking a started SDK.
  const pendingInit = telemetryInitPromise;
  if (!pendingInit && (!telemetryInitialized || !sdk)) {
    return Promise.resolve();
  }
  telemetryShutdownPromise = (async () => {
    if (pendingInit) {
      await pendingInit.catch(() => {});
    }
    if (!telemetryInitialized || !sdk) {
      // The awaited init did not finish initializing (telemetry disabled, no
      // usable exporter, or `sdk.start()` threw). Clear the promise we just set
      // so a later real shutdown isn't short-circuited by this stale no-op.
      telemetryShutdownPromise = undefined;
      return;
    }
    endAllInteractionSpans('cancelled');
    const currentSessionId = getCurrentSessionId();
    if (currentSessionId) {
      emitSessionEnd(currentSessionId);
    }
    const currentSdk = sdk;
    const debugLogger = createDebugLogger('OTEL');
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      // Wrap in Promise.resolve for safety — auto-mocked shutdown()
      // may return undefined in test environments.
      const sdkShutdown = Promise.resolve(currentSdk.shutdown());
      // Prevent unhandled rejection if sdk.shutdown() rejects after the
      // timeout wins the race — the process is exiting anyway.
      // Only log when the timeout actually won; otherwise the catch block
      // below handles the rejection with full diag.error logging.
      sdkShutdown.catch((err) => {
        if (timedOut) {
          debugLogger.warn(
            'SDK shutdown rejected after timeout:',
            err instanceof Error ? err.message : err,
          );
        }
        // If not timed out, the rejection will be caught by the
        // try/catch below via the Promise.race await.
      });
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve('timeout');
        }, SHUTDOWN_TIMEOUT_MS);
        timer.unref?.();
      });
      const result = await Promise.race([sdkShutdown, timeout]);
      clearTimeout(timer);
      if (result === 'timeout') {
        const msg = `Telemetry shutdown timed out after ${SHUTDOWN_TIMEOUT_MS}ms.`;
        diag.warn(msg);
        debugLogger.warn(msg);
      } else {
        debugLogger.debug('OpenTelemetry SDK shut down successfully.');
      }
    } catch (error) {
      clearTimeout(timer);
      diag.error('Error shutting down SDK:', error);
      debugLogger.error('Error shutting down SDK:', error);
    } finally {
      telemetryInitialized = false;
      sdk = undefined;
      activeMetricReader = undefined;
      telemetryShutdownPromise = undefined;
      setSessionContext(undefined);
      setShellTracePropagation(false);
    }
  })();
  return telemetryShutdownPromise;
}

const FORCE_FLUSH_TIMEOUT_MS = 2_000;

export async function forceFlushMetrics(): Promise<void> {
  if (!telemetryInitialized || !activeMetricReader) return;
  const flush = activeMetricReader.forceFlush();
  flush.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            `forceFlushMetrics timed out after ${FORCE_FLUSH_TIMEOUT_MS}ms`,
          ),
        ),
      FORCE_FLUSH_TIMEOUT_MS,
    );
    timer.unref?.();
  });
  try {
    await Promise.race([flush, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
