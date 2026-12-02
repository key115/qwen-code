/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OTel のログレコード（loggers.ts の logToolCall() 等が出すイベントログ）を
// スパンに変換してトレースとして送る「ログ→スパン ブリッジ」。
// sdk-exporters-http.ts の createHttpExporters() が「トレースのエンドポイントはあるがログのエンドポイントが無い」
// 場合にだけ生成し、sdk-impl.ts の SDK 初期化でログプロセッサとして登録される。
// 処理の流れ: onEmit() でログ 1 件ごとに疑似スパン（ReadableSpanLike）を作ってバッファに積み →
// setInterval による定期 flush() で SpanExporter にまとめて送る → shutdown() / forceFlush() で残りを送り切る。
import {
  isSpanContextValid,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  type Context,
  type HrTime,
  type SpanContext,
} from '@opentelemetry/api';
import type {
  LogRecordProcessor,
  ReadableLogRecord,
} from '@opentelemetry/sdk-logs';
import type { SpanExporter, ReadableSpan } from '@opentelemetry/sdk-trace-base';
import {
  type Resource,
  resourceFromAttributes,
} from '@opentelemetry/resources';

import {
  EVENT_SUBAGENT_EXECUTION,
  EVENT_TOOL_CALL,
  SERVICE_NAME,
} from './constants.js';
import {
  deriveTraceId,
  randomHexString,
  randomSpanId,
} from './trace-id-utils.js';
import {
  getCurrentSessionId,
  getSessionIdFromContext,
} from './session-context.js';
import { isInNativeSubagentSpan } from './session-tracing.js';
import { sessionIdContext } from '../utils/sessionIdContext.js';

/**
 * LogRecord event names that have native span coverage when emitted
 * inside a `runInSubagentSpanContext` body. The bridge is only skipped
 * when the ALS confirms a native subagent span is active — paths that
 * emit the same event WITHOUT a native span (e.g. `runForkedAgent`)
 * still get a bridge span so trace-tree observability is preserved.
 *
 * 日本語
 * `runInSubagentSpanContext` の本体内で出力された場合に、ネイティブなスパンで既にカバーされている
 * LogRecord のイベント名。ブリッジ（ログ→スパン変換）を省略するのは、ALS（AsyncLocalStorage）で
 * ネイティブなサブエージェントスパンが有効だと確認できた場合だけである。ネイティブなスパン無しで
 * 同じイベントを出すパス（例: `runForkedAgent`）では引き続きブリッジのスパンを作り、
 * トレースツリーの可観測性を保つ。
 */
const BRIDGE_SKIP_EVENT_NAMES = new Set<string>([EVENT_SUBAGENT_EXECUTION]);

// 【補足】各種上限・既定値:
// - EXPORT_TIMEOUT_MS: 1 回のエクスポートを待つ最大時間（30 秒）。超えたら諦めて次へ進む。
// - DEFAULT_MAX_BUFFER_SIZE: 未送信スパンのバッファ上限。超えたら古いものから捨てる。
// - BUFFER_OVERFLOW_WARNING_INTERVAL_MS: バッファ溢れの警告を出す最小間隔（警告の連発を防ぐ）。
// - MAX_SPAN_NAME_LENGTH: スパン名の最大長。
const EXPORT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BUFFER_SIZE = 10_000;
const BUFFER_OVERFLOW_WARNING_INTERVAL_MS = 30_000;
const LOG_EVENT_ERROR_STATUS_MESSAGE = 'Log event recorded error';
const DEFAULT_LOG_SPAN_NAME = 'log.event';
const MAX_SPAN_NAME_LENGTH = 128;
// 【補足】プロンプト本文・ツール引数・エラーメッセージなど機密を含みうる属性キー。
// includeSensitiveSpanAttributes が false（既定）のときはスパン属性にコピーしない。
const SENSITIVE_ATTRIBUTE_KEYS = new Set([
  'error',
  'error.message',
  'error_message',
  'prompt',
  'function_args',
  'request_text',
  'response_text',
]);

