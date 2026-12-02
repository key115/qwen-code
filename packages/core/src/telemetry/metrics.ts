/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Attributes, Meter, Counter, Histogram } from '@opentelemetry/api';
import { diag, metrics, ValueType } from '@opentelemetry/api';
import { SERVICE_NAME, EVENT_CHAT_COMPRESSION } from './constants.js';
import type { Config } from '../config/config.js';
import type { TelemetryRuntimeConfig } from './runtime-config.js';
import type { GoalLimitKind, GoalStatus } from '../goals/goal-protocol.js';
import type {
  ToolResultSizeEvent,
  GoalStateEvent,
  GoalStateEventCause,
  ModelSlashCommandEvent,
  MemoryRecallDeliveryPhase,
  MemoryRecallDeliveryPoint,
  MemoryRecallDiscardReason,
  MemoryRecallStrategy,
} from './types.js';
import type { ToolExecutionStatus } from '../core/turn.js';

// 【補足】このファイルの役割: OpenTelemetry のメトリクス（Counter = 累積カウンタ、Histogram = 値の分布）
// を定義・生成し、各種イベントの数値を記録する record*() 関数群を提供する。
// - 初期化: packages/core/src/telemetry/sdk.ts の initializeTelemetry() が SDK 起動後に
//   initializeMetrics(config) を呼び、ここで全メトリクス計器（instrument）を生成する。
// - 記録: 主に packages/core/src/telemetry/loggers.ts の log*() 関数が、ログ出力と同時に
//   record*Metrics() を呼ぶ（例: logToolCall → recordToolCallMetrics）。
// - getMeter() は daemon-metrics.ts / event-loop-lag-metrics.ts など他のメトリクスモジュールも共有する。
// 計器はモジュールスコープの `let` 変数に保持され、初期化前やテレメトリ無効時は undefined のまま。
// そのため record*() は冒頭で「未初期化なら何もしない（no-op）」ガードを持つ。
// メトリクス名はすべて `${SERVICE_NAME}.xxx`（SERVICE_NAME は constants.ts、例: 'qwen-code'）の形式。

// 【補足】以下はメトリクス名の定数。OTLP バックエンド（Prometheus 等）上での系列名になるため、
// 変更すると既存ダッシュボードとの互換性が失われる点に注意。
const TOOL_RESULT_CHARS = `${SERVICE_NAME}.tool.result.chars`;
const TOOL_RESULT_TOKENS = `${SERVICE_NAME}.tool.result.tokens`;
const TOOL_CALL_COUNT = `${SERVICE_NAME}.tool.call.count`;
const TOOL_EXECUTION_COUNT = `${SERVICE_NAME}.tool.execution.count`;
const TOOL_CALL_LATENCY = `${SERVICE_NAME}.tool.call.latency`;
const API_REQUEST_COUNT = `${SERVICE_NAME}.api.request.count`;
const API_REQUEST_LATENCY = `${SERVICE_NAME}.api.request.latency`;
const TOKEN_USAGE = `${SERVICE_NAME}.token.usage`;
const SESSION_COUNT = `${SERVICE_NAME}.session.count`;
const FILE_OPERATION_COUNT = `${SERVICE_NAME}.file.operation.count`;
const INVALID_CHUNK_COUNT = `${SERVICE_NAME}.chat.invalid_chunk.count`;
const CONTENT_RETRY_COUNT = `${SERVICE_NAME}.chat.content_retry.count`;
const CONTENT_RETRY_FAILURE_COUNT = `${SERVICE_NAME}.chat.content_retry_failure.count`;
// Phase 4b — Counts HTTP-status retries emitted by `retryWithBackoff` at LLM
// call sites. Tagged by `model` so operators can graph per-model retry rate.
// フェーズ 4b — LLM 呼び出し箇所で `retryWithBackoff` が行う HTTP ステータス起因の
// リトライ回数を数える。`model` でタグ付けし、運用者がモデル別のリトライ率をグラフ化できるようにする。
const API_RETRY_COUNT = `${SERVICE_NAME}.api.retry.count`;
const MODEL_SLASH_COMMAND_CALL_COUNT = `${SERVICE_NAME}.slash_command.model.call_count`;
export const SUBAGENT_EXECUTION_COUNT = `${SERVICE_NAME}.subagent.execution.count`;

// Goal Metrics
// Goal（ゴール機能）関連のメトリクス
const GOAL_TRANSITION_COUNT = `${SERVICE_NAME}.goal.transition.count`;
const GOAL_TOKENS_USED = `${SERVICE_NAME}.goal.tokens_used`;
const GOAL_TURN_COUNT = `${SERVICE_NAME}.goal.turn_count`;

/** The Goal stops a user reads as the end of a run. （ユーザーが「実行の終わり」と受け取る Goal の停止理由。） */
// 【補足】Extract<Union, Subset> はユニオン型から指定したメンバーだけを取り出すユーティリティ型。
// 下の isGoalOutcomeCause は戻り値型が `cause is GoalOutcomeCause` の「型ガード（type guard）」で、
// true を返した分岐内では cause がこの絞り込まれた型として扱われる（Java の instanceof 後のキャストが不要になるイメージ）。
type GoalOutcomeCause = Extract<
  GoalStateEventCause,
  'complete' | 'blocked' | 'usage_limited'
>;
function isGoalOutcomeCause(
  cause: GoalStateEventCause,
): cause is GoalOutcomeCause {
  return (
    cause === 'complete' || cause === 'blocked' || cause === 'usage_limited'
  );
}

// Arena Metrics
// Arena（複数モデルを競わせる機能）関連のメトリクス
const ARENA_SESSION_COUNT = `${SERVICE_NAME}.arena.session.count`;
const ARENA_SESSION_DURATION = `${SERVICE_NAME}.arena.session.duration`;
const ARENA_AGENT_COUNT = `${SERVICE_NAME}.arena.agent.count`;
const ARENA_AGENT_DURATION = `${SERVICE_NAME}.arena.agent.duration`;
const ARENA_AGENT_TOKENS = `${SERVICE_NAME}.arena.agent.tokens`;
const ARENA_RESULT_SELECTED = `${SERVICE_NAME}.arena.result.selected`;

// Performance Monitoring Metrics
// パフォーマンス監視用メトリクス
const STARTUP_TIME = `${SERVICE_NAME}.startup.duration`;
const MEMORY_USAGE = `${SERVICE_NAME}.memory.usage`;
const CPU_USAGE = `${SERVICE_NAME}.cpu.usage`;
const TOOL_QUEUE_DEPTH = `${SERVICE_NAME}.tool.queue.depth`;
const TOOL_EXECUTION_BREAKDOWN = `${SERVICE_NAME}.tool.execution.breakdown`;
const TOKEN_EFFICIENCY = `${SERVICE_NAME}.token.efficiency`;
const API_REQUEST_BREAKDOWN = `${SERVICE_NAME}.api.request.breakdown`;
const PERFORMANCE_SCORE = `${SERVICE_NAME}.performance.score`;
const REGRESSION_DETECTION = `${SERVICE_NAME}.performance.regression`;
const REGRESSION_PERCENTAGE_CHANGE = `${SERVICE_NAME}.performance.regression.percentage_change`;
const BASELINE_COMPARISON = `${SERVICE_NAME}.performance.baseline.comparison`;

