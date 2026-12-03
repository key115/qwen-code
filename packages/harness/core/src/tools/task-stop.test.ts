/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: task-stop.ts の TaskStopTool（TaskStop ツール）の単体テスト。
// TaskStop はモデルが「バックグラウンドで動いているタスク」を ID 指定で止めるためのツール。
// タスクは tasks/task-registry.ts の TaskRegistry に登録されており、種類（type）ごとに停止方法が違う:
// - local_bash: バックグラウンド実行中のシェルコマンド
// - local_agent / in_process_teammate: バックグラウンドのサブエージェント・チームメイト
// - local_workflow: ワークフロー（複数エージェントを動かすスクリプト）
// - internal_agent: 内部用エージェント（メモリ抽出など。killable なものだけ停止可）
// 実プロセスの終了処理は ExecutionLifecycleService.kill をスパイ（spyOn）して呼ばれ方だけ確認する。
// 停止後に SDK 向けイベント（task_updated / task_notification / background_tasks_changed）が
// 正しい順で 1 回ずつ出ることも agents/subagent-sdk-events.ts の drain で確認している。
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import type { Config } from '../config/config.js';
import {
  drainSubagentSdkEvents,
  disposeSessionEventQueue,
} from '../agents/subagent-sdk-events.js';
import { ExecutionLifecycleService } from '../services/executionLifecycleService.js';
import { TaskRegistry } from '../tasks/task-registry.js';
import type {
  AgentUnifiedTask,
  BashUnifiedTask,
  InternalAgentUnifiedTask,
  WorkflowUnifiedTask,
} from '../tasks/unified-task.js';
import { TaskStopTool } from './task-stop.js';

// 【補足】以下 4 つは各タスク種別のテスト用データを作るファクトリ関数。
// 既定値に overrides を上書きして使う（Java のテストデータビルダーに相当）。
// id はレジストリ内部 ID、publicId はモデルに見せる ID で、TaskStop には publicId を渡す。
function bashTask(overrides: Partial<BashUnifiedTask> = {}): BashUnifiedTask {
  return {
    id: 'b-b12345678',
    publicId: 'b12345678',
    sessionId: 'session-1',
    type: 'local_bash',
    status: 'running',
    description: 'background command',
    startTime: 1,
    notified: false,
    executionId: 101,
    completionBehavior: 'notify',
    command: 'sleep 60',
    isBackgrounded: true,
    output: '',
    ...overrides,
  };
}

function agentTask(overrides: Partial<AgentUnifiedTask> = {}): AgentUnifiedTask {
  return {
    id: 'a-agent-1',
    publicId: 'agent-1',
    sessionId: 'session-1',
    type: 'local_agent',
    status: 'running',
    description: 'inspect repository',
    startTime: 1,
    notified: false,
    executionId: 202,
    completionBehavior: 'notify',
    agentId: 'agent-1',
    agentName: 'Explore',
    agentType: 'Explore',
    prompt: 'Inspect repository',
    isBackgrounded: true,
    taskId: 'agent-1',
    ...overrides,
  };
}

function workflowTask(
  overrides: Partial<WorkflowUnifiedTask> = {},
): WorkflowUnifiedTask {
  return {
    id: 'wf-1',
    publicId: 'wf-1',
    sessionId: 'session-1',
    type: 'local_workflow',
    status: 'running',
    description: 'audit repository',
    startTime: 1,
    notified: false,
    executionId: 303,
    toolUseId: 'workflow-call-1',
    outputPath: '/tmp/workflow-output.json',
    completionBehavior: 'notify',
    workflowRunId: 'wf_run1',
    workflowName: 'audit',
    scriptPath: '/tmp/audit.js',
    transcriptDir: '/tmp/workflow-transcripts',
    progress: [],
    logs: [],
    agentCount: 0,
    totalTokens: 0,
    totalToolCalls: 0,
    abortController: new AbortController(),
    agentControllers: {},
    ...overrides,
  };
}

function internalAgentTask(
  overrides: Partial<InternalAgentUnifiedTask> = {},
): InternalAgentUnifiedTask {
  return {
    id: 'internal-memory',
    publicId: 'internal-memory',
    sessionId: 'session-1',
    type: 'internal_agent',
    status: 'running',
    description: 'extract memories',
    startTime: 1,
    notified: false,
    executionId: -1,
    completionBehavior: 'silent',
    agentName: 'Memory',
    agentType: 'memory',
    prompt: 'Extract memories',
    isBackgrounded: true,
    killable: false,
    ...overrides,
  };
}

