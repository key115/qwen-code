/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview TaskStop tool — lets the model stop a background task.
 * （TaskStop ツール — モデルがバックグラウンドタスクを停止できるようにする。）
 */

// 【補足】このファイルの役割: ID を受け取り、該当するバックグラウンドタスクを停止するツール。
// 名前は task_create 等と似ているが対象は「チームのタスク」ではなく、実行中のバックグラウンド処理
// （バックグラウンドエージェント / バックグラウンドシェル / モニター / メモリ処理の dream・migration）。
// ID を次の順で各レジストリに問い合わせ、最初に見つかったものを停止する:
//   1. BackgroundTaskRegistry（バックグラウンドのサブエージェント）
//   2. BackgroundShellRegistry（バックグラウンドのシェルコマンド）
//   3. MonitorRegistry（モニター）
//   4. MemoryManager のタスク（dream / migration のみ停止可能）
// どれにも無ければ NOT_FOUND を返す。packages/core/src/config/config.ts で登録される。

import type { Config } from '../config/config.js';
import { ToolErrorType } from './tool-error.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
} from './tools.js';

export interface TaskStopParams {
  /** The ID of the background task to stop. （停止するバックグラウンドタスクの ID） */
  task_id: string;
}

class TaskStopInvocation extends BaseToolInvocation<
  TaskStopParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: TaskStopParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return `Stop background task ${this.params.task_id}`;
  }

  async execute(_signal: AbortSignal): Promise<ToolResult> {
    const taskId = this.params.task_id;

    // Subagent registry first (Phase A control plane). Agent IDs follow the
    // pattern `<subagentName>-<suffix>`, so they cannot collide with shell
    // IDs (which are `bg_<8 hex chars>` from the background shell pool).
    //
    // 日本語
    // まずサブエージェントのレジストリ（フェーズ A の制御プレーン）を調べる。エージェント ID は
    // `<サブエージェント名>-<サフィックス>` という形式なので、シェルの ID（バックグラウンドシェルプールが
    // 発行する `bg_<16 進 8 文字>`）と衝突することはない。
    // 【補足】一時停止（paused、再起動後に復元されたがまだ再開していない）状態のエージェントは
    // abandonBackgroundAgent() で「再開せずに破棄」する。実行中（running）なら cancel() で中止を要求する。
    const agentRegistry = this.config.getBackgroundTaskRegistry();
    const agentEntry = agentRegistry.get(taskId);
    if (agentEntry) {
      if (agentEntry.status === 'paused') {
        const abandoned = this.config.abandonBackgroundAgent(taskId);
        if (!abandoned) {
          return {
            llmContent:
              `Error: Background agent "${taskId}" could not be cancelled ` +
              `from paused state.`,
            returnDisplay: 'Task could not be cancelled.',
            error: {
              message: `Task could not be cancelled: ${taskId}`,
              type: ToolErrorType.TASK_STOP_NOT_RUNNING,
            },
          };
        }

        const desc = agentEntry.description;
        return {
          llmContent:
            `Cancelled paused background agent "${taskId}".\n` +
            `Description: ${desc}`,
          returnDisplay: `Cancelled: ${desc}`,
        };
      }
      if (agentEntry.status !== 'running') {
        return notRunningError('agent', taskId, agentEntry.status);
      }
      agentRegistry.cancel(taskId);
      // The terminal task-notification is emitted by the agent's own handler
      // (via registry.complete/fail) rather than cancel(), so the parent
      // model still receives the agent's real partial/final result — not just
      // a bare "cancelled" message — once the reasoning loop unwinds.
      //
      // 日本語
      // 終了時のタスク通知（task-notification）は cancel() ではなく、エージェント自身のハンドラー
      // （registry.complete/fail 経由）が発行する。そのため推論ループが巻き戻った後、親モデルは
      // 単なる「キャンセルされました」というメッセージではなく、エージェントの実際の途中結果 / 最終結果を受け取れる。
      const desc = agentEntry.description;
      return {
        llmContent:
          `Cancellation requested for background agent "${taskId}". ` +
          `A final task-notification carrying the agent's last result will ` +
          `follow.\nDescription: ${desc}`,
        returnDisplay: `Cancelled: ${desc}`,
      };
    }

    // Background shell registry (Phase B). Settles asynchronously when the
    // child process exits in response to the AbortController; the registry
    // entry's terminal state (`cancelled`) and final exit code/output stay
    // observable via `/tasks` (text), the interactive Background tasks
    // dialog (focus the footer Background tasks pill, then Enter), and
    // the on-disk output file.
    //
    // 日本語
    // バックグラウンドシェルのレジストリ（フェーズ B）。AbortController に応じて子プロセスが終了したときに
    // 非同期で確定する。レジストリエントリの終了状態（`cancelled`）と最終的な終了コード / 出力は、
    // `/tasks`（テキスト）、対話的な Background tasks ダイアログ（フッターの Background tasks ピルに
    // フォーカスして Enter）、およびディスク上の出力ファイルで引き続き確認できる。
    const shellRegistry = this.config.getBackgroundShellRegistry();
    const shellEntry = shellRegistry.get(taskId);
    if (shellEntry) {
      if (shellEntry.status !== 'running') {
        return notRunningError('shell', taskId, shellEntry.status);
      }
      // requestCancel triggers the AbortController only — the registry's
      // settle path records the real terminal status + endTime once the
      // process actually drains. Calling cancel(id, Date.now()) here would
      // mark the entry terminal immediately and lose the real exit info.
      //
      // 日本語
      // requestCancel は AbortController を発火させるだけ。プロセスが実際に終了しきった時点で、
      // レジストリの確定処理（settle）が本当の終了状態と終了時刻を記録する。ここで
      // cancel(id, Date.now()) を呼ぶとエントリが即座に終了扱いになり、本当の終了情報が失われてしまう。
      shellRegistry.requestCancel(taskId);
      return {
        llmContent:
          `Cancellation requested for background shell "${taskId}". ` +
          `Final status will be visible via /tasks (text) or the interactive Background tasks dialog (focus the footer Background tasks pill, then Enter) once the process drains; ` +
          `captured output remains at ${shellEntry.outputPath}.\n` +
          `Command: ${shellEntry.command}`,
        returnDisplay: `Cancelled shell: ${shellEntry.command}`,
      };
    }

    // 【補足】モニター（コマンド出力を監視し続けるバックグラウンド処理）のレジストリ。
    // notify: false でキャンセル時の通知を抑止する（このツールの戻り値で結果を伝えるため）。
    const monitorRegistry = this.config.getMonitorRegistry();
    const monitorEntry = monitorRegistry.get(taskId);
    if (monitorEntry) {
      if (monitorEntry.status !== 'running') {
        return notRunningError('monitor', taskId, monitorEntry.status);
      }
      monitorRegistry.cancel(taskId, { notify: false });
      return {
        llmContent:
          // Unlike background shells (which settle asynchronously when the
          // child process exits), `monitorRegistry.cancel()` settles the
          // entry synchronously — the cancelled state is observable right
          // now, no drain phrasing.
          //
          // 日本語
          // バックグラウンドシェル（子プロセス終了時に非同期で確定する）と違い、
          // `monitorRegistry.cancel()` はエントリを同期的に確定させる。キャンセル済み状態はすぐに
          // 確認できるので、「終了しきったら」という言い回しは使わない。
          `Monitor "${taskId}" cancelled. ` +
          `Status is visible via /tasks (text) or the interactive Background tasks dialog (focus the footer Background tasks pill, then Enter).\n` +
          `Command: ${monitorEntry.command}`,
        returnDisplay: `Cancelled monitor: ${monitorEntry.description}`,
      };
    }

    // MemoryManager memory tasks (dream + migration + extract). Memory tasks live
    // outside the registry trio (MemoryManager owns its own task map).
    // Only `dream` and `migration` are cancellable — extract is short-lived and runs on
    // the request loop, so cancelling it would interfere with the
    // user's own turn. Surface a distinct error for known-but-not-
    // cancellable records so the model doesn't conclude the id was
    // never valid (which would happen if we fell through to NOT_FOUND).
    //
    // 日本語
    // MemoryManager のメモリタスク（dream + migration + extract）。メモリタスクは 3 つのレジストリの外にある
    // （MemoryManager が独自のタスクマップを持つ）。キャンセルできるのは `dream` と `migration` だけ —
    // extract は短命でリクエストループ上で動くため、キャンセルするとユーザー自身のターンを妨げてしまう。
    // 既知だがキャンセル不可のレコードには専用のエラーを返し、モデルが「その ID はそもそも無効だった」と
    // 誤解しないようにする（NOT_FOUND に落ちるとそう誤解されてしまう）。
    const memoryManager = this.config.getMemoryManager();
    const memoryRecord = memoryManager.getTask(taskId);
    if (memoryRecord) {
      if (
        memoryRecord.taskType !== 'dream' &&
        memoryRecord.taskType !== 'migration'
      ) {
        return {
          llmContent:
            `Error: Memory task "${taskId}" (${memoryRecord.taskType}) is ` +
            `not cancellable. Dream and migration tasks support ` +
            `cancellation; extract tasks run on the request loop and ` +
            `complete in milliseconds.`,
          returnDisplay: `Task not cancellable (${memoryRecord.taskType}).`,
          error: {
            message: `task is not cancellable: ${taskId} (${memoryRecord.taskType})`,
            type: ToolErrorType.TASK_STOP_NOT_CANCELLABLE,
          },
        };
      }
      if (memoryRecord.status !== 'running') {
        return notRunningError(
          memoryRecord.taskType,
          taskId,
          memoryRecord.status,
        );
      }
      // cancelTask returns false if the AbortController is missing for
      // a running record (logic-level invariant violation; see
      // MemoryManager.cancelTask). Surface that explicitly so the model
      // sees the cancel didn't take and doesn't claim success.
      //
      // 日本語
      // 実行中のレコードに AbortController が無い場合（ロジック上の不変条件違反。
      // MemoryManager.cancelTask を参照）、cancelTask は false を返す。それを明示的に伝え、
      // キャンセルが効かなかったことをモデルが把握して成功と主張しないようにする。
      const cancelled = memoryManager.cancelTask(taskId);
      if (!cancelled) {
        // Distinct from TASK_STOP_NOT_RUNNING (the task IS running)
        // and TASK_STOP_NOT_CANCELLABLE (the kind supports cancel,
        // we just couldn't deliver it). INTERNAL_ERROR signals that
        // this is unexpected and worth filing — the abort controller
        // should have been registered alongside status='running' in
        // scheduleDream.
        //
        // 日本語
        // TASK_STOP_NOT_RUNNING（タスクは実行中である）とも、TASK_STOP_NOT_CANCELLABLE（この種類は
        // キャンセルに対応しており、単にそれを届けられなかっただけ）とも区別する。INTERNAL_ERROR は、
        // これが想定外で報告に値する事象であることを示す — abort controller は scheduleDream で
        // status='running' と一緒に登録されているはずだからである。
        return {
          llmContent:
            `Error: Memory ${memoryRecord.taskType} task "${taskId}" could not be cancelled ` +
            `(internal state inconsistency — abort controller missing).`,
          returnDisplay: `${memoryRecord.taskType} cancellation failed (internal state).`,
          error: {
            message: `${memoryRecord.taskType} cancel failed: ${taskId}`,
            type: ToolErrorType.TASK_STOP_INTERNAL_ERROR,
          },
        };
      }
      return {
        llmContent:
          `Cancellation requested for ${memoryRecord.taskType} task "${taskId}". ` +
          `The fork agent is being aborted; task state will settle as it ` +
          `unwinds. Status is visible via the ` +
          `interactive Background tasks dialog (focus the footer Background ` +
          `tasks pill, then Enter).`,
        returnDisplay: `Cancelled ${memoryRecord.taskType}: ${taskId}`,
      };
    }

    return {
      llmContent: `Error: No background task found with ID "${taskId}".`,
      returnDisplay: 'Task not found.',
      error: {
        message: `Task not found: ${taskId}`,
        type: ToolErrorType.TASK_STOP_NOT_FOUND,
      },
    };
  }
}

