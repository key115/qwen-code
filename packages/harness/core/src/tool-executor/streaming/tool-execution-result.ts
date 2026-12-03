/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ToolCallRequestInfo,
  ToolSettlement,
} from '../types.js';
import type {
  AnyDeclarativeTool,
  AnyToolInvocation,
  ToolResult,
} from '../../tools/tools.js';
import type { ToolResultMessage } from '../../tools/tool-result-message.js';
import type { ToolDenialKind } from '../../protocol/schemas/common.js';
import type { ToolPermissionDecision } from '../../protocol/schemas/common.js';

// 【補足】このファイルの役割: ツール呼び出し 1 件分の実行結果を表す型 ToolExecutionResult を定義する。
// streaming-tool-executor.ts が実行結果からこの型の値（steResult）を組み立て、
// pre-execution-gate.ts の convertToolResultToCompletedToolCall() がスケジューラ形式の CompletedToolCall に変換する。
// その後 tool-result-conversion.ts の completedToolCallToResult() で、LLM へ返す tool_result になる。
// packages/harness/core/src/codemode/scope.ts でも完了通知に使われる。
// フィールドはほぼ readonly（Java の final 相当）で、生成後に書き換えない値オブジェクトとして扱う。
export interface ToolExecutionResult {
  // 【補足】settlement: 実行の最終的な決着状態（成功・失敗・キャンセル等）。`?` は省略可能プロパティ（値が無ければ undefined）。
  settlement?: ToolSettlement;
  /** The request that was executed. （実行されたリクエスト。LLM が出した tool_use の内容） */
  readonly request: ToolCallRequestInfo;
  /** The tool definition used, or undefined if unknown tool. （使用したツール定義。未知のツール名なら undefined） */
  readonly tool: AnyDeclarativeTool | undefined;
  /** The invocation used for execution, if successfully built. （実行に使った呼び出しオブジェクト。引数検証などで構築に失敗したら undefined） */
  readonly invocation: AnyToolInvocation | undefined;
  /** The raw ToolResult from invocation.execute(), or undefined on error/cancel. （invocation.execute() が返した生の ToolResult。エラー・キャンセル時は undefined） */
  readonly result: ToolResult | undefined;
  /** Error if execution failed. （実行失敗時のエラー） */
  readonly error: Error | undefined;
  /** Whether the tool was cancelled (abort signal). （中断シグナル（AbortSignal）でキャンセルされたかどうか） */
  readonly cancelled: boolean;
  /** Duration in ms from start to completion. （開始から完了までの所要時間（ミリ秒）） */
  readonly durationMs: number;

  /**
   * Ordered messages for conversation history injection.
   * Produced by ToolUseResultBuilder, carrying tool_result + hook context +
   * newMessages + stop messages in deterministic order.
   *
   * When undefined, the consumer falls back to constructing a single
   * tool_result from `result.llmContent` (backward compatible).
   *
   * 日本語
   * 会話履歴に注入するメッセージを順序付きで並べたもの。
   * ToolUseResultBuilder が生成し、tool_result・フック由来のコンテキスト・newMessages・
   * 停止メッセージを決まった順序で含む。
   *
   * undefined のときは、利用側が `result.llmContent` から tool_result を 1 件だけ組み立てる
   * （後方互換のためのフォールバック）。
   */
  readonly resultMessages?: ToolResultMessage[];
  /** Stable permission denial status, when execution stopped at the gate. （権限ゲートで実行が止まった場合の、安定した拒否種別） */
  readonly toolDenialKind?: ToolDenialKind;
  /** 原始用户拒绝反馈；仅由权限交互边界提供。 （ユーザーが拒否時に入力した生のフィードバック。権限確認の対話境界からのみ設定される） */
  readonly userFeedback?: string;
  /** Structured permission reason metadata, when execution stopped at the gate. （権限ゲートで止まった場合の、構造化された拒否理由メタデータ） */
  readonly decisionReasonType?: ToolPermissionDecision['decisionReasonType'];
  readonly decisionReason?: string;
}
