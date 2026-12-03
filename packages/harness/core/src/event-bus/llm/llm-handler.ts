/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isPromptTooLongError } from '../../compression-v2/ptl-retry.js';
import { annotateContextUsageRatio } from '../../protocol/provider/usage-converter.js';
import { attachRequestUsageBilling } from '../../services/session-state-usage.js';
import { getErrorStatus } from '../../utils/httpErrors.js';
import {
  getDeliveredModelMessage,
  projectModelUsage,
} from '../../core/model-response-to-query-event.js';
import {
  getEscalatedMaxOutputTokens,
  shouldRecoverFromMaxOutputTokens,
} from '../../core/query-recovery.js';
import { TOOL_STREAM_RECOVERY_LIMIT } from '../../core/tool-stream-settlement.js';
import type { QueryEventBus } from '../bus.js';
import type { EventHandler } from '../event-handler.js';
import type { AnyBusEvent, LlmFailureKind } from '../events.js';
import { emitOutput, publishFor } from '../handler-support.js';
import type { AnyHandleResult } from '../results.js';
import { runInference, type InferenceResult } from './inference-round.js';
import {
  prepareRequest,
  servesCustomProvider,
  type AssembledRequest,
  type LlmRoundContext,
} from './request-preparation.js';
import {
  extractToolUseBlocks,
  splitAssistantMessage,
  attributeSessionRoute,
} from './result-assembly.js';
import {
  currentRound,
  type ModelResult,
  type PreparedRequest,
  type QueryRound,
  type QueryState,
  type QueryStateStore,
} from '../state.js';

// 【補足】このファイルの役割:
// イベントバス上で「モデル（LLM）への 1 回の要求」を担当する LlmHandler。
// llm.request イベント（ConversationHandler が ctx.request(reason) で発行）を受け取り、
//   1. prepareRequest()（request-preparation.ts）: モデル選択・プロンプト生成・圧縮などの準備
//   2. runInference()（inference-round.ts）: ストリーミングで応答を受信。途中のツール呼び出しは
//      llm.tool_use として即座に発行し、ToolHandler が早期実行できるようにする
//   3. assembleModelResult()（このファイル）: 応答を分類し、履歴用のアシスタントメッセージに分割
//   4. settle(): round.modelResult に書き込み llm.settled を発行 → ConversationHandler が次の行動を決める
// 回復（再試行・圧縮など）の判断はしない。失敗は failure 種別として報告するだけで、判断は Conversation が行う。
// 生成・登録は event-bus/runtime.ts の createQueryEventBus()。

// 【補足】handle() の戻り値の定数。Llm は意味のある結果を返さないので毎回これを返す。
const NO_RESULT: AnyHandleResult = { source: 'llm', result: undefined };

/**
 * Prepares and runs one model request per llm.request. Writes only
 * round.modelResult and reports failures without recovering from them.
 *
 * 日本語
 * llm.request 1 件につき 1 回のモデル要求を準備・実行する。書き込むのは round.modelResult だけで、
 * 失敗は報告するのみで自分では回復しない。
 */
export class LlmHandler implements EventHandler {
  constructor(
    private readonly bus: QueryEventBus,
    private readonly store: QueryStateStore,
  ) {}

  register(): () => void {
    return this.bus.subscribe('llm', ['llm.request'], (event) =>
      this.handle(event),
    );
  }

  // Callbacks only start work; cancellation reaches inference through the state's signal.
  // コールバックは処理を開始するだけ（完了を待たない）。キャンセルは state の signal を通じて推論処理に届く。
  // 【補足】runRound() を await せず `void` で投げっぱなしにしているのは、バスの配送チェーン
  // （bus.ts の deliver()）を長時間ブロックしないため。待つと同じクエリの次のイベント配送が詰まる。
  // 代わりに .catch() で失敗を拾い、reportFailure() で handler.failed として報告する。
  // currentRound() が undefined（古いラウンド宛ての遅延イベント）なら何もしない。
  handle(event: AnyBusEvent): AnyHandleResult {
    const state = this.store.get(event.queryId);
    if (!state || event.type !== 'llm.request') return NO_RESULT;
    const round = currentRound(state, event.roundId);
    if (!round) return NO_RESULT;
    state.input.runInContext(() => {
      void this.runRound(state, round).catch((error: unknown) => {
        this.bus.reportFailure('llm', event, error);
      });
    });
    return NO_RESULT;
  }

  // 【補足】1 ラウンド分の処理本体。準備が 'stopped'（キャンセルや準備段階での失敗）なら
  // 推論せずに failed として確定させる。そうでなければ推論→結果組み立て→確定の順に進む。
  private async runRound(state: QueryState, round: QueryRound): Promise<void> {
    const ctx: LlmRoundContext = {
      state,
      round,
      signal: state.control.abort.signal,
      emit: (output) => emitOutput(this.bus, state, output),
    };
    const preparation = await prepareRequest(ctx);
    if (preparation.kind === 'stopped') {
      this.settle(state, round, {
        ...emptyResult(preparation.prepared),
        outcome: 'failed',
        failure: preparation.failure,
        error: preparation.error,
      });
      return;
    }
    const inference = await runInference(
      ctx,
      preparation.request,
      (block, responseId, assistantMessageUuid) =>
        publishFor(
          this.bus,
          state,
          'llm.tool_use',
          { block, responseId, assistantMessageUuid },
          round.roundId,
        ),
    );
    this.settle(
      state,
      round,
      assembleModelResult(
        ctx,
        preparation.prepared,
        preparation.request,
        inference,
      ),
    );
  }