// Auto-Memory Metrics
// 自動メモリ（Auto-Memory）機能関連のメトリクス
const MEMORY_EXTRACT_COUNT = `${SERVICE_NAME}.memory.extract.count`;
const MEMORY_EXTRACT_DURATION = `${SERVICE_NAME}.memory.extract.duration`;
const MEMORY_DREAM_COUNT = `${SERVICE_NAME}.memory.dream.count`;
const MEMORY_DREAM_DURATION = `${SERVICE_NAME}.memory.dream.duration`;
const MEMORY_RECALL_COUNT = `${SERVICE_NAME}.memory.recall.count`;
const MEMORY_RECALL_DURATION = `${SERVICE_NAME}.memory.recall.duration`;
const CHANNEL_MEMORY_RECALL_COUNT = `${SERVICE_NAME}.channel.memory.recall.count`;
const CHANNEL_MEMORY_RECALL_DURATION = `${SERVICE_NAME}.channel.memory.recall.duration`;
const CHANNEL_MEMORY_RECALL_SELECTED_COUNT = `${SERVICE_NAME}.channel.memory.recall.selected_count`;
const MEMORY_RECALL_DELIVERY_COUNT = `${SERVICE_NAME}.memory.recall.delivery.count`;
const MEMORY_RECALL_DELIVERY_LATENCY = `${SERVICE_NAME}.memory.recall.delivery.latency`;

const baseMetricDefinition = {
  // session.id on metrics is opt-in: each session is a new value, so
  // attaching it by default would create unbounded time-series fan-out on
  // every metric backend. Operators who need session-level metric slicing
  // can enable QWEN_TELEMETRY_METRICS_INCLUDE_SESSION_ID or
  // telemetry.metrics.includeSessionId. Spans and logs always carry
  // session.id for trace/log correlation.
  //
  // 日本語
  // メトリクスへの session.id 付与はオプトイン（明示的に有効化した場合のみ）。セッションごとに
  // 新しい値になるため、デフォルトで付けるとどのメトリクスバックエンドでも時系列（time series）が
  // 際限なく増殖（カーディナリティ爆発）してしまう。セッション単位でメトリクスを切り分けたい運用者は
  // QWEN_TELEMETRY_METRICS_INCLUDE_SESSION_ID または telemetry.metrics.includeSessionId を有効にできる。
  // スパンとログはトレース/ログの相関付けのため、常に session.id を持つ。
  //
  // 【補足】getCommonAttributes() は全 record*() 関数が属性の先頭にスプレッドする「共通属性」。
  getCommonAttributes: (config: TelemetryRuntimeConfig): Attributes => {
    const out: Attributes = {};
    if (config.getTelemetryMetricsIncludeSessionId()) {
      out['session.id'] = config.getSessionId();
    }
    return out;
  },
};

// 【補足】Counter（単調増加カウンタ）の定義表。キーがメトリクス名、値が生成オプションと
// assign（生成した計器をモジュール変数へ代入するコールバック）。initializeMetrics() がこの表を
// ループして一括生成する。`attributes: {} as {...}` は実行時には空オブジェクトだが、型情報だけを
// 運ぶためのダミーで、下の MetricDefinitions 型が各メトリクスの属性型を取り出すのに使う。
// `[TOOL_CALL_COUNT]: ...` は計算プロパティ名（computed property name）で、定数の値をキーにする構文。
const COUNTER_DEFINITIONS = {
  [TOOL_CALL_COUNT]: {
    description:
      'Counts tool calls, tagged by function name and terminal status.',
    valueType: ValueType.INT,
    assign: (c: Counter) => (toolCallCounter = c),
    attributes: {} as {
      function_name: string;
      success: boolean;
      status?: 'success' | 'error' | 'cancelled';
      decision?: 'accept' | 'reject' | 'modify' | 'auto_accept';
      tool_type?: 'native' | 'mcp';
    },
  },
  [TOOL_EXECUTION_COUNT]: {
    description: 'Counts tool execution outcomes.',
    valueType: ValueType.INT,
    assign: (c: Counter) => (toolExecutionCounter = c),
    attributes: {} as {
      execution_status: ToolExecutionStatus | 'unknown';
      tool_type: 'native' | 'mcp';
    },
  },
  [API_REQUEST_COUNT]: {
    description: 'Counts API requests, tagged by model and status.',
    valueType: ValueType.INT,
    assign: (c: Counter) => (apiRequestCounter = c),
    attributes: {} as {
      model: string;
      status_code?: number | string;
      error_type?: string;
    },
  },
  [TOKEN_USAGE]: {
    description: 'Counts the total number of tokens used.',
    valueType: ValueType.INT,
    assign: (c: Counter) => (tokenUsageCounter = c),
    attributes: {} as {
      model: string;
      type: 'input' | 'output' | 'thought' | 'cache';
    },
  },
  [SESSION_COUNT]: {
    description: 'Count of CLI sessions started.',
    valueType: ValueType.INT,
    assign: (c: Counter) => (sessionCounter = c),
    attributes: {} as Record<string, never>,
  },
  [FILE_OPERATION_COUNT]: {
    description: 'Counts file operations (create, read, update).',
    valueType: ValueType.INT,
    assign: (c: Counter) => (fileOperationCounter = c),
    attributes: {} as {
      operation: FileOperation;
      lines?: number;
      mimetype?: string;
      extension?: string;
      programming_language?: string;
    },
  },
  [INVALID_CHUNK_COUNT]: {
    description: 'Counts invalid chunks received from a stream.',
    valueType: ValueType.INT,
    assign: (c: Counter) => (invalidChunkCounter = c),
    attributes: {} as Record<string, never>,
  },
  [CONTENT_RETRY_COUNT]: {
    description: 'Counts retries due to content errors (e.g., empty stream).',
    valueType: ValueType.INT,
    assign: (c: Counter) => (contentRetryCounter = c),
    attributes: {} as Record<string, never>,
  },
  [CONTENT_RETRY_FAILURE_COUNT]: {
    description: 'Counts occurrences of all content retries failing.',
    valueType: ValueType.INT,
    assign: (c: Counter) => (contentRetryFailureCounter = c),
    attributes: {} as Record<string, never>,
  },
  [API_RETRY_COUNT]: {
    description:
      'Counts HTTP-status retries (429/5xx) at LLM call sites, emitted by retryWithBackoff onRetry callback.',
    valueType: ValueType.INT,
    assign: (c: Counter) => (apiRetryCounter = c),
    attributes: {} as {
      model: string;
    },
  },
  [MODEL_SLASH_COMMAND_CALL_COUNT]: {
    description: 'Counts model slash command calls.',
    valueType: ValueType.INT,
    assign: (c: Counter) => (modelSlashCommandCallCounter = c),
    attributes: {} as {
      'slash_command.model.model_name': string;
    },
  },
  [EVENT_CHAT_COMPRESSION]: {
    description: 'Counts chat compression events.',
    valueType: ValueType.INT,
    assign: (c: Counter) => (chatCompressionCounter = c),
    attributes: {} as {
      tokens_before: number;
      tokens_after: number;
    },
  },
  [GOAL_TRANSITION_COUNT]: {
    description:
      'Counts Goal state transitions, tagged by cause, resulting status, and limit kind.',
    valueType: ValueType.INT,
    assign: (c: Counter) => (goalTransitionCounter = c),
    attributes: {} as {
      cause: GoalStateEventCause;
      status?: GoalStatus;
      limit_kind?: GoalLimitKind;
    },
  },
} as const;

