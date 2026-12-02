/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Heavy half of the telemetry SDK split (issue #4748).
 *
 * This module owns NodeSDK, batch processors, and both instrumentations. It
 * must only ever be loaded via the dynamic `import()` in
 * `sdk.ts#initializeTelemetry`, so processes that never enable telemetry (the
 * default) skip the module-load cost entirely. The six OTLP exporters live
 * one level further down (issue #7264): `sdk-exporters-grpc.ts` (pulls in
 * @grpc/grpc-js + protobufjs) and `sdk-exporters-http.ts` (pulls in
 * otlp-transformer) are dynamically imported per configured protocol, so an
 * outfile config loads neither chain. Do not import this module statically;
 * `scripts/check-serve-fast-path-bundle.js` guards the ACP-child and serve
 * pre-listen closures, and this module's own static closure, against
 * regressions.
 *
 * 日本語
 * テレメトリ SDK 分割（issue #4748）の重い側の半分。
 *
 * このモジュールは NodeSDK、バッチプロセッサー、2 つの計装（instrumentation）を抱える。
 * 必ず `sdk.ts#initializeTelemetry` 内の動的 `import()` 経由でのみ読み込むこと。そうすれば
 * テレメトリを一度も有効にしないプロセス（既定）はモジュール読み込みコストを丸ごと省ける。
 * 6 つの OTLP エクスポーターはさらに 1 段下にある（issue #7264）: `sdk-exporters-grpc.ts`
 * （@grpc/grpc-js と protobufjs を読み込む）と `sdk-exporters-http.ts`（otlp-transformer を
 * 読み込む）は設定されたプロトコルに応じて動的 import されるので、outfile 設定ならどちらの一式も
 * 読み込まない。このモジュールを静的 import しないこと。`scripts/check-serve-fast-path-bundle.js`
 * が ACP 子プロセスと serve の listen 前の静的依存範囲、そしてこのモジュール自身の静的依存範囲の
 * 退行を監視している。
 *
 * 【補足】このファイルの役割: 設定（TelemetryRuntimeConfig）から NodeSDK を「組み立てる」
 * （start() はしない）。主な処理順:
 * 1. Resource（service.name / service.version + ユーザー指定属性）を作る。
 * 2. 送信先を決める: OTLP（http / grpc）か、ファイル出力（outfile）か。
 * 3. OTLP 送信自体の HTTP 通信がスパン化されて再送信される「無限フィードバックループ」を
 *    防ぐ URL 判定関数を用意する。
 * 4. トレースコンテキストを外部 LLM へのリクエストに載せるかどうか（伝搬器 propagator）を決める。
 * 5. NodeSDK にプロセッサー・リーダー・計装（HTTP / undici）を渡して生成し、返す。
 * 呼び出し元は sdk.ts の initializeTelemetry() のみ。
 */

import { diag } from '@opentelemetry/api';
import type { Context, TextMapPropagator } from '@opentelemetry/api';
import {
  getNumberFromEnv,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { SemanticResourceAttributes } from '@opentelemetry/semantic-conventions';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  type ReadableSpan,
  type Span as SdkSpan,
  type SpanExporter,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-node';
import {
  BatchLogRecordProcessor,
  type LogRecordExporter,
} from '@opentelemetry/sdk-logs';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';
import type { TelemetryRuntimeConfig } from './runtime-config.js';
import { SERVICE_NAME } from './constants.js';
import { setDaemonFallbackPropagator } from './daemon-tracing.js';
import { configureContextUsageAttributeLengthLimit } from './context-usage.js';
import {
  FileLogExporter,
  FileMetricExporter,
  FileSpanExporter,
} from './file-exporters.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import type { LogToSpanProcessor } from './log-to-span-processor.js';
import {
  getCurrentSessionId,
  getSessionIdFromContext,
} from './session-context.js';
import { resolveHttpOtlpUrl } from './otlp-urls.js';
import { sessionIdContext } from '../utils/sessionIdContext.js';

/**
 * `TextMapPropagator` that emits nothing. Installed when
 * `outboundCorrelation.propagateTraceContext` is false (the default), so
 * trace context stays internal to the user's OTLP collector and is not
 * written into outbound `fetch` requests to third-party LLM providers.
 *
 * UndiciInstrumentation still creates client HTTP spans — the propagator
 * only governs whether `propagation.inject()` writes `traceparent` into
 * the outgoing request's header carrier. With this propagator installed,
 * inject is a no-op and outbound requests carry no trace headers.
 * Outbound-wire behavior is split out of telemetry default-on.
 *
 * 日本語
 * 何も書き出さない `TextMapPropagator`。`outboundCorrelation.propagateTraceContext` が false
 * （既定）のときに組み込まれ、トレースコンテキストをユーザーの OTLP コレクター内部に留め、
 * サードパーティの LLM プロバイダーへの外向き `fetch` リクエストには書き込まないようにする。
 *
 * UndiciInstrumentation はそれでもクライアント HTTP スパンを作る — 伝搬器（propagator）が
 * 制御するのは `propagation.inject()` が送信リクエストのヘッダーキャリアに `traceparent` を
 * 書くかどうかだけ。この伝搬器を入れると inject は何もせず、外向きリクエストにはトレース
 * ヘッダーが付かない。外部通信上の振る舞いは、テレメトリの既定有効化とは切り離されている。
 * 【補足】traceparent ヘッダーにはトレース ID が含まれるため、外部に漏らさないのがプライバシー上の既定。
 */
const NOOP_PROPAGATOR: TextMapPropagator = {
  inject() {},
  extract(context: Context): Context {
    return context;
  },
  fields(): string[] {
    return [];
  },
};

// 【補足】共通の OTLP エンドポイント設定を検証・正規化する。不正な URL なら undefined を返し、
// diag.error を出す（例外は投げない）。grpc は origin（scheme://host:port）、http は完全な URL を返す。
function parseOtlpEndpoint(
  otlpEndpointSetting: string | undefined,
  protocol: 'grpc' | 'http',
): string | undefined {
  if (!otlpEndpointSetting) {
    return undefined;
  }
  // Trim leading/trailing quotes that might come from env variables
  // 環境変数から紛れ込みうる前後の引用符を取り除く
  const trimmedEndpoint = otlpEndpointSetting.replace(/^["']|["']$/g, '');

  try {
    const url = new URL(trimmedEndpoint);
    if (protocol === 'grpc') {
      // OTLP gRPC exporters expect an endpoint in the format scheme://host:port
      // The `origin` property provides this, stripping any path, query, or hash.
      // OTLP gRPC エクスポーターは scheme://host:port 形式のエンドポイントを期待する。
      // `origin` プロパティはパス・クエリ・ハッシュを取り除いたこの形を返す。
      return url.origin;
    }
    // For http, use the full href.
    // http の場合は完全な href を使う。
    return url.href;
  } catch (error) {
    diag.error('Invalid OTLP endpoint URL provided:', trimmedEndpoint, error);
    return undefined;
  }
}

/**
 * Validate a URL string. Returns the URL if valid http(s), undefined otherwise.
 * Logs an error for invalid URLs instead of throwing.
 *
 * 日本語
 * URL 文字列を検証する。http(s) として有効なら URL をそのまま返し、そうでなければ undefined を返す。
 * 不正な URL でも例外は投げず、エラーをログに出す。
 * 【補足】HTTP プロトコル時の信号別（traces/logs/metrics）URL の検証に使う。
 */
function validateUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      diag.error(
        `OTLP endpoint must use http or https, got ${parsed.protocol}`,
      );
      return undefined;
    }
    if (!parsed.hostname) {
      diag.error('OTLP endpoint missing hostname');
      return undefined;
    }
    return url;
  } catch {
    diag.error('Invalid OTLP signal endpoint URL, skipping:', url);
    return undefined;
  }
}

// 【補足】すべてのスパンの開始時（onStart）に session.id 属性を付与するスパンプロセッサー。
// - 既に session.id を持つスパンはそのまま（呼び出し側の明示指定を優先）。
// - ID の決定順: 親 Context に載った ID → sessionIdContext（AsyncLocalStorage）→ 最後に
//   setSessionContext された ID（session-context.ts）。デーモンで複数セッションが同居しても
//   正しいセッションに紐づけるための順序。
// - 送信はしないので onEnd/shutdown/forceFlush は空実装。実際の送信は後続の BatchSpanProcessor。
// - Java のインターフェース実装と同様に `implements SpanProcessor` でメソッドを揃えている。
class SessionIdSpanProcessor implements SpanProcessor {
  onStart(span: SdkSpan, parentContext: Context): void {
    try {
      const existingSessionId = span.attributes['session.id'];
      if (typeof existingSessionId === 'string' && existingSessionId) return;
      const sessionId =
        getSessionIdFromContext(parentContext) ??
        (sessionIdContext.getStore() || getCurrentSessionId());
      if (sessionId) {
        span.setAttribute('session.id', sessionId);
      }
    } catch {
      // OTel processor errors must not break span creation
      // OTel プロセッサー内のエラーでスパン生成を壊してはならない
    }
  }
  onEnd(_span: ReadableSpan): void {}
  async shutdown(): Promise<void> {}
  async forceFlush(): Promise<void> {}
}

// 【補足】startTelemetrySdk() の戻り値。metricReader は sdk.ts が forceFlushMetrics() 用に保持する。
export interface StartedTelemetrySdk {
  sdk: NodeSDK;
  metricReader: PeriodicExportingMetricReader | undefined;
}

/**
 * Assemble (but do not start) the NodeSDK for the given config. Returns
 * `undefined` on the unsupported gRPC-without-base-endpoint configuration,
 * matching the historical skip path. Async because the configured OTLP
 * protocol chain is loaded on demand. The facade (`sdk.ts`) owns `start()`,
 * initialized-state, and session-context wiring.
 *
 * 日本語
 * 与えられた設定から NodeSDK を組み立てる（ただし起動はしない）。サポート外の
 * 「gRPC なのに共通エンドポイントが無い」設定では、従来のスキップ経路に合わせて
 * `undefined` を返す。設定された OTLP プロトコルの一式を必要時に読み込むため非同期関数になっている。
 * `start()`、初期化状態、セッションコンテキストの結線はファサード（`sdk.ts`）が担当する。
 * 【補足】関数名は start〜 だが、実際に start() を呼ぶのは sdk.ts の startSdkWithExplicitExporters()。
 */
export async function startTelemetrySdk(
  config: TelemetryRuntimeConfig,
): Promise<StartedTelemetrySdk | undefined> {
  const debugLogger = createDebugLogger('OTEL');
  // User-provided resource attributes (env + settings, already merged with
  // RESERVED stripping and OTEL_SERVICE_NAME precedence in the resolver).
  // We strip service.name/service.version here too as defense-in-depth, then
  // re-apply runtime-controlled values on top.
  //
  // 日本語
  // ユーザー指定のリソース属性（環境変数 + settings。リゾルバーで予約キー除去と
  // OTEL_SERVICE_NAME の優先適用を済ませてマージ済み）。ここでも多層防御として
  // service.name/service.version を取り除き、その上に実行時に管理する値を適用し直す。
  const userAttrs = config.getTelemetryResourceAttributes() ?? {};
  const userServiceName = userAttrs['service.name'];
  // Strip keys we re-inject below (service.name, service.version) plus
  // session.id, which never belongs on the Resource — Resource attributes
  // auto-attach to every metric data point, which would bypass the metric
  // cardinality toggle. The resolver normally drops session.id from user
  // input already; this destructure is defense-in-depth for callers that
  // bypass the resolver (e.g. direct Config construction in tests).
  //
  // 日本語
  // 下で再注入するキー（service.name、service.version）と session.id を取り除く。session.id は
  // Resource に載せるべきではない — Resource 属性は全メトリクスのデータポイントに自動で付き、
  // メトリクスのカーディナリティ切り替え設定を迂回してしまうため。通常はリゾルバーが既に
  // ユーザー入力から session.id を落としているが、この分割代入はリゾルバーを通らない呼び出し元
  // （例: テストでの Config の直接生成）に対する多層防御。
  // 【補足】`const { a, b, ...rest } = obj` はオブジェクトの分割代入で、rest には a, b 以外の
  // プロパティが入る。_ignored〜 変数は除外のためだけに受け取り、使わない。
  const {
    'service.name': _ignoredServiceName,
    'service.version': _ignoredServiceVersion,
    'session.id': _ignoredSessionId,
    ...nonReservedUserAttrs
  } = userAttrs;
  const resource = resourceFromAttributes({
    ...nonReservedUserAttrs,
    // `.trim() || SERVICE_NAME`: catches both empty string (`""`) and
    // whitespace-only values (`" "`, `"\t"`) that would otherwise produce
    // a blank service name on Resource (some backends reject these). Both
    // settings (no value trimming there) and env (`%20` decodes to `" "`)
    // can deliver whitespace-only values, so trim at the fallback point.
    // `.trim() || SERVICE_NAME`: 空文字列（`""`）と空白のみの値（`" "`、`"\t"`）の両方を拾う。
    // そのままだと Resource のサービス名が空になる（そうした値を拒否するバックエンドもある）。
    // settings（値のトリムはしない）と環境変数（`%20` は `" "` にデコードされる）のどちらからも
    // 空白のみの値が来うるので、フォールバックの時点でトリムする。
    [SemanticResourceAttributes.SERVICE_NAME]:
      userServiceName?.trim() || SERVICE_NAME,
    [SemanticResourceAttributes.SERVICE_VERSION]:
      config.getCliVersion() || 'unknown',
  });

  // One-time user-visible summary of resource-attribute diagnostics
  // produced during config resolution. The per-warning `diag.warn` calls
  // route to the OTel debug log; without this summary, an operator whose
  // attributes are silently dropped has no console signal that anything
  // happened. Telemetry init runs before Ink renders, so console output
  // here does not interleave with the TUI.
  // `?? []` defends against test mocks (`vi.mock('../config/config.js')`)
  // that auto-stub Config methods to return undefined.
  //
  // 日本語
  // 設定解決時に生じたリソース属性に関する診断の、ユーザーに見える 1 回限りの要約。
  // 警告ごとの `diag.warn` は OTel のデバッグログへ行くため、この要約が無いと、属性を黙って
  // 捨てられた運用者はコンソール上で何も気付けない。テレメトリ初期化は Ink の描画前に走るので、
  // ここでのコンソール出力が TUI と混ざることはない。
  // `?? []` は、Config のメソッドを自動スタブして undefined を返すテストモック
  // （`vi.mock('../config/config.js')`）への防御。
  const attrWarnings = config.getTelemetryResourceAttributeWarnings() ?? [];
  if (attrWarnings.length > 0) {
    // eslint-disable-next-line no-console
    console.warn(
      `[qwen-code telemetry] ${attrWarnings.length} resource attribute issue(s):`,
    );
    for (const w of attrWarnings) {
      // eslint-disable-next-line no-console
      console.warn(`  - ${w}`);
    }
  }

  // 【補足】送信先の決定。共通エンドポイントか信号別エンドポイントのどれかがあれば OTLP を使う。
  // ただし outfile（ファイル出力）が設定されていればそちらが優先され、OTLP は使わない。
  const otlpEndpoint = config.getTelemetryOtlpEndpoint();
  const otlpProtocol = config.getTelemetryOtlpProtocol();
  const parsedEndpoint = parseOtlpEndpoint(otlpEndpoint, otlpProtocol);
  const telemetryOutfile = config.getTelemetryOutfile();
  const hasPerSignalEndpoint =
    !!config.getTelemetryOtlpTracesEndpoint() ||
    !!config.getTelemetryOtlpLogsEndpoint() ||
    !!config.getTelemetryOtlpMetricsEndpoint();
  const useOtlp =
    (!!parsedEndpoint || hasPerSignalEndpoint) && !telemetryOutfile;

  let spanExporter: SpanExporter | undefined;
  let logExporter: LogRecordExporter | undefined;
  let metricReader: PeriodicExportingMetricReader | undefined;
  let logToSpanProcessor: LogToSpanProcessor | undefined;

  if (useOtlp) {
    if (otlpProtocol === 'http') {
      // 【補足】信号ごとの URL は「信号別エンドポイント設定」を優先し、無ければ共通エンドポイントから
      // resolveHttpOtlpUrl()（otlp-urls.ts）で /v1/traces 等のパスを付けて導出する。
      const tracesUrl = validateUrl(
        config.getTelemetryOtlpTracesEndpoint() ??
          (parsedEndpoint
            ? resolveHttpOtlpUrl(parsedEndpoint, 'traces')
            : undefined),
      );
      const logsUrl = validateUrl(
        config.getTelemetryOtlpLogsEndpoint() ??
          (parsedEndpoint
            ? resolveHttpOtlpUrl(parsedEndpoint, 'logs')
            : undefined),
      );
      const metricsUrl = validateUrl(
        config.getTelemetryOtlpMetricsEndpoint() ??
          (parsedEndpoint
            ? resolveHttpOtlpUrl(parsedEndpoint, 'metrics')
            : undefined),
      );

      debugLogger.debug(
        `OTLP HTTP endpoints: traces=${tracesUrl ?? 'none'}, logs=${logsUrl ?? 'none'}, metrics=${metricsUrl ?? 'none'}`,
      );

      if (tracesUrl || logsUrl || metricsUrl) {
        // The HTTP chain (exporters + shared otlp-transformer serialization
        // layer) loads only when at least one signal URL survives validation.
        // HTTP の一式（エクスポーター + 共有の otlp-transformer シリアライズ層）は、
        // 検証を通った信号 URL が 1 つ以上あるときだけ読み込まれる。
        const { createHttpExporters } = await import('./sdk-exporters-http.js');
        const httpExporters = createHttpExporters({
          tracesUrl,
          logsUrl,
          metricsUrl,
          logToSpan: {
            includeSensitiveSpanAttributes:
              config.getTelemetryIncludeSensitiveSpanAttributes(),
            // In interactive (TUI) mode, route bridge diagnostics to the OTEL
            // debug log file so they don't break out of the Ink render area
            // via raw stderr. In non-interactive mode, leave the default sink
            // alone so CI / scripts can still see export failures on stderr
            // the canonical diagnostic channel for batch runs.
            //
            // Caveat for interactive mode: when the user has explicitly
            // disabled file logging via QWEN_DEBUG_LOG_FILE=0, debugLogger.warn
            // silently no-ops and bridge diagnostics are fully lost — accepted
            // trade-off, since falling back to stderr would re-introduce the
            // TUI pollution this injection was added to prevent.
            //
            // 日本語
            // 対話（TUI）モードでは、ブリッジの診断出力を OTEL デバッグログファイルへ流し、
            // 生の stderr 経由で Ink の描画領域を崩さないようにする。非対話モードでは既定の出力先を
            // そのままにし、CI やスクリプトがバッチ実行の標準的な診断経路である stderr で
            // 送信失敗を確認できるようにする。
            //
            // 対話モードの注意点: ユーザーが QWEN_DEBUG_LOG_FILE=0 でファイルログを明示的に無効化
            // している場合、debugLogger.warn は黙って何もせず、ブリッジの診断は完全に失われる —
            // これは許容したトレードオフ。stderr にフォールバックすると、この注入で防ごうとした
            // TUI の汚染が再発するため。
            ...(config.isInteractive() && {
              diagnosticsSink: (message: string) => debugLogger.warn(message),
            }),
          },
        });
        spanExporter = httpExporters.spanExporter;
        logExporter = httpExporters.logExporter;
        metricReader = httpExporters.metricReader;
        logToSpanProcessor = httpExporters.logToSpanProcessor;
      }
    } else {
      // grpc — per-signal endpoints are not supported with gRPC protocol.
      // grpc — gRPC プロトコルでは信号別エンドポイントはサポートされない。
      // 【補足】共通エンドポイントが無い（信号別だけ設定された）場合は SDK 起動自体をスキップする。
      if (!parsedEndpoint) {
        const warning =
          'Per-signal OTLP endpoints are only supported with HTTP protocol. ' +
          'Set otlpProtocol to "http" or provide a base otlpEndpoint for gRPC. ' +
          'Telemetry SDK startup was skipped because no supported gRPC endpoint was configured.';
        diag.warn(warning);
        debugLogger.warn(warning);
        return undefined;
      } else {
        // The gRPC chain (@grpc/grpc-js + protobufjs) loads only after the
        // endpoint check above — a misconfigured gRPC setup imports nothing.
        // gRPC の一式（@grpc/grpc-js + protobufjs）は上のエンドポイント確認の後でのみ読み込まれる —
        // 設定ミスの gRPC 構成では何も import しない。
        const { createGrpcExporters } = await import('./sdk-exporters-grpc.js');
        const grpcExporters = createGrpcExporters(parsedEndpoint);
        spanExporter = grpcExporters.spanExporter;
        logExporter = grpcExporters.logExporter;
        metricReader = grpcExporters.metricReader;
      }
    }
  } else if (telemetryOutfile) {
    // 【補足】ファイル出力モード: トレース・ログ・メトリクスをすべて同じファイルに書き出す
    // （file-exporters.ts）。ローカルでのデバッグ用途。
    spanExporter = new FileSpanExporter(telemetryOutfile);
    logExporter = new FileLogExporter(telemetryOutfile);
    metricReader = new PeriodicExportingMetricReader({
      exporter: new FileMetricExporter(telemetryOutfile),
      exportIntervalMillis: 10000,
    });
  }
  // If no exporter is configured for a signal, it is silently skipped.
  // ある信号にエクスポーターが設定されていなければ、その信号は黙ってスキップされる。

  // Build OTLP exporter URL prefixes once. Both HttpInstrumentation (which
  // patches Node's built-in `http`/`https` — used by the OTLP HTTP exporter)
  // and UndiciInstrumentation (which patches `fetch` / undici — used by LLM
  // SDKs but also by some OTLP exporters when configured) must ignore
  // requests to these endpoints. Otherwise an upload would create a span
  // that gets exported, creating an infinite feedback loop. Use WHATWG URL
  // parsing so a parsed prefix is always { origin, pathname } — never the
  // dangerous bare `"http"` fallback that startsWith would match against
  // every HTTP URL on the wire.
  //
  // 日本語
  // OTLP エクスポーターの URL プレフィックスを一度だけ構築する。HttpInstrumentation（Node 組み込みの
  // `http`/`https` をパッチする — OTLP HTTP エクスポーターが使う）と UndiciInstrumentation
  // （`fetch` / undici をパッチする — LLM SDK が使うが、設定によっては一部の OTLP エクスポーターも使う）
  // の両方が、これらのエンドポイントへのリクエストを無視しなければならない。さもないと送信 1 回ごとに
  // スパンが作られてそれも送信され、無限のフィードバックループになる。WHATWG URL のパースを使い、
  // パース済みプレフィックスが常に { origin, pathname } になるようにする — startsWith だと通信上の
  // あらゆる HTTP URL に一致してしまう、危険な素の `"http"` へのフォールバックは決して作らない。
  function normalizeOtlpPrefix(
    raw: string | undefined,
  ): { origin: string; pathname: string } | undefined {
    if (!raw) return undefined;
    // Trim surrounding whitespace + ASCII quotes a user may have placed in
    // settings.json (`"value"` → `value`). Use the SAME lenient regex as
    // `parseOtlpEndpoint` (line 109) so any endpoint the exporter accepts
    // also gets a feedback-loop guard. Asymmetric quotes (e.g. `"value'`)
    // are almost certainly typos but `parseOtlpEndpoint` strips them too;
    // mismatching here would let the exporter connect while the guard
    // returned `undefined`, reintroducing the parasitic-span loop.
    //
    // 日本語
    // ユーザーが settings.json に書いたかもしれない前後の空白と ASCII 引用符を取り除く
    // （`"value"` → `value`）。`parseOtlpEndpoint`（109 行目）と「同じ」寛容な正規表現を使い、
    // エクスポーターが受け付けるエンドポイントには必ずフィードバックループ防止も効くようにする。
    // 非対称な引用符（例: `"value'`）はほぼ確実にタイプミスだが、`parseOtlpEndpoint` もそれを
    // 取り除く。ここで食い違うと、エクスポーターは接続できるのにガードは `undefined` を返し、
    // 寄生スパンのループが再発してしまう。
    // 【注意: 実装との差異】「109 行目」は古い行番号で、parseOtlpEndpoint は本ファイル上部
    // （関数定義の位置）にある。また parseOtlpEndpoint 側は trim() をしていない。
    const s = raw.trim().replace(/^["']|["']$/g, '');
    try {
      const u = new URL(s);
      // Drop ?query and #fragment — they're never part of the request
      // signature an instrumentation observer sees on outbound requests.
      // Strip a trailing `/` from path to keep prefix matching tight.
      // ?クエリと #フラグメントは捨てる — 計装が外向きリクエストで観測するリクエストの
      // 識別情報には決して含まれないため。プレフィックス一致を厳密に保つため、パス末尾の `/` も取り除く。
      const pathname = u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '');
      return { origin: u.origin, pathname };
    } catch {
      // Unparseable URL (e.g. typo, placeholder). Reject entirely rather than
      // attempt a string-level fallback — a fallback like `"http"` from input
      // `"http"` would `startsWith`-match every outbound HTTP request and
      // silently disable all instrumentation. Returning undefined means this
      // misconfigured endpoint loses its feedback-loop guard, but the rest of
      // the system stays correct.
      // パースできない URL（例: タイプミス、プレースホルダー）。文字列レベルのフォールバックは
      // 試みず、完全に拒否する — 入力 `"http"` から `"http"` を作るようなフォールバックは、
      // すべての外向き HTTP リクエストに `startsWith` で一致し、計装全体を黙って無効化してしまう。
      // undefined を返すと、この設定ミスのエンドポイントはフィードバックループ防止を失うが、
      // システムの残りは正しく動き続ける。
      diag.warn(
        `Telemetry OTLP endpoint "${raw}" is not a valid URL; instrumentation feedback-loop guard for it is disabled.`,
      );
      return undefined;
    }
  }
  const otlpUrlPrefixes = [
    config.getTelemetryOtlpEndpoint(),
    config.getTelemetryOtlpTracesEndpoint(),
    config.getTelemetryOtlpLogsEndpoint(),
    config.getTelemetryOtlpMetricsEndpoint(),
  ]
    .map(normalizeOtlpPrefix)
    // 【補足】`(u): u is X => ...` は型ガード（type predicate）。filter 後の配列から undefined を
    // 型レベルでも除外できる（Java の Stream.filter では型は絞り込まれない点が異なる）。
    .filter((u): u is { origin: string; pathname: string } => !!u);

  // Boundary-safe URL match. `url.startsWith(prefix)` is unsafe because:
  //   - port: prefix `http://host:4318` matches `http://host:43180/x`
  //   - path: prefix `http://host/v1` matches `http://host/v1foo/x`
  //   - host: prefix `https://otlp.example.com` matches `https://otlp.example.com.evil.net`
  // Comparing origin exactly + pathname with a path-boundary check avoids all
  // three. The next char after the prefix pathname must be `/`, `?`, `#`, or
  // end-of-string.
  //
  // 日本語
  // 境界を考慮した安全な URL 一致判定。`url.startsWith(prefix)` は次の理由で危険:
  //   - ポート: プレフィックス `http://host:4318` が `http://host:43180/x` に一致する
  //   - パス: プレフィックス `http://host/v1` が `http://host/v1foo/x` に一致する
  //   - ホスト: プレフィックス `https://otlp.example.com` が `https://otlp.example.com.evil.net` に一致する
  // origin の完全一致 + パス境界チェック付きの pathname 比較で 3 つすべてを避ける。プレフィックスの
  // pathname の直後の文字は `/`、`?`、`#`、または文字列終端でなければならない。
  const matchesOtlpPrefix = (origin: string, path: string): boolean => {
    for (const prefix of otlpUrlPrefixes) {
      if (origin !== prefix.origin) continue;
      if (prefix.pathname === '') return true;
      if (!path.startsWith(prefix.pathname)) continue;
      const next = path.charAt(prefix.pathname.length);
      if (next === '' || next === '/' || next === '?' || next === '#') {
        return true;
      }
    }
    return false;
  };

  // Strip ?query / #fragment from a path. `indexOf` (not regex) for CodeQL
  // ReDoS hygiene.
  // パスから ?クエリ / #フラグメントを取り除く。CodeQL の ReDoS（正規表現 DoS）対策として、
  // 正規表現ではなく `indexOf` を使う。
  const stripPathSuffix = (path: string): string => {
    const qIdx = path.indexOf('?');
    const fIdx = path.indexOf('#');
    let cut = path.length;
    if (qIdx !== -1) cut = Math.min(cut, qIdx);
    if (fIdx !== -1) cut = Math.min(cut, fIdx);
    return path.slice(0, cut);
  };

  // Outbound trace-context propagation gate:
  // by default, install a no-op propagator so `traceparent` does NOT get
  // written onto outbound `fetch` requests to LLM providers. Operators
  // who want server-side trace stitching (e.g. ARMS+DashScope) opt in via
  // `outboundCorrelation.propagateTraceContext: true`, which leaves the
  // SDK's default W3C composite propagator in place. UndiciInstrumentation
  // still creates client HTTP spans either way — the propagator only
  // governs whether trace ids leak onto third-party request streams.
  //
  // 日本語
  // 外向きのトレースコンテキスト伝搬のゲート:
  // 既定では何もしない伝搬器を入れ、LLM プロバイダーへの外向き `fetch` リクエストに
  // `traceparent` が書き込まれないようにする。サーバー側でトレースをつなげたい運用者
  // （例: ARMS + DashScope）は `outboundCorrelation.propagateTraceContext: true` で
  // オプトインでき、その場合は SDK 既定の W3C 複合伝搬器がそのまま使われる。どちらの場合も
  // UndiciInstrumentation はクライアント HTTP スパンを作る — 伝搬器が制御するのは、トレース ID が
  // サードパーティへのリクエストに漏れるかどうかだけ。
  const textMapPropagator: TextMapPropagator | undefined =
    config.getOutboundCorrelationPropagateTraceContext()
      ? undefined // undefined → NodeSDK keeps its default W3C propagator （undefined → NodeSDK は既定の W3C 伝搬器を使い続ける）
      : NOOP_PROPAGATOR;

  // 【補足】スパン属性値の最大長。OTel 標準の環境変数（スパン専用 → 全属性共通）の順に読み、
  // 未設定なら無制限（Infinity）。context-usage.ts 側にも同じ上限を伝え、属性値を自前で切り詰める際に使わせる。
  const spanAttributeValueLengthLimit =
    getNumberFromEnv('OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT') ??
    getNumberFromEnv('OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT') ??
    Infinity;
  configureContextUsageAttributeLengthLimit(spanAttributeValueLengthLimit);

  const sdk = new NodeSDK({
    resource,
    // Disable async host/process/env resource detectors: they leave attributes
    // pending and trigger an OTel diag.error on any resource attribute read
    // before the detectors settle (e.g. during HttpInstrumentation span creation).
    // 非同期の host/process/env リソース検出器を無効化する: これらは属性を保留状態のまま残し、
    // 検出完了前に（例: HttpInstrumentation のスパン生成中に）リソース属性が読まれると
    // OTel の diag.error を発生させるため。
    autoDetectResources: false,
    ...(textMapPropagator && { textMapPropagator }),
    spanLimits: {
      attributeValueLengthLimit: spanAttributeValueLengthLimit,
    },
    // 【補足】スパンは SessionIdSpanProcessor（session.id 付与）→ BatchSpanProcessor（まとめて送信）の順に通る。
    // ログはログ用エクスポーターがあれば BatchLogRecordProcessor、無ければログ→スパン変換ブリッジを使う。
    spanProcessors: spanExporter
      ? [new SessionIdSpanProcessor(), new BatchSpanProcessor(spanExporter)]
      : [],
    logRecordProcessors: logExporter
      ? [new BatchLogRecordProcessor({ exporter: logExporter })]
      : logToSpanProcessor
        ? [logToSpanProcessor]
        : [],
    // In 0.221, omitting both metrics fields enables constructor-time env
    // fallback. An explicit empty array keeps metrics disabled when qwen-code
    // has no configured reader, before the start() env scrub can take effect.
    // 0.221 では、メトリクス関連の 2 つのフィールドを両方とも省略すると、コンストラクタ時に
    // 環境変数へのフォールバックが有効になる。明示的な空配列を渡すことで、qwen-code にリーダーが
    // 設定されていないときは、start() 時の環境変数除去が効く前の段階でもメトリクスを無効のままに保つ。
    metricReaders: metricReader ? [metricReader] : [],
    instrumentations: [
      new HttpInstrumentation({
        // OTLP HTTP exporter uses node:http (patched here, not by undici).
        // Without this, every OTLP upload batch creates a parasitic client
        // span that itself gets exported → feedback loop.
        // OTLP HTTP エクスポーターは node:http を使う（undici ではなくここでパッチされる）。
        // これが無いと、OTLP の送信バッチごとに寄生的なクライアントスパンが作られ、それ自体も
        // 送信される → フィードバックループ。
        // 【補足】ignoreOutgoingRequestHook が true を返したリクエストはスパン化されない。
        ignoreOutgoingRequestHook: (req) => {
          if (otlpUrlPrefixes.length === 0) return false;
          // Protocol must be known to compare reliably. The previous
          // `|| 'http'` fallback silently mis-bucketed HTTPS requests as
          // HTTP when `req.protocol` was unset, so HTTPS OTLP endpoints
          // wouldn't match their prefix → guard bypassed → feedback loop.
          // Now: when proto can't be determined, fail open (return false →
          // request gets instrumented). Worst case is a parasitic client
          // span for an OTLP request — observable and recoverable, vs. the
          // unbounded feedback loop the previous default produced.
          //
          // 日本語
          // 確実に比較するにはプロトコルが分かっていなければならない。以前の `|| 'http'`
          // フォールバックは、`req.protocol` が未設定のとき HTTPS リクエストを黙って HTTP に分類して
          // しまい、HTTPS の OTLP エンドポイントがプレフィックスに一致せず → ガードがすり抜けられ →
          // フィードバックループになっていた。現在は: プロトコルが判定できないときはフェイルオープン
          // （false を返す → リクエストは計装される）。最悪でも OTLP リクエストの寄生クライアントスパンが
          // 1 つできるだけで、観測でき回復可能。以前の既定が生んだ際限ないフィードバックループよりまし。
          const proto = req.protocol
            ? String(req.protocol).replace(/:$/, '')
            : undefined;
          if (!proto) return false;
          // `req.host` may already include `:port` (e.g. `"collector:4318"`).
          // Naively concatenating `:${req.port}` below would yield
          // `"http://collector:4318:4318"`, which `new URL()` rejects → catch
          // returns false → silent guard bypass. Currently unreachable because
          // `@opentelemetry/otlp-exporter-base` always sets `hostname`, but
          // the fallback exists and must be correct. Strip the port — IPv6
          // literals like `"[::1]:443"` keep their bracketed host.
          //
          // 日本語
          // `req.host` は既に `:port` を含んでいることがある（例: `"collector:4318"`）。下で素朴に
          // `:${req.port}` を連結すると `"http://collector:4318:4318"` となり、`new URL()` が拒否 →
          // catch が false を返す → ガードが黙ってすり抜けられる。現状は
          // `@opentelemetry/otlp-exporter-base` が常に `hostname` を設定するため到達しないが、
          // フォールバックが存在する以上は正しくなければならない。ポートを取り除く — `"[::1]:443"` の
          // ような IPv6 リテラルは角括弧付きのホストを保つ。
          let host = req.hostname || '';
          if (!host && req.host) {
            const h = String(req.host);
            const bracketEnd = h.indexOf(']');
            const portIdx =
              bracketEnd !== -1 ? h.indexOf(':', bracketEnd) : h.indexOf(':');
            host = portIdx !== -1 ? h.slice(0, portIdx) : h;
          }
          const portPart =
            req.port !== undefined && req.port !== null && String(req.port)
              ? `:${req.port}`
              : '';
          // Route through `URL` so the reconstructed origin gets the same
          // default-port stripping (`:80` for http, `:443` for https) that
          // `normalizeOtlpPrefix` applies via `URL.origin`. Without this,
          // prefix `http://collector` (no explicit port) wouldn't match a
          // request to `http://collector:80/v1/traces` because `prefix.origin`
          // strips `:80` while the manually built string keeps it.
          //
          // 日本語
          // `URL` を通すことで、再構築した origin にも `normalizeOtlpPrefix` が `URL.origin` で
          // 適用するのと同じ既定ポートの除去（http なら `:80`、https なら `:443`）が施される。
          // これが無いと、`prefix.origin` は `:80` を落とすのに手組みの文字列は残すため、
          // プレフィックス `http://collector`（ポート明示なし）が `http://collector:80/v1/traces`
          // へのリクエストに一致しない。
          let origin: string;
          try {
            origin = new URL(`${proto}://${host}${portPart}`).origin;
          } catch {
            return false;
          }
          const path =
            typeof req.path === 'string' ? stripPathSuffix(req.path) : '';
          return matchesOtlpPrefix(origin, path);
        },
      }),
      // Modern fetch (`globalThis.fetch` / undici) is the HTTP layer used by
      // `openai`, `@google/genai`, and `@anthropic-ai/sdk`. Without this
      // instrumentation, outbound LLM requests carry no `traceparent` header
      // and the trace tree terminates at the qwen-code process boundary.
      // モダンな fetch（`globalThis.fetch` / undici）は `openai`、`@google/genai`、
      // `@anthropic-ai/sdk` が使う HTTP 層。この計装が無いと外向きの LLM リクエストに
      // `traceparent` ヘッダーが付かず、トレースツリーが qwen-code プロセスの境界で途切れる。
      // 【補足】ただし traceparent を実際に書くかは前述の textMapPropagator 次第（既定は書かない）。
      // ここでも OTLP 宛てのリクエストは ignoreRequestHook で除外する。
      new UndiciInstrumentation({
        ignoreRequestHook: (request) => {
          if (otlpUrlPrefixes.length === 0) return false;
          const path =
            typeof request.path === 'string'
              ? stripPathSuffix(request.path)
              : '';
          return matchesOtlpPrefix(request.origin, path);
        },
      }),
    ],
  });

  // Construct the daemon fallback W3C propagator here rather than in
  // daemon-tracing.ts to keep @opentelemetry/core out of the static startup
  // graph: this module is only loaded via dynamic import when telemetry is
  // enabled, and its closure already contains @opentelemetry/core (via
  // sdk-node/resources), so the fallback adds no bytes to the CLI launch
  // path. The setter is a no-op-safe seam — until it runs, inbound
  // traceparent extraction yields no parent context, matching the
  // telemetry-off state.
  //
  // 日本語
  // デーモン用のフォールバック W3C 伝搬器は daemon-tracing.ts ではなくここで生成し、
  // @opentelemetry/core を静的な起動時依存グラフから外す: このモジュールはテレメトリ有効時にのみ
  // 動的 import で読み込まれ、その依存範囲には（sdk-node/resources 経由で）既に @opentelemetry/core
  // が含まれているので、フォールバックを足しても CLI 起動経路のバイト数は増えない。セッターは
  // 未実行でも安全な差し込み口 — 実行されるまでは、受信した traceparent の抽出は親コンテキストを
  // 返さず、テレメトリ無効時と同じ状態になる。
  setDaemonFallbackPropagator(new W3CTraceContextPropagator());

  return { sdk, metricReader };
}