/**
 * Sink for processor-internal diagnostic messages (export failures, buffer
 * overflows, timeouts). Messages are passed without a trailing newline — the
 * sink implementation decides how to terminate them.
 *
 * Default sink writes to stderr to keep diagnostics visible when the host
 * environment has no other logging pipeline. Hosts running a TUI should
 * inject a sink that routes to a file-based logger to avoid the message
 * landing in the rendered terminal area.
 *
 * 日本語
 * プロセッサ内部の診断メッセージ（エクスポート失敗、バッファ溢れ、タイムアウト）の出力先。
 * メッセージは末尾の改行なしで渡され、どう終端するかはシンク（sink）の実装が決める。
 *
 * 既定のシンクは stderr に書き出す。ホスト環境に他のログ経路が無い場合でも診断が見えるようにするためである。
 * TUI を動かすホストは、メッセージが描画中の端末領域に紛れ込まないよう、ファイルベースのロガーへ
 * 転送するシンクを注入すべきである。
 */
export type LogToSpanDiagnosticsSink = (message: string) => void;

const defaultDiagnosticsSink: LogToSpanDiagnosticsSink = (message) => {
  process.stderr.write(`${message}\n`);
};

// 【補足】コンストラクタのオプション。flushIntervalMs: 定期送信の間隔（既定 5000ms）、
// includeSensitiveSpanAttributes: 機密属性もコピーするか、maxBufferSize: バッファ上限、
// diagnosticsSink: 診断メッセージの出力先。
interface LogToSpanProcessorOptions {
  flushIntervalMs?: number;
  includeSensitiveSpanAttributes?: boolean;
  maxBufferSize?: number;
  diagnosticsSink?: LogToSpanDiagnosticsSink;
}

/**
 * A LogRecordProcessor that converts each OTel log record into a span
 * and exports it directly through the provided SpanExporter.
 *
 * This bridges the gap for backends (e.g., Alibaba Cloud) that support
 * traces and metrics but not logs over OTLP. Instead of going through
 * the global TracerProvider (which can break in bundled environments),
 * this processor directly constructs ReadableSpan objects and feeds
 * them to the exporter.
 *
 * Internal diagnostics (export failures, buffer overflows, timeouts) are
 * routed through {@link LogToSpanDiagnosticsSink} so TUI hosts can keep
 * them off the rendered terminal area; see the `diagnosticsSink` option.
 *
 * When a log record has a `duration_ms` attribute, the resulting span
 * will have a matching duration. Otherwise, the span is instantaneous.
 *
 * 日本語
 * OTel のログレコードを 1 件ずつスパンに変換し、渡された SpanExporter から直接エクスポートする
 * LogRecordProcessor。
 *
 * OTLP でトレースとメトリクスは受け付けるがログは受け付けないバックエンド（例: Alibaba Cloud）との
 * ギャップを埋めるためのもの。グローバルな TracerProvider を経由する方法（バンドル環境では壊れうる）を
 * 使わず、このプロセッサが ReadableSpan オブジェクトを直接組み立ててエクスポーターに渡す。
 *
 * 内部の診断（エクスポート失敗、バッファ溢れ、タイムアウト）は {@link LogToSpanDiagnosticsSink} を通して
 * 出力されるので、TUI ホストはそれらを描画中の端末領域から締め出せる（`diagnosticsSink` オプション参照）。
 *
 * ログレコードに `duration_ms` 属性があれば、生成されるスパンはそれに合った長さを持つ。
 * 無ければ長さ 0（瞬間的）のスパンになる。
 * 【補足】`implements LogRecordProcessor` は Java の implements と同じくインターフェース実装の宣言。
 * onEmit / shutdown / forceFlush が OTel SDK から呼ばれるコールバック。
 */
