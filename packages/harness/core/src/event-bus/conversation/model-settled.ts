/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// モデル要求 1 回分の結果（llm.settled）を受けて、Conversation が次に何をするかを決める中核ロジック。
// conversation-handler.ts の dispatch() から handleLlmSettled() が呼ばれ、大きく 2 系統に分かれる:
// - handleFailedRequest(): 要求自体が失敗（中断・コンテキスト上限・プロンプト長超過 PTL・通信エラー等）
//   → 回復リクエスト（'ptl' / 'reactive_compact'）を出すか、エラー／中断で終了する。
// - handleResponse(): 応答を受け取れた（完了または途中中断）
//   → 出力上限での打ち切り・ツール引数の破損（malformed）・拒否（refusal）・ストリーム中断などの回復判断、
//     ツール呼び出しがあればツール完了待ち、無ければ Stop フックを経てターン終了。
// ツール完了を待つ必要があるときは ctx.afterTools() で「続き」を予約し、
// conversation-handler.ts の continueAfterTools() がツール完了後にそれを実行する。

import { isPromptTooLongError } from '../../compression-v2/ptl-retry.js';
import { createAttachmentMessage } from '../../attachments/factory.js';
import { addAnthropicUsage } from '../../protocol/provider/usage-converter.js';
import {
  createAssistantAPIErrorMessage,
  createSystemMessage,
} from '../../protocol/transcript/conversions.js';
import { nextRetryDelay } from '../../utils/backoff.js';
import { delay } from '../../utils/delay.js';
import { getAssistantTextBlocks } from '../../protocol/transcript/message-utils.js';
import { findModelInferenceError } from '../../provider/modelInferenceError.js';

import { toError } from '../../tools/abort-utils.js';
import { getErrorStatus } from '../../utils/httpErrors.js';
import { getResultErrorCode } from '../../utils/resultErrorCode.js';
import { runLogger } from '../../utils/runLogger.js';
import { businessInfoContext } from '../../utils/sessionIdContext.js';
import {
  isMalformedToolUseRetryDisabled,
  MalformedToolUseError,
  MalformedToolUseExhaustedError,
} from '../../core/malformed-tool-use.js';
import { MaxOutputTokensError } from '../../core/max-output-tokens.js';
import { logLoopFinished, makeLoopId } from '../../core/query-diagnostics.js';
import { CONTENT_FILTERED_MESSAGE } from '../../core/query-event.js';
import { resolveHookAfterResult } from '../../core/query-hook-continuation.js';
import {
  buildMalformedToolUseRecoveryState,
  buildMaxOutputTokensEscalationState,
  buildMaxOutputTokensRecoveryState,
  buildPromptTooLongRecoveryState,
  shouldRecoverFromMaxOutputTokens,
} from '../../core/query-recovery.js';
import {
  createContinuationState,
  getPendingUserMessage,
  type QueryRuntimeState,
} from '../../core/query-runtime-state.js';
import { classifyStopFailureError } from '../../core/stream-errors.js';
import { TOOL_STREAM_RECOVERY_LIMIT } from '../../core/tool-stream-settlement.js';
import { servesCustomProvider } from '../llm/request-preparation.js';
import { attributeSessionRoute } from '../llm/result-assembly.js';
import type {
  ModelResult,
  QueryRound,
  QueryState,
  SettledRound,
} from '../state.js';
import type { ConversationContext } from './context.js';
import {
  buildModelRequestErrorNotification,
  buildStreamRecoveryMessages,
  createModelRefusalError,
  createUserInterruptionMessage,
  getModelRequestIds,
  modelErrorForTranscript,
} from './presentation.js';

/** Writes what request preparation changed; called for every settled round. （リクエスト準備で変わった内容を書き戻す。確定したすべてのラウンドで呼ばれる） */
// 【補足】Llm ハンドラーは QueryState に直接書かず、結果（prepared）を round.modelResult に入れて返す。
// 書き込み担当の Conversation がここで state に反映する（「書き手は 1 人」という設計を守るため）。
// requestSent が true（実際に API に送った）場合だけ、requestIndex 等を進める。
export function writePrepared(state: QueryState, round: QueryRound): void {
  const result = round.modelResult!;
  const { prepared } = result;
  state.runtime = prepared.runtime;
  state.sessionContextReason = prepared.sessionContextReason;
  if (prepared.model ?? round.selection) {
    state.model = prepared.model ?? round.selection;
  }
  state.task.trigger ??= round.taskTrigger;
  if (prepared.requestSent) {
    state.requestIndex = round.requestIndex;
    state.lastRequestPrefixMessages = prepared.requestPrefixMessages;
    if (round.dispatch) state.toolUseContext = round.dispatch.toolUseContext;
  }
}

// 【補足】ツール完了（tool.settled）を待つ必要があるか。ツール実行器（toolExecutor）があり、
// かつ応答にツール呼び出しが含まれる（または既に実行器へ投入済み）場合に true。
export function needsToolSettlement(
  state: QueryState,
  result: ModelResult,
): boolean {
  return (
    state.input.params.toolExecutor !== undefined &&
    (result.dispatchedToolUseBlocks.length > 0 ||
      result.toolUseBlocks.length > 0)
  );
}

