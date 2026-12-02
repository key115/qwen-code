/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  context as otelContext,
  defaultTextMapGetter,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  TraceFlags,
  type Context,
  type Span,
  type TextMapPropagator,
} from '@opentelemetry/api';
import { logs, type LogAttributes } from '@opentelemetry/api-logs';
import { SERVICE_NAME } from './constants.js';
import { isTelemetrySdkInitialized } from './sdk.js';
import { shouldForceSampled } from './tracer.js';
import { truncateSpanError } from './session-tracing.js';
import {
  formatTraceparent,
  getActiveSpanTraceContext,
} from './trace-context.js';
import { setSessionIdOnContext } from './session-context.js';

// 【補足】このファイルの役割: `qwen serve` デーモンの分散トレーシング（OpenTelemetry のスパン）を扱う。
// - HTTP リクエストやブリッジ（デーモン ⇔ ACP 子プロセス）操作をスパンで包む withDaemon*Span()
// - W3C Trace Context（traceparent/tracestate）を ACP リクエストの `_meta` に注入・抽出し、
//   デーモンとセッション子プロセスのスパンを 1 本のトレースとしてつなぐ inject/extract 関数
// - 外部呼び出し元の HTTP ヘッダー traceparent からの親コンテキスト抽出
// 主な利用元: packages/cli/src/serve/server/telemetry.ts（HTTP）、serve/core-runtime.ts と
// run-qwen-serve.ts（createDaemonBridgeTelemetry）、acp-integration/acpAgent.ts と session/Session.ts
// （子プロセス側での extractDaemonTraceContext）。
// 方針: テレメトリの失敗がリクエスト処理を壊さないよう、ほぼすべての処理を try/catch で囲んでいる。

// 【補足】ACP リクエストの `_meta` に traceparent / tracestate を載せるときのキー名。
export const DAEMON_TRACEPARENT_META_KEY = 'qwen.telemetry.traceparent';
export const DAEMON_TRACESTATE_META_KEY = 'qwen.telemetry.tracestate';

const SPAN_DAEMON_REQUEST = 'qwen-code.daemon.request';
const SPAN_DAEMON_BRIDGE = 'qwen-code.daemon.bridge';
const EVENT_DAEMON_ERROR = 'qwen-code.daemon.error';

type DaemonAttributes = Record<string, string | number | boolean>;

// 【補足】captureDaemonTelemetryContext() が返す、後で復元するための OTel コンテキストの入れ物。
interface CapturedDaemonContext {
  context: Context;
}

