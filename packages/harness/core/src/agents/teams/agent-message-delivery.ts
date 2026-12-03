/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チームのメッセージ送信ツール（SendMessage）が、宛先が
// 「チームメイトではない通常のバックグラウンドエージェント」だった場合にメッセージを届ける処理。
//   - 実行中（running）の宛先 → queueMessageForRunningAgent() で次のツールラウンドに割り込ませる
//   - 停止済みの宛先 → resumeBackgroundAgentWithMessage() でトランスクリプトから再開し、
//     メッセージを新しいクエリとして渡す
// 呼び出し元は agents/teams/agent-team-tools.ts の SendMessage ツール実装。

import type { AgentLoopContext } from '../../config/agent-loop-context.js';
import type { MessageOrigin } from '../../input/types.js';
import { wrapTextByOrigin } from '../../input/origin-content-wrapping.js';
import { enqueue, enqueuePendingNotification } from '../../services/messageQueueManager.js';
import { buildTaskNotificationXml } from '../../services/taskNotification.js';
import type { AgentUnifiedTask } from '../../tasks/unified-task.js';
import { runLogger } from '../../utils/runLogger.js';
import { runLocalAgentInvocation } from '../local-agent-runner.js';
import { snapshotCustomContext } from '../../utils/sessionIdContext.js';
import { AgentTerminateMode } from '../types.js';

// 【補足】実行中のエージェントへメッセージを届ける。
// services/messageQueueManager.ts のグローバルなコマンドキューに積むだけで、即座には処理しない。
// targetAgentId で宛先エージェントを指定するため、そのエージェントのループが次のツールラウンドで
// キューから取り出し、ユーザー入力に相当するメッセージとして会話に挿入する。
//   - priority: 'next' … タスク完了通知（'later'）より優先して処理される
//   - isMeta: true     … 人間の入力ではなくシステム的に挿入されたメッセージであることを示す
//   - origin           … 送り手情報。受信側でメッセージを送り手ごとのタグで包むのに使われる
export function queueMessageForRunningAgent(params: {
  context: AgentLoopContext;
  recipient: AgentUnifiedTask;
  message: string;
  origin: MessageOrigin;
}): void {
  enqueue({
    prompt: params.message,
    commandMode: 'prompt',
    priority: 'next',
    isMeta: true,
    sessionId: params.context.config.getSessionId(),
    targetAgentId: params.recipient.agentId,
    origin: params.origin,
  });
}

