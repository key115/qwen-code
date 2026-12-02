/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Counter, Histogram } from '@opentelemetry/api';
import { ValueType } from '@opentelemetry/api';
import { SERVICE_NAME } from './constants.js';
import { getMeter } from './metrics.js';

// 【補足】このファイルの役割: `qwen serve` デーモン（HTTP サーバーとして複数セッションを束ねる常駐プロセス）
// の OpenTelemetry メトリクス（カウンター・ヒストグラム・ゲージ）を定義し、記録用関数を提供する。
// - 初期化: packages/cli/src/serve/run-qwen-serve.ts などから initializeDaemonMetrics() と
//   registerDaemonGaugeCallbacks() が呼ばれる。
// - 記録: packages/cli/src/serve/server/telemetry.ts（HTTP リクエスト）、server/error-response.ts
//   （ブリッジエラー）、core-runtime.ts などから recordDaemon*() が呼ばれる。
// テレメトリ無効時（getMeter() が undefined）や初期化前は、記録関数はすべて何もしない（no-op）。

// 【補足】メトリクス名。`${...}` はテンプレートリテラルで、'qwen-code.daemon.http.request.count' のように展開される。
const DAEMON_HTTP_REQUEST_COUNT = `${SERVICE_NAME}.daemon.http.request.count`;
const DAEMON_HTTP_REQUEST_DURATION = `${SERVICE_NAME}.daemon.http.request.duration`;
const DAEMON_SESSION_ACTIVE = `${SERVICE_NAME}.daemon.session.active`;
const DAEMON_SESSION_LIFECYCLE = `${SERVICE_NAME}.daemon.session.lifecycle`;
const DAEMON_CHANNEL_LIFECYCLE = `${SERVICE_NAME}.daemon.channel.lifecycle`;
const DAEMON_PROMPT_QUEUE_WAIT = `${SERVICE_NAME}.daemon.prompt.queue_wait`;
const DAEMON_PROMPT_DURATION = `${SERVICE_NAME}.daemon.prompt.duration`;
const DAEMON_BRIDGE_ERROR_COUNT = `${SERVICE_NAME}.daemon.bridge.error.count`;
const DAEMON_CANCEL_COUNT = `${SERVICE_NAME}.daemon.cancel.count`;
const DAEMON_PIPE_MESSAGE_BYTES = `${SERVICE_NAME}.daemon.pipe.message_bytes`;
const DAEMON_SSE_ACTIVE = `${SERVICE_NAME}.daemon.sse.active`;
const DAEMON_PROCESS_HEAP_USED = `${SERVICE_NAME}.daemon.process.heap_used`;

// 【補足】メトリクス属性 error_type に出してよい既知のエラー名の許可リスト。
// 任意の文字列を属性値にするとカーディナリティ（系列数）が爆発するため、未知のものは 'unknown' にまとめる。
const KNOWN_ERROR_TYPES = new Set([
  'SessionNotFoundError',
  'WorkspaceMismatchError',
  'InvalidClientIdError',
  'SessionLimitExceededError',
  'RestoreInProgressError',
  'InvalidSessionScopeError',
  'TrustGateError',
  'WorkspaceInitConflictError',
  'WorkspaceInitPathEscapeError',
  'WorkspaceInitSymlinkError',
  'WorkspaceInitRaceError',
  'McpServerNotFoundError',
  'McpServerRestartFailedError',
  'PromptDeadlineExceededError',
  'InvalidSessionMetadataError',
  'SubscriberLimitExceededError',
  'BridgeChannelClosedError',
  'BridgeTimeoutError',
  'SessionRestoreTimeoutError',
  'BridgeChannelQuarantinedError',
  'PermissionForbiddenError',
]);

// 【補足】モジュールレベルの状態。initializeDaemonMetrics() が一度だけ計器（instrument）を作成し、以後は再利用する。
let initialized = false;