// 【補足】Histogram（値の分布: 件数・合計・バケット別件数）の定義表。unit は単位
// （'{token}' のような波括弧は UCUM 形式の「注記付き無次元単位」）。advice.explicitBucketBoundaries は
// バケット境界の推奨値で、Goal のトークン数のように桁が大きく変わる値を適切に集計するために指定している。
const HISTOGRAM_DEFINITIONS = {
  [TOOL_RESULT_CHARS]: {
    description: 'Raw and injected textual tool-result characters per call.',
    unit: '{character}',
    valueType: ValueType.INT,
    assign: (h: Histogram) => (toolResultCharsHistogram = h),
    attributes: {} as {
      function_name: string;
      tool_type: 'native' | 'mcp';
      truncated?: boolean;
      phase: 'raw' | 'injected';
    },
  },
  [TOOL_RESULT_TOKENS]: {
    description: 'Estimated raw and injected tool-result tokens per call.',
    unit: '{token}',
    valueType: ValueType.INT,
    assign: (h: Histogram) => (toolResultTokensHistogram = h),
    attributes: {} as {
      function_name: string;
      tool_type: 'native' | 'mcp';
      truncated?: boolean;
      phase: 'raw' | 'injected';
    },
  },
  [TOOL_CALL_LATENCY]: {
    description: 'Latency of tool calls in milliseconds.',
    unit: 'ms',
    valueType: ValueType.INT,
    assign: (h: Histogram) => (toolCallLatencyHistogram = h),
    attributes: {} as {
      function_name: string;
    },
  },
  [API_REQUEST_LATENCY]: {
    description: 'Latency of API requests in milliseconds.',
    unit: 'ms',
    valueType: ValueType.INT,
    assign: (h: Histogram) => (apiRequestLatencyHistogram = h),
    attributes: {} as {
      model: string;
    },
  },
  [GOAL_TOKENS_USED]: {
    description:
      'Tokens a Goal had spent when it completed, was blocked, or reached a usage limit.',
    unit: '{token}',
    valueType: ValueType.INT,
    advice: {
      explicitBucketBoundaries: [
        1_000, 10_000, 100_000, 500_000, 1_000_000, 5_000_000, 10_000_000,
        30_000_000, 100_000_000, 300_000_000, 600_000_000,
      ] as number[],
    },
    assign: (h: Histogram) => (goalTokensUsedHistogram = h),
    attributes: {} as {
      cause: GoalOutcomeCause;
      limit_kind?: GoalLimitKind;
    },
  },
  [GOAL_TURN_COUNT]: {
    description:
      'Turns a Goal had finished when it completed, was blocked, or reached a usage limit.',
    unit: '{turn}',
    valueType: ValueType.INT,
    advice: {
      explicitBucketBoundaries: [
        1, 5, 10, 25, 50, 100, 250, 500, 1_000, 5_000, 10_000, 25_000, 50_000,
      ] as number[],
    },
    assign: (h: Histogram) => (goalTurnCountHistogram = h),
    attributes: {} as {
      cause: GoalOutcomeCause;
      limit_kind?: GoalLimitKind;
    },
  },
} as const;

// 【補足】パフォーマンス監視用の定義表。initializePerformanceMonitoring() で、テレメトリ有効時のみ生成される。
const PERFORMANCE_COUNTER_DEFINITIONS = {
  [REGRESSION_DETECTION]: {
    description: 'Performance regression detection events.',
    valueType: ValueType.INT,
    assign: (c: Counter) => (regressionDetectionCounter = c),
    attributes: {} as {
      metric: string;
      severity: 'low' | 'medium' | 'high';
      current_value: number;
      baseline_value: number;
    },
  },
} as const;

const PERFORMANCE_HISTOGRAM_DEFINITIONS = {
  [STARTUP_TIME]: {
    description:
      'CLI startup time in milliseconds, broken down by initialization phase.',
    unit: 'ms',
    valueType: ValueType.DOUBLE,
    assign: (h: Histogram) => (startupTimeHistogram = h),
    attributes: {} as {
      phase: string;
      details?: Record<string, string | number | boolean>;
    },
  },
  [MEMORY_USAGE]: {
    description: 'Memory usage in bytes.',
    unit: 'bytes',
    valueType: ValueType.INT,
    assign: (h: Histogram) => (memoryUsageGauge = h),
    attributes: {} as {
      memory_type: MemoryMetricType;
      component?: string;
    },
  },
  [CPU_USAGE]: {
    description: 'CPU usage percentage.',
    unit: 'percent',
    valueType: ValueType.DOUBLE,
    assign: (h: Histogram) => (cpuUsageGauge = h),
    attributes: {} as {
      component?: string;
    },
  },
  [TOOL_QUEUE_DEPTH]: {
    description: 'Number of tools in execution queue.',
    unit: 'count',
    valueType: ValueType.INT,
    assign: (h: Histogram) => (toolQueueDepthGauge = h),
    attributes: {} as Record<string, never>,
  },
  [TOOL_EXECUTION_BREAKDOWN]: {
    description: 'Tool execution time breakdown by phase in milliseconds.',
    unit: 'ms',
    valueType: ValueType.INT,
    assign: (h: Histogram) => (toolExecutionBreakdownHistogram = h),
    attributes: {} as {
      function_name: string;
      phase: ToolExecutionPhase;
    },
  },
  [TOKEN_EFFICIENCY]: {
    description:
      'Token efficiency metrics (tokens per operation, cache hit rate, etc.).',
    unit: 'ratio',
    valueType: ValueType.DOUBLE,
    assign: (h: Histogram) => (tokenEfficiencyHistogram = h),
    attributes: {} as {
      model: string;
      metric: string;
      context?: string;
    },
  },
  [API_REQUEST_BREAKDOWN]: {
    description: 'API request time breakdown by phase in milliseconds.',
    unit: 'ms',
    valueType: ValueType.INT,
    assign: (h: Histogram) => (apiRequestBreakdownHistogram = h),
    attributes: {} as {
      model: string;
      phase: ApiRequestPhase;
    },
  },
  [PERFORMANCE_SCORE]: {
    description: 'Composite performance score (0-100).',
    unit: 'score',
    valueType: ValueType.DOUBLE,
    assign: (h: Histogram) => (performanceScoreGauge = h),
    attributes: {} as {
      category: string;
      baseline?: number;
    },
  },
  [REGRESSION_PERCENTAGE_CHANGE]: {
    description:
      'Percentage change compared to baseline for detected regressions.',
    unit: 'percent',
    valueType: ValueType.DOUBLE,
    assign: (h: Histogram) => (regressionPercentageChangeHistogram = h),
    attributes: {} as {
      metric: string;
      severity: 'low' | 'medium' | 'high';
      current_value: number;
      baseline_value: number;
    },
  },
  [BASELINE_COMPARISON]: {
    description:
      'Performance comparison to established baseline (percentage change).',
    unit: 'percent',
    valueType: ValueType.DOUBLE,
    assign: (h: Histogram) => (baselineComparisonHistogram = h),
    attributes: {} as {
      metric: string;
      category: string;
      current_value: number;
      baseline_value: number;
    },
  },
} as const;

// 【補足】4 つの定義表の型を交差型（&）で合成し、マップ型（mapped type）`[K in keyof ...]` で
// 「メトリクス名 → { attributes: 属性型 }」の型を作る。record*() の引数型を
// `MetricDefinitions[typeof TOOL_CALL_COUNT]['attributes']` のように書くことで、
// 定義表の属性型と記録時の引数型を一箇所で同期させている（Java ならジェネリクス付きの定数クラスに相当）。
type AllMetricDefs = typeof COUNTER_DEFINITIONS &
  typeof HISTOGRAM_DEFINITIONS &
  typeof PERFORMANCE_COUNTER_DEFINITIONS &
  typeof PERFORMANCE_HISTOGRAM_DEFINITIONS;

export type MetricDefinitions = {
  [K in keyof AllMetricDefs]: {
    attributes: AllMetricDefs[K]['attributes'];
  };
};

// 【補足】以下の enum は値が文字列の「文字列 enum」。メトリクス属性値としてそのまま送信される。
export enum FileOperation {
  CREATE = 'create',
  READ = 'read',
  UPDATE = 'update',
}

