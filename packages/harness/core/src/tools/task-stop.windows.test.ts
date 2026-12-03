/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: task-stop.ts の TaskStopTool（バックグラウンドタスク停止ツール）の
// Windows 固有の停止失敗時の挙動テスト。Windows ではプロセスツリーを taskkill コマンドで終了させるが、
// taskkill は一時的に失敗することがあるため、utils/ShellCommand.ts の wrapSpawn() が返すコマンドの
// kill() は「失敗したら 1500ms 待って 1 回だけ再試行」する。その再試行と、最終的に失敗した場合に
// タスクを「実行中」のまま残す（後で再度停止できる）ことを検証する。
// os.platform() を 'win32' に偽装し、taskkill の実行（spawnAsync）はモックで成功/失敗を差し替える。
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ExecutionLifecycleService } from '../services/executionLifecycleService.js';
import { TaskRegistry } from '../tasks/task-registry.js';
import { wrapSpawn } from '../utils/ShellCommand.js';
import { runLogger } from '../utils/runLogger.js';
import { spawnAsync } from '../utils/shell-utils.js';
import { TaskStopTool } from './task-stop.js';

// 【補足】spawnAsync（外部コマンド実行。ここでは taskkill）をモックに置き換え、実際にはプロセスを起動しない。
vi.mock('../utils/shell-utils.js', () => ({ spawnAsync: vi.fn() }));

// 【補足】テスト用の一式を組み立てる:
// 1. EventEmitter に pid 等を足した偽の子プロセス（ChildProcess）を作る
// 2. wrapSpawn() でコマンドとしてラップし、バックグラウンド化する
// 3. TaskRegistry に「実行中のバックグラウンド bash タスク」として登録する
// 4. ExecutionLifecycleService に pid と kill 方法を登録する（TaskStop はここ経由で停止する）
// 5. stop() で TaskStopTool の実際の invocation を実行できるようにする
function createFixture() {
  const child = Object.assign(new EventEmitter(), {
    pid: 45678,
    stdin: null,
    stdout: null,
    stderr: null,
    exitCode: null,
    signalCode: null,
  }) as ChildProcess;
  const command = wrapSpawn(child, new AbortController().signal, 0);
  // Failed termination can reject the command result as well as stop().
  // 停止に失敗すると stop() だけでなく command.result も reject されうるため、
  // 未処理の Promise 拒否（unhandled rejection）にならないよう握りつぶしておく。
  void command.result.catch(() => {});
  command.background('test-task');
  const registry = new TaskRegistry();
  registry.register({
    id: 'b-test-task',
    publicId: 'test-task',
    sessionId: 'test-session',
    type: 'local_bash',
    status: 'running',
    description: 'bounded fixture',
    startTime: Date.now(),
    notified: false,
    executionId: child.pid!,
    completionBehavior: 'silent',
    command: 'sleep 5 | head',
    isBackgrounded: true,
    output: '',
  });
  ExecutionLifecycleService.attachExecution(child.pid!, {
    executionMethod: 'child_process',
    kill: () => command.kill(),
    isActive: () => command.status === 'backgrounded',
  });
  const config = {
    taskRegistry: registry,
    getSessionId: () => 'test-session',
  } as unknown as Config;
  const stop = () => {
    const tool = new TaskStopTool(config);
    // 【補足】createInvocation は protected のため型エラーになるが、パラメータ解析を経ずに本物の
    // invocation を直接実行したいので、下の @ts-expect-error で意図的に抑止している。
    // @ts-expect-error Exercise the real invocation without parameter parsing.
    const invocation = tool.createInvocation({ task_id: 'test-task' });
    return invocation.execute(new AbortController().signal);
  };
  return { child, command, registry, stop };
}