export class LogToSpanProcessor implements LogRecordProcessor {
  private buffer: ReadableSpanLike[] = [];
  private flushTimer: ReturnType<typeof setInterval> | undefined;
  private inFlightExport: Promise<void> | undefined;
  private readonly flushIntervalMs: number;
  private cachedSessionId: string | undefined;
  private cachedTraceId: string | undefined;
  private readonly includeSensitiveSpanAttributes: boolean;
  private readonly maxBufferSize: number;
  private readonly diagnosticsSink: LogToSpanDiagnosticsSink;
  private lastBufferOverflowWarningMs: number | undefined;
  private droppedSpansSinceLastBufferWarning = 0;
  private totalDroppedSpans = 0;
  private isShutdown = false;

  // 【補足】TypeScript のオーバーロード宣言。Java と違い実装本体は最後の 1 つだけで、
  // 第 2 引数が数値（旧形式: flushIntervalMs）かオブジェクト（新形式: options）かを実行時に typeof で判別する。
  // setInterval のタイマーは unref() しているので、このタイマーだけが残ってもプロセスの終了を妨げない。
  constructor(spanExporter: SpanExporter);
  constructor(
    spanExporter: SpanExporter,
    flushIntervalMs: number,
    maxBufferSize?: number,
  );
  constructor(spanExporter: SpanExporter, options: LogToSpanProcessorOptions);
  constructor(
    private readonly spanExporter: SpanExporter,
    flushIntervalMsOrOptions: number | LogToSpanProcessorOptions = 5000,
    maxBufferSize = DEFAULT_MAX_BUFFER_SIZE,
  ) {
    if (typeof flushIntervalMsOrOptions === 'number') {
      this.flushIntervalMs = flushIntervalMsOrOptions;
      this.includeSensitiveSpanAttributes = false;
      this.maxBufferSize = normalizeMaxBufferSize(maxBufferSize);
      this.diagnosticsSink = defaultDiagnosticsSink;
    } else {
      this.flushIntervalMs = flushIntervalMsOrOptions.flushIntervalMs ?? 5000;
      this.includeSensitiveSpanAttributes =
        flushIntervalMsOrOptions.includeSensitiveSpanAttributes ?? false;
      this.maxBufferSize = normalizeMaxBufferSize(
        flushIntervalMsOrOptions.maxBufferSize,
      );
      this.diagnosticsSink =
        flushIntervalMsOrOptions.diagnosticsSink ?? defaultDiagnosticsSink;
    }
    this.flushTimer = setInterval(() => {
      void this.flush();
    }, this.flushIntervalMs);
    this.flushTimer.unref();
  }

