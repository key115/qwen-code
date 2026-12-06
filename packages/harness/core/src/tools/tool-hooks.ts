/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tool hook pipeline: translates the existing HookSystem outputs into
 * structured hook results, and provides permission merge logic.
 *
 * This module bridges the existing HookSystem (hookSystem.ts) with the
 * structured lifecycle types (hook-types.ts). It does NOT replace the
 * existing hook infrastructure — it wraps it.
 *
 * Key functions:
 * - `translatePreToolHookOutput()` — Converts DefaultHookOutput → PreToolUseHookResult
 * - `translatePostToolHookOutput()` — Converts DefaultHookOutput → PostToolUseHookResult
 * - `resolveHookPermissionDecision()` — Merges hook + permission pipeline decisions
 * - `handlePostToolUseFailure()` — Placeholder for future failure hook support
 *
 * 日本語
 * ツールフックのパイプライン: 既存の HookSystem の出力を構造化されたフック結果に変換し、
 * 権限判定のマージ（統合）ロジックを提供する。
 *
 * このモジュールは既存の HookSystem（hookSystem.ts）と、構造化されたライフサイクル型
 * （hook-types.ts）の橋渡しをする。既存のフック基盤を置き換えるものではなく、ラップするもの。
 *
 * 主な関数:
 * - `translatePreToolHookOutput()` — DefaultHookOutput → PreToolUseHookResult に変換
 * - `translatePostToolHookOutput()` — DefaultHookOutput → PostToolUseHookResult に変換
 * - `resolveHookPermissionDecision()` — フックと権限パイプラインの判定をマージ
 * - `handlePostToolUseFailure()` — 将来の失敗時フック対応のための受け口（プレースホルダー）
 *
 * 【補足】このファイルの役割:
 * - 「フック（hook）」はユーザーが設定する外部スクリプト等で、ツール実行の前後（PreToolUse /
 *   PostToolUse）に呼ばれ、許可/拒否の判断や入力の書き換え、追加コンテキストの付与ができる。
 * - 本番コードで実際に使われているのは handlePostToolUseFailure() と applyFailureHookResult()
 *   で、tool-execution-lifecycle.ts の runToolUseLifecycle() から呼ばれる。
 *   translate* / resolveHookPermissionDecision は現時点では主にテストから使われている。
 */

import {
  type DefaultHookOutput,
  PreToolUseHookOutput,
  type HookDecision,
} from '../hooks/types.js';
import type {
  PermissionDecision,
  PermissionDecisionKind,
} from './tool-types.js';
import type {
  PreToolUseHookResult,
  PostToolUseHookResult,
  PostToolUseFailureHookResult,
  HookPermissionResult,
} from './hook-types.js';
import type { ToolResult } from './tools.js';

// ---------------------------------------------------------------------------
// PreToolUse translation
// PreToolUse（ツール実行前フック）の変換
// ---------------------------------------------------------------------------

/**
 * Maps HookDecision from the existing hook system to a HookPermissionResult.
 *
 * HookDecision: 'allow' | 'deny' | 'ask' | 'defer' | undefined
 * HookPermissionResult: 'allow' | 'deny' | 'ask' | 'none'
 *
 * 日本語
 * 既存フックシステムの HookDecision を HookPermissionResult に対応付ける。
 * 【補足】'defer'（判断を委ねる）や未指定は「フックは何も決めない」= 'none' になる。
 */
export function mapHookDecisionToPermission(
  decision: HookDecision,
): HookPermissionResult {
  switch (decision) {
    case 'allow':
      return 'allow';
    case 'deny':
      return 'deny';
    case 'ask':
      return 'ask';
    case 'defer':
    case undefined:
    default:
      return 'none';
  }
}

/**
 * Translates a DefaultHookOutput (from PreToolUse hook event) into a
 * structured PreToolUseHookResult.
 *
 * @param output The raw hook output from hookSystem.firePreToolUseEvent()
 * @returns Structured PreToolUseHookResult, or undefined if output is null/undefined
 *
 * 日本語
 * PreToolUse フックイベントの DefaultHookOutput を、構造化された PreToolUseHookResult に変換する。
 * （output: hookSystem.firePreToolUseEvent() からの生のフック出力）
 * （戻り値: 構造化された PreToolUseHookResult。output が null/undefined なら undefined）
 */
export function translatePreToolHookOutput(
  output: DefaultHookOutput | null | undefined,
): PreToolUseHookResult | undefined {
  if (!output) {
    return undefined;
  }

  const result: PreToolUseHookResult = {};

  result.hookPermissionResult = mapHookDecisionToPermission(output.decision);

  // Modified input (only available from PreToolUseHookOutput)
  // （日本語）書き換えられた入力（PreToolUseHookOutput の場合にのみ取得できる）
  // 【補足】instanceof でサブクラスかどうかを実行時に判定している（Java と同じ）。
  if (output instanceof PreToolUseHookOutput) {
    const modifiedInput = output.getModifiedToolInput();
    if (modifiedInput) {
      result.hookUpdatedInput = modifiedInput;
    }
  }

  const additionalContext = output.getAdditionalContext();
  if (additionalContext) {
    result.additionalContext = additionalContext;
  }

  // Stop halts the session; also prevents continuation to avoid orphaned tool results.
  // （日本語）stop はセッション自体を停止させる。孤立したツール結果（対応する呼び出しが
  // 宙に浮いた結果）を防ぐため、継続も止める（preventContinuation）。
  // 【補足】stop でなくても「ブロック判定」（例: decision=deny）なら継続を止め、理由を記録する。
  if (output.shouldStopExecution()) {
    result.stop = true;
    result.reason = output.getEffectiveReason();
    result.preventContinuation = true;
  } else if (output.isBlockingDecision()) {
    result.preventContinuation = true;
    result.reason = output.getEffectiveReason();
  }

  return result;
}

