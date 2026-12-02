/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionMetrics } from '../telemetry/uiTelemetry.js';

// 【補足】このファイルの役割: 非対話モード（headless 実行）の入出力形式と、JSON 出力の型を定義する。
// OutputFormat は packages/cli/src/config/config.ts で `--output-format` から決定され、
// JsonOutput / JsonError は ./json-formatter.ts の JsonFormatter が生成する JSON の形になる。

// 【補足】入力形式。TEXT は通常のプロンプト文字列、STREAM_JSON は標準入力から
// 1 行 1 JSON のメッセージ列を受け取る形式（SDK 連携などで使う）。
// TypeScript の文字列 enum は Java の enum と違い、実行時の値はそのまま文字列（'text' 等）になる。
export enum InputFormat {
  TEXT = 'text',
  STREAM_JSON = 'stream-json',
}

// 【補足】出力形式。TEXT は人間向けのプレーンテキスト、JSON は実行終了時に 1 つの JSON をまとめて出力、
// STREAM_JSON はイベントごとに 1 行 1 JSON で逐次出力する。
export enum OutputFormat {
  TEXT = 'text',
  JSON = 'json',
  STREAM_JSON = 'stream-json',
}

// 【補足】JSON 出力中のエラー情報。type はエラークラス名、code は任意の終了コードやエラーコード。
// `code?:` の `?` はオプショナルプロパティ（存在しなくてもよい）を表す。
export interface JsonError {
  type: string;
  message: string;
  code?: string | number;
}

// 【補足】JSON 出力全体の形。response（最終応答テキスト）、stats（トークン数などのセッション統計）、
// error のいずれも省略可能で、JsonFormatter.format() が渡されたものだけを詰める。
export interface JsonOutput {
  response?: string;
  stats?: SessionMetrics;
  error?: JsonError;
}
