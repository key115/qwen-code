/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデル（LLM）への 1 回のリクエストを実際に実行する中核処理。
// - streamProviderRequest(): Provider にストリーミング推論を依頼し、受け取ったイベントを
//   QueryEvent 形式に変換して yield する。成功・中断・失敗の計測（診断・観測イベント）も行う。
// - buildModelPrompt(): システムプロンプト・会話履歴・ツール定義から Provider 向けのプロンプトを組み立てる。
// 呼び出し元: packages/harness/core/src/event-bus/llm/inference-round.ts（メインのエージェントループ）、
// ./single-request-fork.ts（1 回だけのフォーク）。
import { recordScopedInputTokens } from '../usage/conversation-metering.js';
import type { Config } from '../config/config.js';
import {
  modelRequestObservationError,
  observationElapsedMs,
  observationMonotonicNow,
  observationWaitFailureStatus,
} from '../model-request/observation.js';
import {
  onModelRequestObservation,
  SINGLE_REQUEST_FORK,
  publishModelRequestObservation,
} from '../model-request/request-scope.js';
import { isContinuableStreamFailure } from '../model-request/stream-interruption.js';
import type {
  ModelRequestDiagnostic,
  ModelRequestObserver,
  ModelRequestOutcome,
  ModelRequestRunnerEvent,
} from '../model-request/types.js';
import {
  areSystemPromptBlocksEnabled,
  systemPromptToText,
} from '../prompts/system-prompt.js';
import type { SystemPrompt } from '../prompts/types.js';
import {
  convertMessages,
  getMaxRequestImages,
} from '../protocol/provider/request-converter.js';
import {
  annotateContextUsageRatio,
  getThinkingTokenCount,
} from '../protocol/provider/usage-converter.js';
import type { ModelMessage } from '../provider/event/modelCompleteEvent.js';
import type { ModelSelection } from '../provider/model/modelSelection.js';
import type {
  ModelPrompt,
  ModelStreamMessage,
  ModelStreamRequest,
  ModelStreamTool,
  ModelToolChoice,
} from '../provider/modelStreamRequest.js';
import type { ModelStreamResponse } from '../provider/modelStreamResponse.js';
import { raceSingleRequestResponseWithAbortSignal } from '../utils/abort-race.js';
import { emitModelRequestPrefix } from '../utils/diagnosticInterceptors.js';
import { isAbortErrorDeep } from '../utils/errors.js';
import { getErrorStatus } from '../utils/httpErrors.js';
import { sessionIdContext } from '../utils/sessionIdContext.js';
import {
  convertModelResponse,
  createModelResponseDelivery,
  getDeliveredModelMessage,
  projectModelUsage,
} from './model-response-to-query-event.js';
import { classifyStopFailureError } from './stream-errors.js';

// 【補足】クエリの発生元（querySource）から、ルーティング用の taskId を決める。
// 現状はプロンプト提案（prompt_suggestion）だけを 'agent_summary' に割り当て、それ以外は undefined。
export function taskIdForQuerySource(
  querySource: string | undefined,
): string | undefined {
  if (querySource === 'prompt_suggestion') {
    return 'agent_summary';
  }
  return undefined;
}

/** Request observation context shared by the agent loop and single-request forks. （エージェントループと単発フォークで共通に使う、リクエスト観測用の文脈） */
interface ModelRequestExecutionContext {
  readonly onMainPromptTokenCount?: (inputTokens: number) => void;
  readonly diagnostic?: ModelRequestDiagnostic & {
    requestMessagesBuildDurationMs?: number;
  };
}

