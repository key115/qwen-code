/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tool-executor モジュールのバレルファイル（公開窓口）。
// LLM が要求したツール呼び出し（Tool Calling）を実行する仕組みをまとめて公開する。
// - streaming/: 実際の実行エンジン StreamingToolExecutor と、権限ゲート・結果変換などの部品。
// - tool-executor.ts: 実行器のインターフェース ToolExecutor と関連型、REFUSAL_REASON 定数。
// `export type { ... }` は型だけを再エクスポートする構文で、実行時の JS には残らない（Java には無い区別）。
// 主な利用者: packages/harness/core/src/config/config.ts（Config.getToolExecutor 相当で StreamingToolExecutor を生成）。
export * from './streaming/index.js';
export { REFUSAL_REASON } from './tool-executor.js';
export type {
  ToolCallResult,
  ToolExecuteContext,
  ToolExecutionBatch,
  ToolExecutor,
} from './tool-executor.js';
