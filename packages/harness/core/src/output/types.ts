/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI の出力形式（--output-format / settings.output.format）を表す列挙型。
// - TEXT: 人間向けのプレーンテキスト（既定）
// - JSON: 最後に結果を 1 つの JSON で出力
// - STREAM_JSON: イベントごとに 1 行 JSON（NDJSON）で逐次出力（ndjson-safe-stringify.ts を使用）
// packages/harness/cli/src/config/config.ts や startup/route/interactiveRouteRunner.ts で参照される。
// TypeScript の文字列 enum は Java の enum と違い、実行時の値はただの文字列（'text' など）になる。
export enum OutputFormat {
  TEXT = 'text',
  JSON = 'json',
  STREAM_JSON = 'stream-json',
}