// 【補足】llm.settled の入口。'max_tokens_escalatable'（出力上限超過だが上限を引き上げて再試行できる）は
// 失敗ではなく応答として handleResponse() 側で扱う。
export async function handleLlmSettled(
  ctx: ConversationContext,
  round: QueryRound,
): Promise<void> {
  const result = round.modelResult!;
  if (
    result.outcome === 'failed' &&
    result.failure !== 'max_tokens_escalatable'
  ) {
    await handleFailedRequest(ctx, round, result);
    return;
  }
  await handleResponse(ctx, round, result);
}

// 【補足】ツール完了後の続き（tools-settled.ts など）が必要とする情報を 1 つにまとめた SettledRound を作る。
// state.flow.settled に保存され、ラウンドをまたがずに参照される。
function settledRound(
  state: QueryState,
  round: QueryRound,
  result: ModelResult,
): SettledRound {
  return {
    round,
    result,
    modelMessage: result.modelMessage,
    usage: result.usage,
    toolUseBlocks: result.toolUseBlocks,
    assistantMessages: result.assistantMessages,
    responseText: result.responseText,
    interrupted: result.interrupted,
    terminalInterruption: result.terminalInterruption,
    canonicalModelKey:
      result.prepared.canonicalModelKey ?? state.model?.key ?? '',
    modelRequestId: result.prepared.modelRequestId,
    nextTurnCount: result.prepared.nextTurnCount,
    loopId: makeLoopId(state.input.params.promptId, state.requestIndex),
    streamRecoveryMessages: [],
  };
}

// 【補足】モデル要求が失敗したときの分岐:
// - aborted_before_request: 送信前にユーザーが中断 → 中断メッセージを出して abort 終了
// - context_limit: コンテキストウィンドウ上限 → API エラーメッセージを記録し、StopFailure フックを発火して error 終了
// - reactive_compact_failed: 失敗時の緊急圧縮も失敗 → 通常のエラー処理へ
// - aborted: ストリーム中の中断 → 受信済みのアシスタント出力を出してから終了（ツールがあれば片付け後）
// - それ以外: プロンプト長超過（PTL）なら回復を試み、ダメなら handleRequestError() へ
async function handleFailedRequest(
  ctx: ConversationContext,
  round: QueryRound,
  result: ModelResult,
): Promise<void> {
  const { state } = ctx;
  const { input } = state;
  const options = input.params;
  const settled = settledRound(state, round, result);
  state.flow.settled = settled;
  const { nextTurnCount } = settled;
  const needsTools = needsToolSettlement(state, result);

  switch (result.failure) {
    case 'aborted_before_request':
      ctx.emit(createUserInterruptionMessage());
      await ctx.finish({
        reason: 'abort',
        abortKind: 'aborted_streaming',
        ...ctx.terminalBase(state.runtime.turnCount),
      });
      return;
    case 'context_limit': {
      const contextLimitError = toError(result.error);
      const errorType = classifyStopFailureError(contextLimitError);
      ctx.emit(
        createAssistantAPIErrorMessage({
          content: contextLimitError.message,
          error: errorType,
          errorDetails: contextLimitError.message,
          errorFallbackMessage: contextLimitError.message,
        }),
      );
      await ctx.fireStopFailure(
        errorType,
        { errorDetails: contextLimitError.message },
        state.model?.key,
      );
      await ctx.finish({
        reason: 'error',
        error: contextLimitError,
        ...ctx.terminalBase(state.runtime.turnCount),
      });
      return;
    }
    case 'reactive_compact_failed':
      await handleRequestError(ctx, result.error, false);
      return;
    case 'aborted':
      for (const message of result.assistantMessages) ctx.emit(message);
      if (needsTools) {
        ctx.cancelTools('request_failed');
        ctx.afterTools({ kind: 'abort_streaming' });
        return;
      }
      await finishAbortStreaming(ctx, nextTurnCount);
      return;
    default:
      break;
  }

  const err = result.error;
  if (isPromptTooLongError(err)) {
    // 0. Try PTL truncation — drop oldest API-round groups to shed tokens.
    // 0. PTL（Prompt Too Long）の切り詰めを試す — 古い API ラウンドのまとまりから削ってトークンを減らす。
    // 【補足】切り詰めできなければ、圧縮パイプラインがあり未試行なら「事後的な圧縮（reactive compact）」を試す。
    // どちらも無理なら recovery は undefined になり、通常のエラー処理に落ちる。
    // ツール実行中なら、まずツールを止めて（release）から回復リクエストを出す。
    const promptTooLongRecoveryState = buildPromptTooLongRecoveryState({
      state: state.runtime,
      error: err,
    });
    const recovery = promptTooLongRecoveryState
      ? ({ reason: 'ptl' } as const)
      : options.compressionPipeline &&
          !state.runtime.hasAttemptedReactiveCompact
        ? ({ reason: 'reactive_compact', cause: err } as const)
        : undefined;
    if (recovery) {
      if (promptTooLongRecoveryState) {
        runLogger.debug(
          `[AgentLoop] PTL truncation recovery: rebuilding state to trim context`,
        );
        state.runtime = promptTooLongRecoveryState;
      }
      if (needsTools) {
        ctx.cancelTools('request_failed');
        ctx.afterTools({ kind: 'release_then_request', ...recovery });
        return;
      }
      await ctx.request(
        recovery.reason,
        'cause' in recovery ? recovery.cause : undefined,
      );
      return;
    }
  }
  await handleRequestError(ctx, err, needsTools);
}

