/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フォークエージェント（親の会話を引き継いで別途走らせる小さなエージェント。
// 例: プロンプト提案、要約、メモリ抽出など）1 回分の実行を「計測・記録」で包む withForkAccounting() を提供する。
// 開始／完了の診断イベント送信、トークン使用量・所要時間・リクエスト ID の集計、成功/失敗の判定を行う。
// 呼び出し元: ./forkedAgent.ts の runForkedAgent 系の処理（`withForkAccounting(fork)`）。
import type {
  ModelRequestCompletedSnapshot,
  ModelRequestFinishedSnapshot,
} from '../model-request/types.js';
import type { NonNullableUsage } from '../protocol/schemas/common.js';
import type { Message } from '../protocol/transcript/message.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import {
  emitForkAgentStarted,
  emitForkAgentCompleted,
} from '../utils/diagnosticInterceptors.js';
import {
  customContextContext,
  snapshotCustomContext,
} from '../utils/sessionIdContext.js';
import { runLogger } from '../utils/runLogger.js';
import type { QueryCollectorResult } from './query-result-collector.js';

// 【補足】フォーク完了時に onCompleted コールバックへ渡す集計情報（成功・失敗どちらでも渡される）。
export interface ForkedAgentCompletion {
  model: string;
  requestId?: string;
  modelRequestIds: string[];
  modelRequests: ModelRequestCompletedSnapshot[];
  modelRequestResults: ModelRequestFinishedSnapshot[];
  totalUsage: NonNullableUsage;
  durationMs: number;
  success: boolean;
}

export interface ForkedAgentResult {
  /** All runtime messages yielded during the fork's query loop. （フォークのクエリループ中に yield された全実行時メッセージ） */
  messages: Message[];
  /** Accumulated token usage across all API calls in the loop. （ループ内の全 API 呼び出しのトークン使用量の合計） */
  totalUsage: NonNullableUsage;
  /** Concatenated text content from all assistant responses (convenience). （全アシスタント応答のテキストを連結したもの（利便用）） */
  textContent: string;
}

// 【補足】withForkAccounting() への入力。execute が実際にフォークのクエリを走らせる関数で、
// ここで渡される ForkRequestContext のコールバック経由でモデルリクエストごとの記録を受け取る。
export interface ForkExecution {
  execute: (request: ForkRequestContext) => Promise<QueryCollectorResult>;
  promptId: string;
  forkLabel: string;
  model: string;
  sessionScopeId?: string;
  customContext?: Readonly<Record<string, string>>;
  onCompleted?: (completion: ForkedAgentCompletion) => void;
  /** Include time spent seeding the sidechain transcript before execution. （実行前にサイドチェーン（フォーク用の別トランスクリプト）を準備した時間も所要時間に含めるための開始時刻） */
  startedAt?: number;
}

export interface ForkRequestContext {
  promptId: string;
  customContext?: Readonly<Record<string, string>>;
  onModelRequestCompleted: (request: ModelRequestCompletedSnapshot) => void;
  onModelRequestFinished: (result: ModelRequestFinishedSnapshot) => void;
}

/** Observe one fork invocation, including terminal errors and stream cancellation. （フォーク 1 回の実行を観測する。終端エラーやストリームの中断も含めて記録する）
 * 【補足】処理の流れ:
 * 1. 開始の診断イベントを送る（失敗しても無視）。
 * 2. customContext があれば AsyncLocalStorage（customContextContext.run）の文脈内で execute を実行する。
 *    AsyncLocalStorage は Java の ThreadLocal に近く、await をまたいでも値を引き継げる。
 * 3. 終了理由が error / abort なら例外を投げる（abort は AbortError という名前にそろえる）。
 * 4. finally で、成功・失敗にかかわらず使用量とリクエスト ID を集計し、完了イベントと onCompleted を呼ぶ。
 *    リクエスト ID は Set で重複を除いて集める。
 */
