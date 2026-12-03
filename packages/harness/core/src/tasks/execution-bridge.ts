/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ExecutionLifecycleService,
  type BackgroundStartInfo,
  type BackgroundCompletionInfo,
} from '../services/executionLifecycleService.js';
import type { TaskRegistry } from './task-registry.js';
import { ShellTerminationError } from '../utils/ShellCommand.js';
import type { BashUnifiedTask } from './unified-task.js';
import type { Config } from '../config/config.js';
import {
  createTaskUpdatedEvent,
  createTaskStartedEvent,
  enqueueBackgroundTasksChangedFromRegistry,
  enqueueSubagentSdkEvent,
} from '../agents/subagent-sdk-events.js';

// 【補足】このファイルの役割:
// シェル実行などのライフサイクルを管理する ExecutionLifecycleService（services/executionLifecycleService.ts）の
// イベントを購読し、「バックグラウンドに回されたシェル実行」を TaskRegistry にタスクとして登録・更新する橋渡し役。
// これが無いと、Bash ツールでバックグラウンド化したコマンドがタスク一覧 UI や SDK の task イベントに現れない。
// 呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx（対話 UI）、
// packages/harness/cli/src/thread-manager/thread-session/threadSession.ts（daemon / SDK のセッション）。

/**
 * Bridge ExecutionLifecycleService events to a TaskRegistry.
 *
 * When a shell execution is backgrounded, automatically creates a BashUnifiedTask.
 * Agent executions are NOT handled here — they register themselves via subagent-tool.ts.
 *
 * @returns Cleanup function to remove all listeners.
 *
 * 日本語
 * ExecutionLifecycleService のイベントを TaskRegistry へ橋渡しする。
 *
 * シェル実行がバックグラウンド化されたら、自動的に BashUnifiedTask を作成する。
 * エージェントの実行はここでは扱わない（subagent-tool.ts が自分で登録する）。
 *
 * @returns すべてのリスナーを解除するクリーンアップ関数。React の useEffect の戻り値や
 * セッション破棄時に呼び出して、イベント購読のリーク（メモリリーク・二重登録）を防ぐ。
 * 【補足】options.sessionId を指定すると、そのセッションの実行だけを対象にする
 * （ExecutionLifecycleService はプロセス全体で共有されるため、複数セッションが同居する daemon で必要）。
 */