  // 【補足】結果を確定させて llm.settled を発行する。次の場合は何もしない（二重確定・遅延結果の防止）:
  // - ストア上の state が差し替わっている（クエリが既に削除/再作成された）
  // - 現在のラウンドが別物になっている、または既に modelResult が書かれている
  // `...(cond ? { key } : {})` は「条件を満たすときだけプロパティを追加する」TypeScript/JS の定番イディオム。
  private settle(state: QueryState, round: QueryRound, result: ModelResult) {
    if (this.store.get(state.input.queryId) !== state) return;
    if (state.round !== round || round.modelResult) return;
    round.modelResult = result;
    const assistantMessageUuid = result.assistantMessages.at(-1)?.uuid;
    publishFor(
      this.bus,
      state,
      'llm.settled',
      {
        outcome: result.outcome,
        ...(result.failure ? { failure: result.failure } : {}),
        ...(result.modelMessage?.stopReason
          ? { stopReason: result.modelMessage.stopReason }
          : {}),
        ...(result.nextMaxOutputTokens !== undefined
          ? { nextMaxOutputTokens: result.nextMaxOutputTokens }
          : {}),
        ...(assistantMessageUuid ? { assistantMessageUuid } : {}),
        toolUseIds: result.toolUseBlocks.map((block) => block.id),
        dispatchedToolUseIds: result.dispatchedToolUseBlocks.map(
          (block) => block.id,
        ),
        terminalInterruption: result.terminalInterruption,
        requestSent: result.prepared.requestSent,
      },
      round.roundId,
    );
  }
}

// 【補足】応答が無い状態の ModelResult の雛形。失敗時や、組み立ての土台として使う。
function emptyResult(prepared: PreparedRequest): ModelResult {
  return {
    outcome: 'failed',
    prepared,
    terminalInterruption: false,
    toolUseBlocks: [],
    dispatchedToolUseBlocks: [],
    responseText: '',
    malformedToolUse: false,
    assistantMessages: [],
    iterationHadThought: false,
  };
}

// 【補足】要求失敗の例外を LlmFailureKind に分類する。
// 中断 → 'aborted'、プロンプト長超過 → 'ptl'（Conversation が圧縮して再試行）、
// HTTP 406 → 'refusal_406'、それ以外 → 'transport'（通信エラー扱い）。
function classifyRequestFailure(
  error: unknown,
  signal: AbortSignal,
): LlmFailureKind {
  if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
    return 'aborted';
  }
  if (isPromptTooLongError(error)) return 'ptl';
  if (getErrorStatus(error) === 406) return 'refusal_406';
  return 'transport';
}

/**
 * Classifies the response and splits it for history; writes nothing.
 *
 * 日本語
 * 応答を分類し、履歴用に分割する。state への書き込みは一切しない。
 *
 * 【補足】処理の流れ:
 * 1. 推論がエラーなら failed として、実行開始済みのツール部分だけを結果に含めて返す
 * 2. 中断（interrupted）なら受信済み部分だけを modelMessage とする。
 *    通信以外の中断・回復上限到達・ユーザー中断のいずれかなら「致命的な中断（terminalInterruption）」
 * 3. 使用量（usage）を旧形式に変換し、課金情報とコンテキスト使用率を付与
 * 4. ツール呼び出しとテキストを抽出。stop_reason=tool_use なのにツールが 0 件なら malformed（壊れた呼び出し）
 * 5. ツール無しで max_tokens 打ち切りなら、出力上限を引き上げられるか確認し、可能なら max_tokens_escalatable
 * 6. 応答をアシスタントメッセージ群に分割し、ルート情報・中断フラグ・トークン数アンカーを付与
 */
