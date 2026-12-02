/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OTLP HTTP exporter chain (issue #7264, follow-up to #4748).
 *
 * Owns the HTTP protocol exporters and, through them, the shared OTLP
 * serialization layer (otlp-transformer + otlp-exporter-base, ~0.9 MiB
 * bundled). It must only ever be loaded via the dynamic `import()` in
 * `sdk-impl.ts#startTelemetrySdk`, so telemetry-enabled processes using the
 * gRPC or file exporters skip this chain entirely. Do not import this module
 * statically.
 *
 * 日本語
 * OTLP HTTP エクスポーターの構築部分（issue #7264、#4748 の続き）。
 *
 * HTTP プロトコルのエクスポーターと、それを通じて共有の OTLP シリアライズ層
 * （otlp-transformer + otlp-exporter-base。バンドル後 約 0.9 MiB）をこのモジュールが抱える。
 * 必ず `sdk-impl.ts#startTelemetrySdk` 内の動的 `import()` 経由でのみ読み込むこと。そうすれば
 * gRPC やファイルのエクスポーターを使うテレメトリ有効プロセスはこの一式を丸ごと読み込まずに済む。
 * このモジュールを静的 import しないこと。
 *
 * 【補足】このファイルの役割: OTLP プロトコルが 'http' のとき、信号ごと（traces/logs/metrics）に
 * 別々の URL へ送るエクスポーターを作る。URL が undefined の信号はエクスポーターを作らない。
 * gRPC 版と違い、信号ごとに URL を分けられるのが特徴（otlp-urls.ts で各 URL を解決）。
 */

import { OTLPTraceExporter as OTLPTraceExporterHttp } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPLogExporter as OTLPLogExporterHttp } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPMetricExporter as OTLPMetricExporterHttp } from '@opentelemetry/exporter-metrics-otlp-http';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import {
  LogToSpanProcessor,
  type LogToSpanDiagnosticsSink,
} from './log-to-span-processor.js';

// 【補足】tracesUrl/logsUrl/metricsUrl は sdk-impl.ts で解決済みの各信号の送信先。
// logToSpan はログ用エンドポイントが無い場合の「ログ→スパン変換ブリッジ」の設定。
export interface HttpExporterOptions {
  tracesUrl: string | undefined;
  logsUrl: string | undefined;
  metricsUrl: string | undefined;
  logToSpan: {
    includeSensitiveSpanAttributes: boolean;
    diagnosticsSink?: LogToSpanDiagnosticsSink;
  };
}

export interface HttpExporters {
  spanExporter: OTLPTraceExporterHttp | undefined;
  logExporter: OTLPLogExporterHttp | undefined;
  metricReader: PeriodicExportingMetricReader | undefined;
  logToSpanProcessor: LogToSpanProcessor | undefined;
}

export function createHttpExporters(
  options: HttpExporterOptions,
): HttpExporters {
  const { tracesUrl, logsUrl, metricsUrl } = options;
  let spanExporter: OTLPTraceExporterHttp | undefined;
  let logExporter: OTLPLogExporterHttp | undefined;
  let metricReader: PeriodicExportingMetricReader | undefined;
  let logToSpanProcessor: LogToSpanProcessor | undefined;

  if (tracesUrl) {
    spanExporter = new OTLPTraceExporterHttp({ url: tracesUrl });
  }
  if (logsUrl) {
    logExporter = new OTLPLogExporterHttp({ url: logsUrl });
  } else if (tracesUrl) {
    // Bridge: no logs endpoint but traces endpoint exists.
    // Convert log records to spans. Use a dedicated trace exporter so the
    // bridge owns its own forceFlush/shutdown lifecycle.
    // ブリッジ: ログ用エンドポイントは無いがトレース用エンドポイントはある場合。
    // ログレコードをスパンに変換して送る。専用のトレースエクスポーターを使うことで、
    // ブリッジが自身の forceFlush/shutdown のライフサイクルを独立して持てるようにする。
    // 【補足】例えばトレースしか受け付けないバックエンド（Jaeger 等）でもログ由来の
    // イベントを見られるようにするための仕組み。詳細は log-to-span-processor.ts。
    // `...(cond && {...})` は cond が偽ならプロパティを追加しない条件付きスプレッドの書き方。
    logToSpanProcessor = new LogToSpanProcessor(
      new OTLPTraceExporterHttp({ url: tracesUrl }),
      {
        includeSensitiveSpanAttributes:
          options.logToSpan.includeSensitiveSpanAttributes,
        ...(options.logToSpan.diagnosticsSink && {
          diagnosticsSink: options.logToSpan.diagnosticsSink,
        }),
      },
    );
  }
  if (metricsUrl) {
    metricReader = new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporterHttp({ url: metricsUrl }),
      exportIntervalMillis: 10000,
    });
  }

  return { spanExporter, logExporter, metricReader, logToSpanProcessor };
}