/**
 * Execute a single provider request as an async generator.
 *
 * Yields:
 *   - StreamEvent for every SSE frame
 *   - AssistantBlockEvent immediately before each content_block_stop frame
 *
 * Returns the complete response or an interrupted response snapshot.
 *
 * 日本語
 * Provider へのリクエスト 1 回を非同期ジェネレーター（async generator）として実行する。
 *
 * yield するもの:
 *   - SSE（Server-Sent Events）の各フレームに対する StreamEvent
 *   - 各 content_block_stop フレームの直前に AssistantBlockEvent
 *
 * 完了した応答、または中断された応答のスナップショットを return する。
 *
 * 【補足】処理の流れ:
 * 1. 観測（observation）の購読を設定する。Provider 自身が試行ごとの観測を出すならそれに任せ、
 *    出さない Provider には最後に「開始／終了」の 1 組を代わりに発行する（observeFallback）。
 * 2. sessionIdContext.run() でセッション ID を固定して provider.inference() を呼ぶ。
 *    cacheKey が未指定ならセッション ID をプロンプトキャッシュのキーに使う。
 * 3. convertModelResponse() で応答を QueryEvent に変換しながら yield する（最初のイベント時刻 = TTFT 計測用）。
 * 4. 正常終了: 停止理由（stopReason）が無ければエラー。使用量を記録し、診断コールバックを呼んで
 *    { kind: 'complete' } を返す。
 * 5. 例外: 単発フォークや、まだ何も確定出力していなければそのまま再送出。
 *    既にテキストやツール呼び出しを利用者に渡していた場合は、捨てずに { kind: 'interrupted' } を返し、
 *    中断の種類（abort / refusal / transport＝再開可能な通信断 / terminal）を付ける。
 * 6. finally: 利用側が途中で読むのをやめた場合はストリームを解放し、観測の購読を解除する。
 */