// 【補足】HTTP リクエストスパンの属性を組み立てるための入力。parentContext は外部の traceparent から
// 抽出した親コンテキスト（あれば）。
export interface DaemonRequestSpanOptions {
  method: string;
  route: string;
  startTime?: Date;
  deferredRuntimeWaitMs?: number;
  deferredRuntimePath?: 'started_on_request' | 'joined';
  workspaceHash?: string;
  sessionId?: string;
  clientId?: string;
  permissionRequestId?: string;
  parentContext?: Context;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function errorType(error: unknown): string {
  if (error instanceof Error) return error.name || 'Error';
  return typeof error;
}

// 【補足】`_meta` から予約済みのトレース用キーを取り除いたコピーを返す。外部から渡された古い/偽の
// traceparent をそのまま転送しないよう、注入前に必ず掃除する。オブジェクトでなければ空オブジェクト。
function stripReservedTraceMeta(meta: unknown): Record<string, unknown> {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  const record = meta as Record<string, unknown>;
  if (
    !(DAEMON_TRACEPARENT_META_KEY in record) &&
    !(DAEMON_TRACESTATE_META_KEY in record)
  ) {
    return { ...record };
  }
  const out = { ...record };
  delete out[DAEMON_TRACEPARENT_META_KEY];
  delete out[DAEMON_TRACESTATE_META_KEY];
  return out;
}

// 【補足】ワークスペースのパスを SHA-256 の先頭 16 桁に変換する。パスそのもの（ユーザー名等を含みうる）を
// テレメトリに出さずに、同一ワークスペースを識別するため。
export function hashDaemonWorkspace(workspace: string): string {
  return createHash('sha256').update(workspace).digest('hex').slice(0, 16);
}

// 【補足】fn をスパンで包んで実行する汎用ヘルパー。
//  - SDK 未初期化ならスパンを作らず fn を直接実行する（span 引数はダミーの undefined を型だけ Span に偽装）。
//  - startActiveSpan で「アクティブなスパン」を設定し、fn 内で作られる子スパンが自動的にぶら下がる。
//  - session.id 属性があれば OTel コンテキストにも載せる（ログ等との相関用）。
//  - 成功時は autoOkOnSuccess なら OK ステータス、例外時は recordDaemonError() で記録して再スロー、
//    最後に必ず span.end()。
// 【補足】ジェネリクス `<T>` は Java のジェネリックメソッドと同様、fn の戻り値型をそのまま返す。
export async function withDaemonSpan<T>(
  name: string,
  attributes: DaemonAttributes,
  fn: (span: Span) => Promise<T>,
  options: {
    autoOkOnSuccess?: boolean;
    parentContext?: Context;
    startTime?: Date;
  } = {},
): Promise<T> {
  if (!isTelemetrySdkInitialized()) {
    return await fn(undefined as unknown as Span);
  }
  const autoOkOnSuccess = options.autoOkOnSuccess ?? true;
  const tracer = trace.getTracer(SERVICE_NAME);
  const spanOptions = {
    kind: SpanKind.INTERNAL,
    attributes,
    ...(options.startTime ? { startTime: options.startTime } : {}),
  };
  const run = async (span: Span): Promise<T> => {
    const sessionId = attributes['session.id'];
    const scopedContext = setSessionIdOnContext(
      otelContext.active(),
      typeof sessionId === 'string' ? sessionId : undefined,
    );
    return await otelContext.with(scopedContext, async () => {
      try {
        const result = await fn(span);
        if (autoOkOnSuccess) {
          span.setStatus({ code: SpanStatusCode.OK });
        }
        return result;
      } catch (error) {
        recordDaemonError(span, error);
        throw error;
      } finally {
        span.end();
      }
    });
  };
  return options.parentContext
    ? await tracer.startActiveSpan(
        name,
        spanOptions,
        options.parentContext,
        run,
      )
    : await tracer.startActiveSpan(name, spanOptions, run);
}

// 【補足】デーモンの HTTP リクエスト 1 件分のスパン（qwen-code.daemon.request）。オプションが指定された
// 属性だけを条件付きスプレッドで追加する。ステータスは HTTP 応答に応じて呼び出し側が設定するため
// autoOkOnSuccess は false。packages/cli/src/serve/server/telemetry.ts から呼ばれる。
export async function withDaemonRequestSpan<T>(
  options: DaemonRequestSpanOptions,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  return await withDaemonSpan(
    SPAN_DAEMON_REQUEST,
    {
      'http.request.method': options.method,
      'http.route': options.route,
      'qwen-code.daemon.operation': 'http_request',
      ...(options.workspaceHash
        ? { 'qwen-code.workspace.hash': options.workspaceHash }
        : {}),
      ...(options.sessionId ? { 'session.id': options.sessionId } : {}),
      ...(options.clientId ? { 'qwen-code.client_id': options.clientId } : {}),
      ...(options.permissionRequestId
        ? {
            'qwen-code.daemon.permission.request_id':
              options.permissionRequestId,
          }
        : {}),
      ...(options.deferredRuntimeWaitMs !== undefined
        ? {
            'qwen-code.daemon.runtime.wait_ms': options.deferredRuntimeWaitMs,
          }
        : {}),
      ...(options.deferredRuntimePath
        ? { 'qwen-code.daemon.runtime.path': options.deferredRuntimePath }
        : {}),
    },
    fn,
    {
      autoOkOnSuccess: false,
      startTime: options.startTime,
      parentContext: options.parentContext,
    },
  );
}

// 【補足】ブリッジ操作（セッション生成、プロンプト転送など）を qwen-code.daemon.bridge スパンで包む。
export async function withDaemonBridgeSpan<T>(
  operation: string,
  attributes: DaemonAttributes,
  fn: () => Promise<T>,
): Promise<T> {
  return await withDaemonSpan(
    SPAN_DAEMON_BRIDGE,
    {
      'qwen-code.daemon.operation': operation,
      ...attributes,
    },
    async () => await fn(),
  );
}

export function recordDaemonHttpResponse(
  span: Span | undefined,
  statusCode: number,
): void {
  try {
    span?.setAttribute('http.response.status_code', statusCode);
  } catch {
    // Telemetry must not affect request handling.
    // テレメトリがリクエスト処理に影響してはならない。
  }
}

// 【補足】現在アクティブなスパン（あれば）に属性を 1 つ追加する。
export function addDaemonRequestAttribute(
  key: string,
  value: string | number | boolean,
): void {
  try {
    trace.getSpan(otelContext.active())?.setAttribute(key, value);
  } catch {
    // Telemetry must not affect request handling.
    // テレメトリがリクエスト処理に影響してはならない。
  }
}

// 【補足】スパンにエラー情報（例外イベント、error.type / error.message 属性、ERROR ステータス）を記録する。
// span 省略時はアクティブなスパンに記録する。メッセージは truncateSpanError() で長さを制限する。
export function recordDaemonError(
  span: Span | undefined,
  error: unknown,
  attributes: DaemonAttributes = {},
): void {
  const target = span ?? trace.getSpan(otelContext.active());
  if (!target) return;
  try {
    const message = truncateSpanError(errorMessage(error));
    target.recordException(error instanceof Error ? error : new Error(message));
    target.setAttributes({
      'error.type': errorType(error),
      'error.message': message,
      ...attributes,
    });
    target.setStatus({ code: SpanStatusCode.ERROR, message });
  } catch {
    // Telemetry must not affect request handling.
    // テレメトリがリクエスト処理に影響してはならない。
  }
}

// 【補足】OTel のログ（LogRecord）を 1 件送信する。既定のイベント名は qwen-code.daemon.error。
export function emitDaemonLog(
  body: string,
  attributes: LogAttributes = {},
  options?: { eventName?: string; severityNumber?: number },
): void {
  if (!isTelemetrySdkInitialized()) return;
  try {
    logs.getLogger(SERVICE_NAME).emit({
      body,
      timestamp: new Date(),
      attributes: {
        'event.name': options?.eventName ?? EVENT_DAEMON_ERROR,
        ...attributes,
      },
      ...(options?.severityNumber != null
        ? { severityNumber: options.severityNumber }
        : {}),
    });
  } catch {
    // Telemetry must not affect daemon behavior.
    // テレメトリがデーモンの挙動に影響してはならない。
  }
}

// 【補足】現在の OTel コンテキストを保存する。キューに入れたプロンプトを後で別の非同期経路から処理する場合などに、
// 元のトレースの親子関係を引き継ぐため runWithDaemonTelemetryContext() と組で使う。
export function captureDaemonTelemetryContext(): CapturedDaemonContext {
  return { context: otelContext.active() };
}

// 【補足】保存したコンテキストを有効にした状態で fn を実行する。captured が不正なら普通に実行する。
// 引数を unknown で受けるのは、ブリッジ側がコンテキストの中身を知らずに受け渡すため。
export async function runWithDaemonTelemetryContext<T>(
  captured: unknown,
  fn: () => Promise<T>,
): Promise<T> {
  const ctx =
    captured &&
    typeof captured === 'object' &&
    'context' in captured &&
    (captured as CapturedDaemonContext).context
      ? (captured as CapturedDaemonContext).context
      : undefined;
  if (!ctx) return await fn();
  return await otelContext.with(ctx, fn);
}

// 【補足】ACP 子プロセスへ転送するリクエストの `_meta` に、現在のスパンの traceparent を注入する。
// 子プロセス側は extractDaemonTraceContext() でこれを取り出して親スパンにする。
// 元の request は変更せず、必要な場合だけ新しいオブジェクトを返す（不変更新）。
// `<T extends object>` は型パラメータの上限制約（Java の `<T extends Object>` 相当）。
export function injectDaemonTraceContext<T extends object>(request: T): T {
  const currentMeta = (request as { _meta?: unknown })._meta;
  const nextMeta = stripReservedTraceMeta(currentMeta);

  try {
    const ctx = getActiveSpanTraceContext();
    if (ctx) {
      nextMeta[DAEMON_TRACEPARENT_META_KEY] = formatTraceparent(ctx);
    }
  } catch {
    // Telemetry must not affect prompt forwarding.
    // テレメトリがプロンプトの転送に影響してはならない。
  }

  if (!currentMeta && !nextMeta[DAEMON_TRACEPARENT_META_KEY]) {
    return request;
  }

  return {
    ...request,
    _meta: nextMeta,
  };
}

// Fallback propagator for `contextFromTraceparentValues` below. The global
// propagator stays a no-op unless the daemon SDK registered one (opt-in
// outbound propagation), so extraction needs a direct W3C instance to apply
// the same acceptance rules — future traceparent versions, tracestate,
// all-zero ids — as the registered path. The instance is injected by the
// lazy SDK chunk (`sdk-impl.ts`) instead of being constructed here: this
// module sits on every CLI launch's static startup graph, and
// @opentelemetry/core is a CJS barrel that tree-shaking cannot slim down
// (~65 KB per launch even with telemetry off). Until the SDK initializes,
// the holder stays empty and extraction returns no parent context — the
// telemetry-off state, with no OTel side effects.
//
// 日本語
// 下の `contextFromTraceparentValues` 用のフォールバックのプロパゲーター（propagator）。
// グローバルのプロパゲーターは、デーモンの SDK が登録しない限り（送信方向の伝播はオプトイン）no-op のままなので、
// 抽出処理には登録済み経路と同じ受け入れ規則 — 将来の traceparent バージョン、tracestate、
// 全ゼロの ID — を適用する W3C の実体が直接必要になる。この実体はここで生成するのではなく、
// 遅延読み込みされる SDK チャンク（`sdk-impl.ts`）から注入される: このモジュールはすべての CLI 起動の
// 静的な起動グラフに含まれており、@opentelemetry/core は tree-shaking で削れない CJS のバレルだからだ
// （テレメトリ無効でも起動ごとに約 65KB）。SDK が初期化されるまで入れ物は空のままで、抽出は親コンテキストを
// 返さない — これはテレメトリ無効の状態であり、OTel の副作用は無い。
let daemonFallbackPropagator: TextMapPropagator | undefined;

/**
 * Install the W3C fallback propagator used by inbound traceparent
 * extraction. Called by the dynamically imported SDK chunk (`sdk-impl.ts`)
 * once telemetry is actually enabled, so @opentelemetry/core never enters
 * the static startup graph (the `TextMapPropagator` type import above costs
 * nothing at runtime).
 *
 * 日本語
 * 受信した traceparent の抽出に使う W3C のフォールバックプロパゲーターを設定する。
 * テレメトリが実際に有効になったときに動的 import された SDK チャンク（`sdk-impl.ts`）から呼ばれるので、
 * @opentelemetry/core が静的な起動グラフに入ることはない（上の `TextMapPropagator` の型 import は
 * 実行時コストがゼロ）。
 */
export function setDaemonFallbackPropagator(
  propagator: TextMapPropagator,
): void {
  daemonFallbackPropagator = propagator;
}

// 【補足】traceparent / tracestate の文字列から OTel のコンテキストを作る。まずグローバルのプロパゲーターで
// 試し、有効な SpanContext が得られなければフォールバックの W3C プロパゲーターで試す。どちらでもだめなら undefined。
function contextFromTraceparentValues(
  traceparent: string,
  tracestate: unknown,
): Context | undefined {
  const carrier: Record<string, string> = { traceparent };
  if (typeof tracestate === 'string' && tracestate.length > 0) {
    carrier['tracestate'] = tracestate;
  }
  const extracted = propagation.extract(ROOT_CONTEXT, carrier);
  if (trace.getSpanContext(extracted)) return extracted;
  if (!daemonFallbackPropagator) return undefined;
  const fallback = daemonFallbackPropagator.extract(
    ROOT_CONTEXT,
    carrier,
    defaultTextMapGetter,
  );
  return trace.getSpanContext(fallback) ? fallback : undefined;
}

// A remote caller's `sampled=0` is head-based ratio sampling on their
// side, not a request to drop daemon telemetry. Under the default
// parentbased_always_on sampler a remote unsampled parent delegates to
// AlwaysOff, silently deleting the request span, everything under it, and —
// via _meta forwarding — the session subprocess spans. Reuse the
// session-root decision matrix: parentbased defaults and always_on force
// SAMPLED; parentbased_always_off honors the operator's opt-out;
// non-parentbased samplers decide per span.
//
// 日本語
// リモートの呼び出し元の `sampled=0` は、相手側でのヘッドベースの比率サンプリングの結果であって、
// デーモンのテレメトリを捨ててほしいという要求ではない。既定の parentbased_always_on サンプラーでは、
// リモートのサンプリングされていない親は AlwaysOff に委譲され、リクエストスパンとその配下すべて、さらに
// `_meta` 転送を介してセッション子プロセスのスパンまで黙って消えてしまう。セッションルートの判定表を
// 再利用する: parentbased の既定値と always_on では SAMPLED を強制し、parentbased_always_off は運用者の
// オプトアウトを尊重し、parentbased でないサンプラーはスパンごとに判断する。
// 【補足】traceFlags はビットフラグなので、`| TraceFlags.SAMPLED` でサンプリングビットだけを立てる。
function forceSampledUnderSampler(
  extracted: Context | undefined,
): Context | undefined {
  if (!extracted || !shouldForceSampled()) return extracted;
  const spanContext = trace.getSpanContext(extracted);
  if (!spanContext) return extracted;
  return trace.setSpan(
    extracted,
    trace.wrapSpanContext({
      ...spanContext,
      traceFlags: spanContext.traceFlags | TraceFlags.SAMPLED,
    }),
  );
}

// 【補足】ACP リクエスト（source）の `_meta` から traceparent を取り出し、親コンテキストを作る。
// ACP 子プロセス側の acpAgent.ts / Session.ts が、プロンプト処理のスパンをデーモンのスパンにつなぐために呼ぶ。
export function extractDaemonTraceContext(
  source: unknown,
): Context | undefined {
  const meta = (source as { _meta?: unknown } | undefined)?._meta;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    return undefined;
  }
  const record = meta as Record<string, unknown>;
  const traceparent = record[DAEMON_TRACEPARENT_META_KEY];
  if (typeof traceparent !== 'string' || traceparent.length === 0) {
    return undefined;
  }
  // The _meta path is reachable from two kinds of callers: the in-process
  // bridge (injectDaemonTraceContext, values already SAMPLED so forcing is a
  // no-op) and direct ACP clients whose request _meta is external input just
  // like the HTTP header — so both edges get the same sampled protection.
  //
  // 日本語
  // `_meta` 経路には 2 種類の呼び出し元から到達しうる: プロセス内のブリッジ（injectDaemonTraceContext。
  // 値はすでに SAMPLED なので強制は no-op）と、リクエストの `_meta` が HTTP ヘッダーと同様に外部入力である
  // ACP クライアントの直接呼び出し。そのため両方の入口に同じサンプリング保護をかける。
  return forceSampledUnderSampler(
    contextFromTraceparentValues(
      traceparent,
      record[DAEMON_TRACESTATE_META_KEY],
    ),
  );
}