function assembleModelResult(
  ctx: LlmRoundContext,
  prepared: PreparedRequest,
  assembled: AssembledRequest,
  inference: InferenceResult,
): ModelResult {
  const { state, signal } = ctx;
  const { config } = state.input;
  const { model, modelRequestId, responseGroupId, capturedMcpIdentities } =
    assembled;
  const base: ModelResult = {
    ...emptyResult(prepared),
    dispatchedToolUseBlocks: inference.dispatchedToolUseBlocks,
    iterationHadThought: inference.iterationHadThought,
  };
  const { outcome } = inference;
  if (outcome.kind === 'error') {
    return {
      ...base,
      outcome: 'failed',
      failure: classifyRequestFailure(outcome.error, signal),
      error: outcome.error,
      toolUseBlocks: inference.dispatchedToolUseBlocks,
      assistantMessages: inference.dispatchedAssistantMessages,
    };
  }

  const interrupted =
    outcome.kind === 'interrupted' ? outcome.value : undefined;
  const modelMessage = interrupted
    ? getDeliveredModelMessage(interrupted.message, interrupted.delivery)
    : outcome.value.message;
  const terminalInterruption = interrupted
    ? interrupted.failure.kind !== 'transport' ||
      state.toolStreamRecoveryCount >= TOOL_STREAM_RECOVERY_LIMIT ||
      signal.aborted
    : false;

  // 旧用量格式只在统计、Hook 与历史边界使用。
  // （訳）旧形式の使用量（usage）は、統計・フック・履歴との境界でのみ使う。
  const usage = projectModelUsage(modelMessage.usage, modelRequestId);
  attachRequestUsageBilling(usage, state.input.sessionId, modelRequestId);
  if (!interrupted) {
    annotateContextUsageRatio(
      usage,
      model.resolution.config.context?.contextWindow ??
        model.resolution.model.limits.maxContextTokens,
    );
  }
  const toolUseBlocks = extractToolUseBlocks(
    modelMessage,
    config,
    capturedMcpIdentities,
  );
  let responseText = '';
  for (const block of modelMessage.blocks) {
    // Interrupted snapshots keep sparse block indexes.
    // 中断時のスナップショットはブロックの添字が飛び飛び（疎）のまま残る。
    // 【補足】そのため配列要素が undefined/null のことがあり、型を 1 つずつ確認してからテキストを取り出す。
    if (
      block !== null &&
      typeof block === 'object' &&
      'type' in block &&
      block.type === 'text' &&
      'text' in block &&
      typeof block.text === 'string'
    ) {
      responseText += block.text;
    }
  }
  // 复用已筛选的工具数量，停止原因直接读取标准模型结果。
  // （訳）抽出済みのツール数を再利用し、停止理由は標準のモデル結果から直接読む。
  const malformedToolUse =
    !interrupted &&
    modelMessage.stopReason === 'tool_use' &&
    toolUseBlocks.length === 0;
  const result: ModelResult = {
    ...base,
    outcome: interrupted ? 'interrupted' : 'complete',
    modelMessage,
    interrupted,
    terminalInterruption,
    usage,
    toolUseBlocks,
    responseText,
    malformedToolUse,
  };

  if (
    !interrupted &&
    toolUseBlocks.length === 0 &&
    shouldRecoverFromMaxOutputTokens(modelMessage.stopReason ?? null)
  ) {
    const escalated = getEscalatedMaxOutputTokens({
      currentOverride: prepared.runtime.maxOutputTokensOverride,
      requestedMaxOutputTokens: model.initialMaxOutputTokens,
      modelMaxOutputTokens: model.resolution.model.limits.maxOutputTokens,
    });
    if (escalated !== null) {
      return {
        ...result,
        outcome: 'failed',
        failure: 'max_tokens_escalatable',
        nextMaxOutputTokens: escalated,
      };
    }
  }

  const assistantMessages = splitAssistantMessage(modelMessage, {
    requestId: modelRequestId,
    responseGroupId,
    usage,
    config,
    capturedMcpIdentities,
    interrupted: !!interrupted,
    // Accepted empty completions still carry the final stop reason and usage to hosts.
    // 中身が空でも受理された応答は、最終的な停止理由と使用量をホストに伝えるため含める。
    includeEmpty:
      malformedToolUse || (!interrupted && modelMessage.stopReason === 'end_turn'),
    streamedToolAssistantMessages: new Map(
      inference.dispatchedToolUseBlocks.map((block, index) => [
        block.id,
        inference.dispatchedAssistantMessages[index]!,
      ]),
    ),
  });
  // Attribute the actual session route, independently of another session's catalog projection.
  // 他セッションのカタログ投影とは無関係に、このセッションで実際に使ったルート（プロバイダー経路）を記録する。
  for (const assistantMessage of assistantMessages) {
    attributeSessionRoute(
      assistantMessage,
      servesCustomProvider(model),
      assembled.projectionOptions,
    );
  }
  // 【補足】停止理由が無いまま中断された応答は、履歴上も「中断された」と分かるように aborted を立てる。
  if (signal.aborted && modelMessage.stopReason === undefined) {
    for (const assistantMessage of assistantMessages) {
      assistantMessage.aborted = true;
    }
  }
  // 【補足】【推測】このリクエスト全体のトークン数の基準値（アンカー）を各メッセージに付け、
  // 後続のコンテキスト使用量の見積もりに使う。
  const requestTokenAnchor = assembled.completeRequestTokenAnchor(
    assistantMessages.flatMap((assistant) => assistant.message.content),
    modelRequestId,
  );
  for (const assistantMessage of assistantMessages) {
    assistantMessage.requestTokenAnchor = requestTokenAnchor;
  }
  return { ...result, assistantMessages };
}
