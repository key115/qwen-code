/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 停止中（idle / stopped）のチームメイトにメッセージやタスクが届いたとき、
// そのチームメイトを保存済みトランスクリプトから再開（wake）させる。
// 動作中のチームメイトなら agent-team-controller.ts のシグナルで起こせるが、ループ自体が終了している
// 場合はこちらで新たにエージェント実行を起動する必要がある。
// 主な呼び出し元:
//   - agents/teams/agent-team-tools.ts の SendMessage（宛先がシグナルで起こせなかった場合）
//   - tools/taskTools.ts（タスクを割り当てた担当者を起こす）

import { getBusinessInfoFromContext } from '../../utils/sessionIdContext.js';
import type { AgentLoopContext } from '../../config/agent-loop-context.js';
import type { AgentUnifiedTask } from '../../tasks/unified-task.js';
import { isAbortError } from '../../utils/errors.js';
import { runLogger } from '../../utils/runLogger.js';
import { tryRegisterTeammateController } from './agent-team-controller.js';
import { IN_PROCESS_TEAMMATE_TASK_TYPE } from './agent-teams-feature.js';
import {
  deriveTeammateIdleSummary,
  publishTeammateIdleNotification,
} from './agent-team-main-delivery.js';
import {
  claimAgentTeamMemberWake,
  readTeamInbox,
  TEAM_LEAD_MEMBER_NAME,
  type TeamMailboxMessage,
  updateAgentTeamMemberStatus,
} from './agent-team-runtime.js';
import { runLocalAgentInvocation } from '../local-agent-runner.js';
import { formatTeammateMessage } from './agent-team-peer-message.js';
import { AgentTerminateMode } from '../types.js';
import {
  getSubagentArtifactContext,
  readSubagentTranscript,
} from '../../services/subagent-transcript.js';

// 【補足】起こさなかった（woken: false）理由。文字列リテラルのユニオン型で、Java なら enum に相当する。
//   team_lead: 宛先がリーダー（メインエージェント）なので対象外 / missing_context: 実行コンテキストなし
//   team_not_found / member_not_found: チームやメンバーが存在しない / already_running: すでに実行中
//   missing_task_id: メンバーにタスク ID が無い / agent_not_found / not_local_agent: エージェント定義の問題
export type WakeTeamMemberReason =
  | 'team_lead'
  | 'team_not_found'
  | 'member_not_found'
  | 'already_running'
  | 'missing_task_id'
  | 'agent_not_found'
  | 'not_local_agent'
  | 'missing_context';

export interface WakeTeamMemberResult {
  woken: boolean;
  reason?: WakeTeamMemberReason;
  agentId?: string;
  taskId?: string;
  outputPath?: string;
}