// 【補足】HTTP リクエストヘッダーの traceparent / tracestate から親コンテキストを作る（外部の呼び出し元と
// デーモンのトレースをつなぐ）。
export function extractDaemonHttpTraceContext(
  headers: Record<string, unknown> | undefined,
): Context | undefined {
  const traceparent = headers?.['traceparent'];
  if (typeof traceparent !== 'string' || traceparent.length === 0) {
    return undefined;
  }
  const extracted = contextFromTraceparentValues(
    traceparent,
    headers?.['tracestate'],
  );
  return forceSampledUnderSampler(extracted);
}

// 【補足】W3C traceparent の形式 `<version 2桁>-<trace-id 32桁>-<parent-id 16桁>-<flags 2桁>` を表す正規表現。
// 例: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
const TRACEPARENT_RE =
  /^\s?([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?\s?$/;
const ALL_ZERO_TRACE_ID = '0'.repeat(32);
const ALL_ZERO_SPAN_ID = '0'.repeat(16);

/**
 * Extract the caller's trace id from an inbound `traceparent` header without
 * any OpenTelemetry machinery. Unlike {@link extractDaemonHttpTraceContext}
 * (which builds a span parent and needs the W3C propagator — only installed
 * once the telemetry SDK starts), this is a plain format check so the daemon
 * log can carry the caller's trace id even with telemetry disabled: the
 * log-based join then works with no trace backend at all. The acceptance
 * rules mirror the vendored W3C propagator exactly (single optional leading/
 * trailing whitespace, trailing fields allowed above version `00`, `ff` and
 * all-zero ids rejected), so a header either joins on both paths or neither.
 *
 * 日本語
 * 受信した `traceparent` ヘッダーから、OpenTelemetry の仕組みを一切使わずに呼び出し元のトレース ID を取り出す。
 * {@link extractDaemonHttpTraceContext}（スパンの親を作るので W3C プロパゲーターが必要 — それはテレメトリ SDK
 * 起動後にしか設定されない）と違い、これは単純な形式チェックなので、テレメトリが無効でもデーモンのログに
 * 呼び出し元のトレース ID を載せられる: そのためトレースのバックエンドがまったく無くてもログベースの突き合わせが
 * 機能する。受け入れ規則は同梱の W3C プロパゲーターと完全に一致させている（前後に任意の空白 1 つ、
 * バージョン `00` より上では末尾フィールドを許可、`ff` と全ゼロの ID は拒否）ので、あるヘッダーは
 * 両方の経路で突き合わせられるか、どちらでも突き合わせられないかのどちらかになる。
 */
export function extractInboundTraceId(
  headers: Record<string, unknown> | undefined,
): string | undefined {
  const traceparent = headers?.['traceparent'];
  if (typeof traceparent !== 'string' || traceparent.length === 0) {
    return undefined;
  }
  const match = TRACEPARENT_RE.exec(traceparent);
  if (!match) return undefined;
  // match: [full, version, traceId, spanId, flags, trailingFields]
  // match の中身: [全体, バージョン, トレース ID, スパン ID, フラグ, 末尾フィールド]
  const [, version, traceId, spanId, , trailing] = match;
  // Version 00 must be exactly four fields; higher versions may carry
  // trailing extension fields the parser ignores — same as the propagator.
  // バージョン 00 はちょうど 4 フィールドでなければならない。それより上のバージョンは、パーサーが無視する
  // 末尾の拡張フィールドを持ってよい — プロパゲーターと同じ。
  if (version === '00' && trailing !== undefined) return undefined;
  if (version === 'ff') return undefined;
  if (traceId === ALL_ZERO_TRACE_ID || spanId === ALL_ZERO_SPAN_ID) {
    return undefined;
  }
  return traceId;
}

// 【補足】ブリッジ（acp-bridge パッケージ）からメトリクスを記録するためのコールバック群のインターフェース。
// 実装はデーモンホスト（packages/cli/src/serve 側）が daemon-metrics.ts の record* 関数等に結びつける。
export interface DaemonBridgeTelemetryMetrics {
  sessionLifecycle(action: 'spawn' | 'close' | 'die'): void;
  channelLifecycle(action: 'spawn' | 'exit', expected?: boolean): void;
  promptQueueWait(durationMs: number): void;
  promptDuration(durationMs: number): void;
  cancelled(): void;
  /**
   * Per-round model token usage (input/output token increments) observed at the
   * bridge's session/update fan-in, from `agent_message_chunk._meta.usage`.
   * Values are per-round increments, not cumulative. `durationMs` is the same
   * frame's `_meta.durationMs` (the LLM API round-trip time), present only when
   * the emitter stamped it. `apiErrors` / `apiRetries` are the same frame's
   * per-round model-API-error and automatic-retry increments (0 when none), for
   * the Daemon Status model-API-health charts. Optional: only the daemon host
   * wires it (for the token-burn / LLM-latency / API-health charts);
   * embedded/test callers may omit it.
   *
   * 日本語
   * ブリッジの session/update 合流点で観測した、ラウンドごとのモデルのトークン使用量（入力/出力トークンの増分）。
   * `agent_message_chunk._meta.usage` から得る。値は累積ではなくラウンドごとの増分。`durationMs` は同じフレームの
   * `_meta.durationMs`（LLM API の往復時間）で、送信側が刻んだ場合のみ存在する。`apiErrors` / `apiRetries` は
   * 同じフレームのラウンドごとのモデル API エラーと自動リトライの増分（無ければ 0）で、Daemon Status の
   * モデル API 健全性グラフ用（api-activity-tracker.ts 参照）。任意: これを配線するのはデーモンホストだけで
   * （トークン消費 / LLM レイテンシ / API 健全性グラフのため）、組み込み用途やテストの呼び出し元は省略してよい。
   */
  tokenUsage?(
    inputTokens: number,
    outputTokens: number,
    durationMs?: number,
    apiErrors?: number,
    apiRetries?: number,
  ): void;
}

// 【補足】ブリッジに渡すテレメトリ用アダプターオブジェクトを作る。acp-bridge 側は OTel に直接依存せず、
// このオブジェクト経由でコンテキストの保存/復元、スパン作成、属性設定、イベント記録、traceparent 注入を行う
// （依存性逆転）。packages/cli/src/serve/run-qwen-serve.ts と core-runtime.ts から呼ばれる。
// metrics は戻り値型上は任意で、ここでは設定しない（呼び出し側が後から付与する）。
export function createDaemonBridgeTelemetry(): {
  captureContext(): unknown;
  runWithContext<T>(captured: unknown, fn: () => Promise<T>): Promise<T>;
  withSpan<T>(
    operation: string,
    attributes: DaemonAttributes,
    fn: () => Promise<T>,
  ): Promise<T>;
  setActiveSpanAttributes?(attributes: DaemonAttributes): void;
  event(name: string, attributes: DaemonAttributes): void;
  injectPromptContext<T extends object>(request: T): T;
  metrics?: DaemonBridgeTelemetryMetrics;
} {
  return {
    captureContext: captureDaemonTelemetryContext,
    runWithContext: runWithDaemonTelemetryContext,
    withSpan: withDaemonBridgeSpan,
    setActiveSpanAttributes(attributes) {
      if (!isTelemetrySdkInitialized()) return;
      try {
        trace.getSpan(otelContext.active())?.setAttributes(attributes);
      } catch {
        // Telemetry must not affect bridge behavior.
        // テレメトリがブリッジの挙動に影響してはならない。
      }
    },
    // 【補足】アクティブなスパンがあればそこにイベントを追加し、無ければイベント記録用の短命なスパンを
    // その場で作って即終了する（イベントを失わないため）。
    event(name, attributes) {
      if (!isTelemetrySdkInitialized()) return;
      try {
        const activeSpan = trace.getSpan(otelContext.active());
        if (activeSpan) {
          activeSpan.addEvent(name, attributes);
          return;
        }
        const span = trace
          .getTracer(SERVICE_NAME)
          .startSpan(SPAN_DAEMON_BRIDGE, {
            kind: SpanKind.INTERNAL,
            attributes: {
              'event.name': name,
              'qwen-code.daemon.operation': `event.${name}`,
              ...attributes,
            },
          });
        span.addEvent(name, attributes);
        span.setStatus({ code: SpanStatusCode.OK });
        span.end();
      } catch {
        // Telemetry must not affect bridge behavior.
        // テレメトリがブリッジの挙動に影響してはならない。
      }
    },
    injectPromptContext: injectDaemonTraceContext,
  };
}