let httpRequestCounter: Counter | undefined;
let httpRequestDurationHistogram: Histogram | undefined;
let sessionLifecycleCounter: Counter | undefined;
let channelLifecycleCounter: Counter | undefined;
let promptQueueWaitHistogram: Histogram | undefined;
let promptDurationHistogram: Histogram | undefined;
let bridgeErrorCounter: Counter | undefined;
let cancelCounter: Counter | undefined;
let pipeMessageBytesHistogram: Histogram | undefined;

function normalizeErrorType(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  return KNOWN_ERROR_TYPES.has(name) ? name : 'unknown';
}

// 【補足】デーモン用の計器を作成する。冪等（2 回目以降は何もしない）。Meter が無い（テレメトリ SDK 未初期化）
// ときは initialized を立てずに戻るので、後で SDK 初期化後に再度呼べば作成される。
// ヒストグラムの explicitBucketBoundaries は集計バケットの境界値（ミリ秒・バイト）。
export function initializeDaemonMetrics(): void {
  if (initialized) return;
  const meter = getMeter();
  if (!meter) return;

  httpRequestCounter = meter.createCounter(DAEMON_HTTP_REQUEST_COUNT, {
    description: 'Daemon HTTP request count by route and status class.',
    valueType: ValueType.INT,
  });

  httpRequestDurationHistogram = meter.createHistogram(
    DAEMON_HTTP_REQUEST_DURATION,
    {
      description: 'Daemon HTTP request duration in milliseconds.',
      unit: 'ms',
      valueType: ValueType.DOUBLE,
      advice: {
        explicitBucketBoundaries: [
          1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000,
        ],
      },
    },
  );

  sessionLifecycleCounter = meter.createCounter(DAEMON_SESSION_LIFECYCLE, {
    description: 'Daemon session lifecycle events (spawn, close, die).',
    valueType: ValueType.INT,
  });

  channelLifecycleCounter = meter.createCounter(DAEMON_CHANNEL_LIFECYCLE, {
    description: 'Daemon ACP channel lifecycle events (spawn, exit).',
    valueType: ValueType.INT,
  });

  promptQueueWaitHistogram = meter.createHistogram(DAEMON_PROMPT_QUEUE_WAIT, {
    description: 'Time a prompt waited in the per-session FIFO queue.',
    unit: 'ms',
    valueType: ValueType.DOUBLE,
    advice: {
      explicitBucketBoundaries: [
        1, 5, 10, 50, 100, 500, 1000, 5000, 10000, 30000, 60000,
      ],
    },
  });

  promptDurationHistogram = meter.createHistogram(DAEMON_PROMPT_DURATION, {
    description: 'End-to-end prompt duration from dispatch to completion.',
    unit: 'ms',
    valueType: ValueType.DOUBLE,
    advice: {
      explicitBucketBoundaries: [
        100, 500, 1000, 2500, 5000, 10000, 30000, 60000, 120000, 300000, 600000,
      ],
    },
  });

  bridgeErrorCounter = meter.createCounter(DAEMON_BRIDGE_ERROR_COUNT, {
    description: 'Daemon bridge error count by normalized error type.',
    valueType: ValueType.INT,
  });

  cancelCounter = meter.createCounter(DAEMON_CANCEL_COUNT, {
    description: 'Daemon cancel request count.',
    valueType: ValueType.INT,
  });

  pipeMessageBytesHistogram = meter.createHistogram(DAEMON_PIPE_MESSAGE_BYTES, {
    description: 'Daemon ACP child pipe message payload size in bytes.',
    unit: 'By',
    valueType: ValueType.INT,
    advice: {
      explicitBucketBoundaries: [
        256, 1024, 4096, 16_384, 65_536, 262_144, 1_048_576, 4_194_304,
        16_777_216,
      ],
    },
  });

  initialized = true;
}

// 【補足】ゲージ（現在値型のメトリクス）の値をメトリクス収集時に問い合わせるためのコールバック群。
// アクティブセッション数・SSE 接続数・ヒープ使用量をデーモン側から提供する。
export interface DaemonGaugeCallbacks {
  sessionCount: () => number;
  sseCount: () => number;
  heapUsed: () => number;
}

