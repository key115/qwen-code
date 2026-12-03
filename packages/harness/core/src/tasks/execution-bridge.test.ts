/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  disposeSessionEventQueue,
  drainSubagentSdkEvents,
} from '../agents/subagent-sdk-events.js';
import { ExecutionLifecycleService } from '../services/executionLifecycleService.js';
import {
  _resetQueueForTest,
  getCommandQueueSnapshot,
} from '../services/messageQueueManager.js';
import { bridgeExecutionLifecycleToRegistry } from './execution-bridge.js';
import { stopTask } from './task-control.js';
import { TaskRegistry } from './task-registry.js';
import { ShellTerminationError } from '../utils/ShellCommand.js';

// 【補足】このファイルの役割: bridgeExecutionLifecycleToRegistry() のテスト。
// ExecutionLifecycleService はシェルコマンドなどの「実行」を管理するサービスで、実行がバックグラウンドに
// 回される（background）・出力が出る・終了する、といったイベントを発行する。
// このブリッジはそれらのイベントを購読し、TaskRegistry（バックグラウンドタスクの台帳）上の
// BashUnifiedTask（ID は 'b-<公開ID>'）を作成・更新する。さらに:
//   - SDK 利用者向けのイベント（task_started / task_updated / background_tasks_changed）をセッションのキューに積む
//   - タスク終了時、モデルへの通知（<status>...</status> を含む task-notification プロンプト）をコマンドキューに積む
// つまり「バックグラウンドで実行したコマンドの状態を、UI・SDK・LLM に正しく伝える」部分の検証である。
// 【補足】ここでは子プロセスを実際に起動せず、ExecutionLifecycleService のテスト用 API で
// 実行の作成・出力追加・完了を直接起こしている。