// ---------------------------------------------------------------------------
// PostToolUse translation
// PostToolUse（ツール実行後フック）の変換
// ---------------------------------------------------------------------------

/**
 * Translates a DefaultHookOutput (from PostToolUse hook event) into a
 * structured PostToolUseHookResult.
 *
 * @param output The raw hook output from hookSystem.firePostToolUseEvent()
 * @returns Structured PostToolUseHookResult, or undefined if output is null/undefined
 *
 * 日本語
 * PostToolUse フックイベントの DefaultHookOutput を、構造化された PostToolUseHookResult に変換する。
 * （output: hookSystem.firePostToolUseEvent() からの生のフック出力）
 * （戻り値: 構造化された PostToolUseHookResult。output が null/undefined なら undefined）
 */
export function translatePostToolHookOutput(
  output: DefaultHookOutput | null | undefined,
): PostToolUseHookResult | undefined {
  if (!output) {
    return undefined;
  }

  const result: PostToolUseHookResult = {};

  // Stop execution
  // （日本語）実行を停止する場合
  if (output.shouldStopExecution()) {
    result.stop = true;
    result.reason = output.getEffectiveReason();
  }

  // Blocking error
  // （日本語）ブロッキングエラー（フックがツール結果をブロックした場合の理由）
  const blockingError = output.getBlockingError();
  if (blockingError.blocked) {
    result.blockingError = blockingError.reason;
    result.reason = blockingError.reason;
  }

  // Additional context(s)
  // （日本語）追加コンテキスト（配列で保持する）
  const additionalContext = output.getAdditionalContext();
  if (additionalContext) {
    result.additionalContexts = [additionalContext];
  }

  return result;
}

// ---------------------------------------------------------------------------
// Permission decision merge
// 権限判定のマージ
// ---------------------------------------------------------------------------

/**
 * Resolved permission decision after merging hook and permission pipeline outcomes.
 * （フックと権限パイプラインの結果をマージした後の、確定した権限判定。）
 */
export interface ResolvedPermissionDecision {
  /** Final decision kind. */
  // （最終的な判定の種類。）
  readonly decision: PermissionDecisionKind;
  /** Human-readable reason for the decision. */
  // （判定理由（人が読める文字列）。）
  readonly reason?: string;
  /** Which source determined the decision. */
  // （どの情報源が判定を決めたか。'default' はフックも権限ルールも特に決めず、既定の allow になった場合。）
  readonly source: 'hook' | 'permission' | 'default';
}

/**
 * Merges a hook permission result with a permission pipeline decision.
 *
 * Priority order (highest to lowest):
 * 1. Hook deny  → immediate deny (hook can always block)
 * 2. Rule deny  → deny (permission deny overrides hook allow)
 * 3. Hook allow → allow (but cannot override permission deny)
 * 4. Hook ask   → ask_user
 * 5. Hook none  → use permission decision as-is
 *
 * @param hookResult The hook's permission result (may be undefined = 'none')
 * @param permissionDecision The permission pipeline's decision (may be undefined = allow)
 * @returns The merged permission decision
 *
 * 日本語
 * フックの権限結果と権限パイプラインの判定をマージする。
 *
 * 優先順位（高い順）:
 * 1. フックの deny  → 即座に拒否（フックは常にブロックできる）
 * 2. ルールの deny  → 拒否（権限ルールの拒否はフックの allow より優先）
 * 3. フックの allow → 許可（ただし権限ルールの拒否は上書きできない）
 * 4. フックの ask   → ask_user（ユーザーに確認）
 * 5. フックの none  → 権限パイプラインの判定をそのまま使う
 *
 * （hookResult: フックの権限結果。undefined は 'none' 扱い）
 * （permissionDecision: 権限パイプラインの判定。undefined は allow 扱い）
 * （戻り値: マージ後の権限判定）
 *
 * 【補足】「拒否は常に許可より強い」というセキュリティ上の原則に沿っている。
 * フックが allow を返しても、設定の deny ルールを回避することはできない。
 */