async function finishAbortStreaming(
  ctx: ConversationContext,
  numTurns: number,
): Promise<void> {
  ctx.emit(createUserInterruptionMessage());
  await ctx.finish({
    reason: 'abort',
    abortKind: 'aborted_streaming',
    ...ctx.terminalBase(numTurns),
  });
}

// 【補足】回復不能なモデル要求エラーの処理。まず UI 向けにエラー通知を出す。
// HTTP 406 はモデル（プロバイダー側）による応答拒否とみなす。
// ツールが動いていればキャンセルして完了を待ち（afterTools: request_error）、
// 無ければすぐ finishRequestError() で終了する。
async function handleRequestError(
  ctx: ConversationContext,
  err: unknown,
  needsTools: boolean,
): Promise<void> {
  ctx.emit(
    buildModelRequestErrorNotification(
      err,
      ctx.state.flow.settled!.canonicalModelKey,
      ctx.state.model?.resolution.model.source ?? '',
    ),
  );
  const isModelRefusal = getErrorStatus(err) === 406;
  if (needsTools) {
    for (const message of ctx.state.flow.settled!.result.assistantMessages) {
      ctx.emit(message);
    }
    ctx.cancelTools(isModelRefusal ? 'refusal' : 'request_failed');
    ctx.afterTools({ kind: 'request_error', error: err, isModelRefusal });
    return;
  }
  if (isModelRefusal)
    ctx.state.control.turnAbort.abort('Model response refused');
  await finishRequestError(ctx, err, isModelRefusal);
}

/** Persists the API error and terminates; called once tools are settled. （API エラーを記録して終了する。ツールが確定した後に呼ばれる） */
export async function finishRequestError(
  ctx: ConversationContext,
  err: unknown,
  isModelRefusal: boolean,
): Promise<void> {
  const { state } = ctx;
  const settled = ctx.state.flow.settled!;
  // Shared error metadata for transcript persistence and hook notification
  // トランスクリプトへの保存とフック通知で共有するエラーのメタデータ
  const errorDetails =
    err instanceof Error ? (err.stack ?? err.message) : String(err);
  const errorCode = getResultErrorCode(err);
  const errorMessage = toError(err).message;
  const providerFailure = findModelInferenceError(err);
  const errorType = isModelRefusal
    ? 'invalid_request'
    : classifyStopFailureError(err);

  // Persist API error to transcript as a synthetic AssistantMessage
  // API エラーを、合成した AssistantMessage としてトランスクリプトに保存する
  ctx.emit(
    createAssistantAPIErrorMessage({
      content: errorMessage,
      error: errorType,
      errorDetails,
      displayErrorCode: errorCode,
      errorFallbackMessage: errorMessage,
      ...(providerFailure && state.model
        ? {
            modelError: modelErrorForTranscript(
              err,
              state.model.resolution.model.source,
            ),
          }
        : {}),
      isContentFilteredMessage: isModelRefusal,
    }),
  );

  // 【補足】`(m): m is ...` はユーザー定義の型ガード。true を返した要素は assistant 型として扱われる
  // （Java の instanceof + キャストを 1 つの関数にまとめたイメージ）。
  const lastAssistantMsg = state.runtime.messages.findLast(
    (m): m is Extract<typeof m, { type: 'assistant' }> =>
      m.type === 'assistant',
  );
  const lastAssistantText = lastAssistantMsg
    ? getAssistantTextBlocks(lastAssistantMsg).join('') || undefined
    : undefined;
  await ctx.fireStopFailure(
    errorType,
    { errorDetails, lastAssistantMessage: lastAssistantText },
    settled.canonicalModelKey,
  );

  // Keep the original Provider failure; hosts own presentation.
  // プロバイダーの元の失敗をそのまま保持する。表示方法はホスト側が決める。
  await ctx.finish({
    reason: 'error',
    ...(isModelRefusal ? { modelStopReason: 'refusal' as const } : {}),
    error: toError(err),
    ...getModelRequestIds(err),
    ...ctx.terminalBase(settled.nextTurnCount),
  });
}