  // 【補足】ログレコードが出力されるたびに OTel SDK から同期的に呼ばれる。ここでは変換してバッファに積むだけで、
  // ネットワーク送信は flush() で非同期に行う（ログ出力側をブロックしないため）。
  onEmit(logRecord: ReadableLogRecord, emitContext?: Context): void {
    if (this.isShutdown) {
      return;
    }

    // Skip bridge only when a native subagent span is active in the ALS.
    // Paths without native coverage (e.g. runForkedAgent) still get bridged.
    // ALS 上でネイティブなサブエージェントスパンが有効な場合に限りブリッジを省略する。
    // ネイティブなカバーが無いパス（例: runForkedAgent）は引き続きブリッジする。
    const eventName = logRecord.attributes?.['event.name'];
    if (
      typeof eventName === 'string' &&
      BRIDGE_SKIP_EVENT_NAMES.has(eventName) &&
      isInNativeSubagentSpan()
    ) {
      return;
    }

    const name = deriveSpanName(logRecord);
    const startTime = logRecord.hrTime;

    // 【補足】ログ属性をスパン属性にコピーする。null/undefined と（無効時は）機密キーを除外し、
    // オブジェクト値はスパン属性に入れられないので JSON 文字列化する。log.bridge=true でブリッジ由来と分かるようにする。
    const attributes: Record<string, string | number | boolean> = {};
    if (logRecord.attributes) {
      for (const [key, value] of Object.entries(logRecord.attributes)) {
        if (
          value !== undefined &&
          value !== null &&
          (this.includeSensitiveSpanAttributes ||
            !SENSITIVE_ATTRIBUTE_KEYS.has(key))
        ) {
          attributes[key] =
            typeof value === 'object'
              ? safeStringify(value)
              : (value as string | number | boolean);
        }
      }
    }
    attributes['log.bridge'] = true;

    // Preserve severity so downstream queries can filter by log level.
    // 下流のクエリでログレベルによる絞り込みができるよう、重大度（severity）を保持する。
    if (logRecord.severityNumber !== undefined) {
      attributes['log.severity_number'] = logRecord.severityNumber;
    }
    if (logRecord.severityText) {
      attributes['log.severity_text'] = logRecord.severityText;
    }

    // 【補足】HrTime は [秒, ナノ秒] のタプル（高精度時刻）。duration_ms があれば開始時刻に加算して終了時刻を作る。
    // ナノ秒部分が 1e9 以上になったら秒へ繰り上げる。
    let endTime = startTime;
    const durationMs = logRecord.attributes?.['duration_ms'];
    if (
      typeof durationMs === 'number' &&
      Number.isFinite(durationMs) &&
      durationMs > 0
    ) {
      const [secs, nanos] = startTime;
      const durationNanos = durationMs * 1_000_000;
      const endNanos = nanos + durationNanos;
      endTime = [secs + Math.floor(endNanos / 1e9), endNanos % 1e9] as HrTime;
    }

    // Prefer a real active span context when OTel logs provide one, preserving
    // direct parentage. Otherwise derive traceId from session.id so all events
    // in one session appear under a single trace.  Fall back to
    // the scoped session when the log record has no session.id attribute.
    // The process-global value remains the last compatibility fallback.
    //
    // 日本語
    // OTel のログが実際に有効なスパンコンテキストを持っていればそれを優先し、直接の親子関係を保つ。
    // そうでなければ session.id から traceId を導出し、1 セッション内の全イベントが 1 つのトレースの下に
    // 表示されるようにする。ログレコードに session.id 属性が無ければ、スコープ付きのセッション
    // （emitContext や sessionIdContext の AsyncLocalStorage）にフォールバックする。
    // プロセス全体のグローバル値は、互換性のための最後のフォールバックとして残している。
    // 【補足】deriveTraceId() は sessionId の SHA-256 の先頭 32 桁（16 進）。同じセッションなら常に同じ traceId に
    // なる。直前のセッション ID と結果をキャッシュしてハッシュ計算を省いている。
    const parentSpanContext = getValidParentSpanContext(logRecord.spanContext);
    const explicitSessionId = logRecord.attributes?.['session.id'];
    const sessionId =
      (typeof explicitSessionId === 'string' && explicitSessionId
        ? explicitSessionId
        : undefined) ??
      (emitContext ? getSessionIdFromContext(emitContext) : undefined) ??
      (sessionIdContext.getStore() || getCurrentSessionId());
    if (sessionId) attributes['session.id'] = sessionId;
    let traceId: string;
    if (parentSpanContext) {
      traceId = parentSpanContext.traceId;
    } else if (sessionId) {
      const sid = String(sessionId);
      if (sid !== this.cachedSessionId) {
        this.cachedSessionId = sid;
        this.cachedTraceId = deriveTraceId(sid);
      }
      traceId = this.cachedTraceId!;
    } else {
      traceId = randomHexString(32);
    }
    const spanId = randomSpanId();

    // 【補足】エクスポーターが読む ReadableSpan と同じ形のオブジェクトを手作りしてバッファに積む。
    // 親スパンが無い場合も SAMPLED フラグを立て、確実にエクスポート対象にする。
    // バッファ上限を超えたら古い順に捨て（splice(0, n)）、警告を出す。
    this.buffer.push({
      name,
      kind: SpanKind.INTERNAL,
      spanContext: () => ({
        traceId,
        spanId,
        traceFlags: parentSpanContext?.traceFlags ?? TraceFlags.SAMPLED,
      }),
      startTime,
      endTime,
      duration: hrTimeDiff(startTime, endTime),
      attributes,
      status: deriveSpanStatus(logRecord.attributes),
      events: [],
      links: [],
      resource: logRecord.resource ?? resourceFromAttributes({}),
      instrumentationScope: logRecord.instrumentationScope ?? {
        name: SERVICE_NAME,
        version: '',
      },
      ended: true,
      parentSpanContext,
      droppedAttributesCount: 0,
      droppedEventsCount: 0,
      droppedLinksCount: 0,
      recordException: () => {},
    });
    if (this.buffer.length > this.maxBufferSize) {
      const droppedSpanCount = this.buffer.length - this.maxBufferSize;
      this.buffer.splice(0, droppedSpanCount);
      this.warnBufferOverflow(droppedSpanCount);
    }
  }