// 【補足】停止済み（完了・失敗など）のバックグラウンドエージェントを、保存済みトランスクリプトから
// 再開させ、送られたメッセージを新しいクエリとして与える。
// 処理の流れ:
//   1. エージェント種別（agentType）の定義をレジストリから取得。ローカル定義でなければ例外。
//   2. runLocalAgentInvocation() を resumeFromTranscript: true で起動（await しない＝バックグラウンド実行）。
//   3. タスクレジストリへの登録完了（onTaskRegistered）を Promise で待つ。ただし最大 1 秒で打ち切る。
//   4. 実行完了/失敗時には、所有者（ownerAgentId）宛てにタスク完了通知 XML をキューへ積む。
// 戻り値は再開後のエージェント ID・タスク ID・出力ファイルパス（登録が間に合わなければ元の値）。
export async function resumeBackgroundAgentWithMessage(params: {
  context: AgentLoopContext;
  recipient: AgentUnifiedTask;
  message: string;
  origin: MessageOrigin;
  parentToolUseId?: string;
  customContext?: Readonly<Record<string, string>>;
}): Promise<{
  agentId: string;
  taskId: string;
  outputPath?: string;
}> {
  const definition = params.context.config
    .getAgentRegistry()
    .getDefinition(params.recipient.agentType);
  if (!definition || definition.kind !== 'local') {
    throw new Error(
      `Agent type "${params.recipient.agentType}" is not available for local resume.`,
    );
  }

  // 【補足】「外から resolve できる Promise」を作る定型パターン。
  // Promise コンストラクタの resolve 関数を変数に退避し、onTaskRegistered コールバック内で呼ぶ。
  // Java の CompletableFuture を作って後から complete() するのと同じ発想。
  let registered:
    | { agentId: string; taskId: string; outputPath: string }
    | undefined;
  let resolveRegistered: (() => void) | undefined;
  const taskRegistered = new Promise<void>((resolve) => {
    resolveRegistered = resolve;
  });
  const resumed = runLocalAgentInvocation({
    definition,
    context: params.context,
    // 【補足】メッセージは送り手（origin）を示すタグで包んでからクエリとして渡す。
    // 中断シグナルは新規の AbortController のもので、呼び出し元ターンのキャンセルとは切り離される
    // （再開したエージェントは呼び出し元のツール呼び出しより長く生き続けるため）。
    agentArgs: {
      query: wrapTextByOrigin(params.message, params.origin),
    },
    signal: new AbortController().signal,
    description: params.recipient.description,
    invocationName: params.recipient.agentName,
    cwdOverride: params.recipient.worktreePath,
    modelOverride: params.recipient.resolvedModel,
    parentToolUseId: params.parentToolUseId,
    customContext: params.customContext,
    completionBehavior: 'notify',
    emitSdkSideEvents: true,
    emitSdkTaskNotification: true,
    agentId: params.recipient.agentId,
    resumeFromTranscript: true,
    taskType: 'local_agent',
    // 【補足】タスクレジストリに登録された時点で呼ばれる。キー `a-<agentId>` のタスクを
    // バックグラウンド扱いにし、待機中の taskRegistered Promise を解決する。
    onTaskRegistered: (task) => {
      registered = task;
      params.context.taskRegistry?.update(`a-${task.agentId}`, {
        isBackgrounded: true,
      } as Partial<AgentUnifiedTask>);
      resolveRegistered?.();
    },
  });

  // 【補足】`void` は「この Promise を意図的に await しない（fire-and-forget）」ことを示す書き方で、
  // 未処理 Promise を警告する lint ルールを抑止する。結果は then/catch で通知キューに流す。
  // 通知は 'task-notification' モードで所有者エージェント宛てに積まれ、所有者の次のターンで読まれる。
  void resumed
    .then((outcome) => {
      const completed = outcome.terminateReason === AgentTerminateMode.GOAL;
      enqueuePendingNotification({
        prompt: buildTaskNotificationXml({
          taskId: outcome.taskId,
          outputPath: outcome.outputPath ?? '',
          status: completed ? 'completed' : 'failed',
          summary: completed
            ? `Agent "${params.recipient.agentName}" finished`
            : `Agent "${params.recipient.agentName}" failed`,
          toolUseId: params.parentToolUseId,
          result: outcome.finalResult,
          usage: {
            totalTokens: outcome.totalTokens ?? 0,
            toolUses: outcome.toolCalls ?? 0,
            durationMs: outcome.durationMs ?? 0,
          },
        }),
        commandMode: 'task-notification',
        priority: 'next',
        sessionId: params.context.config.getSessionId(),
        targetAgentId: params.recipient.ownerAgentId,
        ...(params.customContext !== undefined
          ? { customContext: snapshotCustomContext(params.customContext) }
          : {}),
      });
      params.context.taskRegistry?.markNotified(`a-${outcome.agentId}`);
    })
    // 【補足】起動自体の失敗や実行中の例外。失敗通知を積み、通知済みとしてマークしてからログを残す。
    .catch((error) => {
      enqueuePendingNotification({
        prompt: buildTaskNotificationXml({
          taskId: params.recipient.taskId,
          outputPath: registered?.outputPath ?? params.recipient.outputPath ?? '',
          status: 'failed',
          summary: `Agent "${params.recipient.agentName}" failed`,
          toolUseId: params.parentToolUseId,
          result: error instanceof Error ? error.message : String(error),
        }),
        commandMode: 'task-notification',
        priority: 'next',
        sessionId: params.context.config.getSessionId(),
        targetAgentId: params.recipient.ownerAgentId,
        ...(params.customContext !== undefined
          ? { customContext: snapshotCustomContext(params.customContext) }
          : {}),
      });
      params.context.taskRegistry?.markNotified(
        `a-${params.recipient.agentId}`,
      );
      runLogger.warn(
        `[AgentMessageDelivery] Agent "${params.recipient.agentName}" failed after resume:`,
        error,
      );
    });

  // 【補足】タスク登録完了か 1 秒経過のどちらか早い方まで待つ（Promise.race）。
  // 登録情報（新しい出力パス等）をツール結果に含めたいが、登録が遅れても送信ツールを
  // 無期限にブロックしないためのタイムアウト。
  await Promise.race([
    taskRegistered,
    new Promise((resolve) => setTimeout(resolve, 1000)),
  ]);

  return {
    agentId: registered?.agentId ?? params.recipient.agentId,
    taskId: registered?.taskId ?? params.recipient.taskId,
    outputPath: registered?.outputPath ?? params.recipient.outputPath,
  };
}
