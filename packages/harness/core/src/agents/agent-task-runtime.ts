/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ExecutionLifecycleService } from '../services/executionLifecycleService.js';
import {
  getSubagentTranscriptDir,
  type SubagentArtifactContext,
} from '../services/subagent-transcript.js';
import {
  isFileAccessDeniedError,
  isNodeError,
  warnFileAccessDegraded,
} from '../utils/errors.js';
import type { CompletionBehavior } from '../services/executionLifecycleService.js';

// 【補足】このファイルの役割: バックグラウンドで動くサブエージェント（Agent タスク）の状態を、
// セッションのトランスクリプト用ディレクトリ配下に JSON ファイル（`<…>/<sessionId>/subagents/task-<taskId>.json`）
// として永続化する小さなストア。CRUD 相当の関数群を提供する。
// 主な呼び出し元:
//   - src/agents/subagent-tool.ts / local-agent-runner.ts（起動時に registerAgentTask）
//   - src/agents/run-agent.ts（進行・完了時に updateAgentTaskRecord / completeAgentTaskRecord）
//   - packages/harness/cli/src/utils/subagentResume.ts（セッション再開時に reconcileAgentTaskRecords）
// 方針: ファイルへのアクセス権が無い環境（読み取り専用ディスク等）では例外にせず警告して
// 「永続化なし」で動作を続ける（warnFileAccessDegraded）。それ以外のエラーは呼び出し元へ投げる。

// 【補足】タスクの状態。ユニオン型（文字列リテラル型の列挙）で、Java の enum に近い役割を持つ。
// 'interrupted' は、所有プロセスが終了したまま 'running' で残ったタスクを再開時に補正したときの状態。
export type AgentTaskStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export interface AgentTaskRecord {
  taskId: string;
  sessionId: string;
  executionId?: number;
  agentId: string;
  agentType: string;
  /** Agent 首次启动时解析出的模型。 （Agent の初回起動時に解決されたモデル。） */
  resolvedModel?: string;
  description: string;
  invocationName?: string;
  teamName?: string;
  parentToolUseId?: string;
  outputPath?: string;
  transcriptPath?: string;
  worktreePath?: string;
  completionBehavior?: CompletionBehavior;
  status: AgentTaskStatus;
  summary?: string;
  result?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

// 【補足】registerAgentTask の引数。projectRoot は文字列（プロジェクトルート）か、
// セッショントランスクリプトのパスを持つオブジェクト（SubagentArtifactContext）で、保存先の決定に使う。
export interface RegisterAgentTaskParams {
  projectRoot: SubagentArtifactContext;
  sessionId: string;
  taskId: string;
  executionId?: number;
  agentId: string;
  agentType: string;
  resolvedModel?: string;
  description: string;
  invocationName?: string;
  teamName?: string;
  parentToolUseId?: string;
  outputPath?: string;
  transcriptPath?: string;
  worktreePath?: string;
  completionBehavior?: CompletionBehavior;
  summary?: string;
}

// 【補足】更新用の型。`Omit<T, K>` で識別子・作成日時など不変の項目を除き、
// `Partial<T>` で残りをすべて省略可能にしている（部分更新用 DTO のイメージ）。
type AgentTaskRecordUpdate = Partial<
  Omit<
    AgentTaskRecord,
    'taskId' | 'sessionId' | 'agentId' | 'agentType' | 'createdAt'
  >
>;

function getAgentTaskRecordPath(
  projectRoot: SubagentArtifactContext,
  sessionId: string,
  taskId: string,
): string {
  return path.join(
    getSubagentTranscriptDir(projectRoot, sessionId),
    `task-${taskId}.json`,
  );
}

function warnPersistenceUnavailable(
  operation: string,
  targetPath: string,
  error: unknown,
): void {
  warnFileAccessDegraded('agent.task', operation, targetPath, error);
}

// 【補足】レコードを JSON で書き込む（ディレクトリが無ければ作成）。権限エラーのみ握りつぶして警告する。
async function writeRecord(
  projectRoot: SubagentArtifactContext,
  sessionId: string,
  record: AgentTaskRecord,
): Promise<void> {
  const recordPath = getAgentTaskRecordPath(
    projectRoot,
    sessionId,
    record.taskId,
  );
  try {
    await fs.mkdir(path.dirname(recordPath), { recursive: true });
    await fs.writeFile(recordPath, JSON.stringify(record), 'utf8');
  } catch (error) {
    if (!isFileAccessDeniedError(error)) {
      throw error;
    }
    warnPersistenceUnavailable('write', recordPath, error);
  }
}

// 【補足】新しいタスクを 'running' 状態で登録し、作成したレコードを返す。
export async function registerAgentTask(
  params: RegisterAgentTaskParams,
): Promise<AgentTaskRecord> {
  const now = Date.now();
  const record: AgentTaskRecord = {
    taskId: params.taskId,
    sessionId: params.sessionId,
    executionId: params.executionId,
    agentId: params.agentId,
    agentType: params.agentType,
    resolvedModel: params.resolvedModel,
    description: params.description,
    invocationName: params.invocationName,
    teamName: params.teamName,
    parentToolUseId: params.parentToolUseId,
    outputPath: params.outputPath,
    transcriptPath: params.transcriptPath,
    worktreePath: params.worktreePath,
    completionBehavior: params.completionBehavior,
    status: 'running',
    summary: params.summary,
    createdAt: now,
    updatedAt: now,
  };
  await writeRecord(params.projectRoot, params.sessionId, record);
  return record;
}

// 【補足】1 件読み込む。ファイルが無い（ENOENT）か権限エラーなら null を返す。
export async function readAgentTaskRecord(
  projectRoot: SubagentArtifactContext,
  sessionId: string,
  taskId: string,
): Promise<AgentTaskRecord | null> {
  const recordPath = getAgentTaskRecordPath(projectRoot, sessionId, taskId);
  try {
    const raw = await fs.readFile(recordPath, 'utf8');
    return JSON.parse(raw) as AgentTaskRecord;
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return null;
    }
    if (isFileAccessDeniedError(error)) {
      warnPersistenceUnavailable('read', recordPath, error);
      return null;
    }
    throw error;
  }
}