export enum PerformanceMetricType {
  STARTUP = 'startup',
  MEMORY = 'memory',
  CPU = 'cpu',
  TOOL_EXECUTION = 'tool_execution',
  API_REQUEST = 'api_request',
  TOKEN_EFFICIENCY = 'token_efficiency',
}

export enum MemoryMetricType {
  HEAP_USED = 'heap_used',
  HEAP_TOTAL = 'heap_total',
  EXTERNAL = 'external',
  RSS = 'rss',
}

export enum ToolExecutionPhase {
  VALIDATION = 'validation',
  PREPARATION = 'preparation',
  EXECUTION = 'execution',
  RESULT_PROCESSING = 'result_processing',
}

export enum ApiRequestPhase {
  REQUEST_PREPARATION = 'request_preparation',
  NETWORK_LATENCY = 'network_latency',
  RESPONSE_PROCESSING = 'response_processing',
  TOKEN_PROCESSING = 'token_processing',
}

// 【補足】計器（instrument）を保持するモジュールスコープ変数群。Java のクラスの static フィールドに近い。
// 定義表の assign コールバック、または initializeMetrics() 内の直接代入で設定される。
let cliMeter: Meter | undefined;
let toolCallCounter: Counter | undefined;
let toolExecutionCounter: Counter | undefined;
let toolResultCharsHistogram: Histogram | undefined;
let toolResultTokensHistogram: Histogram | undefined;
let toolCallLatencyHistogram: Histogram | undefined;
let apiRequestCounter: Counter | undefined;
let apiRequestLatencyHistogram: Histogram | undefined;
let tokenUsageCounter: Counter | undefined;
let sessionCounter: Counter | undefined;
let fileOperationCounter: Counter | undefined;
let chatCompressionCounter: Counter | undefined;
let invalidChunkCounter: Counter | undefined;
let contentRetryCounter: Counter | undefined;
let contentRetryFailureCounter: Counter | undefined;
let apiRetryCounter: Counter | undefined;
let subagentExecutionCounter: Counter | undefined;
let goalTransitionCounter: Counter | undefined;
let goalTokensUsedHistogram: Histogram | undefined;
let goalTurnCountHistogram: Histogram | undefined;
let modelSlashCommandCallCounter: Counter | undefined;

// Performance Monitoring Metrics
// パフォーマンス監視用メトリクス
let startupTimeHistogram: Histogram | undefined;
let memoryUsageGauge: Histogram | undefined; // Using Histogram until ObservableGauge is available （ObservableGauge が使えるようになるまでは Histogram で代用）
let cpuUsageGauge: Histogram | undefined;
let toolQueueDepthGauge: Histogram | undefined;
let toolExecutionBreakdownHistogram: Histogram | undefined;
let tokenEfficiencyHistogram: Histogram | undefined;
let apiRequestBreakdownHistogram: Histogram | undefined;
let performanceScoreGauge: Histogram | undefined;
let regressionDetectionCounter: Counter | undefined;
let regressionPercentageChangeHistogram: Histogram | undefined;
let baselineComparisonHistogram: Histogram | undefined;
// Arena Metrics
// Arena 関連メトリクス
let arenaSessionCounter: Counter | undefined;
let arenaSessionDurationHistogram: Histogram | undefined;
let arenaAgentCounter: Counter | undefined;
let arenaAgentDurationHistogram: Histogram | undefined;
let arenaAgentTokensCounter: Counter | undefined;
let arenaResultSelectedCounter: Counter | undefined;

// Auto-Memory Metrics
// 自動メモリ関連メトリクス
let memoryExtractCounter: Counter | undefined;
let memoryExtractDurationHistogram: Histogram | undefined;
let memoryDreamCounter: Counter | undefined;
let memoryDreamDurationHistogram: Histogram | undefined;
let memoryRecallCounter: Counter | undefined;
let memoryRecallDurationHistogram: Histogram | undefined;
let channelMemoryRecallCounter: Counter | undefined;
let channelMemoryRecallDurationHistogram: Histogram | undefined;
let channelMemoryRecallSelectedCountHistogram: Histogram | undefined;
let memoryRecallDeliveryCounter: Counter | undefined;
let memoryRecallDeliveryLatencyHistogram: Histogram | undefined;

// 【補足】二重初期化防止フラグと、パフォーマンス監視が有効かどうかのフラグ。
// record*() はこれらを確認し、無効時は何も記録しない。
let isMetricsInitialized = false;
let isPerformanceMonitoringEnabled = false;

// 【補足】サービス名で Meter（計器を作るファクトリ）を遅延取得してキャッシュする。
// OpenTelemetry の API は SDK 未登録でも no-op 実装を返すため、ここで例外になることはない。
// 戻り値型は `| undefined` だが実際には常に Meter が返る。
export function getMeter(): Meter | undefined {
  if (!cliMeter) {
    cliMeter = metrics.getMeter(SERVICE_NAME);
  }
  return cliMeter;
}