// 【補足】応答（完了または途中中断）を受け取ったときの判断の流れ:
// 1. 使用量（usage）を累計し、malformed リトライ状態を整理
// 2. 出力上限を引き上げて再試行できる（max_tokens_escalatable）なら 'escalation' で再要求
// 3. 受信済みのアシスタントメッセージを出力。ストリーム中断なら中断通知を出し、
//    ツール無し＋致命的中断ならここで終了
// 4. stop_reason=refusal（拒否）なら終了（ツールがあれば片付け後）
// 5. ツール呼び出しの引数が壊れていれば（malformed）1 回だけ修正依頼付きで再要求、ダメなら終了
// 6. 履歴にアシスタント応答を追加し、ツール無しで max_tokens 打ち切りなら「続きを書いて」と再要求
// 7. 中断からの回復メッセージを用意し、ユーザー中断・回復リクエスト・Stop フック・ツール完了待ちに振り分け
async function handleResponse(
  ctx: ConversationContext,
  round: QueryRound,
  result: ModelResult,
): Promise<void> {
  const { state } = ctx;
  const { input } = state;
  const options = input.params;
  const { promptId, permissionMode, maxTurns, toolRegistry } = options;
  const sid = input.sessionId;
  const lifecycle = state.lifecycle!;
  const settled = settledRound(state, round, result);
  state.flow.settled = settled;
  const modelMessage = result.modelMessage!;
  const usage = result.usage!;
  const {
    interrupted,
    toolUseBlocks,
    assistantMessages,
    responseText,
    nextTurnCount,
    canonicalModelKey,
    modelRequestId,
  } = settled;
  const needsTools = needsToolSettlement(state, result);
  const cancelled = state.control.abort.signal;

  lifecycle.changeBusinessState();
  state.usage = addAnthropicUsage(state.usage, usage);
  // The budget bounds consecutive interruptions, not a turn's total.
  // 回復の予算は「連続した中断」の回数を制限するもので、ターン全体の合計ではない（中断が無ければ 0 に戻す）。
  if (!interrupted) state.toolStreamRecoveryCount = 0;

  const malformedToolUse = result.malformedToolUse;
  const wasMalformedToolUseRetry =
    state.runtime.malformedToolUseRetryCount === 1;
  if (wasMalformedToolUseRetry) {
    // Clear retry state after the retried response recovers.
    // リトライ後の応答が正常に戻ったら、リトライ状態をクリアする。
    if (!malformedToolUse) {
      state.runtime = { ...state.runtime, malformedToolUseRetryCount: 0 };
    }
  }

  if (result.failure === 'max_tokens_escalatable') {
    runLogger.debug(
      `[AgentLoop] max-output-tokens escalation: ${state.runtime.maxOutputTokensOverride ?? state.model?.initialMaxOutputTokens} → ${result.nextMaxOutputTokens}, retrying`,
    );
    state.runtime = buildMaxOutputTokensEscalationState({
      state: state.runtime,
      nextMaxOutputTokens: result.nextMaxOutputTokens!,
    });
    state.cumulativeResponseText = '';
    await ctx.request('escalation');
    return;
  }

  for (const assistantMessage of assistantMessages) ctx.emit(assistantMessage);

  if (interrupted) {
    if (
      interrupted.failure.error instanceof MaxOutputTokensError &&
      (cancelled.aborted || interrupted.failure.kind === 'abort')
    ) {
      // 清理连接期间的用户取消优先于输出截断，原始原因仅保留在 cause 中。
      // 接続の後片付け中に起きたユーザーのキャンセルは、出力の打ち切り（max tokens）より優先する。元の原因は cause にだけ残す。
      interrupted.failure.kind = 'abort';
      interrupted.failure.error = Object.assign(
        new Error('Operation aborted', { cause: interrupted.failure.error }),
        { name: 'AbortError' },
      );
    }
    // 【補足】ここから下は中断の種類に応じて、ユーザーに見せるエラーメッセージの内容を決める:
    // 致命的中断＋プロバイダーエラー → プロバイダーのメッセージ、出力上限 → その説明、
    // 拒否 → 拒否の説明、それ以外 → 「中断されたが続行する」旨の通知文。
    const isRefusal = interrupted.failure.kind === 'refusal';
    const providerFailure = findModelInferenceError(interrupted.failure.error);
    const outputLimitPresentation =
      interrupted.failure.kind === 'terminal' &&
      interrupted.failure.error instanceof MaxOutputTokensError
        ? {
            displayErrorCode: interrupted.failure.error.code,
            fallbackMessage: interrupted.failure.error.message,
          }
        : undefined;
    if (isRefusal && !providerFailure) {
      // Normalize once for both empty snapshots and delivered-tool cleanup.
      // 空のスナップショットと、投入済みツールの後片付けの両方で使えるよう、ここで 1 回だけ拒否エラーに正規化する。
      interrupted.failure.error = createModelRefusalError(
        interrupted.failure.error,
      );
    }
    const errorDetails = isRefusal
      ? toError(interrupted.failure.error).message
      : String(interrupted.failure.error);
    const terminalInterruption = settled.terminalInterruption;
    const interruptionNotice = terminalInterruption
      ? 'Model response interrupted. Completed output is preserved; automatic continuation stopped.'
      : toolUseBlocks.length > 0
        ? 'Model response interrupted. Settling delivered tools before continuing.'
        : 'Model response interrupted. Continuing with the preserved output.';
    ctx.emit(
      createAssistantAPIErrorMessage({
        content:
          terminalInterruption && providerFailure
            ? providerFailure.message
            : outputLimitPresentation
              ? outputLimitPresentation.fallbackMessage
              : isRefusal
                ? errorDetails
                : interruptionNotice,
        error: classifyStopFailureError(interrupted.failure.error),
        errorDetails,
        isContentFilteredMessage: isRefusal,
        ...(outputLimitPresentation
          ? {
              displayErrorCode: outputLimitPresentation.displayErrorCode,
              errorFallbackMessage: outputLimitPresentation.fallbackMessage,
            }
          : {}),
        ...(isRefusal
          ? {
              displayErrorCode: 406,
              errorFallbackMessage: CONTENT_FILTERED_MESSAGE,
            }
          : {}),
        ...(terminalInterruption && providerFailure && state.model
          ? {
              modelError: modelErrorForTranscript(
                interrupted.failure.error,
                state.model.resolution.model.source,
              ),
              displayErrorCode: providerFailure.code,
              errorFallbackMessage: providerFailure.message,
            }
          : {}),
      }),
    );
    if (toolUseBlocks.length === 0 && terminalInterruption) {
      state.control.turnAbort.abort('Model stream interrupted');
      ctx.checkpointTurn();
      await ctx.fireStopFailure(
        classifyStopFailureError(interrupted.failure.error),
        {
          errorDetails,
          ...(isRefusal
            ? { lastAssistantMessage: responseText || undefined }
            : {}),
        },
        canonicalModelKey,
      );
      await ctx.finish({
        reason: interrupted.failure.kind === 'abort' ? 'abort' : 'error',
        ...(isRefusal ? { modelStopReason: 'refusal' as const } : {}),
        error: toError(interrupted.failure.error),
        ...ctx.terminalBase(nextTurnCount),
      });
      return;
    }
  }

  // A model refusal is a successful transport-level completion but a failed
  // agent turn. Preserve the partial assistant response and final usage, then
  // terminate before tools, recovery, memory refresh, or continuation hooks.
  // モデルの拒否（refusal）は、通信レベルでは正常完了だがエージェントのターンとしては失敗である。
  // 途中までのアシスタント応答と最終的な使用量は残したうえで、ツール実行・回復処理・
  // メモリ更新・続行フックの前に終了する。
  if (!interrupted && modelMessage.stopReason === 'refusal') {
    if (needsTools) {
      ctx.cancelTools('refusal');
      ctx.afterTools({ kind: 'refusal' });
      return;
    }
    await finishRefusal(ctx);
    return;
  }

  // 【補足】malformed tool use: モデルが出したツール呼び出しの引数 JSON などが壊れている状態。
  // リトライ条件（すべて満たす場合のみ 1 回だけ再試行）: まだリトライしていない／リトライが無効化されていない／
  // maxTurns に達していない／ツールが使える状態である。
  if (malformedToolUse) {
    const retryDisabled = isMalformedToolUseRetryDisabled();
    const maxTurnsBlocked = maxTurns != null && nextTurnCount >= maxTurns;
    const toolCapabilityBlocked =
      !toolRegistry || result.prepared.toolSchemas.length === 0;
    const willRetry =
      !wasMalformedToolUseRetry &&
      !retryDisabled &&
      !maxTurnsBlocked &&
      !toolCapabilityBlocked;

    if (willRetry) {
      // 【補足】UI / SDK に「ここまでの結果テキストは捨てる」ことを伝えてから、修正依頼メッセージを付けて再要求する。
      ctx.emit({
        type: 'result_text_reset',
        reason: 'malformed_tool_use_retry',
      });
      const recovery = buildMalformedToolUseRecoveryState({
        state: state.runtime,
        assistantMessages,
        promptId,
        permissionMode,
        nextTurnCount,
      });
      ctx.emit(recovery.correctiveMessage);
      state.runtime = recovery.state;
      state.cumulativeResponseText = '';
      await ctx.request('malformed');
      return;
    }

    const malformedError = wasMalformedToolUseRetry
      ? new MalformedToolUseExhaustedError()
      : new MalformedToolUseError();
    const errorType = classifyStopFailureError(malformedError);
    ctx.emit(
      createAssistantAPIErrorMessage({
        content: malformedError.message,
        error: errorType,
        errorDetails: malformedError.message,
        errorFallbackMessage: malformedError.message,
      }),
    );
    await ctx.fireStopFailure(
      errorType,
      {
        errorDetails: malformedError.message,
        lastAssistantMessage: responseText || undefined,
      },
      canonicalModelKey,
    );
    logLoopFinished({
      sessionId: sid,
      promptId,
      loopId: settled.loopId,
      requestIndex: state.requestIndex,
      reason: 'malformed_tool_use',
      data: {
        stop_reason: modelMessage.stopReason,
        retry_exhausted: wasMalformedToolUseRetry,
      },
    });
    await ctx.finish({
      reason: 'error',
      modelStopReason: 'tool_use',
      error: malformedError,
      requestId: modelRequestId,
      ...ctx.terminalBase(nextTurnCount),
    });
    return;
  }

  if (!interrupted) ctx.checkpointTurn();

  const stateAfterAssistantBase: QueryRuntimeState = {
    ...state.runtime,
    messages: [...state.runtime.messages, ...assistantMessages],
    pendingUserMessageUuid: undefined,
    turnCount: nextTurnCount,
    transition: undefined,
    // PTL retries are bounded between successful main requests, not across
    // the whole query. A partial, interrupted response keeps its budget.
    // PTL のリトライ回数は「成功したメイン要求の間」で制限するもので、クエリ全体での制限ではない。
    // 途中で中断された部分的な応答では、予算をリセットせずそのまま引き継ぐ。
    compressionState: interrupted
      ? state.runtime.compressionState
      : { promptTooLongRetryCount: 0 },
  };
  state.runtime = stateAfterAssistantBase;
  state.cumulativeResponseText += responseText;

  if (toolUseBlocks.length === 0) {
    // Recovery path: if truncated by max_tokens, inject a continuation prompt
    // so the model can resume; the current recovery count bounds it.
    // 回復経路: max_tokens で打ち切られた場合、続きを書かせるプロンプトを注入してモデルに再開させる。
    // 何回まで回復するかは現在の回復回数で制限される。
    if (
      !cancelled.aborted &&
      !interrupted &&
      shouldRecoverFromMaxOutputTokens(modelMessage.stopReason ?? null)
    ) {
      const recoveryState = buildMaxOutputTokensRecoveryState({
        state: stateAfterAssistantBase,
        promptId,
        permissionMode,
        abandonedToolCalls: modelMessage.abandonedToolCalls,
      });
      if (recoveryState) {
        runLogger.debug(
          `[AgentLoop] max-output-tokens continuation: injecting resume prompt (recovery #${stateAfterAssistantBase.maxOutputTokensRecoveryCount ?? 0})`,
        );
        const recoveryMessage = getPendingUserMessage(recoveryState);
        if (recoveryMessage) ctx.emit(recoveryMessage);
        state.runtime = recoveryState;
        state.cumulativeResponseText = '';
        await ctx.request('truncation');
        return;
      }

      // 恢复预算耗尽后必须失败结算，不能落入无工具调用的成功出口。
      // 回復の予算を使い切ったら必ず失敗として決着させる。「ツール呼び出し無し＝成功」の出口に落としてはいけない。
      const error = new MaxOutputTokensError();
      const errorType = classifyStopFailureError(error);
      ctx.emit(
        createAssistantAPIErrorMessage({
          content: error.message,
          error: errorType,
          errorDetails: error.message,
          displayErrorCode: error.code,
          errorFallbackMessage: error.message,
        }),
      );
      await ctx.fireStopFailure(
        errorType,
        {
          errorDetails: error.message,
          lastAssistantMessage: responseText || undefined,
        },
        canonicalModelKey,
      );
      logLoopFinished({
        sessionId: sid,
        promptId,
        loopId: settled.loopId,
        requestIndex: state.requestIndex,
        reason: 'max_output_tokens',
        data: {
          stop_reason: modelMessage.stopReason,
          recovery_count: stateAfterAssistantBase.maxOutputTokensRecoveryCount,
        },
      });
      await ctx.finish({
        reason: 'error',
        modelStopReason: 'max_tokens',
        error,
        requestId: modelRequestId,
        ...ctx.terminalBase(nextTurnCount),
      });
      return;
    }
  }

  // Reset max-output-tokens state after the recovery escape hatch.
  // 回復用の抜け道を通過した後なので、max-output-tokens 関連の状態をリセットする。
  const stateAfterAssistant: QueryRuntimeState = {
    ...stateAfterAssistantBase,
    maxOutputTokensOverride: undefined,
    maxOutputTokensRecoveryCount: 0,
  };
  state.runtime = stateAfterAssistant;
  settled.stateAfterAssistant = stateAfterAssistant;

  // An interrupted response continues in a new request that carries the
  // retained output, paired results for calls that never reached the
  // executor, and one request-level reminder.
  // 中断された応答は新しいリクエストで続行する。そのリクエストには、保持された出力、
  // 実行器に届かなかった呼び出しに対する対の結果、そしてリクエスト単位の通知 1 件が含まれる。
  // 【補足】詳細は presentation.ts の buildStreamRecoveryMessages() を参照。
  if (interrupted && state.model) {
    const model = state.model;
    const projectionOptions = result.prepared.projectionOptions ?? {};
    settled.streamRecoveryMessages = buildStreamRecoveryMessages({
      interrupted,
      message: modelMessage,
      attributeSessionRoute: (message) =>
        attributeSessionRoute(
          message,
          servesCustomProvider(model),
          projectionOptions,
        ),
      promptId,
      responseGroupId: result.prepared.responseGroupId!,
    });
  }
  const streamRecoveryMessages = settled.streamRecoveryMessages;

  // 【補足】応答は完了したが、その間にユーザーがクエリを中断していた場合。
  if (cancelled.aborted && !interrupted) {
    if (needsTools) {
      ctx.afterTools({ kind: 'aborted_after_assistant' });
      return;
    }
    await finishAbortedAfterAssistant(ctx);
    return;
  }

  if (interrupted && toolUseBlocks.length === 0) {
    // Terminal interruptions without tools already finished above.
    // ツール無しの致命的中断は、既に上で終了済み。ここに来るのは回復可能な中断のみ。
    // 【補足】回復メッセージを履歴に足し、必要なら待機してから 'stream_recovery' で再要求する。
    for (const message of streamRecoveryMessages) ctx.emit(message);
    ctx.checkpointTurn(streamRecoveryMessages);
    logLoopFinished({
      sessionId: sid,
      promptId,
      loopId: settled.loopId,
      requestIndex: state.requestIndex,
      level: 'warn',
      reason: 'continue_after_interruption',
      data: { stop_reason: modelMessage.stopReason },
    });
    if (await waitBeforeContinuation(ctx, interrupted.failure.error)) return;
    state.cumulativeResponseText = '';
    state.runtime = createContinuationState(
      stateAfterAssistant,
      {
        messages: [...stateAfterAssistant.messages, ...streamRecoveryMessages],
        pendingUserMessageUuid: undefined,
      },
      { reason: 'next_turn' },
    );
    await ctx.request('stream_recovery');
    return;
  }

  // 【補足】ツール呼び出しが無い = モデルが回答を終えた。Stop フックを経てターン終了（または続行）。
  if (toolUseBlocks.length === 0) {
    await runStopHook(ctx, stateAfterAssistant);
    return;
  }

  // If there is no tool executor, tool_use is unexpected
  // ツール実行器が無いのに tool_use が来たのは想定外なので、エラーで終了する
  if (!options.toolExecutor) {
    await ctx.finish({
      reason: 'error',
      error: new Error(
        'Unexpected tool_use: this loop does not support tool execution',
      ),
      ...ctx.terminalBase(nextTurnCount),
    });
    return;
  }

  if (interrupted && settled.terminalInterruption) {
    ctx.cancelTools('terminal_interruption');
  }
  // 【補足】通常ケース: ツール完了（tool.settled）後に tools-settled.ts の handleToolResults() を呼ぶよう予約する。
  ctx.afterTools({ kind: 'tool_results' });
}

