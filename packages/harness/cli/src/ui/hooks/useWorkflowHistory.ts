/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState } from 'react';
import {
  isWorkflowTask,
  getSessionArtifactProjectRoots,
  listWorkflowRunSnapshots,
  runLogger,
  type Config,
  type TaskRegistry,
  type UnifiedTask,
  type WorkflowRunSnapshot,
  type WorkflowUnifiedTask,
} from '@qwen-code/core';

// 【補足】このファイルの役割: ワークフローパネルに表示する一覧を作るフック。現在実行中のワークフロー（TaskRegistry 上の
// ライブなタスク）に加えて、過去に実行して終わったワークフローの記録（ディスク上のスナップショット）を読み込んで結合する。
// 呼び出し元: ui/AppContainer.tsx（セッションレールでワークフロー表示を選んでいるときだけ enabled=true）。

// 【補足】ディスクから読んだ実行記録（WorkflowRunSnapshot）を、ライブなタスクと同じ型（WorkflowUnifiedTask）に変換する。
// notified: true、completionBehavior: 'silent' としているのは、過去の記録について改めて完了通知を出さないため。
// executionId: -1 は「実行中のプロセスが無い」ことを表すダミー値と思われる【推測】。
function snapshotToWorkflowTask(
  snapshot: WorkflowRunSnapshot,
): WorkflowUnifiedTask {
  return {
    id: snapshot.taskId,
    publicId: snapshot.runId,
    sessionId: snapshot.sessionId,
    type: 'local_workflow',
    status: snapshot.status,
    description: snapshot.summary,
    startTime: snapshot.startTime,
    endTime: snapshot.endTime,
    notified: true,
    executionId: -1,
    outputPath: snapshot.outputPath,
    completionBehavior: 'silent',
    workflowRunId: snapshot.runId,
    workflowName: snapshot.workflowName,
    title: snapshot.title,
    scriptPath: snapshot.scriptPath,
    transcriptDir: snapshot.transcriptDir,
    args: snapshot.args,
    phases: snapshot.phases,
    progress: snapshot.progress,
    logs: snapshot.logs,
    agentCount: snapshot.agentCount,
    totalTokens: snapshot.totalTokens,
    totalToolCalls: snapshot.totalToolCalls,
    result: snapshot.result,
    error: snapshot.error,
  };
}

// 【補足】スナップショットとライブなタスクを実行 ID（runId）で突き合わせて 1 つの一覧にする。
// 同じ実行 ID があればライブなタスクを優先する（Map に後から set したものが上書きする）。
// 結果は開始時刻の新しい順に並べる。
export function mergeWorkflowHistoryTasks(
  liveTasks: readonly WorkflowUnifiedTask[],
  snapshots: readonly WorkflowRunSnapshot[],
): WorkflowUnifiedTask[] {
  const tasksByRunId = new Map<string, WorkflowUnifiedTask>();

  for (const snapshot of snapshots) {
    tasksByRunId.set(snapshot.runId, snapshotToWorkflowTask(snapshot));
  }
  for (const task of liveTasks) {
    // The live task owns runtime controls and the freshest progress.
    // 実行中のタスクが実行時の操作を担当し、最新の進捗を保持する。
    tasksByRunId.set(task.workflowRunId, task);
  }

  return [...tasksByRunId.values()].sort(
    (left, right) => right.startTime - left.startTime,
  );
}

export function useWorkflowHistory(
  config: Config,
  registry: TaskRegistry,
  liveTasks: readonly WorkflowUnifiedTask[],
  enabled: boolean,
): WorkflowUnifiedTask[] {
  const [history, setHistory] = useState<{
    sessionId: string;
    snapshots: WorkflowRunSnapshot[];
  }>({ sessionId: '', snapshots: [] });
  const projectRoot = config.getSessionArtifactProjectRoot();
  const sessionId = config.getSessionId();
  const sessionTranscriptPath = config.getActiveSessionTranscriptPath();

  // 【補足】履歴の読み込みと自動更新。更新のきっかけは次の 3 つ:
  // 1. effect の開始時（初回読み込み）。
  // 2. TaskRegistry でワークフローが完了通知済みになった、またはタスクが削除されたとき。
  // 3. transcript に worktree-state（worktree の状態）が書き込まれたとき。検索対象のディレクトリが変わり得るので、
  //    ディレクトリ一覧のキャッシュ（rootsPromise）も捨てて読み直す。
  // disposed はクリーンアップ後に結果を反映しないためのフラグ。
  useEffect(() => {
    if (!enabled || !sessionId) return;
    let disposed = false;
    let running = false;
    let requested = false;
    // 仅缓存本次会话上下文的小型目录列表，不保留完整 Transcript。
    // キャッシュするのは、このセッションに関係する小さなディレクトリ一覧だけで、transcript 全体は保持しない。
    // 【補足】??= は「左辺が null/undefined のときだけ代入する」演算子。1 回目の呼び出しで Promise を作って使い回し、
    // 失敗したらキャッシュを捨てて次回に再試行できるようにしている。
    let rootsPromise: Promise<string[]> | undefined;
    const loadRoots = () =>
      (rootsPromise ??= getSessionArtifactProjectRoots(
        projectRoot,
        sessionId,
        sessionTranscriptPath,
      ).catch((error) => {
        rootsPromise = undefined;
        throw error;
      }));
    const refresh = async () => {
      requested = true;
      if (running) return;
      running = true;
      try {
        // 同一上下文只保留一轮在途读取；读取期间的新请求合并为后续一轮。
        // 同じセッションでは同時に 1 回分の読み込みだけを実行し、読み込み中に来た新しい要求は次の 1 回にまとめる。
        // 【補足】例: 読み込み中に更新要求が 3 回来ても、requested が true になるだけで、終わった後にもう 1 回だけ読み直す。
        // 読み込み中に新しい要求が来た場合（requested が true）は、古い結果を反映せずに次の読み込みを待つ。
        while (requested && !disposed) {
          requested = false;
          try {
            const snapshots = await listWorkflowRunSnapshots(
              projectRoot,
              sessionId,
              sessionTranscriptPath,
              await loadRoots(),
            );
            if (!disposed && !requested) setHistory({ sessionId, snapshots });
          } catch (error) {
            runLogger.warn('Failed to list workflow history', error);
          }
        }
      } finally {
        running = false;
      }
    };
    const refreshTerminalWorkflow = (_taskId: string, task?: UnifiedTask) => {
      if (!task || (isWorkflowTask(task) && task.notified)) {
        void refresh();
      }
    };

    registry.on('task_updated', refreshTerminalWorkflow);
    registry.on('task_removed', refreshTerminalWorkflow);
    const removeCommitObserver = config
      .getTranscriptStore()
      .addCommitObserver((_filePath, entries) => {
        if (
          entries.some(
            (entry) =>
              entry.type === 'worktree-state' && entry.sessionId === sessionId,
          )
        ) {
          rootsPromise = undefined;
          void refresh();
        }
      });
    void refresh();
    return () => {
      disposed = true;
      removeCommitObserver();
      registry.off('task_updated', refreshTerminalWorkflow);
      registry.off('task_removed', refreshTerminalWorkflow);
    };
  }, [
    enabled,
    config,
    projectRoot,
    sessionId,
    sessionTranscriptPath,
    registry,
  ]);

  // 【補足】セッションが切り替わった直後は、前のセッションの履歴を混ぜないよう sessionId を照合してから結合する。
  return useMemo(
    () =>
      mergeWorkflowHistoryTasks(
        liveTasks,
        history.sessionId === sessionId ? history.snapshots : [],
      ),
    [history, liveTasks, sessionId],
  );
}