export async function* streamProviderRequest(
  config: Config | undefined,
  request: ModelStreamRequest & {
    readonly qoder: {
      readonly identity: {
        readonly sessionId?: string;
        readonly requestId: string;
        readonly requestSetId?: string;
      };
    };
  },
  context: ModelRequestExecutionContext,
): AsyncGenerator<ModelRequestRunnerEvent, ModelRequestOutcome> {
  const { diagnostic } = context;
  const signal = request.control?.signal;
  const model = request.resolution.model.key;
  const { requestSetId, requestId } = request.qoder.identity;
  if (!config?.hasModelProviderManager()) {
    throw new Error('A session ModelProvider is required for inference.');
  }
  const provider = config.getModelProviderManager();
  const contextWindow =
    request.resolution.config.context?.contextWindow ??
    request.resolution.model.limits.maxContextTokens;
  const startedAt = Date.now();
  const startedMonotonic = observationMonotonicNow();
  const observationIdentity = {
    sessionId: request.qoder.identity.sessionId ?? '',
    requestSetId: requestSetId ?? '',
    requestId,
  };
  let observationObserver: ModelRequestObserver | undefined;
  try {
    observationObserver = diagnostic?.onObservation;
  } catch {
    // Optional diagnostic access must not prevent inference.
    // 任意の診断情報へのアクセスが、推論を妨げてはならない。
  }
  let providerObservedAttempts = false;
  const observer = observationObserver;
  const unsubscribeObservation = observer
    ? onModelRequestObservation(observationIdentity, (record) => {
        if (record.kind === 'request_started') providerObservedAttempts = true;
        return observer(record);
      })
    : () => {};
  let firstEventAt: number | undefined;
  let fallbackObserved = false;
  // Providers with their own attempt observations own the complete sequence.
  // Others get one logical pair after their result is known, using the actual
  // start timestamp. No observation data is added to the inference request.
  // 試行ごとの観測を自前で出す Provider は、その一連の記録全体に責任を持つ。
  // それ以外の Provider には、結果が分かった後に、実際の開始時刻を使って論理的な 1 組（開始／終了）を発行する。
  // 推論リクエスト自体に観測用のデータは一切追加しない。
  const observeFallback = (
    status: 'success' | 'error' | 'abort',
    message?: ModelMessage,
    error?: unknown,
  ) => {
    try {
      if (!observationObserver || providerObservedAttempts || fallbackObserved)
        return;
      fallbackObserved = true;
      const completedAt = Date.now();
      const latencyMs =
        observationElapsedMs(startedMonotonic) ??
        Math.max(0, completedAt - startedAt);
      const usage: Record<string, number> = {};
      for (const [target, source] of [
        ['input_tokens', 'inputTokens'],
        ['output_tokens', 'outputTokens'],
        ['cache_read_tokens', 'cacheReadInputTokens'],
        ['cache_write_tokens', 'cacheCreationInputTokens'],
        ['thinking_tokens', 'reasoningTokens'],
      ] as const) {
        const value = message?.usage?.[source];
        if (typeof value === 'number' && Number.isFinite(value))
          usage[target] = value;
      }
      publishModelRequestObservation(observationIdentity, {
        kind: 'request_started',
        request_id: requestId,
        initial_request_id: requestId,
        model,
        at_ms: startedAt,
        attempt: 1,
        data: {
          request_start_at: startedAt,
          request_attempt: 1,
          retry_count: 0,
        },
      });
      publishModelRequestObservation(observationIdentity, {
        kind: 'request_finished',
        request_id: requestId,
        initial_request_id: requestId,
        model,
        at_ms: completedAt,
        attempt: 1,
        data: {
          status,
          latency_ms: latencyMs,
          ...(firstEventAt === undefined
            ? {}
            : { ttft_ms: Math.max(0, firstEventAt - startedAt) }),
          retry_count: 0,
          ...modelRequestObservationError(error),
          ...(message?.stopReason ? { finish_reason: message.stopReason } : {}),
          ...(Object.keys(usage).length ? { usage } : {}),
        },
      });
    } catch {
      // Fallback diagnostics never own a Provider result or cancellation.
      // 代替の診断処理が、Provider の結果や中断に影響を与えることは決してない（例外は握りつぶす）。
    }
  };
  const delivery = createModelResponseDelivery();
  const finish = (finishReason?: string, error?: unknown) => {
    try {
      diagnostic?.onFinished?.({
        requestId,
        model,
        success: error === undefined,
        attemptCount: 1,
        retryCount: 0,
        finishReason,
        ...(error !== undefined
          ? { failureReason: classifyStopFailureError(error) }
          : {}),
      });
    } catch {
      // Observability callbacks must never affect the model request path.
      // 可観測性（observability）用のコールバックが、モデルリクエストの処理経路に影響してはならない。
    }
  };
  let response: ModelStreamResponse | undefined;
  let events: ReturnType<typeof convertModelResponse> | undefined;
  let settled = false;
  try {
    emitModelRequestPrefix({
      sessionId: request.qoder.identity.sessionId,
      requestId,
      prompt: request.prompt,
    });
    const sessionId = request.qoder.identity.sessionId;
    const inferenceRequest =
      request.cacheKey === undefined && sessionId
        ? { ...request, cacheKey: sessionId }
        : request;
    // 以本次请求绑定会话，避免后台或子请求继承外层会话身份。
    // （このリクエストにセッションを紐付け、バックグラウンド処理や子リクエストが外側のセッション識別を引き継がないようにする）
    // 【補足】SINGLE_REQUEST_FORK を持つリクエストは中断シグナルと応答取得を競争させ、中断時にすぐ抜けられるようにする。
    const pendingResponse = sessionIdContext.run(sessionId ?? '', () =>
      provider.inference(inferenceRequest),
    );
    response = await (SINGLE_REQUEST_FORK in inferenceRequest
      ? raceSingleRequestResponseWithAbortSignal(
          pendingResponse,
          signal,
        )
      : pendingResponse);
    events = convertModelResponse({ response, requestId, signal, delivery });
    let next = await events.next();
    while (!next.done) {
      firstEventAt ??= Date.now();
      yield next.value;
      next = await events.next();
    }
    const message: ModelMessage = {
      ...next.value,
      model: next.value.model || model,
    };
    const stopReason = message.stopReason;
    if (!stopReason)
      throw new Error('Model stream ended without a stop reason');
    recordScopedInputTokens(message.usage?.inputTokens);
    const usage = projectModelUsage(message.usage, requestId);
    annotateContextUsageRatio(usage, contextWindow);
    settled = true;
    const completedAt = Date.now();
    try {
      diagnostic?.onCompleted?.({
        requestId,
        model,
        ttftMs: (firstEventAt ?? completedAt) - startedAt,
        durationMs: completedAt - startedAt,
        usage,
        thinkingTokens: getThinkingTokenCount(usage),
        finishReason: stopReason,
      });
    } catch {
      // Observability callbacks must never affect the model request path.
      // 可観測性用のコールバックが、モデルリクエストの処理経路に影響してはならない。
    }
    finish(stopReason);
    observeFallback('success', message);
    context.onMainPromptTokenCount?.(usage.input_tokens);
    return { kind: 'complete', requestId, message };
  } catch (error) {
    settled = true;
    finish(undefined, error);
    observeFallback(
      observationWaitFailureStatus(error, signal) === 'aborted'
        ? 'abort'
        : 'error',
      undefined,
      error,
    );
    // Single-request forks never expose partial output or recover an interrupted turn.
    // 単発フォークは、途中までの出力を公開したり、中断されたターンを復旧したりしない。
    if (SINGLE_REQUEST_FORK in request) throw error;
    // Committed output (visible text, delivered tools) must not be dropped.
    // 確定済みの出力（ユーザーに見えたテキスト、渡し済みのツール呼び出し）は捨ててはならない。
    if (!response || !delivery.committedOutput) throw error;
    const message = await response.partial;
    const delivered = getDeliveredModelMessage(message, delivery);
    const aborted = signal?.aborted === true || isAbortErrorDeep(error);
    const stopReason = delivered.stopReason;
    const continuable =
      !aborted &&
      stopReason !== 'refusal' &&
      stopReason !== 'max_tokens' &&
      isContinuableStreamFailure(error, config.getRetryFetchErrors());
    return {
      kind: 'interrupted',
      requestId,
      message,
      delivery,
      failure: {
        error,
        kind: aborted
          ? 'abort'
          : stopReason === 'refusal' || getErrorStatus(error) === 406
            ? 'refusal'
            : continuable
              ? 'transport'
              : 'terminal',
        usageSource: delivery.receivedUsage ? 'partial' : 'unavailable',
      },
    };
  } finally {
    // The consumer stopped early: release the provider stream.
    // 利用側が途中で読むのをやめた場合: Provider のストリームを解放する。
    // 【補足】for await を break したときなどは settled が false のままここに来る。events.return() で
    // 内側のジェネレーターを終わらせ、HTTP 接続などのリソースを確実に閉じる。
    try {
      if (!settled) {
        try {
          await events?.return(undefined as never);
        } finally {
          observeFallback('abort');
        }
      }
    } finally {
      unsubscribeObservation();
    }
  }
}