export async function withForkAccounting(
  options: ForkExecution,
): Promise<ForkedAgentResult> {
  const { forkLabel, model, sessionScopeId, execute } = options;
  const startTime = options.startedAt ?? Date.now();
  const forkPromptId = `${options.promptId}-fork-${forkLabel}`;
  const modelRequests: ModelRequestCompletedSnapshot[] = [];
  const modelRequestResults: ModelRequestFinishedSnapshot[] = [];

  // Best-effort lifecycle event — never block the fork.
  // ベストエフォートのライフサイクルイベント。フォークの実行を決して妨げない。
  try {
    emitForkAgentStarted({
      sessionScopeId,
      forkLabel,
      promptId: forkPromptId,
    });
  } catch {
    // diagnostic-only — swallow
    // 診断専用なので例外は握りつぶす
  }

  let collected: QueryCollectorResult | undefined;
  let success = false;
  try {
    const customContext = snapshotCustomContext(options.customContext);
    const request: ForkRequestContext = {
      promptId: forkPromptId,
      customContext,
      onModelRequestCompleted: (snapshot) => {
        modelRequests.push(snapshot);
      },
      onModelRequestFinished: (snapshot) => {
        modelRequestResults.push(snapshot);
      },
    };
    collected = customContext
      ? await customContextContext.run(customContext, execute, request)
      : await execute(request);

    if (
      collected.terminal.reason === 'error' ||
      collected.terminal.reason === 'abort'
    ) {
      const terminalError =
        collected.terminal.error ??
        new Error(
          collected.terminal.reason === 'abort'
            ? 'Forked agent was aborted'
            : 'Forked agent failed',
        );
      if (
        collected.terminal.reason === 'abort' &&
        terminalError.name === 'Error'
      ) {
        terminalError.name = 'AbortError';
      }
      throw terminalError;
    }

    const { messages, totalUsage, textContent } = collected;
    runLogger.debug(
      `Forked agent [${forkLabel}] finished: ${messages.length} msgs, ` +
        `usage: in=${collected.terminal.usage.input_tokens} out=${collected.terminal.usage.output_tokens}, ` +
        `duration=${Date.now() - startTime}ms`,
    );

    success = true;
    return { messages, totalUsage, textContent };
  } finally {
    const messages = collected?.messages ?? [];
    const totalUsage = collected?.totalUsage ?? cloneUsage();
    // 【補足】終端にリクエスト ID が無ければ、最後のアシスタントメッセージの usage から拾う。
    let requestId = collected?.terminal.requestId;
    if (!requestId) {
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (msg.type === 'assistant') {
          requestId = msg.message.usage?.request_id;
          break;
        }
      }
    }
    const durationMs = Date.now() - startTime;
    const modelRequestIds = Array.from(
      new Set([
        ...modelRequests.map((completion) => completion.requestId),
        ...modelRequestResults.map((result) => result.requestId),
        ...messages
          .filter((message) => message.type === 'assistant')
          .map((message) => message.message.usage?.request_id)
          .filter((value): value is string => Boolean(value)),
      ]),
    );
    if (requestId && !modelRequestIds.includes(requestId)) {
      modelRequestIds.push(requestId);
    }

    // Best-effort diagnostic lifecycle event — never block the fork.
    // ベストエフォートの診断用ライフサイクルイベント。フォークの実行を決して妨げない。
    try {
      emitForkAgentCompleted({
        sessionScopeId,
        forkLabel,
        promptId: forkPromptId,
        requestId,
        durationMs,
        inputTokens: totalUsage.input_tokens,
        outputTokens: totalUsage.output_tokens,
        cacheReadInputTokens: totalUsage.cache_read_input_tokens,
        cacheCreationInputTokens: totalUsage.cache_creation_input_tokens,
        success,
      });
    } catch {
      // diagnostic-only — swallow
      // 診断専用なので例外は握りつぶす
    }

    // Domain owners use the completion to enrich their existing events.
    // 各機能の担当側（ドメインオーナー）は、この完了情報を使って自分の既存イベントに情報を付け足す。
    try {
      options.onCompleted?.({
        model,
        requestId,
        modelRequestIds,
        modelRequests,
        modelRequestResults,
        totalUsage,
        durationMs,
        success,
      });
    } catch {
      // observer-only — swallow
      // 観測用のコールバックなので例外は握りつぶす（本処理の結果に影響させない）
    }
  }
}
