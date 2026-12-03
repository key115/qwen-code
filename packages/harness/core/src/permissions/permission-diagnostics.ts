/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Session-level permission diagnostics: the permission.requested /
 * permission.resolved / permission.failed events the session log carries.
 *
 * Restored after the cutover deleted the legacy module. The events keep the
 * old schema; only the decision they describe changed shape — the component's
 * PermissionDecision replaces the legacy behavior/decisionReason pair.
 *
 * 日本語
 * セッション単位の権限診断（diagnostics）: セッションログに記録される
 * permission.requested / permission.resolved / permission.failed イベントを出す。
 *
 * 新実装への切り替え（cutover）で旧モジュールが削除された後に復活させたもの。
 * イベントのスキーマは旧来のまま。変わったのは、イベントが記述する「判定」の形だけで、
 * 旧来の behavior/decisionReason の組の代わりに、コンポーネントの PermissionDecision を使う。
 *
 * 【補足】このファイルの役割: 権限確認の「要求」「決着」「失敗」をログに残すための薄いラッパー。
 * 実際の出力は utils/diagnosticInterceptors.ts の emit* 関数が担う。主な呼び出し元は
 * tool-executor/streaming/pre-execution-gate.ts。context が undefined なら何もしない
 * （診断対象外の呼び出しを安全に無視するため）。
 */

import type { PermissionDecision } from './manager/decision/index.js';
import {
  emitPermissionRequested,
  emitPermissionResolved,
  emitPermissionFailed,
} from '../utils/diagnosticInterceptors.js';
import { normalizeDiagnosticValue } from '../utils/sessionLogger.js';
import type { ToolPermissionReason } from '../tools/tool-checkers/checker-reasons.js';

// 【補足】ログに載せる識別情報。promptId はイベント上では turnId として出力される。
export interface PermissionDiagnosticContext {
  sessionId?: string;
  promptId?: string;
  toolCallId?: string;
  toolName: string;
  input: Record<string, unknown>;
}

/** Where the settlement came from, for the `source` column. （決着の出所。ログの `source` 列に入る） */
// 【補足】文字列リテラルのユニオン型（union type）。Java の enum に近いが、実体は単なる文字列。
// policy=ルール/モード判定, user=ユーザー応答, hook=フック, recheck=再チェック, abort=中断, system=システム。
export type PermissionDecisionSource =
  | 'policy'
  | 'user'
  | 'hook'
  | 'recheck'
  | 'abort'
  | 'system';

// 【補足】ユーザーへ権限確認（ask）を出したことを記録する。suggestions は
// 「常に許可」などの提案ルールの候補【推測】。
export function logPermissionRequested(
  context: PermissionDiagnosticContext | undefined,
  askMessage: string | undefined,
  suggestionCount: number | undefined,
  suggestions?: unknown,
): void {
  if (!context) {
    return;
  }
  emitPermissionRequested({
    sessionId: context.sessionId,
    turnId: context.promptId,
    toolCallId: context.toolCallId,
    toolName: context.toolName,
    input: context.input,
    askMessage,
    suggestionCount,
    suggestions,
  });
}

// 【補足】権限判定が決着したことを記録する。decision.kind が 'allow' なら allowed=true。
// permissionUpdateCount は常に 0 固定（新実装ではここで権限ルール更新数を数えないため【推測】）。
export function logPermissionResolved(params: {
  context: PermissionDiagnosticContext | undefined;
  source: PermissionDecisionSource;
  decision: PermissionDecision<ToolPermissionReason>;
  /** Who answered the prompt, when one was shown (ask facts winnerParty). （確認プロンプトを出した場合に誰が応答したか。ask facts の winnerParty） */
  outcome?: string;
  updatedInput?: Record<string, unknown>;
  durationMs?: number;
}): void {
  const { context, decision } = params;
  if (!context) {
    return;
  }
  const reason = decision.reason;
  emitPermissionResolved({
    sessionId: context.sessionId,
    turnId: context.promptId,
    toolCallId: context.toolCallId,
    toolName: context.toolName,
    source: params.source,
    allowed: decision.kind === 'allow',
    outcome: params.outcome,
    reason: reason?.message,
    decisionBehavior: decision.kind,
    decisionReason: reason
      ? {
          message: reason.message,
          attribution: normalizeDiagnosticValue(reason.attribution),
          decisionPoint: reason.decisionPoint,
        }
      : undefined,
    updatedInput: params.updatedInput,
    permissionUpdateCount: 0,
    durationMs: params.durationMs,
  });
}

// 【補足】権限判定の途中で例外などにより失敗したことを記録する。
export function logPermissionFailed(params: {
  context: PermissionDiagnosticContext | undefined;
  source: PermissionDecisionSource;
  error: unknown;
  durationMs?: number;
}): void {
  const { context } = params;
  if (!context) {
    return;
  }
  emitPermissionFailed({
    sessionId: context.sessionId,
    turnId: context.promptId,
    toolCallId: context.toolCallId,
    toolName: context.toolName,
    source: params.source,
    error: params.error,
    durationMs: params.durationMs,
  });
}