/** Refusal after tools (if any) are settled. （（あれば）ツールが確定した後に、拒否として終了する） */
// 【補足】ターンを中断し、ツール結果の履歴 → 拒否のエラーメッセージ（406 / コンテンツフィルター）を出力し、
// StopFailure フックを発火してから error（modelStopReason: refusal）で終了する。
export async function finishRefusal(ctx: ConversationContext): Promise<void> {
  const { state } = ctx;
  const options = state.input.params;
  const settled = state.flow.settled!;
  const refusalError = createModelRefusalError(undefined);
  const errorType = classifyStopFailureError(refusalError);
  state.control.turnAbort.abort('Model response refused');
  if (state.round?.toolSummary) {
    for (const message of state.round.toolSummary.historyMessages) {
      ctx.emit(message);
    }
  }
  ctx.emit(
    createAssistantAPIErrorMessage({
      content: CONTENT_FILTERED_MESSAGE,
      error: errorType,
      errorDetails: refusalError.message,
      displayErrorCode: 406,
      errorFallbackMessage: CONTENT_FILTERED_MESSAGE,
      isContentFilteredMessage: true,
    }),
  );
  await ctx.fireStopFailure(
    errorType,
    {
      errorDetails: refusalError.message,
      lastAssistantMessage: settled.responseText || undefined,
    },
    settled.canonicalModelKey,
  );
  logLoopFinished({
    sessionId: state.input.sessionId,
    promptId: options.promptId,
    loopId: settled.loopId,
    requestIndex: state.requestIndex,
    reason: 'model_refusal',
    data: { stop_reason: settled.modelMessage?.stopReason },
  });
  await ctx.finish({
    reason: 'error',
    modelStopReason: 'refusal',
    error: refusalError,
    requestId: settled.modelRequestId,
    ...ctx.terminalBase(settled.nextTurnCount),
  });
}