  // 【補足】破棄件数を累積し、前回の警告から BUFFER_OVERFLOW_WARNING_INTERVAL_MS 以上経っていれば警告を出す
  // （間隔内なら件数だけ溜めておき、次の警告でまとめて報告する）。
  private warnBufferOverflow(droppedSpanCount: number): void {
    this.droppedSpansSinceLastBufferWarning += droppedSpanCount;
    this.totalDroppedSpans += droppedSpanCount;
    const now = Date.now();
    if (
      this.lastBufferOverflowWarningMs !== undefined &&
      now - this.lastBufferOverflowWarningMs <
        BUFFER_OVERFLOW_WARNING_INTERVAL_MS
    ) {
      return;
    }

    this.emitBufferOverflowWarning(now);
  }

  private emitBufferOverflowWarning(now = Date.now()): void {
    if (this.droppedSpansSinceLastBufferWarning === 0) {
      return;
    }

    const droppedSinceLastWarning = this.droppedSpansSinceLastBufferWarning;
    this.droppedSpansSinceLastBufferWarning = 0;
    this.lastBufferOverflowWarningMs = now;
    this.emitDiagnostic(
      `[LogToSpan] buffer exceeded max size (${this.maxBufferSize}); dropped ${droppedSinceLastWarning} oldest span(s) since last warning, ${this.totalDroppedSpans} total`,
    );
  }

  /**
   * Route a diagnostic message to the configured sink, swallowing any sink
   * error so a misbehaving sink can never interrupt telemetry ingestion.
   *
   * Tradeoff: when the sink itself is broken (e.g. file-logger failing on
   * EACCES), bridge-specific diagnostics go dark. We accept that — the host
   * surfaces overall logging health via `isDebugLoggingDegraded()`, and
   * falling back to stderr here would re-introduce the TUI-pollution this
   * sink injection was added to prevent.
   *
   * 日本語
   * 診断メッセージを設定されたシンクへ送る。シンクのエラーはすべて握りつぶし、異常なシンクが
   * テレメトリの取り込みを中断させることが決してないようにする。
   *
   * トレードオフ: シンク自体が壊れている場合（例: ファイルロガーが EACCES で失敗）、ブリッジ固有の
   * 診断は見えなくなる。それは許容する。ホストはログ全体の健全性を `isDebugLoggingDegraded()` で示しており、
   * ここで stderr にフォールバックすると、このシンク注入で防ごうとした TUI の表示汚染を再び招くからである。
   */
  private emitDiagnostic(message: string): void {
    try {
      this.diagnosticsSink(message);
    } catch {
      // Diagnostics must never interrupt telemetry ingestion.
      // 診断がテレメトリの取り込みを中断させてはならない。
    }
  }

