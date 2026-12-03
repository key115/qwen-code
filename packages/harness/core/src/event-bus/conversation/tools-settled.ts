/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// 1 ラウンド分のツール実行が完了（tool.settled）した後の処理 handleToolResults() を定義する。
// conversation-handler.ts の continueAfterTools()（kind: 'tool_results'）から呼ばれる。
// ツール結果を会話履歴に書き込み、「次のモデル要求に進む（ctx.request('tool_results')）」か
// 「ここでクエリを終える（ctx.finish()）」かを判断する。
// あわせて、スキル（Skill）がツール経由で指定したモデル／推論 effort の上書きを適用する（applySkillOverrides）。

import { createAttachmentMessage } from '../../attachments/factory.js';
import { parseReasoningEffortLevel } from '../../config/model-values.js';
import type { Message } from '../../protocol/transcript/message.js';
import type { ModelSelection } from '../../provider/model/modelSelection.js';
import { FatalRoutingError } from '../../routing/errors.js';
import {
  createPermissionDeniedSystemMessage,
  REPEATED_TOOL_CALL_TERMINAL_REASON,
} from '../../tool-executor/index.js';
import { toError } from '../../tools/abort-utils.js';
import { raceWithAbortSignal } from '../../utils/abort-race.js';
import { ModelNotFoundError } from '../../utils/httpErrors.js';
import { endModelRequestScope } from '../../model-request/request-scope.js';
import { runLogger } from '../../utils/runLogger.js';
import type { ModelPolicySelectContext } from '../../core/model-policy.js';
import { logLoopFinished, logToolResults } from '../../core/query-diagnostics.js';
import type { Terminal } from '../../core/query-event.js';
import { createContinuationState } from '../../core/query-runtime-state.js';
import { classifyStopFailureError } from '../../core/stream-errors.js';
import {
  resolveEffectiveContextWindow,
  resolveThinkingBudget,
} from '../llm/request-preparation.js';
import type { ConversationContext } from './context.js';
import { waitBeforeContinuation } from './model-settled.js';
import { createUserInterruptionMessage } from './presentation.js';