export function bridgeExecutionLifecycleToRegistry(
  registry: TaskRegistry,
  options?: { sessionId?: string; config?: Config },
): () => void {
  // 【補足】executionId ごとの購読解除関数。実行終了時、またはブリッジ全体の解除時に呼ぶ。
  const subscriptionCleanups = new Map<number, () => void>();

  // 【補足】実行がバックグラウンド化されたときに呼ばれるハンドラ。処理の流れ:
  //   1. 別セッションのイベントなら無視
  //   2. 既に登録済み（エージェントが自分で登録した等）なら isBackgrounded だけ true にして SDK へ通知
  //   3. シェル実行（child_process）なら BashUnifiedTask を新規登録し、SDK へ task_started 等を通知
  //   4. 出力イベントと終了イベントを購読し、出力・最終状態をタスクに反映する

  const onBackground = (info: BackgroundStartInfo): void => {
    if (
      options?.sessionId !== undefined &&
      info.sessionId !== options.sessionId
    ) {
      return;
    }

    // If already tracked (e.g. agent self-registered), just update isBackgrounded
    // 既に追跡中（例: エージェントが自分で登録済み）なら、isBackgrounded を更新するだけにする
    // 【補足】`'isBackgrounded' in existing` はプロパティの有無を実行時に調べる構文で、
    // そのプロパティを持つ型にだけ絞り込む型ガードとしても働く。
    const existing = registry.getByExecutionId(info.executionId);
    if (existing) {
      if ('isBackgrounded' in existing && !existing.isBackgrounded) {
        registry.update(existing.id, {
          isBackgrounded: true,
        } as Partial<BashUnifiedTask>);
        const sessionId = info.sessionId ?? options?.sessionId;
        if (sessionId) {
          enqueueSubagentSdkEvent(
            sessionId,
            createTaskUpdatedEvent({
              sessionId,
              taskId: existing.publicId ?? existing.id,
              patch: { is_backgrounded: true },
            }),
          );
          enqueueBackgroundTasksChangedFromRegistry(sessionId, registry);
        }
      }
      return;
    }

    // Only auto-create tasks for child_process (shell) executions
    // 自動でタスクを作るのは child_process（シェル）による実行だけ
    // 【補足】内部 ID は "b-" + 公開 ID。公開 ID は task-id.ts で作られた taskId があればそれ、無ければ executionId。
    if (info.executionMethod !== 'child_process') return;

    const publicId = info.taskId ?? String(info.executionId);
    const taskId = `b-${publicId}`;
    const task: BashUnifiedTask = {
      id: taskId,
      publicId,
      sessionId: info.sessionId ?? 'default',
      ownerAgentId: info.ownerAgentId,
      type: 'local_bash',
      kind: info.taskKind ?? 'bash',
      status: 'running',
      description: info.label || 'Background command',
      startTime: Date.now(),
      notified: false,
      executionId: info.executionId,
      toolUseId: info.toolUseId,
      outputPath: info.outputPath,
      completionBehavior: info.completionBehavior,
      command: info.command ?? info.label ?? '',
      isBackgrounded: true,
      output: info.output || '',
    };

    registry.register(task);

    if (info.sessionId && info.taskId) {
      enqueueSubagentSdkEvent(
        info.sessionId,
        createTaskStartedEvent({
          sessionId: info.sessionId,
          taskId: info.taskId,
          toolUseId: info.toolUseId,
          description: task.description,
          taskType: 'local_bash',
        }),
      );
    }
    const sessionId = info.sessionId ?? options?.sessionId;
    if (sessionId) {
      enqueueBackgroundTasksChangedFromRegistry(sessionId, registry);
    }

    // Subscribe to output events
    // 出力イベントを購読する
    // 【補足】isSnapshot が true のチャンクは「画面全体のスナップショット」なので置き換え、
    // false は差分なので末尾に追記する（第 3 引数 true の意味は task-registry.ts の updateBashOutput / appendBashOutput を参照）。
    const unsubOutput = ExecutionLifecycleService.subscribe(
      info.executionId,
      (event) => {
        if (event.type === 'data') {
          if (event.isSnapshot) {
            registry.updateBashOutput(taskId, event.chunk, true);
          } else {
            registry.appendBashOutput(taskId, event.chunk, true);
          }
        }
      },
    );

    // Subscribe to exit events
    // 終了イベントを購読する
    // 【補足】最終状態の決め方（三項演算子の入れ子を順に読む）:
    //   1. 既に failed / killed が記録されていればそれを維持（停止操作やタイムアウトで先に確定した場合）
    //   2. PowerShell でシグナルによって終了した場合は killed
    //   3. 終了コード 0 なら completed
    //   4. 終了コード 130（= 128 + SIGINT。Ctrl+C 相当）なら killed
    //   5. それ以外は failed
    // notified: true にしているのは、通知は ExecutionLifecycleService 側が行うため二重通知を避ける目的と推測【推測】。
    const unsubExit = ExecutionLifecycleService.onExit(
      info.executionId,
      (exitCode, signal) => {
        const settledStatus = registry.get(taskId)?.status;
        const status =
          settledStatus === 'failed' || settledStatus === 'killed'
            ? settledStatus
            : info.shellType === 'powershell' &&
                signal !== undefined &&
                signal !== null
              ? 'killed'
              : exitCode === 0
                ? 'completed'
                : exitCode === 130
                  ? 'killed'
                  : 'failed';
        registry.update(taskId, {
          status,
          endTime: Date.now(),
          exitCode,
          notified: true,
        } as Partial<BashUnifiedTask>);
        if (sessionId) {
          enqueueBackgroundTasksChangedFromRegistry(sessionId, registry);
        }

        // Cleanup subscriptions for this execution
        // この実行に対する購読を解除する
        const cleanup = subscriptionCleanups.get(info.executionId);
        if (cleanup) {
          cleanup();
          subscriptionCleanups.delete(info.executionId);
        }
      },
    );

    subscriptionCleanups.set(info.executionId, () => {
      unsubOutput();
      unsubExit();
    });
  };

  // 【補足】バックグラウンド実行の完了（通知処理）時に呼ばれる。最終出力を反映し、
  // タイムアウトまたはシェル強制終了エラー（ShellTerminationError）の場合は failed にする。
  // `...(条件 ? { status: 'failed' } : {})` は条件付きでプロパティを追加するスプレッド構文。
  const onComplete = (info: BackgroundCompletionInfo): void => {
    const task = registry.getByExecutionId(info.executionId);
    if (!task) return;

    if (task.type === 'local_bash') {
      registry.update(task.id, {
        notified: true,
        output: info.output,
        ...(info.timedOut || info.error instanceof ShellTerminationError
          ? { status: 'failed' }
          : {}),
      } as Partial<BashUnifiedTask>);
    }
  };

  ExecutionLifecycleService.onBackground(onBackground);
  ExecutionLifecycleService.onBackgroundComplete(onComplete);

  return () => {
    ExecutionLifecycleService.offBackground(onBackground);
    ExecutionLifecycleService.offBackgroundComplete(onComplete);
    for (const cleanup of subscriptionCleanups.values()) {
      cleanup();
    }
    subscriptionCleanups.clear();
  };
}
