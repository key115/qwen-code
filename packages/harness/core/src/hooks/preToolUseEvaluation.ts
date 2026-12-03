/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import type { AnyDeclarativeTool, AnyToolInvocation } from '../tools/tools.js';
import type { ToolCallRequestInfo } from '../tool-executor/types.js';
import type { ToolUseContext } from '../tools/tool-types.js';
import { extractMcpContext } from '../core/coreToolHookTriggers.js';
import {
  PreToolUseHookOutput,
  type HookDecision,
  formatBlockingAttribution,
} from './types.js';
import { ToolErrorType } from '../tools/tool-error.js';
import type { HookAttachment } from '../attachments/types.js';
import { EMPTY_SUCCESS_HOOK_RESULT } from './hookAggregator.js';
import { buildSkillHookContext } from '../skills/skillHookContext.js';

// 【補足】このファイルの役割: ツール実行直前の PreToolUse フックを発火し、その結果を
// 「続行（continue）」か「エラーで中止（error）」かの判定結果 HookEvaluationResult に変換する。
// 呼び出し元: tool-executor/streaming/pre-execution-gate.ts（ツール実行前の関門）。
// フックができること: 実行の停止、ブロック（拒否）、許可/確認（ask）の指示、ツール引数の書き換え、
// モデルへ追加コンテキストを渡すこと。ここで得た hookDecision は後段の権限（permission）判定に影響する。

// 【補足】Extract<U, 'a' | 'b'> はユニオン型 U から指定した型だけを取り出すユーティリティ型。
/** Subset of HookDecision values relevant for tool-permission decisions. （HookDecision のうち、ツール権限の判定に関係する値だけを抜き出したもの） */
type ToolHookDecision = Extract<HookDecision, 'allow' | 'ask' | 'deny'>;

// 【補足】判別可能なユニオン型（discriminated union）。status の値で 'continue' / 'error' のどちらの形かが決まり、
// `if (r.status === 'error')` と書くと TypeScript がその分岐内で error プロパティの存在を保証する
// （Java の sealed interface + パターンマッチに近い）。
export type HookEvaluationResult =
  | {
      status: 'continue';
      hookDecision?: ToolHookDecision;
      hookSystemMessage?: string;
      modifiedArgs?: Record<string, unknown>;
      newInvocation?: AnyToolInvocation;
      additionalContext?: string;
      /** Prebuilt hook attachments to push into pendingHookAttachments. （pendingHookAttachments に積むための、組み立て済みのフック添付情報） */
      pendingAttachments?: HookAttachment[];
    }
  | {
      status: 'error';
      error: Error;
      errorType: ToolErrorType;
    };

