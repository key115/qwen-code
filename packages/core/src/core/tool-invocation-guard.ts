/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '../utils/debugLogger.js';
import type { InvocationContextV1 } from '../utils/invocation-context.js';

export interface ToolInvocationGuardContext {
  callId: string;
  toolName: string;
  args: Readonly<Record<string, unknown>>;
  signal: AbortSignal;
  /** Runtime permission flow admitted this call; absent for speculation. （ランタイムの権限判定がこの呼び出しを受け付けたことを示します。先読みでは値がありません。） */
  permissionChecked?: boolean;
  /**
   * Runtime-owned managed invocation identity. Ordinary CLI/SDK calls may not
   * have one; a host that requires it must fail closed when it is absent.
   *
   * 日本語
   * ランタイムが管理する呼び出しの識別情報です。通常の CLI や SDK の呼び出しではない場合があります。この値が必須のホストは、値がなければ安全側に倒して拒否します。
   */
  invocationContext?: Readonly<InvocationContextV1>;
  /**
   * Owning session id from the scheduler's session config. Present even when
   * {@link invocationContext} is absent (subagents, cron turns, and resumed
   * background agents run without one); a host whose policy only needs
   * session scope may fall back to it instead of failing closed.
   *
   * 日本語
   * スケジューラーのセッション設定にある所有元のセッション ID です。サブエージェント、cron のターン、再開したバックグラウンドエージェントなど、invocationContext を持たない実行でも設定します。セッションの単位だけで判断するホストは、値がないために拒否する代わりに、この ID を参照できます。
   */
  sessionId?: string;
  /**
   * The directory the invocation will actually execute in — the scheduler's
   * `config.getTargetDir()`. A sub-agent pinned to a worktree (`working_dir`,
   * or `isolation`, which rebinds the child Config's cwd surfaces) runs there
   * while still reporting the parent's {@link sessionId}, so a host that
   * reasons about paths cannot assume the session's own directory.
   *
   * 日本語
   * 呼び出しが実際に動くディレクトリです。スケジューラーの config.getTargetDir() で取得します。working_dir または isolation で作業先を変えたサブエージェントは、そのワークツリー内で動きますが、sessionId は親の値を報告します。パスを扱うホストは、セッション自身のディレクトリだと決めつけず、この値を参照します。
   */
  cwd?: string;
}

export type ToolInvocationGuardDecision =
  | { allowed: true }
  | {
      allowed: false;
      /** User-visible denial reason. It must not contain secrets. （ユーザーに表示する拒否理由です。秘密情報を含めてはいけません。） */
      reason?: string;
    };

export type ToolInvocationGuard = (
  context: ToolInvocationGuardContext,
) => ToolInvocationGuardDecision | Promise<ToolInvocationGuardDecision>;

export type EvaluatedToolInvocationGuardDecision =
  | { allowed: true }
  | { allowed: false; reason: string };

const debugLogger = createDebugLogger('TOOL_INVOCATION_GUARD');

const DENIED_MESSAGE = 'Tool invocation denied by host policy';
const FAILED_MESSAGE = 'Tool invocation guard failed';

/**
 * Evaluate a host-supplied guard against a pending tool invocation. The guard
 * fails closed: an aborted signal, a guard exception, a malformed decision, or
 * a cloning failure all yield `{ allowed: false, reason: FAILED_MESSAGE }`.
 * Because an aborted signal is reported in the same shape as a policy failure,
 * callers must re-derive cancellation from `context.signal` instead of reading
 * it off the returned decision.
 *
 * 日本語
 * 実行待ちのツール呼び出しに、ホストが指定した判定を適用します。シグナルの中止、判定中の例外、不正な判断結果、複製の失敗はいずれも、安全側に倒して { allowed: false, reason: FAILED_MESSAGE } を返します。中止もポリシー違反と同じ形で報告するため、呼び出し元は戻り値ではなく context.signal からキャンセルかどうかを判断します。
 */
export async function evaluateToolInvocationGuard(
  guard: ToolInvocationGuard,
  context: ToolInvocationGuardContext,
): Promise<EvaluatedToolInvocationGuardDecision> {
  if (context.signal.aborted) {
    return { allowed: false, reason: FAILED_MESSAGE };
  }

  try {
    debugLogger.debug('Evaluating tool invocation guard', {
      callId: context.callId,
      toolName: context.toolName,
    });
    const decision = await guard({
      ...context,
      args: structuredClone(context.args),
      ...(context.invocationContext
        ? {
            invocationContext: Object.freeze({
              ...context.invocationContext,
            }),
          }
        : {}),
    });
    if (context.signal.aborted) {
      return { allowed: false, reason: FAILED_MESSAGE };
    }
    if (decision?.allowed === true) {
      return { allowed: true };
    }
    if (decision?.allowed === false) {
      return {
        allowed: false,
        reason:
          typeof decision.reason === 'string' && decision.reason.trim()
            ? decision.reason
            : DENIED_MESSAGE,
      };
    }
    debugLogger.debug(
      'Tool invocation guard returned an unrecognized decision; failing closed',
      decision,
    );
  } catch (error) {
    // A configured guard is an enforcement boundary. Provider and cloning
    // failures must deny the call instead of falling back to execution.
    //
    // 日本語
    // 設定された判定は実行の可否を決める境界です。プロバイダーや複製で失敗した場合は、実行に切り替えず呼び出しを拒否します。
    debugLogger.debug('Tool invocation guard evaluation failed', error);
  }

  return { allowed: false, reason: FAILED_MESSAGE };
}
