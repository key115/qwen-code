/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: streaming ディレクトリのバレルファイル。外部に見せる部品だけを選んで再エクスポートする。
// - StreamingToolExecutor: ツール呼び出しを並行・逐次に実行し、結果を順序どおり返す実行エンジン。
// - LocalToolCallExecutor: 1 件のツール呼び出しを同一プロセス内で実行するランナー（tool-call-runner.ts）。
// - createToolPreExecutionGate など: 実行前の権限確認・フック処理（pre-execution-gate.ts）。
// - completedToolCallToResult / completeToolExecutions: 実行結果を会話履歴向けの形に変換・集約する。
// - createPermissionDeniedSystemMessage: 権限拒否を SDK 利用者へ通知するシステムメッセージを作る。
// - REPEATED_TOOL_CALL_TERMINAL_REASON: 同じツール呼び出しの繰り返し（ループ）検出時の終了理由。
export { StreamingToolExecutor } from './streaming-tool-executor.js';
export { LocalToolCallExecutor } from './tool-call-runner.js';
export {
  createToolExecuteCallback,
  createToolPreExecutionGate,
  convertToolResultToCompletedToolCall,
} from './pre-execution-gate.js';
export type { ToolGateOptions } from './pre-execution-gate.js';
export { completedToolCallToResult } from './tool-result-conversion.js';
export type { ToolExecutionResult } from './tool-execution-result.js';
export { completeToolExecutions } from './tool-execution-summary.js';
export type { ToolExecutionSummary } from './tool-execution-summary.js';
export { createPermissionDeniedSystemMessage } from './permission-denial-message.js';
export { REPEATED_TOOL_CALL_TERMINAL_REASON } from './repeated-tool-call.js';