// 【補足】処理の流れ:
// 1. フックシステムが無ければ何もせず continue。
// 2. ツール引数のコピー、MCP ツールの場合のサーバー情報、Skill ツールの場合のスキル情報を用意して
//    PreToolUse イベントを発火する（複数フックの結果は集約済み）。
// 3. 出力が無ければ continue（添付情報だけは引き継ぐ）。
// 4. 「実行停止」→ STOP_EXECUTION、「ブロック」→ POLICY_VIOLATION のエラーとして返す。
// 5. ask / allow の判定を取り出し、引数の書き換えがあれば tool.build() で再検証して新しい invocation を作る。
// 6. 追加コンテキストなどをまとめて continue で返す。
export async function evaluatePreToolUseHook(
  config: Config,
  tool: AnyDeclarativeTool,
  request: ToolCallRequestInfo,
  invocation: AnyToolInvocation,
  signal?: AbortSignal,
  model?: string,
  context?: ToolUseContext,
): Promise<HookEvaluationResult> {
  const hookSystem = config.getHookSystem();
  if (!hookSystem) {
    return { status: 'continue' };
  }

  const params = invocation.params || {};
  const toolInput: Record<string, unknown> = { ...params };
  const mcpContext = extractMcpContext(invocation, config);
  const skillContext =
    request.name === 'Skill'
      ? buildSkillHookContext(
        config,
        toolInput,
        'model_tool'
      )
      : undefined;

  // 在可变上下文中保存选定目标，后续桥接时继续透传，避免执行时补写冻结对象。
  // （中国語コメントの訳）選ばれた対象（スキル）を可変のコンテキストに保存しておき、後続の橋渡し処理でも
  // そのまま引き継げるようにする。実行時に凍結（freeze）済みオブジェクトへ後から書き込むのを避けるため。
  if (context && skillContext) context.skillHookContext = skillContext;

  const aggregatedResult =
    (await hookSystem.firePreToolUseEvent(
      request.name,
      toolInput,
      request.callId,
      mcpContext,
      request.originalRequestName,
      signal,
      model,
      ...(skillContext ? ([skillContext] as const) : []),
    )) ?? EMPTY_SUCCESS_HOOK_RESULT;

  const beforeOutput = aggregatedResult.finalOutput as
    | PreToolUseHookOutput
    | undefined;

  if (!beforeOutput) {
    return {
      status: 'continue',
      ...(aggregatedResult.pendingAttachments?.length
        ? { pendingAttachments: aggregatedResult.pendingAttachments }
        : {}),
    };
  }

  if (beforeOutput.shouldStopExecution()) {
    return {
      status: 'error',
      error: new Error(
        `Agent execution stopped by hook: ${beforeOutput.getEffectiveReason()}`,
      ),
      errorType: ToolErrorType.STOP_EXECUTION,
    };
  }

  const blockingError = beforeOutput.getBlockingError();
  if (blockingError?.blocked) {
    const attribution = formatBlockingAttribution(blockingError);
    return {
      status: 'error',
      error: new Error(`${attribution}: ${blockingError.reason}`),
      errorType: ToolErrorType.POLICY_VIOLATION,
    };
  }

  let hookDecision: ToolHookDecision | undefined;
  let hookSystemMessage: string | undefined;

  if (beforeOutput.isAskDecision()) {
    hookDecision = 'ask';
    hookSystemMessage = beforeOutput.reason;
  } else if (beforeOutput.decision === 'allow') {
    // Hook explicitly allowed the tool — this should override
    // the permission pipeline's deny decision downstream.
    // フックがツールを明示的に許可した。後段の権限パイプライン（permission pipeline）の
    // deny 判定よりもこちらを優先させるべきである。
    hookDecision = 'allow';
  }

  let modifiedArgs: Record<string, unknown> | undefined;
  let newInvocation: AnyToolInvocation | undefined;

  if (beforeOutput instanceof PreToolUseHookOutput) {
    const modifiedInput = beforeOutput.getModifiedToolInput();
    if (modifiedInput) {
      modifiedArgs = modifiedInput;

      // Hook 改写参数后重新解析归属，同时保留用户最初请求的 Skill 名称。
      // （中国語コメントの訳）フックが引数を書き換えた後で対象スキルを解決し直す。
      // その際、ユーザー（モデル）が最初に要求した Skill 名は保持する。
      if (context && skillContext)
        context.skillHookContext = buildSkillHookContext(
          config,
          modifiedArgs,
          'model_tool',
          skillContext.requested_skill_name,
        );
      // 【補足】書き換え後の引数でツール呼び出しを組み立て直し、スキーマ検証も通す。失敗すれば INVALID_TOOL_PARAMS。
      try {
        newInvocation = tool.build(
          modifiedArgs,
          context
        );
      } catch (error) {
        return {
          status: 'error',
          error: new Error(
            `Tool parameter modification by hook failed validation: ${error instanceof Error ? error.message : String(error)}`,
          ),
          errorType: ToolErrorType.INVALID_TOOL_PARAMS,
        };
      }
    }
  }

  const additionalContext = beforeOutput.getAdditionalContext();

  return {
    status: 'continue',
    hookDecision,
    hookSystemMessage,
    modifiedArgs,
    newInvocation,
    additionalContext,
    ...(aggregatedResult.pendingAttachments?.length
      ? { pendingAttachments: aggregatedResult.pendingAttachments }
      : {}),
  };
}
