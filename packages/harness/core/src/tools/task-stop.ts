/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - モデルが実行中のバックグラウンドタスク（バックグラウンドのシェルコマンド、バックグラウンド
//   エージェント、エージェントチームのメンバーなど）を ID 指定で停止するための TaskStop ツール。
// - 実際の停止処理は ../tasks/task-control.ts の stopTask() に委譲し、このファイルは
//   「ツールとしての入出力（引数・成功/失敗結果の整形）」だけを担当する。
// - タスクの一覧・作成などは ./taskTools.ts や Config.taskRegistry 側にある。

import { MODEL_ONLY_HINTS } from '../codemode/types.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
} from './tools.js';
import type { Config } from '../config/config.js';
import type { ToolUseContext } from './tool-types.js';
import { TASK_STOP_TOOL_NAME } from './tool-names.js';
import { stopTask, TaskControlError } from '../tasks/task-control.js';
import { ToolErrorType } from './tool-error.js';
import { createToolParameterDiagnosticData } from './tool-parameter-diagnostics.js';

export interface TaskStopToolParams {
  task_id: string;
}

export interface TaskStopResult {
  message: string;
  task_id: string;
  task_type: string;
  command?: string;
}

// 【補足】モデルに提示するツール説明文（プロンプトの一部なので変更しないこと）。要旨:
// 実行中のバックグラウンドタスクを ID で停止する。チームメンバーは "name@team" 形式の
// エージェント ID か名前、名前付きバックグラウンドエージェントはその名前でも指定できる。
const TASK_STOP_DESCRIPTION = `- Stops a running background task by its ID
- Takes a task_id parameter identifying the task to stop
- To stop an agent-team teammate, pass its agent ID ("name@team") or bare teammate name as task_id
- To stop a background agent spawned with a name, pass that name as task_id
- Returns a success or failure status
- Use this tool when you need to terminate a long-running task`;

// 【補足】引数の JSON Schema。`as const` はリテラル型（'object' など）として型を固定する指定で、
// 単なる string に広がるのを防ぐ。additionalProperties: false で未知の引数を拒否する。
const TASK_STOP_PARAMETER_SCHEMA = {
  type: 'object' as const,
  additionalProperties: false,
  properties: {
    task_id: {
      type: 'string' as const,
      description:
        'The ID of the background task to stop. Agent-team teammates and named background agents are also accepted by agent ID or name.',
    },
  },
  required: ['task_id'] as const,
};

class TaskStopInvocation extends BaseToolInvocation<TaskStopToolParams, ToolResult> {
  constructor(
    private readonly config: Config,
    params: TaskStopToolParams,
    toolName?: string,
    toolDisplayName?: string,
  ) {
    super(params, toolName, toolDisplayName);
  }

  getDescription(): string {
    return '';
  }

  // 【補足】実行入口は 2 つある。executeWithContext は上流のコンテキスト（呼び出し元の
  // agentId・sessionId など）をそのまま使う推奨経路。execute は旧来経路で、最小限の ctx を
  // 自前で組み立てる（この場合 agentId は無い）。
  override executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    return this.stop(ctx);
  }

  execute(signal: AbortSignal): Promise<ToolResult> {
    return this.stop({
      signal,
      config: this.config,
      sessionId: this.config.getSessionId(),
    });
  }

  // 【補足】停止処理の本体:
  //   1. タスクレジストリが無ければ（タスク機能が無効な構成）「見つからない」エラー。
  //   2. stopTask() で停止。別セッションのタスクは not_found 扱いになり、他セッションのタスクを
  //      止められないようになっている。callerAgentId があれば（サブエージェントからの呼び出し）、
  //      そのエージェント自身が作ったタスクしか止められない（task-control.ts の assertTaskOwner）。
  //   3. not_found は「引数の参照先が存在しない」診断データ付きエラー、それ以外は通常のエラーにする。
  //   4. 成功時は結果を JSON 文字列でモデルに返し、UI には「<command> · stopped」と表示する。
  private async stop(ctx: ToolUseContext): Promise<ToolResult> {
    const taskId = this.params.task_id;
    const registry = this.config.taskRegistry;
    const sessionId = ctx.sessionId ?? this.config.getSessionId();

    if (!registry) {
      return taskReferenceNotFoundError(`No task found with ID: ${taskId}`);
    }
    let stopped;
    try {
      stopped = await stopTask({
        registry,
        sessionId,
        taskId,
        callerAgentId: ctx.agentId,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return error instanceof TaskControlError && error.code === 'not_found'
        ? taskReferenceNotFoundError(message)
        : taskStopError(message);
    }
    const { command } = stopped;
    const result: TaskStopResult = {
      message: `Successfully stopped task: ${stopped.taskId} (${command})`,
      task_id: stopped.taskId,
      task_type: stopped.taskType,
      command,
    };
    return {
      llmContent: JSON.stringify(result),
      returnDisplay: `${command} · stopped`,
      toolUseResult: result,
      data: { ...result },
    };
  }
}

// 【補足】「指定 ID のタスクが存在しない」場合のエラー結果。通常のエラーに加えて、
// どの引数（params.task_id）がどんな理由（reference_not_found）で不正だったかの診断データを
// data に載せる。ツール引数の品質を集計・分析するテレメトリ用途【推測】。
function taskReferenceNotFoundError(message: string): ToolResult {
  return {
    ...taskStopError(message),
    data: createToolParameterDiagnosticData('missing_reference', {
      validation_source: 'tool_execution',
      parameter_path: 'params.task_id',
      constraint_category: 'reference_not_found',
      quality: 'precise',
      validation_phase: 'execution',
    }),
  };
}

function taskStopError(message: string): ToolResult {
  return {
    llmContent: message,
    returnDisplay: message,
    error: {
      message,
      type: ToolErrorType.INVALID_TOOL_PARAMS,
    },
  };
}

export class TaskStopTool extends BaseDeclarativeTool<
  TaskStopToolParams,
  ToolResult
> {
  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }
  static readonly Name = TASK_STOP_TOOL_NAME;

  constructor(private readonly config: Config) {
    super(
      TaskStopTool.Name,
      'Stop Task',
      TASK_STOP_DESCRIPTION,
      Kind.Other,
      TASK_STOP_PARAMETER_SCHEMA,
    );
  }

  // 【補足】他のツールと並列に実行しても安全（ストリーミング実行器が同時実行を許可する）。
  override isConcurrencySafe(): boolean {
    return true;
  }

  // 【補足】権限判定用の分類器（classifier）に渡す入力。task_id だけを渡せば判定に十分という意図。
  override toClassifierInput(input: TaskStopToolParams): unknown {
    return input.task_id;
  }

  protected createInvocation(
    params: TaskStopToolParams,
    toolName?: string,
    toolDisplayName?: string,
  ): ToolInvocation<TaskStopToolParams, ToolResult> {
    return new TaskStopInvocation(
      this.config,
      params,
      toolName,
      toolDisplayName,
    );
  }
}
