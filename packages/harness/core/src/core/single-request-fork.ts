/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「単一リクエスト fork」— 親エージェントの完了済みターンの要求プレフィックス
// （システムプロンプト・ツールスキーマ・履歴）をそのまま再利用し、末尾に 1 つのユーザー入力を足して
// モデルに 1 回だけ推論させる軽量な仕組み。query() のエージェントループは使わず、プロバイダーへ直接
// ストリーミング要求を送る。ツール呼び出しは禁止（toolChoice: 'none'、出たら失敗扱い）。
// 主な用途: 次の入力候補の提案（prompt suggestion、services/promptSuggestionFork.ts が mode: 'singleRequest' で起動）。
// 呼び出し元: core/forkedAgent.ts の runForkedAgent()（execute コールバックとして呼ぶ）。
// 【補足】親と同じプレフィックス・同じモデルで送ることでプロンプトキャッシュが当たり、安く速く処理できる。
import { randomUUID } from 'node:crypto';
import type { Config } from '../config/config.js';
import {
  endModelRequestScope,
  SINGLE_REQUEST_FORK,
} from '../model-request/request-scope.js';
import type { ModelRequestObserver } from '../model-request/types.js';
import { createAssistantMessage } from '../protocol/transcript/conversions.js';
import type { ModelSelection } from '../provider/model/modelSelection.js';
import type {
  ModelStreamMessage,
  ModelStreamUserContent,
} from '../provider/modelStreamRequest.js';
import {
  applyBusinessSubTask,
  type BusinessInfo,
} from '../qoder/business-info.js';
import { raceWithAbortSignal } from '../utils/abort-race.js';
import { countRequestTokens } from '../utils/request-token-count.js';
import { AgentLifecycleState } from './agent-lifecycle-state.js';
import type { ModelPolicyLabels } from './model-policy.js';
import {
  buildModelPrompt,
  streamProviderRequest,
  taskIdForQuerySource,
} from './model-request-execution.js';
import { projectModelUsage } from './model-response-to-query-event.js';
import type { CacheSafeQuerySnapshot } from './cache-safe-query-snapshot.js';
import type {
  ForkedAgentCompletion,
  ForkRequestContext,
} from './fork-accounting.js';
import type { QueryCollectorResult } from './query-result-collector.js';

// 【補足】fork 要求のタイムアウト（ミリ秒）。通常 30 秒、入力候補の提案（prompt_suggestion）は 60 秒。
// `30_000` の `_` は数値の桁区切り（Java の 30_000 と同じ）。
const SINGLE_REQUEST_FORK_TIMEOUT_MS = 30_000;
export const PROMPT_SUGGESTION_FORK_TIMEOUT_MS = 60_000;

// 【補足】単一リクエスト fork の引数。parent は CacheSafeQuerySnapshot（親要求のキャッシュ安全な
// スナップショット）から必要なフィールドだけを Pick した型に、完了済みターン情報（completedTurn）を
// 必須で加えたもの。`NonNullable<T>` は T から null/undefined を除いた型。
export interface SingleRequestForkParams {
  readonly mode: 'singleRequest';
  readonly config: Config;
  readonly querySource: string;
  readonly selection: ModelSelection;
  readonly prompt: ModelStreamUserContent;
  readonly parent: Pick<
    CacheSafeQuerySnapshot,
    'systemPrompt' | 'toolSchemas' | 'forkContextMessages' | 'modelResolution'
  > & {
    readonly completedTurn: NonNullable<
      CacheSafeQuerySnapshot['completedTurn']
    > & {
      readonly businessInfo: Readonly<BusinessInfo>;
    };
  };
  readonly policyLabels?: ModelPolicyLabels;
  readonly signal?: AbortSignal;
  readonly onCompleted?: (completion: ForkedAgentCompletion) => void;
  readonly onObservation?: ModelRequestObserver;
}