  // 【補足】バッファの中身をまとめてエクスポートする。
  // - 既にエクスポート中なら同じ Promise を返す（同時に 1 つだけ。重複送信を防ぐ）。
  // - バッファは splice(0) で丸ごと取り出して空にし、以降に届いたログは次回の flush に回す。
  // - SpanExporter.export() はコールバック形式の API なので Promise で包む。タイムアウトや例外でも
  //   必ず resolve する（reject しない）ので、呼び出し側（タイマーや shutdown）が失敗で止まることはない。
  // - 送信に失敗したスパンは再送しない（破棄して診断メッセージだけ出す）。
  private flush(): Promise<void> {
    if (this.inFlightExport) return this.inFlightExport;
    if (this.buffer.length === 0) return Promise.resolve();
    const spans = this.buffer.splice(0);
    const exportPromise = new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        this.emitDiagnostic(
          `[LogToSpan] export timeout after ${EXPORT_TIMEOUT_MS}ms (${spans.length} span(s))`,
        );
        resolve();
      }, EXPORT_TIMEOUT_MS);
      timeout.unref();

      try {
        this.spanExporter.export(
          spans as unknown as ReadableSpan[],
          (result) => {
            clearTimeout(timeout);
            if (result.code !== 0) {
              this.emitDiagnostic(
                `[LogToSpan] export failed: code=${result.code} ${formatExportError(result.error)}`,
              );
            }
            resolve();
          },
        );
      } catch (err) {
        clearTimeout(timeout);
        // Reuse formatExportError for Error instances so a sync-thrown
        // OTLPExporterError surfaces httpCode/data the same way callback
        // failures do. Non-Error throws fall back to JSON.stringify to
        // preserve the single-line invariant.
        // Error インスタンスには formatExportError を再利用し、同期的に投げられた OTLPExporterError でも
        // コールバックでの失敗と同じように httpCode / data を表示する。Error 以外が投げられた場合は
        // JSON.stringify にフォールバックし、「診断は 1 行」という不変条件を守る。
        const detail =
          err instanceof Error
            ? formatExportError(err)
            : `error=${JSON.stringify(String(err))}`;
        this.emitDiagnostic(`[LogToSpan] export threw: ${detail}`);
        resolve();
      }
    });
    this.inFlightExport = exportPromise.finally(() => {
      this.inFlightExport = undefined;
    });
    return this.inFlightExport;
  }

  // 【補足】終了処理（sdk.ts の shutdownTelemetry() 経由で OTel SDK から呼ばれる）。冪等。
  // タイマー停止 → 実行中のエクスポート完了待ち → 残りを最終 flush → 溜まっていた溢れ警告を出す →
  // エクスポーター自体を shutdown、の順で行う。
  async shutdown(): Promise<void> {
    if (this.isShutdown) {
      return;
    }
    this.isShutdown = true;
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = undefined;
    }
    // Wait for any in-flight interval-triggered export before final flush.
    // 最終 flush の前に、タイマーで起動された実行中のエクスポートの完了を待つ。
    if (this.inFlightExport) {
      await this.inFlightExport;
    }
    await this.flush();
    this.emitBufferOverflowWarning();
    await this.spanExporter.shutdown();
  }

  // 【補足】停止はせずに、現時点のバッファを送り切る（プロセス終了前や明示的なフラッシュ要求で使われる）。
  async forceFlush(): Promise<void> {
    if (this.isShutdown) {
      return;
    }
    if (this.inFlightExport) {
      await this.inFlightExport;
    }
    await this.flush();
    await this.spanExporter.forceFlush?.();
  }
}

// 【補足】バッファ上限の値を検証する。不正値（非数・無限・1 未満）は既定値、小数は切り捨て。
function normalizeMaxBufferSize(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    return DEFAULT_MAX_BUFFER_SIZE;
  }
  return Math.floor(value);
}

// 【補足】@opentelemetry/sdk-trace-base の ReadableSpan と互換な最小限の形。flush() で
// `as unknown as ReadableSpan[]` と型変換してエクスポーターに渡す（構造が合っていれば実行時は問題ない）。
interface ReadableSpanLike {
  name: string;
  kind: SpanKind;
  spanContext: () => { traceId: string; spanId: string; traceFlags: number };
  startTime: HrTime;
  endTime: HrTime;
  duration: HrTime;
  attributes: Record<string, string | number | boolean>;
  status: { code: SpanStatusCode; message?: string };
  events: never[];
  links: never[];
  resource: Resource;
  instrumentationScope: { name: string; version?: string; schemaUrl?: string };
  ended: boolean;
  parentSpanContext?: SpanContext;
  droppedAttributesCount: number;
  droppedEventsCount: number;
  droppedLinksCount: number;
  recordException: () => void;
}