/** Writes tool results and decides between continuing and finishing. （ツール結果を書き込み、続行するか終了するかを決める） */
// 【補足】判断の順序（上から先に当てはまったもので終了／続行が決まる）:
// 1. ツール結果の contextModifier を適用（スキル有効化などでコンテキストを更新）
// 2. PostToolUse フックが continue:false を返していたら end_turn（hook_stopped）で終了
// 3. スキルのモデル／effort 上書きを適用し、権限拒否・ツール結果メッセージを出力して履歴に追加
// 4. ストリーム中断があり、続行不能（致命的中断・ツール中断・結果不明）ならエラー／中断で終了
// 5. ツール実行がユーザー中断されていたら abort（aborted_tools）で終了
// 6. 同じツール呼び出しの繰り返しを検出していたら専用の理由で終了
// 7. ツールが要求した補足メッセージを追加し、ツールが停止を要求していれば end_turn で終了
// 8. それ以外は、ツール結果を載せて次のモデル要求（'tool_results'）を出す
export async function handleToolResults(
  ctx: ConversationContext,
): Promise<void> {
  const { state } = ctx;
  const { input } = state;
  const options = input.params;
  const sid = input.sessionId;
  const { promptId } = options;
  const settled = state.flow.settled!;
  const { toolUseBlocks, interrupted, canonicalModelKey, nextTurnCount } =
    settled;
  const stateAfterAssistant = settled.stateAfterAssistant!;
  const streamRecoveryMessages = settled.streamRecoveryMessages;
  const summary = ctx.toolSummary();
  const {
    results: executeResults,
    toolResults,
    historyMessages: toolResultMessages,
    permissionDenials,
    hookStopAttachment,
  } = summary;
  // 【補足】`as` は型アサーション（Java のキャストに近いが実行時チェックは無い）。
  const terminalReason = summary.terminalReason as
    | Terminal['reason']
    | undefined;
  const deniedToolUseIds = new Set<string>(
    permissionDenials.map((denial) => denial.tool_use_id),
  );
  const toolSignal = state.control.toolSignal;
  const cancelSignal = state.control.abort.signal;

  logToolResults({
    sessionId: sid,
    promptId,
    loopId: settled.loopId,
    toolUseBlocks,
    toolResults,
    deniedToolUseIds,
  });
  logLoopFinished({
    sessionId: sid,
    promptId,
    loopId: settled.loopId,
    requestIndex: state.requestIndex,
    level: toolResults.some((result) => result.is_error) ? 'warn' : 'info',
    reason: 'continue_after_tool_results',
    data: {
      tool_use_count: toolUseBlocks.length,
      tool_result_count: toolResults.length,
      error_tool_result_count: toolResults.filter((result) => result.is_error)
        .length,
    },
  });

  // 【補足】ストリーム中断などで「実行されたか分からない」ツールがあるかどうか。
  // 結果不明のまま続行すると、副作用の重複などが起こりうるので終了側に倒す。
  const hasUnknownToolOutcomes = summary.hasUnknownOutcomes;

  // Tool results carry contextModifier entries (e.g. Skill activation); apply
  // them in model order so overrides and overlays persist across requests.
  // ツール結果は contextModifier（例: Skill の有効化）を持つことがある。モデルが呼んだ順に適用し、
  // 上書き設定やオーバーレイが以降のリクエストにも引き継がれるようにする。
  for (const result of executeResults) {
    const modifyContext = result.control.contextModifier;
    if (!modifyContext) continue;
    try {
      state.toolUseContext = modifyContext(state.toolUseContext);
    } catch (error) {
      if (!interrupted) throw error;
      // Preserve settled results before terminating on a post-tool failure.
      // ツール後処理の失敗で終了する前に、確定済みの結果は保持しておく
      // （ストリーム中断中なら例外を投げず、致命的中断として扱い直す）。
      settled.terminalInterruption = true;
      interrupted.failure.error = error;
      interrupted.failure.kind = 'terminal';
      break;
    }
  }
  if (interrupted && settled.terminalInterruption) {
    state.control.turnAbort.abort('Model stream interrupted');
  }

  // PostToolUse hooks with continue:false request a stop through an
  // attachment. A failed modifier may have partially changed the context;
  // preserve the failure and settled results without a normal stop.
  // continue:false を返した PostToolUse フックは、添付（attachment）を通して停止を要求する。
  // ただし modifier の失敗でコンテキストが中途半端に変わっている可能性がある場合は、
  // 通常の停止にはせず、失敗と確定済みの結果を保持する（後段のエラー終了に回す）。
  const stopAfterInterruptedTools =
    !!interrupted &&
    (settled.terminalInterruption ||
      toolSignal.aborted ||
      hasUnknownToolOutcomes);
  if (hookStopAttachment && !stopAfterInterruptedTools) {
    runLogger.log(
      `[AgentLoop] Hook stopped continuation: ${(hookStopAttachment as { message: string }).message}`,
    );
    for (const toolResultMessage of toolResultMessages) {
      ctx.emit(toolResultMessage);
    }
    if (interrupted) {
      for (const message of streamRecoveryMessages) ctx.emit(message);
      ctx.checkpointTurn([...toolResultMessages, ...streamRecoveryMessages]);
    }
    ctx.emit(createAttachmentMessage(hookStopAttachment));
    await ctx.finish({
      reason: 'end_turn',
      terminalDetail: 'hook_stopped',
      ...ctx.terminalBase(nextTurnCount),
    });
    return;
  }

  const skillModelOverrideError = stopAfterInterruptedTools
    ? undefined
    : await applySkillOverrides(ctx);

  // Reset response text: only the final turn's text matters for after-hook
  // 応答テキストをリセットする: 後処理フック（after-hook）に渡すのは最終ターンのテキストだけでよい。
  state.cumulativeResponseText = '';

  // Permission denial system events for SDK consumers.
  // SDK 利用者向けに、権限拒否（permission denial）のシステムイベントを出力する。
  for (const denial of permissionDenials) {
    ctx.emit(createPermissionDeniedSystemMessage(denial, sid));
  }
  for (const toolResultMessage of toolResultMessages) {
    ctx.emit(toolResultMessage);
  }
  if (skillModelOverrideError) {
    if (!interrupted) throw skillModelOverrideError;
    settled.terminalInterruption = true;
    interrupted.failure.error = skillModelOverrideError;
    interrupted.failure.kind = 'terminal';
  }
  const nextMessages: Message[] = [
    ...stateAfterAssistant.messages,
    ...toolResultMessages,
  ];
  // 【補足】ここで履歴に「アシスタント応答の後のツール結果」を書き込む。
  // nextMessages は後続の push でさらに追記される（同じ配列参照なので state.runtime にも反映される）。
  state.runtime = { ...stateAfterAssistant, messages: nextMessages };

  if (interrupted) {
    nextMessages.push(...streamRecoveryMessages);
    for (const message of streamRecoveryMessages) ctx.emit(message);
    ctx.checkpointTurn([...toolResultMessages, ...streamRecoveryMessages]);
    if (
      settled.terminalInterruption ||
      toolSignal.aborted ||
      hasUnknownToolOutcomes
    ) {
      await ctx.fireStopFailure(
        classifyStopFailureError(interrupted.failure.error),
        interrupted.failure.kind === 'refusal'
          ? {
              errorDetails: toError(interrupted.failure.error).message,
              lastAssistantMessage: settled.responseText || undefined,
            }
          : { errorDetails: String(interrupted.failure.error) },
        canonicalModelKey,
      );
      await ctx.finish({
        reason:
          interrupted.failure.kind === 'abort' || cancelSignal.aborted
            ? 'abort'
            : 'error',
        ...(interrupted.failure.kind === 'refusal'
          ? { modelStopReason: 'refusal' as const }
          : {}),
        error: toError(interrupted.failure.error),
        ...ctx.terminalBase(nextTurnCount),
      });
      return;
    }
  }

  // 【補足】ツール実行中にユーザーが中断した場合。中断メッセージを出してから abort で終了する。
  if (toolSignal.aborted) {
    ctx.emit(createUserInterruptionMessage({ toolUse: true }));
    await ctx.finish({
      reason: 'abort',
      abortKind: 'aborted_tools',
      ...ctx.terminalBase(nextTurnCount),
    });
    return;
  }

  if (terminalReason === REPEATED_TOOL_CALL_TERMINAL_REASON) {
    await ctx.finish({
      reason: REPEATED_TOOL_CALL_TERMINAL_REASON,
      ...ctx.terminalBase(nextTurnCount),
    });
    return;
  }

  // Supplementary messages requested by tools.
  // ツールが要求した補足メッセージを出力し、次のリクエスト用の履歴にも加える。
  for (const result of executeResults) {
    for (const supplementaryMessage of result.supplementaryMessages) {
      ctx.emit(supplementaryMessage);
      nextMessages.push(supplementaryMessage);
    }
  }

  if (executeResults.some((result) => result.control.stopRequested)) {
    runLogger.log('[AgentLoop] Tool stopped continuation');
    await ctx.finish({
      reason: 'end_turn',
      ...ctx.terminalBase(nextTurnCount),
    });
    return;
  }

  // 【補足】回復可能なストリーム中断の場合、続行前に待機（バックオフ）する。
  // 待機中に中断などで終了した場合は true が返るので、ここで抜ける。
  if (interrupted) {
    if (await waitBeforeContinuation(ctx, interrupted.failure.error)) return;
  }

  // The next request carries the tool results; inter-turn input is drained
  // while it is prepared.
  // 次のリクエストはツール結果を運ぶ。ターン間に入力されたユーザー入力は、
  // そのリクエストを準備する間に取り込まれる（drain される）。
  // 【補足】出力トークン上限の一時的な上書きやリカバリー回数はここでリセットする。
  state.runtime = createContinuationState(
    stateAfterAssistant,
    {
      messages: nextMessages,
      pendingUserMessageUuid: undefined,
      stopHookActive: stateAfterAssistant.stopHookActive,
      maxOutputTokensOverride: undefined,
      maxOutputTokensRecoveryCount: 0,
    },
    { reason: 'next_turn' },
  );
  await ctx.request('tool_results');
}

