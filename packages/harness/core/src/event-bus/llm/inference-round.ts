/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { captureMcpToolIdentity } from '../../mcp/tools/mcp-tool-history.js';
import { withConversationMetering } from '../../usage/conversation-metering.js';
import { mergeModelRequestProgress } from '../../model-request/request-scope.js';
import type { ModelRequestOutcome } from '../../model-request/types.js';
import { createAssistantMessage } from '../../protocol/transcript/conversions.js';
import type { AssistantMessage } from '../../protocol/transcript/message.js';
import type { ModelToolUseBlock } from '../../provider/event/modelCompleteEvent.js';
import { applyBusinessSubTask } from '../../qoder/business-info.js';
import { runLogger } from '../../utils/runLogger.js';
import { projectModelUsage } from '../../core/model-response-to-query-event.js';
import { logToolRequested } from '../../core/query-diagnostics.js';
import { resolveSubagentBusinessSubTask } from '../../core/subagent-business-subtask.js';
import type {
  LlmRoundContext,
  AssembledRequest,
} from './request-preparation.js';
import {
  buildModelPrompt,
  streamProviderRequest,
  taskIdForQuerySource,
} from '../../core/model-request-execution.js';
import { sessionStatsService } from '../../services/session-stats.js';
import {
  runModelWithTurnHooks,
  withSubagentBusinessSubTask,
} from './inference.js';
import {
  createEventLoopYieldBudget,
  yieldToEventLoop,
} from '../handler-support.js';

// 【補足】このファイルの役割:
// LlmHandler（llm-handler.ts の runRound()）から呼ばれ、準備済みのリクエスト（AssembledRequest）を
// 実際にモデルプロバイダーへ送り、ストリーミング応答を最後まで読み切る「推論 1 回分」の処理。
// 主な仕事:
//   1. 課金・分析用のラベル（business / taskId / policyLabels）を決めてリクエストを組み立てる
//   2. streamProviderRequest()（core/model-request-execution.ts）を、使用量計測（metering）と
//      ターンフック（inference.ts の runModelWithTurnHooks）で包んで実行する
//   3. 受信イベントを ctx.emit() で利用者へ流しつつ、ツール呼び出しブロックが届いた時点で
//      dispatchToolUse()（= llm.tool_use イベントの発行）を呼び、ToolHandler に早期実行させる
//   4. 完了・中断・エラーを InferenceResult にまとめて返す（例外は投げない）

// 【補足】推論 1 回の結果。outcome は判別可能ユニオン:
// complete=正常完了、interrupted=途中で切れた（受信済み部分あり）、error=例外（要求自体の失敗）。
// Extract<Union, 条件> は「ユニオン型から条件に合う型だけを取り出す」TypeScript のユーティリティ型。
export interface InferenceResult {
  outcome:
    | {
        kind: 'complete';
        value: Extract<ModelRequestOutcome, { kind: 'complete' }>;
      }
    | {
        kind: 'interrupted';
        value: Extract<ModelRequestOutcome, { kind: 'interrupted' }>;
      }
    | { kind: 'error'; error: unknown };
  dispatchedToolUseBlocks: ModelToolUseBlock[];
  /** Assistant parts of the dispatched tools, for failures that keep them. （実行開始済みツールのアシスタントメッセージ部分。失敗時もそれらを残すために使う） */
  dispatchedAssistantMessages: AssistantMessage[];
  iterationHadThought: boolean;
}

// 【補足】ツール呼び出しブロックを受信したときに呼ぶコールバックの型（関数型インターフェース）。
// llm-handler.ts では llm.tool_use イベントを発行する関数が渡される。
export interface ToolUseDispatcher {
  (
    block: ModelToolUseBlock,
    responseId: string,
    assistantMessageUuid?: string,
  ): void;
}

