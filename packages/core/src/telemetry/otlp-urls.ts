/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Leaf module for OTLP HTTP URL resolution (issue #4748).
 *
 * Kept free of `@opentelemetry/*` and any telemetry SDK dependency so both the
 * light facade (`sdk.ts`) and the heavy implementation (`sdk-impl.ts`) can
 * import it without forming a cycle between them.
 *
 * 日本語
 * OTLP（OpenTelemetry Protocol）の HTTP エクスポーター用 URL を解決する末端（leaf）モジュール（issue #4748）。
 *
 * `@opentelemetry/*` やテレメトリ SDK への依存を一切持たないようにしてあり、軽量なファサード（`sdk.ts`）と
 * 重い実装本体（`sdk-impl.ts`）の両方から、互いの循環参照（import cycle）を作らずに import できる。
 */

// 【補足】このファイルの役割: OTLP/HTTP の送信先 URL に、シグナル種別（traces / logs / metrics）
// ごとの標準パス（v1/traces 等）を付与する純粋関数を提供する。
// 主な呼び出し元: packages/core/src/telemetry/sdk-impl.ts（OTLP エクスポーター生成時に
// resolveHttpOtlpUrl(parsedEndpoint, 'traces' | 'logs' | 'metrics') を呼ぶ）。
// gRPC プロトコルの場合はサービス名でルーティングされるためこの関数は使われない。
// 依存ゼロにしているのは、起動時に重い OpenTelemetry SDK を読み込まずに済ませる遅延ロード設計のため。

/**
 * Standard OTLP HTTP signal-specific paths per the OpenTelemetry specification.
 * gRPC uses service-based routing so no path appending is needed.
 *
 * 日本語
 * OpenTelemetry 仕様で定められた、OTLP HTTP のシグナル別標準パス。
 * gRPC はサービスベースのルーティングを使うため、パスの付与は不要。
 *
 * 【補足】`as const` を付けると値がリテラル型（'v1/traces' など）として固定され、
 * オブジェクトも readonly になる（Java の static final 定数マップに近い）。
 */
const OTLP_SIGNAL_PATHS = {
  traces: 'v1/traces',
  logs: 'v1/logs',
  metrics: 'v1/metrics',
} as const;

// 【補足】`keyof typeof X` は「定数 X のキー名のユニオン型」を作る TypeScript 構文。
// ここでは 'traces' | 'logs' | 'metrics' になり、定数を増やせば型も自動で追従する。
export type OtlpSignal = keyof typeof OTLP_SIGNAL_PATHS;

/**
 * Resolve the final URL for an HTTP OTLP exporter.
 *
 * - If the URL path already ends with the signal-specific path (e.g., /v1/traces),
 *   use it as-is. This supports explicit full-path configuration.
 * - Otherwise, append the signal-specific path to the base URL.
 *
 * 日本語
 * HTTP 版 OTLP エクスポーターの最終的な送信先 URL を決定する。
 *
 * - URL のパスが既にシグナル別パス（例: /v1/traces）で終わっていれば、そのまま使う。
 *   これにより、利用者がフルパスを明示的に設定するケースに対応する。
 * - それ以外の場合は、ベース URL にシグナル別パスを付け足す。
 *
 * 【補足】例: 'http://collector:4318' + 'traces' → 'http://collector:4318/v1/traces'、
 * 'http://collector:4318/v1/traces/' → 末尾スラッシュを除いて一致するので
 * 'http://collector:4318/v1/traces/'（url.href そのまま）を返す。
 * baseEndpoint が URL として不正な場合は `new URL()` が TypeError を投げる（呼び出し側で事前に検証済みの想定）。
 */
export function resolveHttpOtlpUrl(
  baseEndpoint: string,
  signal: OtlpSignal,
): string {
  const signalPath = OTLP_SIGNAL_PATHS[signal];
  const url = new URL(baseEndpoint);
  // 【補足】末尾の連続スラッシュを取り除き、'/v1/traces/' のような表記ゆれでも判定できるようにする。
  const normalizedPath = url.pathname.replace(/\/+$/, '');
  if (normalizedPath.endsWith(signalPath)) {
    return url.href;
  }
  // Append the signal path to the URL pathname, preserving query/hash.
  // シグナルのパスを URL の pathname に付け足す（クエリ文字列やハッシュは保持される）。
  url.pathname = normalizedPath + '/' + signalPath;
  return url.href;
}