describe('bridgeExecutionLifecycleToRegistry', () => {
  // 【補足】シェルコマンド解析器（tree-sitter 系、WASM の読み込みがあり重い）を全テストの前に 1 回だけ初期化する。
  beforeAll(async () => {
    const { initializeShellParsers } = await import('../utils/shell-utils.js');
    await initializeShellParsers();
  });

  // 【補足】いずれもモジュールレベルのシングルトン状態なので、テストごとにリセットして独立性を保つ。
  beforeEach(() => {
    ExecutionLifecycleService.resetForTest();
    _resetQueueForTest();
    disposeSessionEventQueue('session-1');
  });

  // 【補足】sessionId を指定したブリッジは、そのセッションの実行だけを台帳に載せる（projects = 写像する）こと。
  // ExecutionLifecycleService は全セッション共通なので、複数セッションが同時に動いても他人のタスクが混ざらないようにする。
  it('only projects executions from the configured session', () => {
    const registry = new TaskRegistry();
    const cleanup = bridgeExecutionLifecycleToRegistry(registry, {
      sessionId: 'session-a',
    });

    const ownExecution = ExecutionLifecycleService.createExecution(
      '',
      undefined,
      'child_process',
      undefined,
      'own command',
      'notify',
      { taskId: 'own', sessionId: 'session-a', taskKind: 'bash' },
    );
    const otherExecution = ExecutionLifecycleService.createExecution(
      '',
      undefined,
      'child_process',
      undefined,
      'other command',
      'notify',
      { taskId: 'other', sessionId: 'session-b', taskKind: 'bash' },
    );
    if (ownExecution.pid === undefined || otherExecution.pid === undefined) {
      throw new Error('Expected execution IDs.');
    }

    ExecutionLifecycleService.background(ownExecution.pid, 'model');
    ExecutionLifecycleService.background(otherExecution.pid, 'model');

    expect(registry.getByPublicId('own')).toBeDefined();
    expect(registry.getByPublicId('other')).toBeUndefined();

    cleanup();
  });

  // 【補足】出力の扱いを検証する:
  //   1. バックグラウンド化する前の出力（'before '）もタスクに引き継がれる。
  //   2. 通常の出力（差分 / delta）は末尾に追記される → 'before after'。
  //   3. isSnapshot: true のデータ（画面全体の最新状態。PTY 実行などで使う）は全体を置き換える → 'snapshot'。
  // `if (task?.type !== 'local_bash') return;` は型の絞り込み（narrowing）のための書き方で、
  // これ以降 task を BashUnifiedTask として output にアクセスできる。
  it('replaces snapshot output and appends delta output for background shell tasks', async () => {
    const registry = new TaskRegistry();
    const cleanup = bridgeExecutionLifecycleToRegistry(registry);

    const handle = ExecutionLifecycleService.createExecution(
      '',
      undefined,
      'child_process',
      undefined,
      'echo test',
      'notify',
    );
    if (handle.pid === undefined) {
      throw new Error('Expected execution ID.');
    }

    ExecutionLifecycleService.appendOutput(handle.pid, 'before ');
    ExecutionLifecycleService.background(handle.pid, 'user');
    await handle.result;

    const taskId = `b-${handle.pid}`;
    let task = registry.get(taskId);
    expect(task?.type).toBe('local_bash');
    if (task?.type !== 'local_bash') return;
    expect(task.output).toBe('before ');

    ExecutionLifecycleService.appendOutput(handle.pid, 'after');
    task = registry.get(taskId);
    expect(task?.type).toBe('local_bash');
    if (task?.type !== 'local_bash') return;
    expect(task.output).toBe('before after');

    ExecutionLifecycleService.emitEvent(handle.pid, {
      type: 'data',
      chunk: 'snapshot',
      isSnapshot: true,
    });
    task = registry.get(taskId);
    expect(task?.type).toBe('local_bash');
    if (task?.type !== 'local_bash') return;
    expect(task.output).toBe('snapshot');

    cleanup();
  });

  // 【補足】実行に付けたメタ情報（公開 ID、セッション、所有エージェント、ツール呼び出し ID、出力ファイルパス）が
  // タスクにそのまま記録され、SDK 向けに task_started と background_tasks_changed のイベントがこの順で積まれること。
  // 内部 ID は 'b-' + 公開 ID、利用者に見せる task_id は公開 ID（b12345678）になる。
  it('registers the public Bash ID and emits task_started', async () => {
    const registry = new TaskRegistry();
    const cleanup = bridgeExecutionLifecycleToRegistry(registry);
    const handle = ExecutionLifecycleService.createExecution(
      '',
      undefined,
      'child_process',
      undefined,
      'compile project',
      'notify',
      {
        taskId: 'b12345678',
        sessionId: 'session-1',
        ownerAgentId: 'agent-1',
        taskKind: 'bash',
        toolUseId: 'tool-1',
        outputPath: '/tmp/b12345678.output',
      },
    );
    if (handle.pid === undefined) throw new Error('Expected execution ID.');

    ExecutionLifecycleService.background(handle.pid, 'model');
    await handle.result;

    expect(registry.get('b-b12345678')).toMatchObject({
      publicId: 'b12345678',
      sessionId: 'session-1',
      ownerAgentId: 'agent-1',
      kind: 'bash',
      toolUseId: 'tool-1',
      outputPath: '/tmp/b12345678.output',
    });
    expect(drainSubagentSdkEvents('session-1', () => true)).toEqual([
      expect.objectContaining({
        type: 'system',
        subtype: 'task_started',
        task_id: 'b12345678',
        tool_use_id: 'tool-1',
        description: 'compile project',
        task_type: 'local_bash',
      }),
      expect.objectContaining({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [
          expect.objectContaining({
            task_id: 'b12345678',
            task_type: 'local_bash',
          }),
        ],
      }),
    ]);

    cleanup();
  });

  // 【補足】stopTask()（ユーザーやモデルによる停止操作）で止めたタスクが:
  //   - status: 'killed'、終了コード 130（SIGINT 相当の慣例値）、通知済みとして記録される
  //   - SDK には task_updated（killed）と、空になったバックグラウンドタスク一覧が通知される
  //   - モデル向けに <status>killed</status> を含む task-notification がキューに積まれる
  // 事前に drain / _resetQueueForTest で開始時のイベントを捨て、停止で発生した分だけを検証している。
  it('projects a stopped background Bash task as killed', async () => {
    const registry = new TaskRegistry();
    const cleanup = bridgeExecutionLifecycleToRegistry(registry, {
      sessionId: 'session-1',
    });
    const handle = ExecutionLifecycleService.createExecution(
      '',
      undefined,
      'child_process',
      undefined,
      'sleep 60',
      'notify',
      {
        taskId: 'b12345678',
        sessionId: 'session-1',
        taskKind: 'bash',
        toolUseId: 'tool-1',
        outputPath: '/tmp/b12345678.output',
      },
    );
    if (handle.pid === undefined) throw new Error('Expected execution ID.');

    ExecutionLifecycleService.background(handle.pid, 'model');
    await handle.result;
    drainSubagentSdkEvents('session-1', () => true);
    _resetQueueForTest();

    await stopTask({
      registry,
      sessionId: 'session-1',
      taskId: 'b12345678',
    });

    expect(registry.get('b-b12345678')).toMatchObject({
      status: 'killed',
      exitCode: 130,
      notified: true,
    });
    expect(drainSubagentSdkEvents('session-1', () => true)).toEqual([
      expect.objectContaining({
        type: 'system',
        subtype: 'task_updated',
        task_id: 'b12345678',
        patch: expect.objectContaining({ status: 'killed' }),
      }),
      expect.objectContaining({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [],
      }),
    ]);
    expect(getCommandQueueSnapshot()).toContainEqual(
      expect.objectContaining({
        commandMode: 'task-notification',
        prompt: expect.stringContaining('<status>killed</status>'),
      }),
    );

    cleanup();
  });

  // 【補足】バックグラウンド実行の制限時間（ここでは 600000ms = 10 分）を超えた場合は、たとえ終了コードが 0 でも
  // 'failed' として扱うこと。途中までの出力と出力ファイルパスは保持し、モデルへの通知は:
  //   - 優先度 'next'（次のターンで割り込ませる）で 1 件だけ
  //   - 「Background command "..." timed out after 600000 ms.」というタイムアウトの説明と <output-file> を含む
  // attachExecution() は既存の pid（12345）を持つ実行を登録するテスト用の入口で、実プロセスは起動しない。
  it('reports a background deadline as a failure even when the command exits zero', async () => {
    const registry = new TaskRegistry();
    const cleanup = bridgeExecutionLifecycleToRegistry(registry, {
      sessionId: 'session-1',
    });
    const pid = 12345;
    const outputPath = '/tmp/btimeout.output';
    try {
      const handle = ExecutionLifecycleService.attachExecution(pid, {
        executionMethod: 'child_process',
        taskId: 'btimeout',
        sessionId: 'session-1',
        taskKind: 'bash',
        toolUseId: 'tool-timeout',
        label: 'Wait for tests',
        outputPath,
      });
      ExecutionLifecycleService.background(pid, 'timeout');
      await handle.result;
      drainSubagentSdkEvents('session-1', () => true);

      ExecutionLifecycleService.completeWithResult(pid, {
        output: 'Partial test output',
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        timedOut: true,
        timeoutMs: 600000,
        pid,
        executionMethod: 'child_process',
      });

      expect(registry.getByPublicId('btimeout')).toMatchObject({
        status: 'failed',
        output: 'Partial test output',
        outputPath,
      });
      expect(drainSubagentSdkEvents('session-1', () => true)).toContainEqual(
        expect.objectContaining({
          subtype: 'task_updated',
          patch: expect.objectContaining({ status: 'failed' }),
        }),
      );
      const notifications = getCommandQueueSnapshot();
      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toMatchObject({
        commandMode: 'task-notification',
        priority: 'next',
        sessionId: 'session-1',
      });
      expect(notifications[0]?.prompt).toContain('<status>failed</status>');
      expect(notifications[0]?.prompt).toContain(
        'Background command "Wait for tests" timed out after 600000 ms.',
      );
      expect(notifications[0]?.prompt).toContain(
        `<output-file>${outputPath}</output-file>`,
      );
    } finally {
      cleanup();
    }
  });

  // 【補足】シェル自体は終了したが、子孫プロセスの後片付けに失敗した（ShellTerminationError）場合は、
  // 終了コード 130 でも 'killed' ではなく 'failed' と報告すること。プロセスが残っている可能性を
  // 「正常に停止できた」と誤って伝えないための仕様。
  it('publishes failed when the shell exits but descendant cleanup fails', async () => {
    const registry = new TaskRegistry();
    const cleanup = bridgeExecutionLifecycleToRegistry(registry, {
      sessionId: 'session-1',
    });
    try {
      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'child_process',
        undefined,
        'sleep 900',
        'notify',
        { taskId: 'stop-failure', sessionId: 'session-1', taskKind: 'bash' },
      );
      ExecutionLifecycleService.background(handle.pid!, 'model');
      await handle.result;
      drainSubagentSdkEvents('session-1', () => true);
      _resetQueueForTest();
      const error = new ShellTerminationError('descendant remains', undefined, {
        stdout: '',
        stderr: '',
        code: 130,
        interrupted: true,
        timedOut: false,
      });
      ExecutionLifecycleService.completeWithResult(handle.pid!, {
        rawOutput: Buffer.alloc(0),
        output: '',
        exitCode: 130,
        signal: null,
        error,
        aborted: true,
        pid: handle.pid!,
        executionMethod: 'child_process',
      });
      expect(registry.get('b-stop-failure')?.status).toBe('failed');
      expect(drainSubagentSdkEvents('session-1', () => true)).toContainEqual(
        expect.objectContaining({
          subtype: 'task_updated',
          patch: expect.objectContaining({ status: 'failed' }),
        }),
      );
      expect(getCommandQueueSnapshot()).toContainEqual(
        expect.objectContaining({
          prompt: expect.stringContaining('<status>failed</status>'),
        }),
      );
    } finally {
      cleanup();
    }
  });

  // 【補足】終了時のステータス判定を、シェル種別・終了コード・実際のシグナルの組み合わせで検証する表形式テスト。
  // 判定ルール（execution-bridge.ts の onExit）:
  //   - PowerShell でシグナルが実際に記録されていれば、終了コードに関係なく 'killed'
  //   - それ以外は終了コードで判断: 0 → 'completed'、130 → 'killed'、それ以外（143 など）→ 'failed'
  // つまり bash で 143（=128+SIGTERM）でも、シグナルの証拠だけで 'killed' にはしない。
  // 「終了コードの数値から推測せず、実際のシグナルの証拠（evidence）を使う」ことがテスト名の意図。
  // %j はテストケースのオブジェクトを JSON 形式でテスト名に埋め込む書式指定子。
  it.each([
    {
      shellType: 'powershell' as const,
      exitCode: 143,
      signal: 15,
      expected: 'killed',
    },
    {
      shellType: 'powershell' as const,
      exitCode: 143,
      signal: null,
      expected: 'failed',
    },
    {
      shellType: 'powershell' as const,
      exitCode: 0,
      signal: 15,
      expected: 'killed',
    },
    {
      shellType: 'bash' as const,
      exitCode: 143,
      signal: 15,
      expected: 'failed',
    },
    {
      shellType: 'bash' as const,
      exitCode: 0,
      signal: 15,
      expected: 'completed',
    },
  ])(
    'uses actual signal evidence for terminal status: %j',
    ({ shellType, exitCode, signal, expected }) => {
      const registry = new TaskRegistry();
      const cleanup = bridgeExecutionLifecycleToRegistry(registry);
      try {
        const handle = ExecutionLifecycleService.createExecution(
          '',
          undefined,
          'child_process',
          undefined,
          'test command',
          'silent',
          { taskId: 'signal-task', taskKind: 'bash', shellType },
        );
        expect(handle.pid).toBeDefined();
        ExecutionLifecycleService.background(handle.pid!, 'model');
        ExecutionLifecycleService.completeExecution(handle.pid!, {
          exitCode,
          signal,
        });
        expect(registry.getByPublicId('signal-task')).toMatchObject({
          status: expected,
          exitCode,
        });
      } finally {
        cleanup();
      }
    },
  );
});