/** Honors Skill model and effort overrides for the following requests. （以降のリクエストで、Skill が指定したモデルと effort の上書きを反映する） */
// 【補足】Skill ツールが有効化されると、toolUseContext.skillOverrides に
// 「このスキルではこのモデル／この推論強度（effort）を使う」という指定が入る。
// - model: モデルポリシー経由で選択し直し、システムプロンプト・思考予算・コンテキストウィンドウも再計算する。
//   失敗した場合は Error を返す（呼び出し側が throw するか、中断扱いにするかを決める）。
// - effort: 思考予算（thinking budget）だけを再計算する。
// 戻り値: モデル上書きに失敗したときのエラー、成功時は undefined。
async function applySkillOverrides(
  ctx: ConversationContext,
): Promise<Error | undefined> {
  const { state } = ctx;
  const { input } = state;
  const options = input.params;
  const model = state.model!;
  const overrides = state.toolUseContext.skillOverrides;
  const manager = input.config.getModelProviderManager();
  const selectInput = input.selectInput;
  const signal = state.control.abort.signal;
  const agentId = options.isSubagent
    ? (options.agentId ?? options.promptId)
    : undefined;
  let skillModelOverrideError: Error | undefined;

  if (
    overrides?.model &&
    overrides.model !== model.key &&
    overrides.model !== model.selectedSkillModel
  ) {
    const nextModel = overrides.model;
    try {
      // 【補足】末尾の `satisfies` は「この型に適合しているか」をコンパイル時に検査しつつ、
      // 変数の型自体はリテラルの具体的な型のまま残す TypeScript の構文。
      const skillInput = {
        purpose: selectInput.purpose,
        overrideSelection: selectInput.overrideSelection,
        ...(selectInput.workdirs ? { workdirs: selectInput.workdirs } : {}),
        parentSelection: options.parentSelection,
        modelResolution: model.resolution,
        adjustment: { kind: 'skill-model', key: nextModel },
        policyPurpose: selectInput.policyPurpose,
        signal,
        request: {
          sessionId: input.sessionId,
          turnIndex: state.requestIndex,
          agentId,
          agentType: options.isSubagent ? options.agentType : undefined,
          cumulativeUsage: state.usage,
        },
      } satisfies ModelPolicySelectContext;
      const skillSelection = await manager.select(skillInput);
      const skillResolution: ModelSelection = {
        model: skillSelection.model,
        config: skillSelection.config,
      };
      model.policyLabels = skillSelection.policy?.labels ?? model.policyLabels;
      model.selectionSource = skillSelection.policy?.overridden
        ? 'sdk-policy'
        : 'explicit';
      runLogger.log(
        `[AgentLoop] Skill model override: ${model.key} → ${skillResolution.model.key}`,
      );
      if (skillResolution.model.key !== model.key) {
        if (state.lifecycle) {
          // Provider-owned queue leases are released by the request scope.
          // プロバイダー側のキューのリース（同時実行枠）は、リクエストスコープの終了で解放される。
          // 【補足】モデルが変わるので、旧モデル用に確保した枠をここで返す。
          void endModelRequestScope(input.sessionId, state.lifecycle.requestSetId);
        }
        model.key = skillResolution.model.key;
        input.queryEndState.model = model.key;
      }
      model.resolution = skillResolution;
      if (
        options.resolveSystemPrompt &&
        model.promptResult?.source === 'default'
      ) {
        model.promptResult = await options.resolveSystemPrompt(
          model.key,
          skillResolution.model,
        );
        model.systemPrompt = model.promptResult.blocks;
      }
      model.thinkingBudget = resolveThinkingBudget(model);
      model.contextWindow = resolveEffectiveContextWindow(state, model);
      model.selectedSkillModel = nextModel;
    } catch (error) {
      // 【補足】モデルポリシー未設定の環境で「モデルが見つからない」系のエラーなら、
      // ユーザー向けに分かりやすいメッセージの ModelNotFoundError に置き換える。
      skillModelOverrideError =
        !input.config.getModelPolicy &&
        (error instanceof ModelNotFoundError ||
          error instanceof FatalRoutingError)
          ? new ModelNotFoundError(
              `Skill model "${nextModel}" is not available in the current model list. Load the model through the model list before activating the Skill.`,
            )
          : toError(error);
    }
  }

  if (!skillModelOverrideError && overrides?.effort) {
    const skillEffort = parseReasoningEffortLevel(overrides.effort);
    if (skillEffort !== undefined) {
      // 【補足】raceWithAbortSignal: 選択処理と中断シグナルを競争させ、中断されたら待たずに抜ける。
      model.resolution = await raceWithAbortSignal(
        manager.select({
          purpose: selectInput.purpose,
          overrideSelection: selectInput.overrideSelection,
          ...(selectInput.workdirs ? { workdirs: selectInput.workdirs } : {}),
          modelResolution: model.resolution,
          adjustment: { kind: 'skill-effort', effort: skillEffort },
          request: {
            sessionId: input.sessionId,
            turnIndex: state.requestIndex,
            agentId,
          },
          signal,
        }),
        signal,
      );
      const previousBudget = model.thinkingBudget;
      model.thinkingBudget = resolveThinkingBudget(model);
      runLogger.log(
        `[AgentLoop] Skill effort override: ${previousBudget} → ${model.thinkingBudget}`,
      );
    }
  }
  return skillModelOverrideError;
}