describe('Windows TaskStop termination failures', () => {
  beforeEach(() => {
    ExecutionLifecycleService.resetForTest();
    vi.useFakeTimers();
    vi.mocked(spawnAsync).mockReset();
    vi.spyOn(os, 'platform').mockReturnValue('win32');
    vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    ExecutionLifecycleService.resetForTest();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // 【補足】1 回目の taskkill が成功すれば、待機も再試行もせずに成功を返すこと。
  it('does not delay or retry a successful first taskkill', async () => {
    const { command, stop } = createFixture();
    vi.mocked(spawnAsync).mockResolvedValue({ stdout: '', stderr: '' });
    try {
      const stopped = await stop();
      expect(stopped.error).toBeUndefined();
      expect(stopped.llmContent).toContain('Successfully stopped');
      await vi.advanceTimersByTimeAsync(2000);
      expect(spawnAsync).toHaveBeenCalledTimes(1);
    } finally {
      command.cleanup();
    }
  });

  // 【補足】1 回目失敗 → 1500ms 待機 → 2 回目成功、の流れを検証する。
  // 1499ms 時点ではまだ再試行していないこと、待機中に kill() を再度呼んでも同じ Promise が返る
  // （再試行が共有され、taskkill が重複実行されない）こと、警告ログに attempt=1/2 が出ることを確認する。
  it('waits 1500ms after failure and succeeds on a single shared retry', async () => {
    const { command, stop } = createFixture();
    vi.mocked(spawnAsync)
      .mockRejectedValueOnce(new Error('taskkill exited with code 1'))
      .mockResolvedValueOnce({ stdout: '', stderr: '' });
    try {
      let settled = false;
      const stopping = stop().then((result) => {
        settled = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(1499);
      expect(spawnAsync).toHaveBeenCalledTimes(1);
      expect(settled).toBe(false);
      const sameKill = command.kill();
      expect(command.kill()).toBe(sameKill);
      await vi.advanceTimersByTimeAsync(1);
      const result = await stopping;
      await sameKill;
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('Successfully stopped');
      expect(spawnAsync).toHaveBeenCalledTimes(2);
      expect(runLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('attempt=1/2'),
      );
    } finally {
      command.cleanup();
    }
  });

  // 【補足】2 回とも失敗した場合、2 回目のエラーを返し、タスクはバックグラウンド実行中・登録済みのまま残ること。
  // それ以上自動で再試行しないこと、後でもう一度 TaskStop すれば停止できることを確認する。
  // 失敗したのにタスクを消してしまうと、プロセスが残っているのに停止手段がなくなる。
  it('returns the second failure, logs both attempts, and retains the task for a later stop', async () => {
    const { child, command, registry, stop } = createFixture();
    vi.mocked(spawnAsync)
      .mockRejectedValueOnce(new Error('taskkill ENOENT'))
      .mockRejectedValueOnce(
        new Error('Command failed with exit code 5: Access is denied'),
      );
    try {
      const stopping = stop();
      await vi.advanceTimersByTimeAsync(1500);
      const failed = await stopping;
      expect(failed.error?.message).toContain('exit code 5: Access is denied');
      expect(failed.llmContent).not.toContain('Successfully stopped');
      expect(command.status).toBe('backgrounded');
      expect(ExecutionLifecycleService.isActive(child.pid!)).toBe(true);
      expect(registry.get('b-test-task')?.status).toBe('running');
      expect(runLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('attempt=1/2'),
      );
      expect(runLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('attempt=2/2'),
      );
      await vi.advanceTimersByTimeAsync(5000);
      expect(spawnAsync).toHaveBeenCalledTimes(2);

      vi.mocked(spawnAsync).mockResolvedValueOnce({ stdout: '', stderr: '' });
      const stopped = await stop();
      expect(stopped.error).toBeUndefined();
      expect(spawnAsync).toHaveBeenCalledTimes(3);
      expect(ExecutionLifecycleService.isActive(child.pid!)).toBe(false);
    } finally {
      command.cleanup();
    }
  });

  // 【補足】再試行までの待機中に元の子プロセスが自然終了した場合、古い PID に対して再試行しないこと。
  // PID は OS によって別プロセスに再利用されうるため、無関係なプロセスを kill する危険を避ける。
  it('does not retry an old PID when the original child exits during the delay', async () => {
    const { child, command, stop } = createFixture();
    vi.mocked(spawnAsync).mockRejectedValue(new Error('first stop failed'));
    try {
      const stopping = stop();
      await vi.advanceTimersByTimeAsync(500);
      child.emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(1000);
      const failed = await stopping;
      expect(failed.error?.message).toContain('first stop failed');
      expect(spawnAsync).toHaveBeenCalledTimes(1);
      expect(runLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('termination retry skipped'),
      );
    } finally {
      command.cleanup();
    }
  });
});