// 【補足】全メトリクス計器を生成する。sdk.ts の initializeTelemetry() から SDK 起動成功後に 1 回呼ばれる。
// 手順: 1. Counter 定義表から生成 → 2. サブエージェント/Arena の計器を個別生成 →
// 3. Histogram 定義表から生成 → 4. セッション開始を 1 カウント → 5. 自動メモリ系を生成 →
// 6. パフォーマンス監視系を生成 → 7. 初期化済みフラグを立てる。
export function initializeMetrics(config: TelemetryRuntimeConfig): void {
  if (isMetricsInitialized) return;

  const meter = getMeter();
  if (!meter) return;

  // Initialize core metrics
  // コアメトリクスを初期化する
  // 【補足】Object.entries() は [キー, 値] の配列を返す。分割代入で値オブジェクトから必要なプロパティだけ取り出している。
  Object.entries(COUNTER_DEFINITIONS).forEach(
    ([name, { description, valueType, assign }]) => {
      assign(meter.createCounter(name, { description, valueType }));
    },
  );
  subagentExecutionCounter = meter.createCounter(SUBAGENT_EXECUTION_COUNT, {
    description:
      'Counts subagent execution events, tagged by status and subagent name.',
    valueType: ValueType.INT,
  });

  // Arena metrics
  // Arena 関連メトリクス
  arenaSessionCounter = meter.createCounter(ARENA_SESSION_COUNT, {
    description: 'Counts arena sessions by status and display backend.',
    valueType: ValueType.INT,
  });
  arenaSessionDurationHistogram = meter.createHistogram(
    ARENA_SESSION_DURATION,
    {
      description: 'Duration of arena sessions in milliseconds.',
      unit: 'ms',
      valueType: ValueType.INT,
    },
  );
  arenaAgentCounter = meter.createCounter(ARENA_AGENT_COUNT, {
    description: 'Counts arena agent completions by status and model.',
    valueType: ValueType.INT,
  });
  arenaAgentDurationHistogram = meter.createHistogram(ARENA_AGENT_DURATION, {
    description: 'Duration of arena agent execution in milliseconds.',
    unit: 'ms',
    valueType: ValueType.INT,
  });
  arenaAgentTokensCounter = meter.createCounter(ARENA_AGENT_TOKENS, {
    description: 'Token usage by arena agents.',
    valueType: ValueType.INT,
  });
  arenaResultSelectedCounter = meter.createCounter(ARENA_RESULT_SELECTED, {
    description: 'Counts arena result selections by model.',
    valueType: ValueType.INT,
  });

  Object.entries(HISTOGRAM_DEFINITIONS).forEach(([name, definition]) => {
    const { description, unit, valueType, assign } = definition;
    assign(
      meter.createHistogram(name, {
        description,
        unit,
        valueType,
        // 【補足】`'advice' in definition` は「advice プロパティを持つ定義だけ」を判定する in 演算子による型ガード。
        // Goal 系のヒストグラムにだけバケット境界の推奨値を渡す。
        ...('advice' in definition ? { advice: definition.advice } : {}),
      }),
    );
  });

  // Increment session counter after all metrics are initialized
  // 全メトリクスの初期化後にセッションカウンタを 1 増やす
  // 【補足】初期化はプロセス（セッション）ごとに 1 回なので、これが「セッション開始数」になる。
  sessionCounter?.add(1, baseMetricDefinition.getCommonAttributes(config));

  // Auto-Memory metrics
  // 自動メモリ関連メトリクス
  memoryExtractCounter = meter.createCounter(MEMORY_EXTRACT_COUNT, {
    description:
      'Counts auto-memory extraction runs, tagged by trigger and status.',
    valueType: ValueType.INT,
  });
  memoryExtractDurationHistogram = meter.createHistogram(
    MEMORY_EXTRACT_DURATION,
    {
      description: 'Duration of auto-memory extraction in milliseconds.',
      unit: 'ms',
      valueType: ValueType.INT,
    },
  );
  memoryDreamCounter = meter.createCounter(MEMORY_DREAM_COUNT, {
    description:
      'Counts auto-memory dream (consolidation) runs, tagged by trigger and status.',
    valueType: ValueType.INT,
  });
  memoryDreamDurationHistogram = meter.createHistogram(MEMORY_DREAM_DURATION, {
    description: 'Duration of auto-memory dream runs in milliseconds.',
    unit: 'ms',
    valueType: ValueType.INT,
  });
  memoryRecallCounter = meter.createCounter(MEMORY_RECALL_COUNT, {
    description: 'Counts auto-memory recall operations, tagged by strategy.',
    valueType: ValueType.INT,
  });
  memoryRecallDurationHistogram = meter.createHistogram(
    MEMORY_RECALL_DURATION,
    {
      description: 'Duration of auto-memory recall operations in milliseconds.',
      unit: 'ms',
      valueType: ValueType.INT,
    },
  );
  channelMemoryRecallCounter = meter.createCounter(
    CHANNEL_MEMORY_RECALL_COUNT,
    {
      description:
        'Counts channel memory recall attempts by cache path and bounded result.',
      valueType: ValueType.INT,
    },
  );
  channelMemoryRecallDurationHistogram = meter.createHistogram(
    CHANNEL_MEMORY_RECALL_DURATION,
    {
      description: 'Duration of channel memory recall attempts.',
      unit: 'ms',
      valueType: ValueType.DOUBLE,
      advice: {
        explicitBucketBoundaries: [0.1, 0.5, 1, 2, 5, 10, 25, 50, 100, 250],
      },
    },
  );
  channelMemoryRecallSelectedCountHistogram = meter.createHistogram(
    CHANNEL_MEMORY_RECALL_SELECTED_COUNT,
    {
      description: 'Number of channel memory entries selected per attempt.',
      valueType: ValueType.INT,
    },
  );
  memoryRecallDeliveryCounter = meter.createCounter(
    MEMORY_RECALL_DELIVERY_COUNT,
    {
      description:
        'Counts auto-memory recall delivery outcomes, tagged by phase and delivery point.',
      valueType: ValueType.INT,
    },
  );
  memoryRecallDeliveryLatencyHistogram = meter.createHistogram(
    MEMORY_RECALL_DELIVERY_LATENCY,
    {
      description:
        'Latency from auto-memory recall prefetch start to delivery or discard.',
      unit: 'ms',
      valueType: ValueType.INT,
    },
  );
  // Initialize performance monitoring metrics if enabled
  // 有効であればパフォーマンス監視メトリクスを初期化する
  initializePerformanceMonitoring(config);

  isMetricsInitialized = true;
}

/**
 * Counts a Goal transition and, on the three outcomes a user reads as the end
 * of a run, records what the Goal had spent getting there.
 *
 * The Goal id and revision stay on the log record: every Goal is a new value,
 * the same unbounded time-series fan-out the opt-in `session.id` guards
 * against.
 *
 * 日本語
 * Goal の状態遷移を 1 件カウントし、ユーザーが「実行の終わり」と受け取る 3 つの結末
 * （complete / blocked / usage_limited）の場合は、そこに至るまでに Goal が消費した量
 * （トークン数・ターン数）を記録する。
 *
 * Goal の id とリビジョンはログレコード側にだけ残す。Goal ごとに新しい値になるため、
 * オプトインの `session.id` が防いでいるのと同じ「時系列の際限ない増殖」を招くから。
 *
 * 【補足】loggers.ts の logGoalState() から呼ばれる。
 */
export function recordGoalStateMetrics(
  config: Config,
  event: GoalStateEvent,
): void {
  if (!goalTransitionCounter || !isMetricsInitialized) return;
  const common = baseMetricDefinition.getCommonAttributes(config);
  const limitKind = event.limit_kind ? { limit_kind: event.limit_kind } : {};
  goalTransitionCounter.add(1, {
    ...common,
    cause: event.cause,
    ...(event.status ? { status: event.status } : {}),
    ...limitKind,
  });
  if (!isGoalOutcomeCause(event.cause)) return;
  const outcome = { ...common, cause: event.cause, ...limitKind };
  if (event.tokens_used !== undefined) {
    goalTokensUsedHistogram?.record(event.tokens_used, outcome);
  }
  if (event.turn_count !== undefined) {
    goalTurnCountHistogram?.record(event.turn_count, outcome);
  }
}

// 【補足】以下の record*Metrics() はいずれも loggers.ts の対応する log*() 関数から呼ばれる。
// 共通パターン: 1. 計器が未生成 or 未初期化なら即 return → 2. 共通属性 + 個別属性を合成 →
// 3. Counter.add(値, 属性) / Histogram.record(値, 属性) で記録。
export function recordChatCompressionMetrics(
  config: Config,
  attributes: MetricDefinitions[typeof EVENT_CHAT_COMPRESSION]['attributes'],
) {
  if (!chatCompressionCounter || !isMetricsInitialized) return;
  chatCompressionCounter.add(1, {
    ...baseMetricDefinition.getCommonAttributes(config),
    ...attributes,
  });
}

// 【補足】ツール結果のサイズ（文字数・推定トークン数）を記録する。phase 属性で
// 'raw'（ツールが返した生の結果、省略され得る）と 'injected'（切り詰め後、実際に LLM へ渡した結果）を区別する。
// 両者を比較すると、切り詰め（truncation）でどれだけコンテキストを節約できたかが分かる。
export function recordToolResultSizeMetrics(
  config: Config,
  event: ToolResultSizeEvent,
): void {
  if (!isMetricsInitialized) return;
  const attributes = {
    ...baseMetricDefinition.getCommonAttributes(config),
    function_name: event.function_name,
    tool_type: event.tool_type,
    ...(event.truncated !== undefined ? { truncated: event.truncated } : {}),
  };
  if (event.raw_content_length !== undefined)
    toolResultCharsHistogram?.record(event.raw_content_length, {
      ...attributes,
      phase: 'raw',
    });
  if (event.raw_estimated_tokens !== undefined)
    toolResultTokensHistogram?.record(event.raw_estimated_tokens, {
      ...attributes,
      phase: 'raw',
    });
  toolResultCharsHistogram?.record(event.injected_content_length, {
    ...attributes,
    phase: 'injected',
  });
  toolResultTokensHistogram?.record(event.injected_estimated_tokens, {
    ...attributes,
    phase: 'injected',
  });
}