export function resolveHookPermissionDecision(
  hookResult?: HookPermissionResult,
  permissionDecision?: PermissionDecision,
): ResolvedPermissionDecision {
  // 【補足】?? は Null 合体演算子（nullish coalescing）。左辺が null/undefined のときだけ右辺を使う。
  // ?. はオプショナルチェーンで、permissionDecision が undefined なら例外にせず undefined を返す。
  const hookPerm = hookResult ?? 'none';
  const permKind = permissionDecision?.decision ?? 'allow';

  // 1. Hook deny → immediate deny (highest priority)
  // （日本語）1. フックの deny → 即座に拒否（最優先）
  if (hookPerm === 'deny') {
    return {
      decision: 'deny',
      reason: permissionDecision?.reason ?? 'Denied by hook',
      source: 'hook',
    };
  }

  // 2. Permission deny → deny (overrides hook allow)
  // （日本語）2. 権限ルールの deny → 拒否（フックの allow より優先）
  if (permKind === 'deny') {
    return {
      decision: 'deny',
      reason: permissionDecision?.reason ?? 'Denied by permission rule',
      source: 'permission',
    };
  }

  // 3. Hook allow → allow (permission is not deny, so hook can permit)
  // （日本語）3. フックの allow → 許可（権限判定が deny ではないので、フックが許可できる）
  if (hookPerm === 'allow') {
    return {
      decision: 'allow',
      reason: 'Allowed by hook',
      source: 'hook',
    };
  }

  // 4. Hook ask → ask_user
  // （日本語）4. フックの ask → ユーザーに確認
  if (hookPerm === 'ask') {
    return {
      decision: 'ask_user',
      reason: 'Hook requests user confirmation',
      source: 'hook',
    };
  }

  // 5. Hook none → use permission decision as-is
  // （日本語）5. フックの none → 権限パイプラインの判定をそのまま使う
  return {
    decision: permKind,
    reason: permissionDecision?.reason,
    source: permKind === 'allow' ? 'default' : 'permission',
  };
}

// ---------------------------------------------------------------------------
// PostToolUseFailure handling
// PostToolUseFailure（ツール実行失敗時フック）の処理
// ---------------------------------------------------------------------------

/**
 * Gives hooks a chance to recover from tool execution failure.
 * There is no dedicated failure event yet; this is the extension point for
 * future PostToolUseFailure support.
 *
 * 日本語
 * ツール実行の失敗から回復する機会をフックに与える。
 * 専用の失敗イベントはまだ存在しないため、ここが将来の PostToolUseFailure 対応の拡張ポイントになる。
 * 【補足】hookHandler が渡されなければ何もしない（undefined）。tool-execution-lifecycle.ts の
 * runToolUseLifecycle() で、execute() が例外を投げたときに failureHook を渡して呼ばれる。
 */
export async function handlePostToolUseFailure(
  toolName: string,
  error: Error,
  toolInput: Record<string, unknown>,
  hookHandler?: (
    toolName: string,
    error: Error,
    toolInput: Record<string, unknown>,
  ) => Promise<PostToolUseFailureHookResult | undefined>,
): Promise<PostToolUseFailureHookResult | undefined> {
  if (!hookHandler) {
    return undefined;
  }

  try {
    return await hookHandler(toolName, error, toolInput);
  } catch {
    // Failure hook itself failed — swallow to avoid masking the original error.
    // （日本語）失敗時フック自体が失敗した場合は、元のエラーを隠してしまわないよう握りつぶす。
    return undefined;
  }
}

/**
 * Applies a PostToolUseFailureHookResult to an error, producing either
 * a recovered ToolResult or an enhanced error.
 *
 * @param failureResult The failure hook result.
 * @param originalError The original execution error.
 * @returns An object with either a recovered ToolResult or an enhanced Error.
 *
 * 日本語
 * PostToolUseFailureHookResult をエラーに適用し、回復した ToolResult か、
 * 補強（enhance）されたエラーのどちらかを生成する。
 * （failureResult: 失敗時フックの結果）
 * （originalError: 元の実行エラー）
 * （戻り値: 回復した ToolResult か、補強された Error のどちらかを持つオブジェクト）
 *
 * 【補足】戻り値の型は recovered: true/false で判別するユニオン型。
 * 呼び出し側（runToolUseLifecycle）は applied.recovered を見て成功扱いにするかを決める。
 */
export function applyFailureHookResult(
  failureResult: PostToolUseFailureHookResult | undefined,
  originalError: Error,
):
  | { recovered: true; result: ToolResult; additionalContexts?: string[] }
  | { recovered: false; error: Error; additionalContexts?: string[] } {
  if (!failureResult) {
    return { recovered: false, error: originalError };
  }

  const { additionalContexts } = failureResult;

  // Full recovery — replace the error entirely
  // （日本語）完全に回復した — エラーを丸ごと置き換える
  if (failureResult.recoveredResult) {
    return {
      recovered: true,
      result: failureResult.recoveredResult,
      additionalContexts,
    };
  }

  // Enhanced error — replace the message but still treat as failure
  // （日本語）補強されたエラー — メッセージは差し替えるが、失敗としては扱い続ける
  // 【補足】enhanced.cause に元のエラーを入れておくことで、原因を辿れるようにしている。
  if (failureResult.enhancedError) {
    const enhanced = new Error(failureResult.enhancedError);
    enhanced.cause = originalError;
    return { recovered: false, error: enhanced, additionalContexts };
  }

  return { recovered: false, error: originalError, additionalContexts };
}