// 【補足】処理の流れ:
//   1. 親の識別情報（requestSetId / sessionId）と、モデルが親と同一であることを検証する
//      （モデルが違うとキャッシュが当たらないので禁止）。
//   2. タイムアウト用 AbortController を作り、呼び出し側の signal と AbortSignal.any() で合成する
//      （どちらかが中断すれば中断）。timeout.unref() はこのタイマーだけでプロセス終了を妨げないため。
//   3. 親の履歴 + 新しいユーザー入力でメッセージを作り、入力トークン数 + 最大出力トークン数が
//      コンテキストウィンドウを超えないか事前に確認する。
//   4. サブエージェント用のライフサイクル（AgentLifecycleState）を作り、requestSetId を得る。
//   5. 要求を組み立てて streamProviderRequest() でストリーミング実行。tool_use が現れたら即失敗。
//   6. 完了結果が正常（complete かつ end_turn かつ tool_use 無し）ならテキストを返し、
//      それ以外は reason: 'error' の結果を返す（例外ではなく結果オブジェクトで失敗を表す）。
//   7. finally でストリームを閉じ、要求スコープを終了し、タイマーを解除する。
// 戻り値は query() の結果と同じ形（QueryCollectorResult）なので、呼び出し側は区別せず扱える。
/** Execute one inference against the completed parent prefix. （完了済みの親プレフィックスに対して推論を 1 回実行する） */
export async function runSingleRequestFork(
  options: SingleRequestForkParams,
  accounting: ForkRequestContext,
): Promise<QueryCollectorResult> {
  const { config, selection, querySource, parent } = options;
  const { completedTurn: turn, systemPrompt, toolSchemas: tools } = parent;
  if (!turn.requestSetId || !turn.sessionId) {
    throw new Error('Missing single-request fork parent identity');
  }
  if (
    selection.model.source !== parent.modelResolution.model.source ||
    selection.model.key !== parent.modelResolution.model.key
  ) {
    throw new Error('Single-request fork requires the parent model');
  }
  const controller = new AbortController();
  const timeout = setTimeout(
    () =>
      controller.abort(
        new DOMException('Single-request fork timed out', 'TimeoutError'),
      ),
    querySource === 'prompt_suggestion'
      ? PROMPT_SUGGESTION_FORK_TIMEOUT_MS
      : SINGLE_REQUEST_FORK_TIMEOUT_MS,
  );
  timeout.unref?.();
  const signal = AbortSignal.any([
    controller.signal,
    ...(options.signal ? [options.signal] : []),
  ]);
  let requestSetId: string | undefined;
  try {
    signal.throwIfAborted();
    const messages: ModelStreamMessage[] = [
      ...parent.forkContextMessages,
      { role: 'user', content: options.prompt },
    ];
    const window =
      selection.config.context?.contextWindow ??
      selection.model.limits.maxContextTokens;
    const inputTokens = countRequestTokens({
      model: selection.model.key,
      messages: [],
      normalizedMessages: messages,
      systemPrompt,
      tools,
    }).tokens;
    const outputTokens =
      selection.config.context?.maxOutputTokens ??
      selection.model.limits.maxOutputTokens ??
      0;
    if (inputTokens + outputTokens > window) {
      throw new Error('Single-request fork exceeds the model context window');
    }
    const started = Date.now();
    const requestId = randomUUID();
    // 【補足】raceWithAbortSignal: Promise と中断シグナルを競争させ、中断されたら待たずに抜ける。
    const lifecycle = await raceWithAbortSignal(
      AgentLifecycleState.createForSubagent(
        turn.sessionId,
        querySource,
        turn.businessInfo,
        accounting.promptId,
        turn.requestSetId,
        querySource,
      ),
      signal,
    );
    requestSetId = lifecycle.requestSetId;
    // 【補足】[SINGLE_REQUEST_FORK]: true は計算プロパティ名（シンボル等をキーにする構文）で、
    // この要求が単一リクエスト fork であることを下流に示す目印。
    const request = {
      [SINGLE_REQUEST_FORK]: true,
      resolution: selection,
      prompt: buildModelPrompt(selection, {
        system: systemPrompt,
        messages,
        tools: [...tools],
        toolChoice: 'none',
        skipCacheWrite: true,
      }),
      control: { signal },
      qoder: {
        identity: {
          sessionId: turn.sessionId,
          sourceSessionId: turn.sourceSessionId,
          requestSetId,
          requestId,
        },
        business: applyBusinessSubTask(
          lifecycle.businessInfo,
          querySource,
          options.policyLabels?.subTask ?? querySource,
        ),
        // Suggestions reuse the completed turn's route, including its default. （入力候補の提案は、完了済みターンのルート（既定値を含む）をそのまま再利用する）
        taskRouting:
          querySource === 'prompt_suggestion'
            ? turn.taskRouting
            : {
                taskId: taskIdForQuerySource(querySource),
                policyTaskId: options.policyLabels?.taskId,
              },
        workdirs: turn.workdirs,
        customContext: accounting.customContext,
      },
    };
    signal.throwIfAborted();
    const stream = streamProviderRequest(config, request, {
      diagnostic: {
        loopId: accounting.promptId,
        requestIndex: 1,
        requestMessageCount: messages.length,
        toolSchemaCount: tools.length,
        isSubagent: true,
        taskId: requestSetId,
        onCompleted: accounting.onModelRequestCompleted,
        onFinished: accounting.onModelRequestFinished,
        onObservation: options.onObservation,
      },
    });
    try {
      // 【補足】ストリームを最後まで読む。テキストは最終結果（next.value）から取り出すので、
      // 途中のイベントは tool_use が始まっていないかの監視だけに使う。
      let next = await stream.next();
      while (!next.done) {
        const event = next.value;
        if (
          (event.type === 'assistant_block' &&
            event.message.blocks.some((block) => block.type === 'tool_use')) ||
          (event.type === 'stream_event' &&
            event.event.type === 'content_block_start' &&
            event.event.contentBlock.type === 'tool_use')
        ) {
          throw new Error('Single-request fork attempted a tool call');
        }
        next = await stream.next();
      }
      const outcome = next.value;
      const { message } = outcome;
      const usage = projectModelUsage(message.usage, requestId);
      const terminal = {
        requestSetId,
        requestId,
        numTurns: 1,
        usage,
        modelStopReason: message.stopReason,
        durationMs: Date.now() - started,
      };
      signal.throwIfAborted();
      if (
        outcome.kind !== 'complete' ||
        message.stopReason !== 'end_turn' ||
        message.blocks.some((block) => block.type === 'tool_use')
      ) {
        return {
          messages: [],
          totalUsage: usage,
          textContent: '',
          terminal: {
            ...terminal,
            reason: 'error',
            error: new Error('Incomplete or non-text fork response'),
          },
        };
      }
      return {
        messages: [
          createAssistantMessage(message, requestId, undefined, usage),
        ],
        totalUsage: usage,
        textContent: message.blocks
          .filter((block) => block.type === 'text')
          .map((block) => block.text)
          .join(''),
        terminal: { ...terminal, reason: 'end_turn' },
      };
    } finally {
      await stream.return(undefined as never);
    }
  } finally {
    try {
      if (requestSetId) {
        await raceWithAbortSignal(
          endModelRequestScope(turn.sessionId, requestSetId),
          signal,
        );
      }
    } finally {
      clearTimeout(timeout);
    }
  }
}