/** 使用标准对话和工具声明准备 prompt，不装配协议或业务上下文。 （標準形式の会話とツール宣言からプロンプトを準備する。プロトコルや業務の文脈は組み込まない）
 * 【補足】手順:
 * 1. convertMessages() で会話を Provider 形式に変換する（画像対応可否・最大画像数を考慮）。
 * 2. reasoning.preserve === false なら、過去のアシスタント発言から thinking ブロックを取り除く。
 * 3. 空でないシステムプロンプトブロックを、ブロック形式（キャッシュ区切りを保てる）か 1 本のテキストにして先頭に置く。
 * 4. ツールと toolChoice は指定があるときだけ付ける。 */
export function buildModelPrompt(
  selected: ModelSelection,
  {
    system: systemPrompt,
    messages,
    tools,
    toolChoice,
    skipCacheWrite,
  }: {
    system?: SystemPrompt;
    messages: readonly ModelStreamMessage[];
    tools: ModelStreamTool[];
    toolChoice?: ModelToolChoice;
    skipCacheWrite?: boolean;
  },
): ModelPrompt {
  const reasoning = selected.config.reasoning;
  let conversation = convertMessages(messages, skipCacheWrite, {
    supportsVision: selected.model.capabilities.vision,
    maxRequestImages: getMaxRequestImages(),
  });
  if (reasoning?.preserve === false) {
    conversation = conversation.map(stripAssistantReasoning);
  }
  const systemBlocks =
    systemPrompt?.filter((block) => block.text.length > 0) ?? [];
  const system =
    systemBlocks.length === 0
      ? undefined
      : areSystemPromptBlocksEnabled()
        ? systemBlocks
        : systemPromptToText(systemBlocks);
  return {
    messages:
      system !== undefined
        ? [{ role: 'system', content: system }, ...conversation]
        : conversation,
    ...(tools.length > 0 ? { tools } : {}),
    ...(toolChoice !== undefined ? { toolChoice } : {}),
  };
}

function stripAssistantReasoning(
  message: ModelStreamMessage,
): ModelStreamMessage {
  if (message.role !== 'assistant' || typeof message.content === 'string')
    return message;
  return {
    ...message,
    content: message.content.filter(
      (block) =>
        block.type !== 'thinking' && block.type !== 'redacted_thinking',
    ),
  };
}