export function recordToolCallMetrics(
  config: Config,
  durationMs: number,
  attributes: MetricDefinitions[typeof TOOL_CALL_COUNT]['attributes'],
): void {
  if (!toolCallCounter || !toolCallLatencyHistogram || !isMetricsInitialized)
    return;

  const metricAttributes: Attributes = {
    ...baseMetricDefinition.getCommonAttributes(config),
    ...attributes,
    // 【補足】`??`（Null 合体演算子）: status が null/undefined のときだけ右辺を使う。
    // status（任意項目）が渡されなければ、必須の success: boolean から 'success' / 'error' を補完する。
    status: attributes.status ?? (attributes.success ? 'success' : 'error'),
  };
  toolCallCounter.add(1, metricAttributes);
  // 【補足】レイテンシのヒストグラムは function_name のみで集計し、属性の組み合わせ数（系列数）を抑える。
  toolCallLatencyHistogram.record(durationMs, {
    ...baseMetricDefinition.getCommonAttributes(config),
    function_name: attributes.function_name,
  });
}

export function recordToolExecutionMetrics(
  config: TelemetryRuntimeConfig,
  attributes: MetricDefinitions[typeof TOOL_EXECUTION_COUNT]['attributes'],
): void {
  if (!toolExecutionCounter || !isMetricsInitialized) return;
  toolExecutionCounter.add(1, {
    ...baseMetricDefinition.getCommonAttributes(config),
    ...attributes,
  });
}

export function recordTokenUsageMetrics(
  config: Config,
  tokenCount: number,
  attributes: MetricDefinitions[typeof TOKEN_USAGE]['attributes'],
): void {
  if (!tokenUsageCounter || !isMetricsInitialized) return;
  tokenUsageCounter.add(tokenCount, {
    ...baseMetricDefinition.getCommonAttributes(config),
    ...attributes,
  });
}

export function recordApiResponseMetrics(
  config: Config,
  durationMs: number,
  attributes: MetricDefinitions[typeof API_REQUEST_COUNT]['attributes'],
): void {
  if (
    !apiRequestCounter ||
    !apiRequestLatencyHistogram ||
    !isMetricsInitialized
  )
    return;
  const metricAttributes: Attributes = {
    ...baseMetricDefinition.getCommonAttributes(config),
    model: attributes.model,
    // 【補足】status_code が無ければ、成功時はここで 'ok'、エラー時（下の recordApiErrorMetrics）は
    // 'error' で補う。同じ API_REQUEST_COUNT カウンタを成功/失敗で共有し、status_code 属性で区別する。
    status_code: attributes.status_code ?? 'ok',
  };
  apiRequestCounter.add(1, metricAttributes);
  apiRequestLatencyHistogram.record(durationMs, {
    ...baseMetricDefinition.getCommonAttributes(config),
    model: attributes.model,
  });
}

export function recordApiErrorMetrics(
  config: Config,
  durationMs: number,
  attributes: MetricDefinitions[typeof API_REQUEST_COUNT]['attributes'],
): void {
  if (
    !apiRequestCounter ||
    !apiRequestLatencyHistogram ||
    !isMetricsInitialized
  )
    return;
  const metricAttributes: Attributes = {
    ...baseMetricDefinition.getCommonAttributes(config),
    model: attributes.model,
    status_code: attributes.status_code ?? 'error',
    error_type: attributes.error_type ?? 'unknown',
  };
  apiRequestCounter.add(1, metricAttributes);
  apiRequestLatencyHistogram.record(durationMs, {
    ...baseMetricDefinition.getCommonAttributes(config),
    model: attributes.model,
  });
}

export function recordFileOperationMetric(
  config: Config,
  attributes: MetricDefinitions[typeof FILE_OPERATION_COUNT]['attributes'],
): void {
  if (!fileOperationCounter || !isMetricsInitialized) return;
  fileOperationCounter.add(1, {
    ...baseMetricDefinition.getCommonAttributes(config),
    ...attributes,
  });
}

// --- New Metric Recording Functions ---
// --- 新しいメトリクス記録関数 ---

/**
 * Records a metric for when an invalid chunk is received from a stream.
 *
 * 日本語
 * ストリームから不正なチャンク（chunk）を受信したときのメトリクスを記録する。
 */
export function recordInvalidChunk(config: Config): void {
  if (!invalidChunkCounter || !isMetricsInitialized) return;
  invalidChunkCounter.add(1, baseMetricDefinition.getCommonAttributes(config));
}

/**
 * Records a metric for when a retry is triggered due to a content error.
 *
 * 日本語
 * コンテンツエラー（空ストリームなど）によってリトライが発生したときのメトリクスを記録する。
 */
export function recordContentRetry(config: Config): void {
  if (!contentRetryCounter || !isMetricsInitialized) return;
  contentRetryCounter.add(1, baseMetricDefinition.getCommonAttributes(config));
}

/**
 * Records a metric for when all content error retries have failed for a request.
 *
 * 日本語
 * あるリクエストについて、コンテンツエラーによるリトライがすべて失敗したときのメトリクスを記録する。
 */
export function recordContentRetryFailure(config: Config): void {
  if (!contentRetryFailureCounter || !isMetricsInitialized) return;
  contentRetryFailureCounter.add(
    1,
    baseMetricDefinition.getCommonAttributes(config),
  );
}

/**
 * Phase 4b — Records a metric for an HTTP-status retry at an LLM call site.
 * Tagged by `model` so operators can graph per-model retry rate. Called from
 * `logApiRetry` in loggers.ts which is wired to `retryWithBackoff`'s `onRetry`
 * callback at the 4 LLM call sites.
 *
 * 日本語
 * フェーズ 4b — LLM 呼び出し箇所での HTTP ステータス起因のリトライ 1 回分のメトリクスを記録する。
 * `model` でタグ付けし、運用者がモデル別のリトライ率をグラフ化できるようにする。
 * loggers.ts の `logApiRetry` から呼ばれ、それは 4 か所の LLM 呼び出し箇所で
 * `retryWithBackoff` の `onRetry` コールバックに接続されている。
 */
export function recordApiRetry(
  config: Config,
  attributes: MetricDefinitions[typeof API_RETRY_COUNT]['attributes'],
): void {
  if (!apiRetryCounter || !isMetricsInitialized) return;
  apiRetryCounter.add(1, {
    ...baseMetricDefinition.getCommonAttributes(config),
    ...attributes,
  });
}

// 【補足】`/model` スラッシュコマンドでモデルが切り替えられた回数を、切替先モデル名ごとに数える。
export function recordModelSlashCommand(
  config: Config,
  event: ModelSlashCommandEvent,
): void {
  if (!modelSlashCommandCallCounter || !isMetricsInitialized) return;
  modelSlashCommandCallCounter.add(1, {
    ...baseMetricDefinition.getCommonAttributes(config),
    'slash_command.model.model_name': event.model_name,
  });
}

// Performance Monitoring Functions
// パフォーマンス監視関数

export function initializePerformanceMonitoring(
  config: TelemetryRuntimeConfig,
): void {
  const meter = getMeter();
  if (!meter) return;

  // Check if performance monitoring is enabled in config
  // For now, enable performance monitoring when telemetry is enabled
  // TODO: Add specific performance monitoring settings to config
  //
  // 日本語
  // 設定でパフォーマンス監視が有効か確認する。
  // 現時点ではテレメトリが有効ならパフォーマンス監視も有効にする。
  // TODO: パフォーマンス監視専用の設定項目を config に追加する。
  isPerformanceMonitoringEnabled = config.getTelemetryEnabled();

  if (!isPerformanceMonitoringEnabled) return;

  Object.entries(PERFORMANCE_COUNTER_DEFINITIONS).forEach(
    ([name, { description, valueType, assign }]) => {
      assign(meter.createCounter(name, { description, valueType }));
    },
  );

  // 【補足】こちらは HISTOGRAM_DEFINITIONS と違い advice（バケット境界）を渡さない。定義表側にも advice は無い。
  Object.entries(PERFORMANCE_HISTOGRAM_DEFINITIONS).forEach(
    ([name, { description, unit, valueType, assign }]) => {
      assign(meter.createHistogram(name, { description, unit, valueType }));
    },
  );
}