// 【補足】「タスクは見つかったが実行中ではない」場合の共通エラー結果を組み立てる。
// kind はユニオン型で受け付ける種別を限定しており、誤った文字列はコンパイル時に弾かれる。
function notRunningError(
  kind: 'agent' | 'shell' | 'monitor' | 'dream' | 'migration',
  taskId: string,
  status: string,
): ToolResult {
  return {
    llmContent: `Error: Background ${kind} "${taskId}" is not running (status: ${status}).`,
    returnDisplay: `Task not running (${status}).`,
    error: {
      message: `${kind} is ${status}: ${taskId}`,
      type: ToolErrorType.TASK_STOP_NOT_RUNNING,
    },
  };
}

export class TaskStopTool extends BaseDeclarativeTool<
  TaskStopParams,
  ToolResult
> {
  static readonly Name = ToolNames.TASK_STOP;

  constructor(private readonly config: Config) {
    super(
      TaskStopTool.Name,
      ToolDisplayNames.TASK_STOP,
      'Stop a background task by its ID. Running agents and shells are cancelled; paused recovered agents are abandoned without resuming them.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          task_id: {
            type: 'string',
            description:
              'The ID of the background task to stop (from the launch response or notification).',
          },
        },
        required: ['task_id'],
        additionalProperties: false,
      },
      true, // isOutputMarkdown （出力を Markdown として扱う）
      false, // canUpdateOutput （実行中の出力更新をしない）
      true, // shouldDefer — stopping tasks is infrequent （遅延ロード対象 — タスク停止は頻度が低いため）
      false, // alwaysLoad （常時ロードはしない）
      'task stop cancel kill background',
    );
  }

  protected createInvocation(
    params: TaskStopParams,
  ): ToolInvocation<TaskStopParams, ToolResult> {
    return new TaskStopInvocation(this.config, params);
  }
}