// 【補足】既存レコードを読み、スプレッド構文（`...`）で上書きマージして書き戻す（読み→変更→書きの
// 単純な方式で、排他制御はしない）。レコードが無ければ null を返し、新規作成はしない。
export async function updateAgentTaskRecord(
  projectRoot: SubagentArtifactContext,
  sessionId: string,
  taskId: string,
  update: AgentTaskRecordUpdate,
): Promise<AgentTaskRecord | null> {
  const existing = await readAgentTaskRecord(projectRoot, sessionId, taskId);
  if (!existing) {
    return null;
  }

  const next: AgentTaskRecord = {
    ...existing,
    ...update,
    updatedAt: Date.now(),
  };
  await writeRecord(projectRoot, sessionId, next);
  return next;
}

// 【補足】完了扱いにする。status 未指定なら 'completed'（failed/cancelled 等も指定可）とし、completedAt を記録する。
export async function completeAgentTaskRecord(
  projectRoot: SubagentArtifactContext,
  sessionId: string,
  taskId: string,
  update: AgentTaskRecordUpdate = {},
): Promise<AgentTaskRecord | null> {
  return updateAgentTaskRecord(projectRoot, sessionId, taskId, {
    ...update,
    status: update.status ?? 'completed',
    completedAt: Date.now(),
  });
}

export async function deleteAgentTaskRecord(
  projectRoot: SubagentArtifactContext,
  sessionId: string,
  taskId: string,
): Promise<void> {
  const recordPath = getAgentTaskRecordPath(projectRoot, sessionId, taskId);
  try {
    await fs.rm(recordPath, { force: true });
  } catch (error) {
    if (!isFileAccessDeniedError(error)) {
      throw error;
    }
    warnPersistenceUnavailable('delete', recordPath, error);
  }
}

// 【補足】セッションの全タスクレコードを読み込み、作成日時の昇順で返す。
// ファイル名 `task-<id>.json` から taskId を取り出し、Promise.all で並列に読み込む。
// `(record): record is AgentTaskRecord => …` は型ガード（type predicate）で、filter 後の配列から null を除いた型にする。
export async function loadAgentTaskRecords(
  projectRoot: SubagentArtifactContext,
  sessionId: string,
): Promise<AgentTaskRecord[]> {
  const dir = getSubagentTranscriptDir(projectRoot, sessionId);
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return [];
    }
    if (isFileAccessDeniedError(error)) {
      warnPersistenceUnavailable('list', dir, error);
      return [];
    }
    throw error;
  }

  const taskIds = names
    .filter((name) => name.startsWith('task-') && name.endsWith('.json'))
    .map((name) => name.slice('task-'.length, -'.json'.length));

  const records = await Promise.all(
    taskIds.map((taskId) =>
      readAgentTaskRecord(projectRoot, sessionId, taskId),
    ),
  );

  return records
    .filter((record): record is AgentTaskRecord => record !== null)
    .sort((left, right) => left.createdAt - right.createdAt);
}

// 【補足】セッション再開時の整合処理。'running' のまま残っているが、実行 ID（executionId）が
// もう ExecutionLifecycleService 上で生きていないレコードは、所有プロセスが落ちたとみなして
// 'interrupted' として完了させる。executionId が無いものや実行中のものはそのまま返す。
// 呼び出し元: packages/harness/cli/src/utils/subagentResume.ts。
export async function reconcileAgentTaskRecords(
  projectRoot: SubagentArtifactContext,
  sessionId: string,
): Promise<AgentTaskRecord[]> {
  const records = await loadAgentTaskRecords(projectRoot, sessionId);
  const reconciled = await Promise.all(
    records.map(async (record) => {
      if (
        record.status !== 'running' ||
        record.executionId === undefined ||
        ExecutionLifecycleService.isActive(record.executionId)
      ) {
        return record;
      }

      return (
        (await completeAgentTaskRecord(projectRoot, sessionId, record.taskId, {
          status: 'interrupted',
          summary:
            record.summary ??
            `Agent task "${record.description}" stopped before it could finish.`,
          result:
            record.result ??
            'The process that owned this subagent task is no longer running.',
        })) ?? record
      );
    }),
  );

  return reconciled;
}