// 【補足】アシスタント応答の後にユーザー中断されたときの終了処理（ツールがあれば確定後に呼ばれる）。
export async function finishAbortedAfterAssistant(
  ctx: ConversationContext,
): Promise<void> {
  const { state } = ctx;
  const settled = state.flow.settled!;
  if (state.round?.toolSummary) {
    for (const message of state.round.toolSummary.historyMessages) {
      ctx.emit(message);
    }
  }
  ctx.emit(createUserInterruptionMessage());
  logLoopFinished({
    sessionId: state.input.sessionId,
    promptId: state.input.params.promptId,
    loopId: settled.loopId,
    requestIndex: state.requestIndex,
    reason: 'aborted_after_assistant',
    data: { stop_reason: settled.modelMessage?.stopReason },
  });
  await ctx.finish({
    reason: 'abort',
    abortKind: 'aborted_streaming',
    ...ctx.terminalBase(settled.nextTurnCount),
  });
}

// 【補足】ストリーミング中の中断で、ツールの確定を待ってから終了する場合の処理。
export async function finishAbortStreamingAfterTools(
  ctx: ConversationContext,
): Promise<void> {
  const summary = ctx.state.round?.toolSummary;
  for (const message of summary?.historyMessages ?? []) ctx.emit(message);
  await finishAbortStreaming(ctx, ctx.state.flow.settled!.nextTurnCount);
}