// 【補足】以下のパフォーマンス系 record*() は isMetricsInitialized ではなく isPerformanceMonitoringEnabled で
// ガードする。telemetry/index.ts から公開されているが、コア内の呼び出し元は限られる
// （例: recordMemoryUsage は packages/core/src/services/memoryPressureMonitor.ts から呼ばれる）。
// details はスプレッドで属性に平坦化される（入れ子のオブジェクトは属性値にできないため）。
export function recordStartupPerformance(
  config: Config,
  durationMs: number,
  attributes: MetricDefinitions[typeof STARTUP_TIME]['attributes'],
): void {
  if (!startupTimeHistogram || !isPerformanceMonitoringEnabled) return;

  const metricAttributes: Attributes = {
    ...baseMetricDefinition.getCommonAttributes(config),
    phase: attributes.phase,
    ...attributes.details,
  };

  startupTimeHistogram.record(durationMs, metricAttributes);
}

export function recordMemoryUsage(
  config: Config,
  bytes: number,
  attributes: MetricDefinitions[typeof MEMORY_USAGE]['attributes'],
): void {
  if (!memoryUsageGauge || !isPerformanceMonitoringEnabled) return;

  const metricAttributes: Attributes = {
    ...baseMetricDefinition.getCommonAttributes(config),
    ...attributes,
  };

  memoryUsageGauge.record(bytes, metricAttributes);
}

export function recordCpuUsage(
  config: Config,
  percentage: number,
  attributes: MetricDefinitions[typeof CPU_USAGE]['attributes'],
): void {
  if (!cpuUsageGauge || !isPerformanceMonitoringEnabled) return;

  const metricAttributes: Attributes = {
    ...baseMetricDefinition.getCommonAttributes(config),
    ...attributes,
  };

  cpuUsageGauge.record(percentage, metricAttributes);
}

export function recordToolQueueDepth(config: Config, queueDepth: number): void {
  if (!toolQueueDepthGauge || !isPerformanceMonitoringEnabled) return;

  const attributes: Attributes = {
    ...baseMetricDefinition.getCommonAttributes(config),
  };

  toolQueueDepthGauge.record(queueDepth, attributes);
}

export function recordToolExecutionBreakdown(
  config: Config,
  durationMs: number,
  attributes: MetricDefinitions[typeof TOOL_EXECUTION_BREAKDOWN]['attributes'],
): void {
  if (!toolExecutionBreakdownHistogram || !isPerformanceMonitoringEnabled)
    return;

  const metricAttributes: Attributes = {
    ...baseMetricDefinition.getCommonAttributes(config),
    ...attributes,
  };

  toolExecutionBreakdownHistogram.record(durationMs, metricAttributes);
}

export function recordTokenEfficiency(
  config: Config,
  value: number,
  attributes: MetricDefinitions[typeof TOKEN_EFFICIENCY]['attributes'],
): void {
  if (!tokenEfficiencyHistogram || !isPerformanceMonitoringEnabled) return;

  const metricAttributes: Attributes = {
    ...baseMetricDefinition.getCommonAttributes(config),
    ...attributes,
  };

  tokenEfficiencyHistogram.record(value, metricAttributes);
}

export function recordApiRequestBreakdown(
  config: Config,
  durationMs: number,
  attributes: MetricDefinitions[typeof API_REQUEST_BREAKDOWN]['attributes'],
): void {
  if (!apiRequestBreakdownHistogram || !isPerformanceMonitoringEnabled) return;

  const metricAttributes: Attributes = {
    ...baseMetricDefinition.getCommonAttributes(config),
    ...attributes,
  };

  apiRequestBreakdownHistogram.record(durationMs, metricAttributes);
}

export function recordPerformanceScore(
  config: Config,
  score: number,
  attributes: MetricDefinitions[typeof PERFORMANCE_SCORE]['attributes'],
): void {
  if (!performanceScoreGauge || !isPerformanceMonitoringEnabled) return;

  const metricAttributes: Attributes = {
    ...baseMetricDefinition.getCommonAttributes(config),
    ...attributes,
  };

  performanceScoreGauge.record(score, metricAttributes);
}

export function recordPerformanceRegression(
  config: Config,
  attributes: MetricDefinitions[typeof REGRESSION_DETECTION]['attributes'],
): void {
  if (!regressionDetectionCounter || !isPerformanceMonitoringEnabled) return;

  const metricAttributes: Attributes = {
    ...baseMetricDefinition.getCommonAttributes(config),
    ...attributes,
  };

  regressionDetectionCounter.add(1, metricAttributes);

  // 【補足】ベースラインが 0 だと変化率が計算できない（0 除算で Infinity/NaN）ため、変化率の記録はスキップする。
  // 変化率 = (現在値 - ベースライン) / ベースライン × 100。
  if (attributes.baseline_value !== 0 && regressionPercentageChangeHistogram) {
    const percentageChange =
      ((attributes.current_value - attributes.baseline_value) /
        attributes.baseline_value) *
      100;
    regressionPercentageChangeHistogram.record(
      percentageChange,
      metricAttributes,
    );
  }
}

export function recordBaselineComparison(
  config: Config,
  attributes: MetricDefinitions[typeof BASELINE_COMPARISON]['attributes'],
): void {
  if (!baselineComparisonHistogram || !isPerformanceMonitoringEnabled) return;

  if (attributes.baseline_value === 0) {
    diag.warn('Baseline value is zero, skipping comparison.');
    return;
  }
  const percentageChange =
    ((attributes.current_value - attributes.baseline_value) /
      attributes.baseline_value) *
    100;

  const metricAttributes: Attributes = {
    ...baseMetricDefinition.getCommonAttributes(config),
    ...attributes,
  };

  baselineComparisonHistogram.record(percentageChange, metricAttributes);
}

// Utility function to check if performance monitoring is enabled
// パフォーマンス監視が有効かどうかを確認するユーティリティ関数
export function isPerformanceMonitoringActive(): boolean {
  return isPerformanceMonitoringEnabled && isMetricsInitialized;
}

/**
 * Records a metric for subagent execution events.
 *
 * 日本語
 * サブエージェント実行イベント（開始/完了/失敗/キャンセル）のメトリクスを記録する。
 * 【補足】terminateReason は終了理由がある場合のみ属性に追加する。
 */
export function recordSubagentExecutionMetrics(
  config: Config,
  subagentName: string,
  status: 'started' | 'completed' | 'failed' | 'cancelled',
  terminateReason?: string,
): void {
  if (!subagentExecutionCounter || !isMetricsInitialized) return;

  const attributes: Attributes = {
    ...baseMetricDefinition.getCommonAttributes(config),
    subagent_name: subagentName,
    status,
  };

  if (terminateReason) {
    attributes['terminate_reason'] = terminateReason;
  }

  subagentExecutionCounter.add(1, attributes);
}

// ─── Arena Metric Recording Functions ───────────────────────────
// ─── Arena メトリクス記録関数 ───
// 【補足】Arena は同じタスクを複数モデルのエージェントに並行実行させ、結果を比較・選択する機能。
// セッション開始/終了、各エージェントの完了（所要時間・トークン）、勝者モデルの選択を記録する。

