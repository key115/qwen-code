/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getAssistantTextBlocks,
  loadAllSubagentTranscripts,
  reconcileAgentTaskRecords,
  CoreToolCallStatus,
  type AgentTaskStatus,
  type AgentColor,
  type LoadedSubagentTranscript,
  type Message,
  type SubagentProgress,
  SUBAGENT_PROGRESS_ACTIVITY_LIMIT,
} from '@qwen-code/core';
import type { IndividualToolCallDisplay } from '../ui/types.js';
import { projectSubagentToolCallDisplay } from '../ui/utils/toolDisplayProjection.js';
import { projectSubagentRecentActivity } from './subagentTraceProjection.js';

// 【補足】このファイルの役割: セッション再開時に、サブエージェント（親エージェントが Agent/Task ツールで起動した
// 子エージェント）の実行履歴をディスクから読み込み、TUI の表示用データ（ツール呼び出し表示）に復元する。
// これがないと、再開後の画面でサブエージェントの進捗・結果が空の表示になってしまう。
// 主な呼び出し元: ui/hooks/useSessionResume.ts（loadResumedSubagentHistory() と attachResumedSubagentTrace()）。
// 表示用アクティビティへの変換は subagentTraceProjection.ts が担当する。

// 【補足】1 つのサブエージェントの復元結果。parentToolUseId は親の会話でそのサブエージェントを起動した
// ツール呼び出しの ID で、画面上のどのツール表示に結び付けるかの手がかりになる。

export interface ResumedSubagentTrace {
  agentName: string;
  parentToolUseId?: string;
  progress: SubagentProgress;
}

// 【補足】サブエージェントのメッセージから最初に見つかった parent_tool_use_id を返す。
// `'x' in obj` はプロパティの存在確認で、メッセージ型ごとにプロパティの有無が異なるため型の絞り込みに使っている。
function getParentToolUseId(
  transcript: LoadedSubagentTranscript,
): string | undefined {
  for (const message of transcript.messages) {
    if (
      'parent_tool_use_id' in message &&
      typeof message.parent_tool_use_id === 'string' &&
      message.parent_tool_use_id.length > 0
    ) {
      return message.parent_tool_use_id;
    }
  }
  return undefined;
}

// 【補足】Extract<Message, { type: 'assistant' }> はユニオン型 Message のうち type が 'assistant' のものだけを取り出す型。
function getAssistantText(
  message: Extract<Message, { type: 'assistant' }>,
): string {
  return getAssistantTextBlocks(message).join('\n\n');
}

// 【補足】永続化されたタスク状態を表示用の進捗状態に変換する。'failed'/'interrupted' はどちらも 'error' 表示、
// 記録がない（undefined）場合は完了扱いにする。
function mapTaskStatus(status?: AgentTaskStatus): SubagentProgress['state'] {
  switch (status) {
    case 'running':
      return 'running';
    case 'cancelled':
      return 'cancelled';
    case 'failed':
    case 'interrupted':
      return 'error';
    case 'completed':
    default:
      return 'completed';
  }
}

