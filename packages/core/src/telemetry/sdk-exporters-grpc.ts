/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OTLP gRPC exporter chain (issue #7264, follow-up to #4748).
 *
 * Owns the gRPC protocol dependencies — @grpc/grpc-js, @grpc/proto-loader,
 * and protobufjs (~1.1 MiB bundled). It must only ever be loaded via the
 * dynamic `import()` in `sdk-impl.ts#startTelemetrySdk`, so telemetry-enabled
 * processes using the HTTP or file exporters skip the gRPC cluster entirely.
 * Do not import this module statically; `scripts/check-serve-fast-path-bundle.js`
 * guards the sdk-impl static closure against regressions.
 *
 * 日本語
 * OTLP gRPC エクスポーターの構築部分（issue #7264、#4748 の続き）。
 *
 * gRPC プロトコルの依存（@grpc/grpc-js、@grpc/proto-loader、protobufjs。バンドル後 約 1.1 MiB）を
 * このモジュールが抱える。必ず `sdk-impl.ts#startTelemetrySdk` 内の動的 `import()` 経由でのみ
 * 読み込むこと。そうすれば HTTP やファイルのエクスポーターを使うテレメトリ有効プロセスは
 * gRPC 一式を丸ごと読み込まずに済む。このモジュールを静的 import しないこと。
 * `scripts/check-serve-fast-path-bundle.js` が sdk-impl の静的依存範囲の退行を監視している。
 *
 * 【補足】このファイルの役割: OTLP プロトコルが 'grpc' のとき、トレース（span）・ログ・
 * メトリクスの 3 種類のエクスポーターを同じエンドポイントに向けて生成する。
 * - 3 つとも GZIP 圧縮を有効にしている。
 * - メトリクスは PeriodicExportingMetricReader で 10 秒（10000ms）ごとに定期送信する。
 * - 静的 import を避ける理由は CLI の起動時間（コールドスタート）短縮のため。
 */

import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-grpc';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-grpc';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-grpc';
import { CompressionAlgorithm } from '@opentelemetry/otlp-exporter-base';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';

export interface GrpcExporters {
  spanExporter: OTLPTraceExporter;
  logExporter: OTLPLogExporter;
  metricReader: PeriodicExportingMetricReader;
}

export function createGrpcExporters(endpoint: string): GrpcExporters {
  return {
    spanExporter: new OTLPTraceExporter({
      url: endpoint,
      compression: CompressionAlgorithm.GZIP,
    }),
    logExporter: new OTLPLogExporter({
      url: endpoint,
      compression: CompressionAlgorithm.GZIP,
    }),
    metricReader: new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter({
        url: endpoint,
        compression: CompressionAlgorithm.GZIP,
      }),
      exportIntervalMillis: 10000,
    }),
  };
}