// 【補足】チームメイトがアイドルなら起こす。処理の流れ:
//   1. 対象がリーダーでないこと、コンテキストがあることを確認。
//   2. claimAgentTeamMemberWake() でメンバー状態を「起動中」に排他的に切り替える（二重起動防止）。
//      allowStaleRunning が true なら、running のまま放置された古い状態も起動対象として扱う。
//   3. エージェント定義を確認。問題があればメンバーを stopped に戻して理由を返す。
//   4. tryRegisterTeammateController() でプロセス内の二重起動も防ぐ。
//   5. 受信箱の未読を 1 業務分まとめて既読化して取り出し、再開プロンプトにする
//      （未読が無ければ今回のメッセージだけを使う）。
//   6. runLocalAgentInvocation() を resumeFromTranscript で起動（await しない＝バックグラウンド）。
//   7. 終了時: 状態更新とアイドル通知 → 後始末 → まだ未読が残っていれば自分自身を再帰的に呼んで再度起こす。
//   8. タスク登録完了か 1 秒経過まで待ってから、起動結果を返す。
export async function wakeTeamMemberIfIdle(params: {
  context: AgentLoopContext | undefined;
  teamName: string;
  memberName: string;
  senderName: string;
  message: string;
  parentToolUseId?: string;
  customContext?: Readonly<Record<string, string>>;
  allowStaleRunning?: boolean;
}): Promise<WakeTeamMemberResult> {
  // 【補足】分割代入（destructuring）。params から各プロパティを同名の変数として取り出し、
  // allowStaleRunning が未指定なら false を既定値にする。
  const callerBusiness = getBusinessInfoFromContext();
  const {
    context,
    teamName,
    memberName,
    senderName,
    message,
    parentToolUseId,
    customContext,
    allowStaleRunning = false,
  } = params;
  if (memberName === TEAM_LEAD_MEMBER_NAME) {
    return { woken: false, reason: 'team_lead' };
  }
  if (!context) {
    return { woken: false, reason: 'missing_context' };
  }

  const claimed = await claimAgentTeamMemberWake({
    teamName,
    memberName,
    allowStaleRunning,
  });
  if (!claimed.claimed) {
    return { woken: false, reason: claimed.reason };
  }
  const memberTaskId = claimed.member.taskId;
  if (!memberTaskId) {
    await updateAgentTeamMemberStatus({
      teamName,
      memberName,
      status: 'stopped',
    });
    return { woken: false, reason: 'missing_task_id' };
  }

  const definition = context.config
    .getAgentRegistry()
    .getDefinition(claimed.member.agentType);
  if (!definition) {
    await updateAgentTeamMemberStatus({
      teamName,
      memberName,
      status: 'stopped',
    });
    return { woken: false, reason: 'agent_not_found' };
  }
  if (definition.kind !== 'local') {
    await updateAgentTeamMemberStatus({
      teamName,
      memberName,
      status: 'stopped',
    });
    return { woken: false, reason: 'not_local_agent' };
  }
  const unregisterController = tryRegisterTeammateController(
    claimed.member.agentId,
  );
  if (!unregisterController) {
    return {
      woken: false,
      reason: 'already_running',
      agentId: claimed.member.agentId,
      taskId: memberTaskId,
    };
  }

  // 【補足】受信箱の読み込みに失敗したら、登録したコントローラーを解除してから例外を再送出する
  // （解除しないと、以後このチームメイトが永久に「実行中」と見なされてしまう）。
  let pendingMessages: TeamMailboxMessage[];
  try {
    pendingMessages = await readTeamInbox({
      teamName,
      memberName,
      unreadOnly: true,
      markRead: true,
      oneBusinessBatch: true,
    });
  } catch (error) {
    unregisterController();
    throw error;
  }
  // 【補足】業務情報・カスタムコンテキストは先頭の未読メッセージのものを優先し、無ければ呼び出し元のものを使う。
  const businessInfo = pendingMessages[0]?.businessInfo ?? callerBusiness;
  const messageCustomContext =
    pendingMessages[0]?.customContext ?? customContext;
  const resumePrompt =
    pendingMessages.length > 0
      ? pendingMessages
          .map((pending) =>
            formatTeammateMessage({
              from: pending.from,
              text: pending.text,
              summary: pending.summary,
              color: pending.color,
            }),
          )
          .join('\n\n')
      : formatTeammateMessage({ from: senderName, text: message });

  let registeredTask:
    | {
        taskId: string;
        agentId: string;
        outputPath: string;
      }
    | undefined;
  // 【補足】外から resolve できる Promise を 2 つ用意する:
  //   - taskRegistered: タスクレジストリへの登録完了（呼び出し元に ID を返すために待つ）
  //   - wakeSettlement: 終了後の後始末完了。terminationBarrier として渡し、kill 要求時に
  //     後始末（状態更新・通知）が終わるまで停止完了を遅らせる
  // lifecycleAbortController はこの再開実行専用の中断用コントローラーで、タスクに登録して kill に使わせる。
  let markTaskRegistered: (() => void) | undefined;
  const taskRegistered = new Promise<void>((resolve) => {
    markTaskRegistered = resolve;
  });
  let resolveWakeSettlement: (() => void) | undefined;
  const wakeSettlement = new Promise<void>((resolve) => {
    resolveWakeSettlement = resolve;
  });
  const lifecycleAbortController = new AbortController();
  const wakeRun = runLocalAgentInvocation({
    parentBusinessInfo: businessInfo,
    customContext: messageCustomContext,
    definition,
    context,
    agentArgs: { query: resumePrompt },
    signal: lifecycleAbortController.signal,
    description: claimed.member.description ?? `Wake teammate ${memberName}`,
    invocationName: memberName,
    teamName,
    cwdOverride: claimed.member.cwd,
    modelOverride: claimed.member.resolvedModel,
    parentToolUseId,
    completionBehavior: 'notify',
    emitSdkSideEvents: true,
    emitSdkTaskNotification: false,
    agentId: claimed.member.agentId,
    resumeFromTranscript: true,
    taskType: IN_PROCESS_TEAMMATE_TASK_TYPE,
    preserveTaskOnTeammateIdle: true,
    terminationBarrier: wakeSettlement,
    onTaskRegistered: (task) => {
      registeredTask = task;
      context.taskRegistry?.update(`a-${task.agentId}`, {
        isBackgrounded: true,
        isIdle: false,
        abortController: lifecycleAbortController,
      } as Partial<AgentUnifiedTask>);
      markTaskRegistered?.();
    },
  });
  // 【補足】実行完了後の処理。GOAL（正常完了）ならトランスクリプトを読んでアイドル要約を作り、
  // メンバー状態を idle に（失敗なら stopped に）してリーダーへアイドル通知を送る。
  // タスクの status を 'running' のまま isIdle: true にするのは、チームメイトが「生きているが待機中」
  // であることを表すため【推測】。
  const wakeFinalization = wakeRun
    .then(async (outcome) => {
      const completed = outcome.terminateReason === AgentTerminateMode.GOAL;
      let transcript:
        | Awaited<ReturnType<typeof readSubagentTranscript>>
        | undefined;
      if (completed) {
        try {
          transcript = await readSubagentTranscript(
            getSubagentArtifactContext(context.config),
            context.config.getSessionId(),
            outcome.agentId,
          );
        } catch (error) {
          runLogger.warn(
            `[AgentTeamWakeup] Could not read transcript for idle summary from "${memberName}":`,
            error,
          );
        }
      }
      await updateAgentTeamMemberStatus({
        teamName,
        memberName,
        status: completed ? 'idle' : 'stopped',
      });
      context.taskRegistry?.update(`a-${outcome.agentId}`, {
        status: completed ? 'running' : 'failed',
        isIdle: true,
        result: outcome.finalResult,
        ...(completed ? {} : { endTime: Date.now() }),
      } as Partial<AgentUnifiedTask>);
      await publishTeammateIdleNotification({
        config: context.config,
        teamName,
        memberName,
        agentId: outcome.agentId,
        taskId: outcome.taskId,
        idleReason: completed ? 'available' : 'failed',
        summary: completed
          ? outcome.teammateIdleSummary ??
            deriveTeammateIdleSummary(transcript?.messages ?? [])
          : undefined,
        failureReason: completed ? undefined : outcome.finalResult,
      });
    })
    // 【補足】例外時はメンバーを stopped にする。中断（kill）による終了なら通知もログも出さない。
    // 後始末中の失敗で本来のエラー処理が崩れないよう、各処理に `.catch(() => {})` を付けている。
    .catch(async (error) => {
      const aborted = isAbortError(error);
      await updateAgentTeamMemberStatus({
        teamName,
        memberName,
        status: 'stopped',
      }).catch(() => {});
      if (!aborted) {
        await publishTeammateIdleNotification({
          config: context.config,
          teamName,
          memberName,
          agentId: claimed.member.agentId,
          taskId: registeredTask?.taskId ?? memberTaskId,
          idleReason: 'failed',
          failureReason: error instanceof Error ? error.message : String(error),
        }).catch(() => {});
        runLogger.warn(
          `[AgentTeamWakeup] Teammate "${memberName}" in team "${teamName}" failed after message from "${senderName}":`,
          error,
        );
      }
    })
    // 【補足】成功・失敗にかかわらず実行される後始末。コントローラーを解除し、終了バリアを解放する。
    // 中断されていなければ受信箱を再確認し、実行中に届いた未読があれば再び起こす（取りこぼし防止）。
    .finally(async () => {
      unregisterController();
      resolveWakeSettlement?.();
      if (lifecycleAbortController.signal.aborted) return;
      try {
        const remaining = await readTeamInbox({
          teamName,
          memberName,
          unreadOnly: true,
        });
        if (remaining.length > 0) {
          await wakeTeamMemberIfIdle({
            context,
            teamName,
            memberName,
            senderName: remaining[0].from,
            message: remaining[0].text,
            customContext,
          });
        }
      } catch (error) {
        runLogger.warn(
          '[AgentTeamWakeup] Failed to schedule remaining inbox batch',
          error,
        );
      }
    });
  // 【補足】wakeFinalization は意図的に await しない（fire-and-forget）。
  // 登録完了か 1 秒経過のどちらか早い方だけ待って呼び出し元へ返す。
  void wakeFinalization;
  await Promise.race([
    taskRegistered,
    new Promise((resolve) => setTimeout(resolve, 1000)),
  ]);

  return {
    woken: true,
    agentId: registeredTask?.agentId ?? claimed.member.agentId,
    taskId: registeredTask?.taskId ?? memberTaskId,
    outputPath: registeredTask?.outputPath,
  };
}