// 【補足】1 つのサブエージェントのトランスクリプトを表示用データに変換する。
// - エージェント名: 呼び出し名 → 種類 → agentId の順に、最初に存在するものを使う
// - 最終結果: タスク記録の result、なければ最後のアシスタント応答テキスト
// - 直近アクティビティ: 上限件数（SUBAGENT_PROGRESS_ACTIVITY_LIMIT）だけ残し、大きくなりがちな
//   toolInput/toolResult は分割代入で取り除く（`_` 始まりの変数は未使用であることを示す慣習）
function toResumedSubagentTrace(
  transcript: LoadedSubagentTranscript,
  taskByAgentId: Map<string, { status: AgentTaskStatus; result?: string }>,
  projectRoot: string,
): ResumedSubagentTrace | null {
  if (transcript.messages.length === 0) {
    return null;
  }

  const agentName =
    transcript.metadata?.invocationName ??
    transcript.metadata?.agentType ??
    transcript.agentId;
  const taskRecord = taskByAgentId.get(transcript.agentId);
  const lastAssistant = transcript.messages.findLast(
    (message): message is Extract<Message, { type: 'assistant' }> =>
      message.type === 'assistant',
  );
  const finalResult =
    taskRecord?.result ??
    (lastAssistant ? getAssistantText(lastAssistant) : undefined);
  const fullActivity = projectSubagentRecentActivity(transcript.messages, {
    targetDir: projectRoot,
  });
  const recentActivity = fullActivity
    .slice(-SUBAGENT_PROGRESS_ACTIVITY_LIMIT)
    .map(({ toolInput: _toolInput, toolResult: _toolResult, ...item }) => item);

  return {
    agentName,
    parentToolUseId: getParentToolUseId(transcript),
    progress: {
      isSubagentProgress: true,
      agentName,
      agentId: transcript.agentId,
      color: transcript.metadata?.color as AgentColor | undefined,
      toolUseCount: fullActivity.filter((item) => item.type === 'tool_call')
        .length,
      recentActivity,
      state: mapTaskStatus(taskRecord?.status),
      result: finalResult,
    },
  };
}

// 【補足】指定セッションの全サブエージェントの履歴を読み込む。
// トランスクリプトとタスク記録を Promise.all で並行して読み込み、agentId で突き合わせる。
// sessionTranscriptPath があればそれを基準に成果物の場所を決め、なければ projectRoot を基準にする。
export async function loadResumedSubagentHistory(
  projectRoot: string,
  sessionId: string,
  sessionTranscriptPath?: string,
): Promise<ResumedSubagentTrace[]> {
  const artifactContext = sessionTranscriptPath
    ? { sessionTranscriptPath }
    : projectRoot;
  const [transcripts, taskRecords] = await Promise.all([
    loadAllSubagentTranscripts(artifactContext, sessionId),
    reconcileAgentTaskRecords(artifactContext, sessionId),
  ]);
  const taskByAgentId = new Map(
    taskRecords.map((record) => [
      record.agentId,
      { status: record.status, result: record.result },
    ]),
  );

  return transcripts
    .map((transcript) =>
      toResumedSubagentTrace(transcript, taskByAgentId, projectRoot),
    )
    .filter((trace): trace is ResumedSubagentTrace => trace !== null);
}

// 【補足】復元した履歴から TUI のツール呼び出し表示（IndividualToolCallDisplay）を作る。
// 進捗状態をツール呼び出しのステータスに対応付ける（error → Error、cancelled → Cancelled、running → Executing、それ以外は Success）。
export function buildResumedSubagentToolCall(
  trace: ResumedSubagentTrace,
): IndividualToolCallDisplay {
  let status = CoreToolCallStatus.Success;
  if (trace.progress.state === 'error') {
    status = CoreToolCallStatus.Error;
  } else if (trace.progress.state === 'cancelled') {
    status = CoreToolCallStatus.Cancelled;
  } else if (trace.progress.state === 'running') {
    status = CoreToolCallStatus.Executing;
  }

  return projectSubagentToolCallDisplay({
    callId: trace.parentToolUseId ?? `resumed-subagent:${trace.agentName}`,
    agentName: trace.agentName,
    progress: trace.progress,
    status,
  });
}

// 【補足】既存のツール表示（親会話の履歴から復元されたもの）に、サブエージェントの履歴・結果表示を上書きして結合する。
// 説明・タイトルは既存の値を優先し、無い場合だけ復元側の値を使う。
export function attachResumedSubagentTrace(
  tool: IndividualToolCallDisplay,
  trace: ResumedSubagentTrace,
): IndividualToolCallDisplay {
  const resumedTool = buildResumedSubagentToolCall(trace);

  return {
    ...tool,
    kind: resumedTool.kind,
    name: resumedTool.name,
    description: tool.description || resumedTool.description,
    displayTitle: tool.displayTitle ?? resumedTool.displayTitle,
    resultDisplay: resumedTool.resultDisplay,
    renderOutputAsMarkdown: resumedTool.renderOutputAsMarkdown,
    subagentHistory: resumedTool.subagentHistory,
  };
}