let gaugesRegistered = false;

// 【補足】ObservableGauge を作成し、エクスポート周期ごとに呼ばれるコールバックを登録する（冪等）。
// コールバック内の例外は握りつぶし、メトリクス収集全体を止めないようにしている。
export function registerDaemonGaugeCallbacks(
  callbacks: DaemonGaugeCallbacks,
): void {
  if (gaugesRegistered) return;
  const meter = getMeter();
  if (!meter) return;

  meter
    .createObservableGauge(DAEMON_SESSION_ACTIVE, {
      description: 'Current number of active daemon sessions.',
      valueType: ValueType.INT,
    })
    .addCallback((result) => {
      try {
        result.observe(callbacks.sessionCount());
      } catch {
        /* no-op */
      }
    });

  meter
    .createObservableGauge(DAEMON_SSE_ACTIVE, {
      description: 'Current number of active SSE connections.',
      valueType: ValueType.INT,
    })
    .addCallback((result) => {
      try {
        result.observe(callbacks.sseCount());
      } catch {
        /* no-op */
      }
    });

  meter
    .createObservableGauge(DAEMON_PROCESS_HEAP_USED, {
      description: 'Daemon process heap memory usage in bytes.',
      unit: 'bytes',
      valueType: ValueType.INT,
    })
    .addCallback((result) => {
      try {
        result.observe(callbacks.heapUsed());
      } catch {
        /* no-op */
      }
    });

  gaugesRegistered = true;
}

// 【補足】HTTP リクエスト 1 件を記録する。ステータスコードは 2xx/4xx/5xx のようなクラスにまとめて
// カーディナリティを抑える。deferredRuntimePath は、リクエストを契機にランタイムを起動した
// （started_on_request）か、起動中のものに合流した（joined）かを表す。
// 以下の record* 関数はいずれも初期化前なら何もしない。`?.` はオプショナルチェーンで、undefined なら呼ばない。
export function recordDaemonHttpRequest(
  durationMs: number,
  route: string,
  statusCode: number,
  deferredRuntimePath?: 'started_on_request' | 'joined',
): void {
  if (!initialized) return;
  const statusClass = `${Math.floor(statusCode / 100)}xx`;
  httpRequestCounter?.add(1, { route, status_class: statusClass });
  httpRequestDurationHistogram?.record(durationMs, {
    route,
    runtime_path: deferredRuntimePath ?? 'none',
  });
}

export function recordDaemonSessionLifecycle(
  action: 'spawn' | 'close' | 'die',
): void {
  if (!initialized) return;
  sessionLifecycleCounter?.add(1, { action });
}

export function recordDaemonChannelLifecycle(
  action: 'spawn' | 'exit',
  expected?: boolean,
): void {
  if (!initialized) return;
  // 【補足】expected が指定されたときだけ属性に含める（スプレッド構文で条件付きプロパティを追加するイディオム）。
  channelLifecycleCounter?.add(1, {
    action,
    ...(expected != null ? { expected } : {}),
  });
}

export function recordDaemonPromptQueueWait(durationMs: number): void {
  if (!initialized) return;
  promptQueueWaitHistogram?.record(durationMs);
}

export function recordDaemonPromptDuration(durationMs: number): void {
  if (!initialized) return;
  promptDurationHistogram?.record(durationMs);
}

export function recordDaemonBridgeError(err: unknown): void {
  if (!initialized) return;
  bridgeErrorCounter?.add(1, { error_type: normalizeErrorType(err) });
}

export function recordDaemonCancel(): void {
  if (!initialized) return;
  cancelCounter?.add(1);
}

// 【補足】デーモンと ACP 子プロセス間のパイプ通信の方向（受信 / 送信）。
export type DaemonPipeDirection = 'inbound' | 'outbound';

export function recordDaemonPipeMessage(
  direction: DaemonPipeDirection,
  bytes: number,
): void {
  if (!initialized) return;
  pipeMessageBytesHistogram?.record(bytes, { direction });
}