/**
 * Continuation budget: continue only within consecutive interruptions.
 * Returns true when the query was finished instead.
 *
 * 日本語
 * 続行の予算: 連続した中断の範囲内でのみ続行を許す。
 * 続行せずにクエリを終了させた場合は true を返す。
 *
 * 【補足】処理の流れ:
 * 1. 残りターンが無ければ待たずに false（次のリクエスト入口で max_turns として正常に終わる）
 * 2. サーバーエラー／レート制限ならバックオフ（待機時間）を計算する
 * 3. 連続回復回数が上限（TOOL_STREAM_RECOVERY_LIMIT）に達した、またはリトライ不可ならエラー終了 → true
 * 4. バックオフが必要なら api_retry のシステムメッセージを出し、最大 30 秒ずつに区切って待つ
 *    （中断シグナルで待機を打ち切れる）
 * 5. 待機中に中断されていたら中断として終了 → true、そうでなければ回数を +1 して false
 */
export async function waitBeforeContinuation(
  ctx: ConversationContext,
  error: unknown,
): Promise<boolean> {
  const { state } = ctx;
  const settled = ctx.state.flow.settled!;
  const maxTurns = state.input.params.maxTurns;
  // 没有剩余轮次就不退避：下一轮入口会按 max_turns 正常收尾。
  // 残りのターンが無ければバックオフしない: 次のターンの入口で max_turns として正常に終了処理される。
  if (maxTurns != null && settled.nextTurnCount >= maxTurns) return false;
  const failure = findModelInferenceError(error);
  const needsBackoff =
    failure?.kind === 'server' || failure?.kind === 'rate_limited';
  const attempt = state.toolStreamRecoveryCount + 1;
  const retryDelayMs = needsBackoff ? nextRetryDelay(error, attempt) : 0;
  if (
    state.toolStreamRecoveryCount >= TOOL_STREAM_RECOVERY_LIMIT ||
    retryDelayMs === undefined
  ) {
    await ctx.fireStopFailure(
      classifyStopFailureError(error),
      { errorDetails: String(error) },
      settled.canonicalModelKey,
    );
    await ctx.finish({
      reason: 'error',
      error: toError(error),
      ...ctx.terminalBase(settled.nextTurnCount),
    });
    return true;
  }
  const signal = state.control.abort.signal;
  if (needsBackoff && !signal.aborted) {
    ctx.emit(
      Object.assign(
        createSystemMessage(
          'api_retry',
          `Retrying model request in ${retryDelayMs}ms (${attempt}/${TOOL_STREAM_RECOVERY_LIMIT}).`,
        ),
        {
          sessionId: state.input.sessionId,
          attempt,
          max_retries: TOOL_STREAM_RECOVERY_LIMIT,
          retry_delay_ms: Math.round(retryDelayMs),
          error_status: getErrorStatus(error) ?? null,
          error:
            failure.kind === 'rate_limited' ? 'rate_limit' : 'server_error',
        },
      ),
    );
    try {
      for (let remaining = retryDelayMs; remaining > 0; ) {
        const chunk = Math.min(remaining, 30_000);
        await delay(chunk, signal);
        remaining -= chunk;
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
  if (signal.aborted) {
    await finishAbortStreaming(ctx, settled.nextTurnCount);
    return true;
  }
  state.toolStreamRecoveryCount++;
  return false;
}

// 【補足】ツール呼び出しの無い（＝モデルが回答を終えた）応答の後に、Stop フック（after フック）を実行する。
// フックの結果により:
// - 'stopped' → end_turn（hook_stopped）で終了
// - 続行メッセージあり → そのメッセージを履歴に足して 'stop_hook' で再要求（エージェントがもう一度動く）
// - それ以外 → 通常の end_turn で終了
async function runStopHook(
  ctx: ConversationContext,
  stateAfterAssistant: QueryRuntimeState,
): Promise<void> {
  const { state, hookCoordinator } = ctx;
  const { input } = state;
  const options = input.params;
  const settled = ctx.state.flow.settled!;
  const lifecycle = state.lifecycle!;
  const { promptId, permissionMode } = options;
  const finishData = (reason: string) =>
    logLoopFinished({
      sessionId: input.sessionId,
      promptId,
      loopId: settled.loopId,
      requestIndex: state.requestIndex,
      reason,
      data: { stop_reason: settled.modelMessage?.stopReason },
    });
  // No tool calls → done. Fire after-hook before returning.
  // ツール呼び出しが無い → 完了。戻る前に after フックを発火する。
  if (hookCoordinator) {
    const afterResult = await businessInfoContext.run(
      lifecycle.businessInfo,
      () =>
        hookCoordinator.fireAfter(
          promptId,
          input.promptText,
          state.cumulativeResponseText,
          {
            requestId: settled.modelRequestId,
            stopHookActive: stateAfterAssistant.stopHookActive,
            parentRequestSetId: lifecycle.requestSetId,
            parentBusinessInfo: lifecycle.businessInfo,
            customContext: options.customContext,
            model: settled.canonicalModelKey,
          },
        ),
    );
    for (const att of afterResult?.pendingAttachments ?? []) {
      ctx.emit(createAttachmentMessage(att));
    }
    const continuation = resolveHookAfterResult({
      afterResult,
      state: stateAfterAssistant,
      promptId,
      permissionMode,
    });
    if (continuation.terminalReason === 'stopped') {
      finishData('stopped_by_after_hook');
      await ctx.finish({
        reason: 'end_turn',
        terminalDetail: 'hook_stopped',
        ...ctx.terminalBase(settled.nextTurnCount),
      });
      return;
    }
    if (continuation.continuationMessage && continuation.nextState) {
      runLogger.debug(
        `[AgentLoop] after-hook requested continuation, re-entering loop`,
      );
      ctx.emit(continuation.continuationMessage);
      state.runtime = continuation.nextState;
      state.cumulativeResponseText = '';
      await ctx.request('stop_hook');
      return;
    }
  }
  finishData('end_turn');
  await ctx.finish({
    reason: 'end_turn',
    ...ctx.terminalBase(settled.nextTurnCount),
  });
}