// 【補足】推論本体。try/catch で全例外を捕まえ、{ kind: 'error' } として返す。
// これにより呼び出し元（llm-handler.ts）は例外処理なしで結果を分類できる。
export async function runInference(
  ctx: LlmRoundContext,
  assembled: AssembledRequest,
  dispatchToolUse: ToolUseDispatcher,
): Promise<InferenceResult> {
  const { state, signal } = ctx;
  const { input } = state;
  const options = input.params;
  const lifecycle = state.lifecycle!;
  const sid = input.sessionId;
  const promptId = options.promptId;
  const { model, conversation, modelRequestId, responseGroupId } = assembled;
  const isSubagent = options.isSubagent;
  const requestIndex = ctx.round.requestIndex;
  const dispatchedToolUseBlocks: ModelToolUseBlock[] = [];
  const dispatchedAssistantMessages: AssistantMessage[] = [];
  let iterationHadThought = false;

  try {
    const requestPolicyLabels = withSubagentBusinessSubTask(
      model.policyLabels,
      isSubagent
        ? resolveSubagentBusinessSubTask(options.agentType)
        : undefined,
    );
    let requestBusiness = lifecycle.businessInfo
      ? applyBusinessSubTask(
          lifecycle.businessInfo,
          options.querySource,
          requestPolicyLabels?.subTask,
        )
      : undefined;
    // 【補足】メイン会話のセキュリティスキャン業務は、サブタスク名も 'sec_scan' に固定する。
    if (!isSubagent && requestBusiness?.type === 'sec_scan') {
      requestBusiness = { ...requestBusiness, sub_task: 'sec_scan' };
    }
    const taskId =
      taskIdForQuerySource(options.querySource) ??
      (requestBusiness?.type === 'sec_scan' ? requestBusiness.type : undefined);
    const patches =
      isSubagent === true ? undefined : options.modelRequestPatches;
    const workdirs = input.selectInput.workdirs;
    // 单轮请求在这里完成装配，之后原样交给 Provider。
    // （訳）1 回分のリクエストはここで組み立てを完了し、以後はそのままプロバイダー（Provider）に渡す。
    // 【補足】prompt=システムプロンプト・メッセージ・ツール定義を各プロバイダー形式に変換したもの、
    // control.signal=中断用シグナル、qoder=セッション ID・リクエスト ID・業務情報などの付帯情報（ヘッダー等に載る）。
    const request = {
      resolution: model.resolution,
      prompt: buildModelPrompt(model.resolution, {
        system: model.systemPrompt,
        messages: conversation.messages,
        tools: assembled.toolSchemas,
        toolChoice: options.toolChoice,
        skipCacheWrite: options.skipCacheWrite,
      }),
      control: { signal },
      qoder: {
        identity: {
          sessionId: sid,
          sourceSessionId: options.sourceSessionId,
          requestSetId: lifecycle.requestSetId,
          requestId: modelRequestId,
        },
        ...(workdirs ? { workdirs } : {}),
        taskRouting: { taskId, policyTaskId: requestPolicyLabels?.taskId },
        ...(options.customContext !== undefined
          ? { customContext: options.customContext }
          : {}),
        ...(assembled.extraHeaders !== undefined
          ? { extraHeaders: assembled.extraHeaders }
          : {}),
        ...(patches && Object.keys(patches).length > 0 ? { patches } : {}),
        ...(requestBusiness !== undefined ? { business: requestBusiness } : {}),
      },
    };
    // 【補足】ターン完了チェックポイント（parentTurn）にも同じルーティング情報を記録し、
    // 後でこのリクエストを再現・継続するときに同じ条件で送れるようにする。
    if (assembled.parentTurn) {
      assembled.parentTurn.taskRouting = { ...request.qoder.taskRouting };
      assembled.parentTurn.businessInfo = requestBusiness;
    }
    // 【補足】診断・計測用の情報。ログ出力や、利用者から渡された完了/観測コールバックの呼び出しに使われる。
    const diagnostic = {
      loopId: assembled.loopId,
      requestIndex,
      requestMessageCount: conversation.messages.length,
      toolSchemaCount: assembled.toolSchemas.length,
      taskId: lifecycle.requestSetId,
      isSubagent: isSubagent === true,
      requestMessagesBuildDurationMs: assembled.requestMessagesBuildDurationMs,
      userMessageTiming:
        !isSubagent && options.userMessageSubmittedAtMs !== undefined
          ? {
              submittedAtMs: options.userMessageSubmittedAtMs,
              preparation: options.requestPreparationTiming,
              extra: options.extra,
            }
          : undefined,
      turnTiming: !isSubagent
        ? options.requestPreparationTiming?.turn
        : undefined,
      onCompleted: options.onModelRequestCompleted,
      onFinished: options.onModelRequestFinished,
      onObservation: options.onModelRequestObservation,
    };
    // 【補足】ストリームの多重ラッピング（外側から順に）:
    //   mergeModelRequestProgress … リクエストの進捗イベントを合流させる
    //   runModelWithTurnHooks     … ターンフックを通す（inference.ts）
    //   withConversationMetering  … 会話の使用量計測。role はメイン会話/サブエージェントのときだけ付ける
    //   streamProviderRequest     … 実際のプロバイダー呼び出し
    // gen は AsyncGenerator で、next() を呼ぶたびに次のイベントを受け取る。
    const gen = mergeModelRequestProgress(
      {
        sessionId: sid,
        requestSetId: lifecycle.requestSetId,
        requestId: modelRequestId,
      },
      runModelWithTurnHooks(
        input.turn,
        request,
        diagnostic.requestMessageCount,
        () =>
          withConversationMetering(
            {
              owner: input.config.getBuiltinSessionContext(),
              sessionId: sid,
              businessId: lifecycle.businessInfo?.id,
              role: (
                isSubagent
                  ? input.selectInput.purpose === 'task'
                  : input.selectInput.purpose === 'main' &&
                    options.preProjectedMessages === undefined
              )
                ? isSubagent
                  ? 'subagent'
                  : 'main'
                : undefined,
            },
            () =>
              streamProviderRequest(input.config, request, {
                diagnostic,
                // Only the foreground conversation owns the session context meter.
                // セッションのコンテキスト使用量メーターを更新するのは、前面の会話（メイン会話）だけ。
                onMainPromptTokenCount:
                  !diagnostic.isSubagent &&
                  options.querySource !== 'side_question'
                    ? (count) =>
                        sessionStatsService.setLastPromptTokenCount(count)
                    : undefined,
              }),
          ),
      ),
    );

    // 【補足】ストリーム読み取りループ。1 イベントずつ:
    //   1. ツール呼び出しブロックなら MCP ツールの識別情報を付ける
    //   2. ctx.emit() で利用者へ出力（query.output）
    //   3. thinking の差分が来たら「思考あり」を記録
    //   4. ブロック完成やテキスト差分のたびにイベントループへ譲り、それ以外は時間予算（8ms）で譲る
    //   5. ツール呼び出しブロックなら、ストリームの残りを待たずにツール実行を開始（dispatch）
    let requestStreamDone = false;
    const yieldIfNeeded = createEventLoopYieldBudget();
    try {
      for (;;) {
        const iterResult = await gen.next();
        if (iterResult.done) {
          requestStreamDone = true;
          const outcome = iterResult.value;
          return {
            outcome:
              outcome.kind === 'interrupted'
                ? { kind: 'interrupted', value: outcome }
                : { kind: 'complete', value: outcome },
            dispatchedToolUseBlocks,
            dispatchedAssistantMessages,
            iterationHadThought,
          };
        }
        const event = iterResult.value;
        const toolBlock =
          event.type === 'assistant_block' &&
          event.message.blocks[0]?.type === 'tool_use'
            ? event.message.blocks[0]
            : undefined;
        if (event.type === 'assistant_block' && toolBlock) {
          const identity = captureMcpToolIdentity(
            toolBlock,
            input.config,
            assembled.capturedMcpIdentities,
          );
          if (identity) event.mcpToolIdentities = { [toolBlock.id]: identity };
        }
        ctx.emit(event);
        if (
          event.type === 'stream_event' &&
          event.event.type === 'content_block_delta' &&
          event.event.delta.type === 'thinking_delta'
        ) {
          iterationHadThought = true;
        }
        const pause =
          event.type === 'assistant_block' ||
          (event.type === 'stream_event' &&
            event.event.type === 'content_block_delta')
            ? yieldToEventLoop()
            : yieldIfNeeded();
        if (pause) await pause;
        if (event.type === 'assistant_block' && toolBlock && !signal.aborted) {
          logToolRequested({
            sessionId: sid,
            promptId,
            loopId: assembled.loopId,
            block: toolBlock,
          });
          // The block is delivered first; execution then overlaps the rest
          // of the model stream.
          // ブロックを先に利用者へ届け、その後のツール実行はモデルストリームの残りの受信と並行して進む。
          // 【補足】モデルが後続のテキストやツール呼び出しを出力している間にツールを動かせるので、
          // 全体の待ち時間が短くなる。toolExecutor が無い（ツール実行を外部に任せる）場合は dispatch しない。
          if (options.toolExecutor) {
            const blockRequestId = event.requestId ?? modelRequestId;
            const streamedAssistant = createAssistantMessage(
              { ...event.message, stopReason: undefined },
              event.requestId,
              event.mcpToolIdentities,
              projectModelUsage(event.message.usage, blockRequestId),
              responseGroupId,
            );
            dispatchToolUse(toolBlock, blockRequestId, streamedAssistant.uuid);
            runLogger.log(
              `[AgentLoop] Streaming: dispatched tool_use block "${toolBlock.name}" (id=${toolBlock.id})`,
            );
            dispatchedToolUseBlocks.push(toolBlock);
            dispatchedAssistantMessages.push(streamedAssistant);
          }
        }
      }
    } finally {
      // 【補足】例外や中断でループを抜けた場合は、下流のストリーム（HTTP 接続など）を明示的に閉じる。
      if (!requestStreamDone) {
        try {
          await gen.return(undefined as never);
        } catch (error) {
          runLogger.debug('[AgentLoop] Failed to close model request:', error);
        }
      }
    }
  } catch (error) {
    return {
      outcome: { kind: 'error', error },
      dispatchedToolUseBlocks,
      dispatchedAssistantMessages,
      iterationHadThought,
    };
  }
}