// 【補足】スパン名は event.name 属性（無ければログの eventName）。空なら 'log.event'。長すぎれば切り詰める。
function deriveSpanName(logRecord: ReadableLogRecord): string {
  const eventName = logRecord.attributes?.['event.name'] ?? logRecord.eventName;
  if (typeof eventName === 'string' && eventName.trim().length > 0) {
    return sanitizeSpanName(eventName);
  }
  return DEFAULT_LOG_SPAN_NAME;
}

function sanitizeSpanName(body: unknown): string {
  const rawName = String(body ?? 'unknown');
  return rawName.length > MAX_SPAN_NAME_LENGTH
    ? `${rawName.slice(0, MAX_SPAN_NAME_LENGTH)}...`
    : rawName;
}

// 【補足】ログに付いているスパンコンテキストが有効（traceId / spanId が全ゼロでない等）なら親として採用する。
function getValidParentSpanContext(
  spanContext: SpanContext | undefined,
): SpanContext | undefined {
  if (!spanContext || !isSpanContextValid(spanContext)) {
    return undefined;
  }
  return spanContext;
}

/**
 * Safely stringify an object value for use as a span attribute.
 * Returns a bounded fallback when JSON serialization fails, such as for
 * circular references or BigInt values.
 *
 * 日本語
 * オブジェクト値をスパン属性として使えるよう安全に文字列化する。循環参照や BigInt などで
 * JSON シリアライズに失敗した場合は、長さの決まった代替文字列を返す。
 */
function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return '[unserializable]';
  }
}

/**
 * Derive span status from log record attributes.
 * Marks the span as ERROR when explicit error indicators are present
 * (truthy `error`, `error_message`, or `error_type` attributes).
 * Does NOT treat `success: false` as an error — declined/cancelled
 * operations are a normal outcome, not failures.
 *
 * 日本語
 * ログレコードの属性からスパンのステータスを決める。明示的なエラー指標（真値の `error`、
 * `error_message`、`error_type` 属性）がある場合にスパンを ERROR とする。
 * `success: false` はエラーとして扱わない。拒否・キャンセルされた操作は正常な結果の 1 つであり、失敗ではない。
 * 【注意: 実装との差異】説明に挙がっていないが、実装では `error.message` 属性も ERROR の判定に使っている。
 * 【補足】tool_call イベントで status が 'cancelled' のものは、エラー属性より優先して UNSET になる
 * （関数本体の先頭のコメント参照）。属性が無ければ OK。
 */
function deriveSpanStatus(attrs: Record<string, unknown> | undefined): {
  code: SpanStatusCode;
  message?: string;
} {
  if (!attrs) return { code: SpanStatusCode.OK };
  // Only tool calls freeze a `cancelled` terminal that must stay UNSET; other
  // events (e.g. auth) can be cancelled AND carry an error, which stays ERROR.
  // `cancelled` という終端状態を UNSET のまま固定するのはツール呼び出しだけ。他のイベント（例: 認証）は
  // キャンセルされつつエラーも持ちうるので、その場合は ERROR のままにする。
  if (
    attrs['event.name'] === EVENT_TOOL_CALL &&
    attrs['status'] === 'cancelled'
  ) {
    return { code: SpanStatusCode.UNSET };
  }
  if (
    !!attrs['error'] ||
    !!attrs['error.message'] ||
    !!attrs['error_message'] ||
    !!attrs['error_type']
  ) {
    return {
      code: SpanStatusCode.ERROR,
      message: LOG_EVENT_ERROR_STATUS_MESSAGE,
    };
  }
  return { code: SpanStatusCode.OK };
}