describe('TaskStopTool', () => {
  let registry: TaskRegistry;
  let config: Config;
  let killSpy: MockInstance<typeof ExecutionLifecycleService.kill>;

  // 【補足】毎回新しいレジストリと最小限の Config スタブを用意し、
  // ExecutionLifecycleService.kill は実際には何もしない（Promise を即 resolve する）モックにする。
  beforeEach(() => {
    registry = new TaskRegistry();
    config = {
      getSessionId: vi.fn(() => 'session-1'),
      taskRegistry: registry,
    } as unknown as Config;
    killSpy = vi
      .spyOn(ExecutionLifecycleService, 'kill')
      .mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    disposeSessionEventQueue('session-1');
  });

  // 【補足】TaskStop を実行するヘルパー。agentId を渡すと「そのサブエージェントから呼ばれた」扱いになり、
  // 省略するとメインセッションからの呼び出しになる（所有者チェックのテストで使い分ける）。
  // executeWithContext! の `!` は「undefined ではない」と型チェッカーに伝える非 null アサーション。
  async function stop(taskId: string, agentId?: string) {
    const tool = new TaskStopTool(config);
    // @ts-expect-error createInvocation is protected by the declarative tool API.
    const invocation = tool.createInvocation({ task_id: taskId });
    return invocation.executeWithContext!({
      signal: new AbortController().signal,
      config,
      sessionId: 'session-1',
      agentId,
    });
  }

  // 【補足】モデルに見せるツール説明文とパラメータ説明が一字一句期待どおりであることを確認する。
  // 説明文はモデルの振る舞い（いつ・どう使うか）に直結するため、意図しない変更を検出する目的。
  it('uses the exact model-visible TaskStop description', () => {
    const schema = new TaskStopTool(config).getSchema();
    const parameters = schema.parametersJsonSchema as {
      properties: { task_id: { description: string } };
    };

    expect(schema.description).toBe(
      `- Stops a running background task by its ID
- Takes a task_id parameter identifying the task to stop
- To stop an agent-team teammate, pass its agent ID ("name@team") or bare teammate name as task_id
- To stop a background agent spawned with a name, pass that name as task_id
- Returns a success or failure status
- Use this tool when you need to terminate a long-running task`,
    );
    expect(parameters.properties.task_id.description).toBe(
      'The ID of the background task to stop. Agent-team teammates and named background agents are also accepted by agent ID or name.',
    );
  });

  // 【補足】存在しない ID と、既に完了したタスクに対するエラーメッセージを確認する。
  // 存在しない場合は診断用データ（tool_error_* フィールド）に「参照先が見つからない」分類が入り、
  // かつ ID 文字列そのものは診断データに含めない（テレメトリ等へ機微な値を漏らさない）こと。
  it('returns the reference not-found and not-running errors', async () => {
    const missingResult = await stop('private-task-id');
    expect(missingResult.llmContent).toBe(
      'No task found with ID: private-task-id',
    );
    expect(missingResult.data).toMatchObject({
      tool_error_stage: 'parameter_validation',
      tool_error_subtype: 'missing_reference',
    });
    expect(
      JSON.parse(missingResult.data?.['tool_error_details_json'] as string),
    ).toEqual({
      schema_version: 1,
      validation_source: 'tool_execution',
      parameter_path: 'params.task_id',
      constraint_category: 'reference_not_found',
      quality: 'precise',
      validation_phase: 'execution',
    });
    expect(JSON.stringify(missingResult.data)).not.toContain('private-task-id');

    expect((await stop('missing')).llmContent).toBe(
      'No task found with ID: missing',
    );

    registry.register(bashTask({ status: 'completed' }));
    expect((await stop('b12345678')).llmContent).toBe(
      'Task b12345678 is not running (status: completed)',
    );
  });

  // 【補足】あるサブエージェントが起動したタスクを、別のサブエージェントは停止できないこと（権限チェック）。
  it('prevents one agent from stopping another owner\'s task', async () => {
    registry.register(bashTask({ ownerAgentId: 'agent-owner' }));

    expect((await stop('b12345678', 'agent-other')).llmContent).toBe(
      'Task b12345678 is owned by agent-owner; agent agent-other cannot stop it.',
    );
    expect(killSpy).not.toHaveBeenCalled();
  });

  // 【補足】一方メインセッション（agentId なし）は子エージェントのタスクも停止できること。
  it('allows the main session to stop a task owned by a child agent', async () => {
    registry.register(bashTask({ ownerAgentId: 'agent-owner' }));

    expect(await stop('b12345678')).toMatchObject({
      toolUseResult: {
        task_id: 'b12345678',
        task_type: 'local_bash',
      },
    });
    expect(killSpy).toHaveBeenCalledWith(101);
  });

  // 【補足】killable でない internal_agent は停止手段がないため「未対応のタスク種別」として拒否すること。
  it('rejects task types without a background stop handler', async () => {
    registry.register(internalAgentTask());

    expect((await stop('internal-memory')).llmContent).toBe(
      'Unsupported task type: internal_agent',
    );
  });

  // 【補足】killable=true の内部メモリエージェントは停止でき、状態が killed・通知済みになり、
  // SDK イベントが「更新 → 停止通知 → バックグラウンドタスク一覧の変化」の順で出ることを確認する。
  it('stops a killable internal memory agent', async () => {
    registry.register(
      internalAgentTask({
        executionId: 404,
        completionBehavior: 'notify',
        killable: true,
      }),
    );
    const markNotifiedSpy = vi.spyOn(
      ExecutionLifecycleService,
      'markNotified',
    );

    const result = await stop('internal-memory');

    expect(result.toolUseResult).toMatchObject({
      task_id: 'internal-memory',
      task_type: 'internal_agent',
    });
    expect(killSpy).toHaveBeenCalledWith(404, 'task_stop');
    expect(markNotifiedSpy).toHaveBeenCalledWith(404);
    expect(registry.get('internal-memory')).toMatchObject({
      status: 'killed',
      notified: true,
    });
    expect(drainSubagentSdkEvents('session-1', () => true)).toEqual([
      expect.objectContaining({
        subtype: 'task_updated',
        task_id: 'internal-memory',
        patch: expect.objectContaining({ status: 'killed' }),
      }),
      expect.objectContaining({
        subtype: 'task_notification',
        task_id: 'internal-memory',
        status: 'stopped',
      }),
      expect.objectContaining({
        subtype: 'background_tasks_changed',
        tasks: [],
      }),
    ]);
  });

  // 【補足】バックグラウンド bash タスクを停止し、結果には参照用フィールド（メッセージ・ID・種別・コマンド）
  // だけが含まれることを確認する（toEqual は余分なフィールドがあると失敗する厳密比較）。
  it('stops a local bash task and returns only the reference fields', async () => {
    registry.register(bashTask());

    const result = await stop('b12345678');

    expect(killSpy).toHaveBeenCalledWith(101);
    expect(result.toolUseResult).toEqual({
      message: 'Successfully stopped task: b12345678 (sleep 60)',
      task_id: 'b12345678',
      task_type: 'local_bash',
      command: 'sleep 60',
    });
  });

  // 【補足】バックグラウンドエージェントの停止。kill が markNotified より先に呼ばれること
  // （mock.invocationCallOrder で呼び出し順を比較）と、停止通知が 1 回だけ出ることを確認する。
  // 先に通知済みにしてしまうと、kill 時の完了通知と二重にならない／欠けないようにする順序保証のため【推測】。
  it('marks a local agent killed and emits one stopped notification', async () => {
    registry.register(agentTask());
    const markNotifiedSpy = vi.spyOn(
      ExecutionLifecycleService,
      'markNotified',
    );

    const result = await stop('agent-1');

    expect(result.toolUseResult).toEqual({
      message: 'Successfully stopped task: agent-1 (inspect repository)',
      task_id: 'agent-1',
      task_type: 'local_agent',
      command: 'inspect repository',
    });
    expect(registry.get('a-agent-1')).toMatchObject({
      status: 'killed',
      notified: true,
    });
    expect(markNotifiedSpy).toHaveBeenCalledWith(202);
    expect(killSpy).toHaveBeenCalledWith(202);
    expect(killSpy.mock.invocationCallOrder[0]).toBeLessThan(
      markNotifiedSpy.mock.invocationCallOrder[0],
    );
    expect(
      drainSubagentSdkEvents('session-1', () => true),
    ).toEqual([
      expect.objectContaining({
        type: 'system',
        subtype: 'task_updated',
        task_id: 'agent-1',
        patch: expect.objectContaining({ status: 'killed' }),
      }),
      expect.objectContaining({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'agent-1',
        status: 'stopped',
      }),
      expect.objectContaining({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [],
      }),
    ]);
  });

  // 【補足】エージェントチームのチームメイトは、タスク ID の代わりにエージェント ID（name@team）や
  // 素の名前でも停止できることを確認する（ツール説明文に書かれている仕様）。
  it.each([
    ['agent ID', 'researcher@team'],
    ['bare name', 'researcher'],
  ])('stops a teammate by %s', async (_label, taskId) => {
    registry.register(
      agentTask({
        id: 'a-researcher',
        publicId: 'researcher-task',
        agentId: 'researcher@team',
        agentName: 'researcher',
        taskId: 'researcher-task',
      }),
    );

    expect(await stop(taskId)).toMatchObject({
      toolUseResult: {
        task_id: 'researcher-task',
        task_type: 'local_agent',
      },
    });
    expect(killSpy).toHaveBeenCalledWith(202);
  });

  // 【補足】アイドル状態の同一プロセス内チームメイトも、通常のエージェントと同じ流れで停止できること。
  it('stops an idle in-process teammate through the same task lifecycle', async () => {
    registry.register(
      agentTask({
        type: 'in_process_teammate',
        isIdle: true,
      }),
    );

    const result = await stop('agent-1');

    expect(result.toolUseResult).toEqual({
      message: 'Successfully stopped task: agent-1 (inspect repository)',
      task_id: 'agent-1',
      task_type: 'in_process_teammate',
      command: 'inspect repository',
    });
    expect(registry.get('a-agent-1')).toMatchObject({
      status: 'killed',
      notified: true,
    });
    expect(killSpy).toHaveBeenCalledWith(202);
  });

  // 【補足】ワークフローの停止を検証する:
  // 1. 全体の AbortController と各エージェントの AbortController が reason='task_stop' で中断される
  // 2. レジストリ上は killed・通知済みになり、コントローラー参照は解放（undefined）される
  // 3. kill は 1 回だけ、イベントは 1 組だけ出る
  // 4. 2 回目の停止は「実行中ではない」となり、kill もイベントも追加で発生しない（冪等性）
  it('stops a local workflow and emits one killed/stopped event pair', async () => {
    const topController = new AbortController();
    const agentController = new AbortController();
    registry.register(
      workflowTask({
        abortController: topController,
        agentControllers: { '1': agentController },
      }),
    );
    const markNotifiedSpy = vi.spyOn(
      ExecutionLifecycleService,
      'markNotified',
    );

    const result = await stop('wf-1');

    expect(result.toolUseResult).toEqual({
      message: 'Successfully stopped task: wf-1 (audit repository)',
      task_id: 'wf-1',
      task_type: 'local_workflow',
      command: 'audit repository',
    });
    expect(registry.get('wf-1')).toMatchObject({
      status: 'killed',
      notified: true,
      endTime: expect.any(Number),
      abortController: undefined,
      agentControllers: undefined,
    });
    expect(topController.signal.reason).toBe('task_stop');
    expect(agentController.signal.reason).toBe('task_stop');
    expect(markNotifiedSpy).not.toHaveBeenCalled();
    expect(killSpy).toHaveBeenCalledTimes(1);
    expect(killSpy).toHaveBeenCalledWith(303, 'task_stop');
    expect(drainSubagentSdkEvents('session-1', () => true)).toEqual([
      expect.objectContaining({
        type: 'system',
        subtype: 'task_updated',
        task_id: 'wf-1',
        patch: expect.objectContaining({ status: 'killed' }),
      }),
      expect.objectContaining({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'wf-1',
        tool_use_id: 'workflow-call-1',
        status: 'stopped',
        output_file: '/tmp/workflow-output.json',
        summary: 'audit repository',
      }),
      expect.objectContaining({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [],
      }),
    ]);

    expect((await stop('wf-1')).llmContent).toContain(
      'Task wf-1 is not running (status: killed)',
    );
    expect(killSpy).toHaveBeenCalledTimes(1);
    expect(drainSubagentSdkEvents('session-1', () => true)).toEqual([]);
  });

  // 【補足】registry.kill() の後にタスクが killed 状態で確認できない（ここでは削除されてしまう）場合、
  // 成功と報告しないことを確認する。実際に止まったか分からないのに「停止しました」と言わないため。
  it('does not report success when the workflow kill cannot be confirmed', async () => {
    registry.register(workflowTask());
    vi.spyOn(registry, 'kill').mockImplementation((taskId) => {
      registry.remove(taskId);
    });

    expect((await stop('wf-1')).llmContent).toBe(
      'No task found with ID: wf-1',
    );
    expect(killSpy).not.toHaveBeenCalled();
    expect(drainSubagentSdkEvents('session-1', () => true)).toEqual([]);
  });

  // 【補足】一時停止中（paused）のワークフローは「実行中ではない」として停止対象外になること。
  it('does not stop a paused workflow', async () => {
    registry.register(workflowTask({ status: 'paused', notified: true }));

    expect((await stop('wf-1')).llmContent).toBe(
      'Task wf-1 is not running (status: paused)',
    );
    expect(killSpy).not.toHaveBeenCalled();
  });
});