export function recordArenaSessionStartedMetrics(config: Config): void {
  if (!isMetricsInitialized) return;
  arenaSessionCounter?.add(1, {
    ...baseMetricDefinition.getCommonAttributes(config),
    status: 'started',
  });
}

export function recordArenaAgentCompletedMetrics(
  config: Config,
  modelId: string,
  status: string,
  durationMs: number,
  inputTokens: number,
  outputTokens: number,
): void {
  if (!isMetricsInitialized) return;

  const common = baseMetricDefinition.getCommonAttributes(config);

  arenaAgentCounter?.add(1, {
    ...common,
    status,
    model_id: modelId,
  });

  arenaAgentDurationHistogram?.record(durationMs, {
    ...common,
    model_id: modelId,
  });

  // 【補足】トークン数が 0 の場合は記録しない（type 属性で input/output を区別）。
  if (inputTokens > 0) {
    arenaAgentTokensCounter?.add(inputTokens, {
      ...common,
      model_id: modelId,
      type: 'input',
    });
  }

  if (outputTokens > 0) {
    arenaAgentTokensCounter?.add(outputTokens, {
      ...common,
      model_id: modelId,
      type: 'output',
    });
  }
}

export function recordArenaSessionEndedMetrics(
  config: Config,
  status: string,
  displayBackend?: string,
  durationMs?: number,
  winnerModelId?: string,
): void {
  if (!isMetricsInitialized) return;

  const common = baseMetricDefinition.getCommonAttributes(config);

  arenaSessionCounter?.add(1, {
    ...common,
    status,
    ...(displayBackend ? { display_backend: displayBackend } : {}),
  });

  if (durationMs !== undefined && arenaSessionDurationHistogram) {
    arenaSessionDurationHistogram.record(durationMs, {
      ...common,
      status,
    });
  }

  if (winnerModelId) {
    arenaResultSelectedCounter?.add(1, {
      ...common,
      model_id: winnerModelId,
    });
  }
}

// ─── Auto-Memory Metric Recording Functions ─────────────────────────────────
// ─── 自動メモリのメトリクス記録関数 ───
// 【補足】自動メモリは会話から知識を抽出（extract）し、定期的に統合・重複除去（dream）し、
// 次のターンで関連メモリを呼び出す（recall）機能。それぞれの実行回数と所要時間を記録する。
// patches_count / deduped_entries / docs_selected は引数として受け取るが、メトリクス属性には含めない
// （値の種類が多く系列が増えるため。詳細はログ側に残る【推測】）。

export function recordMemoryExtractMetrics(
  config: Config,
  durationMs: number,
  attrs: {
    trigger: 'auto' | 'manual';
    status: 'completed' | 'skipped' | 'failed';
    patches_count: number;
  },
): void {
  if (!isMetricsInitialized) return;
  const common = baseMetricDefinition.getCommonAttributes(config);
  memoryExtractCounter?.add(1, {
    ...common,
    trigger: attrs.trigger,
    status: attrs.status,
  });
  memoryExtractDurationHistogram?.record(durationMs, {
    ...common,
    trigger: attrs.trigger,
    status: attrs.status,
  });
}

export function recordMemoryDreamMetrics(
  config: Config,
  durationMs: number,
  attrs: {
    trigger: 'auto' | 'manual';
    scope?: 'project' | 'user';
    status: 'updated' | 'noop' | 'failed' | 'cancelled';
    deduped_entries: number;
  },
): void {
  if (!isMetricsInitialized) return;
  const common = baseMetricDefinition.getCommonAttributes(config);
  memoryDreamCounter?.add(1, {
    ...common,
    trigger: attrs.trigger,
    scope: attrs.scope ?? 'project',
    status: attrs.status,
  });
  memoryDreamDurationHistogram?.record(durationMs, {
    ...common,
    trigger: attrs.trigger,
    scope: attrs.scope ?? 'project',
    status: attrs.status,
  });
}

export function recordMemoryRecallMetrics(
  config: Config,
  durationMs: number,
  attrs: {
    strategy: MemoryRecallStrategy;
    docs_selected: number;
    /**
     * Attached only when defined: the `selector_skipped` dimension belongs to
     * the #13003 skip-selector experiment, so callers pass it solely while
     * that experiment is enabled. An existing series must not gain the
     * dimension — not even as a constant `false` — on deployments where the
     * experiment is off, or every deployment would split the time series.
     *
     * 日本語
     * 値が定義されているときだけ付与する。`selector_skipped` 次元は #13003 の
     * 「セレクタースキップ」実験に属するため、呼び出し側はその実験が有効なときにだけ渡す。
     * 実験が無効なデプロイメントでは、既存の系列にこの次元を（定数 `false` としてでも）
     * 追加してはならない。さもないと全デプロイメントで時系列が分裂してしまう。
     */
    selector_skipped?: boolean;
  },
): void {
  if (!isMetricsInitialized) return;
  const common = baseMetricDefinition.getCommonAttributes(config);
  const selectorSkippedAttr =
    attrs.selector_skipped === undefined
      ? {}
      : { selector_skipped: attrs.selector_skipped };
  memoryRecallCounter?.add(1, {
    ...common,
    strategy: attrs.strategy,
    ...selectorSkippedAttr,
  });
  memoryRecallDurationHistogram?.record(durationMs, {
    ...common,
    strategy: attrs.strategy,
    ...selectorSkippedAttr,
  });
}

// 【補足】チャネル（DingTalk・Feishu・MS Teams・メール等の外部メッセージングとの連携）でのメモリ呼び出しを記録する。
// 他の record*() と異なり config を受け取らず、共通属性（session.id）も付けない。
// packages/cli/src/commands/channel/start.ts と daemon-worker.ts が channelMemoryRecallObserver コールバックとして渡す。
// cache はキャッシュ経路（hit/miss/bypass）、result は結果の分類で、どちらも値の種類が有限（bounded）。
export function recordChannelMemoryRecallMetrics(observation: {
  durationMs: number;
  cache: 'hit' | 'miss' | 'bypass';
  result: 'selected' | 'empty' | 'stale' | 'read_error' | 'revision_unstable';
  selectedCount: number;
}): void {
  if (!isMetricsInitialized) return;
  const attributes = {
    cache: observation.cache,
    result: observation.result,
  };
  channelMemoryRecallCounter?.add(1, attributes);
  channelMemoryRecallDurationHistogram?.record(
    observation.durationMs,
    attributes,
  );
  channelMemoryRecallSelectedCountHistogram?.record(
    observation.selectedCount,
    attributes,
  );
}

// 【補足】メモリ呼び出しの「先読み（prefetch）開始から、プロンプトへの注入または破棄まで」の遅延と結末を記録する。
// discard_reason は破棄された場合のみ付く。
export function recordMemoryRecallDeliveryMetrics(
  config: Config,
  latencyMs: number,
  attrs: {
    phase: MemoryRecallDeliveryPhase;
    delivery_point: MemoryRecallDeliveryPoint;
    discard_reason?: MemoryRecallDiscardReason;
    strategy: 'none' | 'heuristic' | 'model';
  },
): void {
  if (!isMetricsInitialized) return;
  const common = baseMetricDefinition.getCommonAttributes(config);
  const metricAttributes = {
    ...common,
    phase: attrs.phase,
    delivery_point: attrs.delivery_point,
    strategy: attrs.strategy,
    ...(attrs.discard_reason ? { discard_reason: attrs.discard_reason } : {}),
  };
  memoryRecallDeliveryCounter?.add(1, metricAttributes);
  memoryRecallDeliveryLatencyHistogram?.record(latencyMs, metricAttributes);
}