// OTLPExporterError carries an HTTP status `code` and response `data`, but its
// `message` is the HTTP reason-phrase — which is empty on HTTP/2 or when the
// gateway strips it. Surface name/code/data so the operator has something to
// act on (e.g. a 403 from ARMS with empty body).
//
// Both `message` and `data` can carry embedded newlines or other characters
// that would break log parsing when the backend returns a JSON error body.
// JSON.stringify each field to keep the diagnostic on a single line —
// otherwise a torn record breaks downstream log greps and corrupts the
// file-logger format. The 200 figure is JS string length (UTF-16 code
// units), not bytes — non-ASCII payloads may stringify to more bytes; this
// is fine because the cap is a leak/noise budget, not a hard byte limit.
//
// 日本語
// OTLPExporterError は HTTP ステータスの `code` と応答の `data` を持つが、その `message` は HTTP の
// 理由句（reason-phrase）であり、HTTP/2 やゲートウェイが取り除いた場合は空になる。運用者が対処できる
// 手がかりが残るよう、name / code / data を表示する（例: ARMS からの本文なしの 403）。
//
// `message` と `data` はどちらも、バックエンドが JSON のエラー本文を返した場合に改行などのログ解析を
// 壊す文字を含みうる。各フィールドを JSON.stringify して診断を 1 行に保つ。そうしないと、ちぎれた
// レコードが下流のログ grep を壊し、ファイルロガーの形式も崩してしまう。200 という上限は JS の文字列長
// （UTF-16 コード単位）でありバイト数ではない。非 ASCII の内容は文字列化するとより多くのバイトになりうるが、
// この上限は情報漏えい・ノイズを抑えるための目安であって厳密なバイト制限ではないので問題ない。
function formatExportError(err: Error | undefined): string {
  if (!err) return 'error="unknown"';
  // `code` is typed as `number | string` because Node networking errors (e.g.
  // ECONNREFUSED) surface a string here, while OTLPExporterError uses number.
  // The `typeof === 'number'` guard below is load-bearing — don't relax it to
  // a truthy check or string codes get mislabelled as HTTP statuses.
  //
  // 日本語
  // `code` が `number | string` 型なのは、Node のネットワークエラー（例: ECONNREFUSED）ではここに文字列が入り、
  // OTLPExporterError では数値が入るため。下の `typeof === 'number'` のガードは重要な役割を担っており、
  // 単なる真偽値チェックに緩めてはならない。そうすると文字列のコードが HTTP ステータスと誤表示される。
  const extra = err as { code?: number | string; data?: string };
  const msg = err.message || err.name || 'unknown';
  const parts = [`error=${JSON.stringify(msg)}`];
  // `code` is only meaningful as an HTTP status. Networking errors surface
  // string codes like 'ECONNREFUSED' on the same field — labelling those as
  // `httpCode` would be a lie, so only emit for numeric codes.
  // `code` が意味を持つのは HTTP ステータスとしてだけ。ネットワークエラーは同じフィールドに 'ECONNREFUSED' の
  // ような文字列コードを入れてくるので、それを `httpCode` と表示するのは誤りになる。数値の場合だけ出力する。
  if (typeof extra.code === 'number') parts.push(`httpCode=${extra.code}`);
  if (typeof extra.data === 'string' && extra.data.length > 0) {
    parts.push(`data=${JSON.stringify(extra.data.slice(0, 200))}`);
  }
  return parts.join(' ');
}

// 【補足】2 つの HrTime の差（終了 - 開始）を求める。ナノ秒が負になれば秒から 1 繰り下げる。
function hrTimeDiff(start: HrTime, end: HrTime): HrTime {
  let secs = end[0] - start[0];
  let nanos = end[1] - start[1];
  if (nanos < 0) {
    secs -= 1;
    nanos += 1e9;
  }
  return [secs, nanos] as HrTime;
}
