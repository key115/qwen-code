/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TelemetryTarget } from './index.js';

// 【補足】このファイルの役割: テレメトリ SDK の初期化に必要な設定値だけを抜き出した
// 最小インターフェース TelemetryRuntimeConfig を定義する。
// - 大きな Config クラス（packages/core/src/config/config.ts）全体に依存させず、
//   必要なゲッターだけを要求することで、デーモン（qwen serve）のように Config を持たない
//   プロセスからもテレメトリを初期化できるようにしている。
// - 利用箇所: sdk.ts の initializeTelemetry()、sdk-impl.ts の startTelemetrySdk()、
//   metrics.ts の initializeMetrics()。
//   packages/cli/src/serve/run-qwen-serve.ts の createDaemonTelemetryRuntimeConfig() が
//   Config なしでこの形のオブジェクトを自前で組み立てている。
// - TypeScript は構造的型付けなので、Config クラスが `implements` を宣言していなくても
//   同じメソッドを持っていればこの型として渡せる（Java の名目的型付けとの違い）。
export interface TelemetryRuntimeConfig {
  getTelemetryEnabled(): boolean;
  getTelemetryOtlpEndpoint(): string | undefined;
  getTelemetryOtlpProtocol(): 'grpc' | 'http';
  getTelemetryOtlpTracesEndpoint(): string | undefined;
  getTelemetryOtlpLogsEndpoint(): string | undefined;
  getTelemetryOtlpMetricsEndpoint(): string | undefined;
  getTelemetryTarget(): TelemetryTarget;
  getTelemetryOutfile(): string | undefined;
  getTelemetryIncludeSensitiveSpanAttributes(): boolean;
  getTelemetryResourceAttributes(): Record<string, string>;
  getTelemetryMetricsIncludeSessionId(): boolean;
  getTelemetryResourceAttributeWarnings(): readonly string[];
  getCliVersion(): string | undefined;
  getSessionId(): string;
  isInteractive(): boolean;
  getOutboundCorrelationPropagateTraceContext(): boolean;
}
