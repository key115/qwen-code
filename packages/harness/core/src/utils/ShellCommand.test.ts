/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
  wrapSpawn,
  createAbortedCommand,
  createFailedCommand,
  ShellTerminationError,
} from './ShellCommand.js';
import type { TaskOutput } from './task/TaskOutput.js';
import { MAX_TASK_OUTPUT_BYTES } from './task/diskOutput.js';
import * as processUtils from './process-utils.js';
import { SIGKILL_TIMEOUT_MS } from './process-utils.js';

// 【補足】このファイルの役割: ShellCommand.ts の単体テスト。ShellCommand は起動済みの子プロセス（ChildProcess）を
// 包み、出力の収集・終了コード / シグナルの記録・タイムアウト・中断（AbortSignal）・kill・
// バックグラウンド化（background）・出力ファイルの上限監視といったライフサイクル全体を管理するクラス。
// wrapSpawn() が生成口で、packages/harness/core/src/utils/Shell.ts の exec() から呼ばれる。
// テストには 2 種類ある:
//   - 実プロセス（echo / bash / sleep）を spawn して結果を確かめるもの（Windows ではスキップ）
//   - EventEmitter に pid などを足しただけの「偽の ChildProcess」を作り、'exit' イベントを
//     任意のタイミングで発火させて、競合状態（root の終了とプロセスツリー終了の順序など）を再現するもの
// wrapSpawn の引数: (子プロセス, 中断シグナル, タイムアウト ms（0 = なし）, 自動バックグラウンド化するか,
//   TaskOutput（出力の保存先）, シェル種別, 子孫プロセスを終了させる独自関数 terminate)。

const isWindows = os.platform() === 'win32';

describe('ShellCommand', () => {
  // 【補足】kill() 時、シェル本体が exit しても、独自の子孫プロセス掃除（terminate）が終わるまでは
  // result を確定させないこと（掃除前に「完了」と報告すると、子孫がまだ動いているのに次の処理が進んでしまう）。
  // また kill() を 2 回呼んでも同じ Promise が返り、terminate は 1 回だけであること。
  it('waits for custom descendant cleanup after the shell exits', async () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 12345,
      stdin: null,
      stdout: null,
      stderr: null,
    }) as ChildProcess;
    let release!: () => void;
    const terminate = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const command = wrapSpawn(
      child,
      new AbortController().signal,
      0,
      false,
      undefined,
      'bash',
      terminate,
    );
    let completed = false;
    void command.result.then(() => {
      completed = true;
    });
    const stopping = command.kill();
    expect(command.kill()).toBe(stopping);
    child.emit('exit', 130, null);
    await Promise.resolve();
    expect(completed).toBe(false);
    release();
    await stopping;
    await expect(command.result).resolves.toMatchObject({ interrupted: true });
    expect(terminate).toHaveBeenCalledTimes(1);
    command.cleanup();
  });

  // 【補足】子孫プロセスの掃除が失敗したら、result も kill() も同じエラーで reject されること
  // （「止めたつもりで実は残っている」状態を成功として隠さない）。
  it('rejects a stopped shell result when custom descendant cleanup fails', async () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 12345,
      stdin: null,
      stdout: null,
      stderr: null,
    }) as ChildProcess;
    const terminate = vi.fn(async () => {
      await Promise.resolve();
      child.emit('exit', 130, null);
      throw new Error('descendant remains');
    });
    const command = wrapSpawn(
      child,
      new AbortController().signal,
      0,
      false,
      undefined,
      'bash',
      terminate,
    );
    await Promise.all([
      expect(command.result).rejects.toThrow('descendant remains'),
      expect(command.kill()).rejects.toThrow('descendant remains'),
    ]);
    command.cleanup();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】実行時間の計測は、時刻表示用の壁時計（Date.now）と、経過時間用の単調増加クロック
  // （performance.now）を分けて使う。壁時計が巻き戻っても（10000 → 5000）durationMs は 260-100=160 と
  // 正しく出ること、そして root プロセスが exit した時点の値で記録され、その後の時刻変化は影響しないことを確認する。
  it('captures root-exit timing despite wall-clock rollback', async () => {
    const wall = vi.spyOn(Date, 'now').mockReturnValue(10000);
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
    const child = Object.assign(new EventEmitter(), {
      pid: 12345,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    }) as unknown as ChildProcess;
    try {
      const command = wrapSpawn(child, new AbortController().signal, 0);
      clock.mockReturnValue(200);
      command.background('background-task');
      wall.mockReturnValue(5000);
      clock.mockReturnValue(260);
      child.emit('exit', 0, null);
      wall.mockReturnValue(999999);
      clock.mockReturnValue(90000);
      expect((await command.result).processTiming).toEqual({
        startedAt: 10000,
        endedAt: 5000,
        durationMs: 160,
      });
      command.cleanup();
    } finally {
      wall.mockRestore();
      clock.mockRestore();
    }
  });

  // 【補足】実プロセスでの基本動作: stdout/stderr の取得、終了コード、シグナルによる終了の区別、
  // パイプラインの終了コード（pipefail の有無）が bash の仕様どおり記録されること。
  describe('wrapSpawn', { skip: isWindows, timeout: 10_000 }, () => {
    it('should capture stdout and exit code 0 for a successful command', async () => {
      const ac = new AbortController();
      const child = spawn('echo', ['hello'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const cmd = wrapSpawn(child, ac.signal, 0);

      const result = await cmd.result;

      expect(result.stdout.trim()).toBe('hello');
      expect(result.code).toBe(0);
      expect(result.interrupted).toBe(false);
      expect(cmd.status).toBe('completed');

      cmd.cleanup();
    });

    it('should capture stderr and non-zero exit code', async () => {
      const ac = new AbortController();
      const child = spawn('bash', ['-c', 'echo err >&2; exit 42'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const cmd = wrapSpawn(child, ac.signal, 0);

      const result = await cmd.result;

      expect(result.stderr.trim()).toBe('err');
      expect(result.code).toBe(42);
      expect(result.interrupted).toBe(false);

      cmd.cleanup();
    });

    // 【補足】`exit 137` は 128+9（SIGKILL 相当）と同じ数値だが、自分で exit しただけなのでシグナルとは扱わないこと。
    // 次のテストは逆に、本当に SIGTERM で終了した場合は code=143（128+15）かつ signal が記録されること。
    it('should keep an explicit high exit code separate from signals', async () => {
      const ac = new AbortController();
      const child = spawn('bash', ['-c', 'exit 137'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const cmd = wrapSpawn(child, ac.signal, 0);

      const result = await cmd.result;

      expect(result.code).toBe(137);
      expect(result.signal).toBeUndefined();

      cmd.cleanup();
    });

    it('should capture the actual terminating signal', async () => {
      const ac = new AbortController();
      const child = spawn('bash', ['-c', 'kill -TERM $$'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const cmd = wrapSpawn(child, ac.signal, 0);

      const result = await cmd.result;

      expect(result.code).toBe(143);
      expect(result.signal).toBe(os.constants.signals.SIGTERM);

      cmd.cleanup();
    });

    // 【補足】bash の既定ではパイプライン `a | b` の終了コードは最後のコマンド b のもの。
    // 先頭が失敗しても head が成功すれば 0 になる。pipefail を有効にすると失敗（127）が残る（次のテスト）。
    it('should use the final pipeline command status by default', async () => {
      const ac = new AbortController();
      const child = spawn(
        'bash',
        ['-c', 'bash ./definitely-missing-qwen-script.sh 2>&1 | head -30'],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      const cmd = wrapSpawn(child, ac.signal, 0);

      const result = await cmd.result;

      expect(result.code).toBe(0);
      expect(result.stdout).toContain('No such file or directory');

      cmd.cleanup();
    });

    it('should preserve a pipeline failure when pipefail is enabled', async () => {
      const ac = new AbortController();
      const child = spawn(
        'bash',
        [
          '-c',
          'set -o pipefail; bash ./definitely-missing-qwen-script.sh 2>&1 | head -30',
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      const cmd = wrapSpawn(child, ac.signal, 0);

      const result = await cmd.result;

      expect(result.code).toBe(127);
      expect(result.stdout).toContain('No such file or directory');

      cmd.cleanup();
    });
  });

  // 【補足】プロセスを起動せずに「中断済み」の結果を返すダミーのコマンド。Shell.ts の exec() で、
  // 起動前に AbortSignal が中断済みだった場合などに使われる。既定の終了コードは 145。
  // 実プロセスが無いのでバックグラウンド化はできない（false）。
  describe('createAbortedCommand', () => {
    it('should return interrupted=true and code=145 by default', async () => {
      const cmd = createAbortedCommand();
      const result = await cmd.result;

      expect(result.interrupted).toBe(true);
      expect(result.code).toBe(145);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('');
      expect(cmd.status).toBe('completed');
    });

    it('should accept custom stderr and code via opts', async () => {
      const cmd = createAbortedCommand('task-1', {
        stderr: 'aborted!',
        code: 130,
      });
      const result = await cmd.result;

      expect(result.code).toBe(130);
      expect(result.stderr).toBe('aborted!');
      expect(result.backgroundTaskId).toBe('task-1');
    });

    it('should return false from background()', () => {
      const cmd = createAbortedCommand();
      expect(cmd.background('x')).toBe(false);
    });
  });

  // 【補足】起動前の失敗（CWD が存在しない等）を表すダミーのコマンド。preSpawnError に理由を持ち、code=1。
  describe('createFailedCommand', () => {
    it('should return preSpawnError and code=1', async () => {
      const cmd = createFailedCommand('command not found');
      const result = await cmd.result;

      expect(result.code).toBe(1);
      expect(result.preSpawnError).toBe('command not found');
      expect(result.interrupted).toBe(false);
      expect(result.stdout).toBe('');
      expect(cmd.status).toBe('completed');
    });

    it('should return false from background()', () => {
      const cmd = createFailedCommand('err');
      expect(cmd.background('x')).toBe(false);
    });
  });

  // 【補足】状態遷移: running → completed（正常終了） / running → killed（kill() 呼び出し直後に同期的に変わる）。
  // 完了後の kill() は何もしない。
  describe('state transitions', { skip: isWindows, timeout: 10_000 }, () => {
    it('should transition from running to completed on normal exit', async () => {
      const ac = new AbortController();
      const child = spawn('echo', ['done'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const cmd = wrapSpawn(child, ac.signal, 0);

      expect(cmd.status).toBe('running');

      await cmd.result;

      expect(cmd.status).toBe('completed');

      cmd.cleanup();
    });

    it('should transition from running to killed when kill() is called', async () => {
      const ac = new AbortController();
      const child = spawn('sleep', ['30'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const cmd = wrapSpawn(child, ac.signal, 0);

      expect(cmd.status).toBe('running');

      const killPromise = cmd.kill();

      expect(cmd.status).toBe('killed');
      expect(cmd.kill()).toBe(killPromise);

      await killPromise;

      const result = await cmd.result;
      expect(result.interrupted).toBe(true);

      cmd.cleanup();
    });

    it('kill() should be a no-op if already completed', async () => {
      const ac = new AbortController();
      const child = spawn('true', [], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const cmd = wrapSpawn(child, ac.signal, 0);

      await cmd.result;

      expect(cmd.status).toBe('completed');

      // Should not throw or change status
      // 例外を投げず、状態も変わらないこと
      await cmd.kill();
      expect(cmd.status).toBe('completed');

      cmd.cleanup();
    });
  });

  // 【補足】バックグラウンド化: 実行中のコマンドをエージェントの待ち対象から外し、別タスクとして走らせ続ける機能。
  // running → backgrounded → completed と遷移し、結果に backgroundTaskId が付く。実行中以外では false を返す。
  describe('background', { skip: isWindows, timeout: 10_000 }, () => {
    it('should transition from running to backgrounded then completed', async () => {
      const ac = new AbortController();
      const child = spawn('bash', ['-c', 'echo bg; exit 0'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const cmd = wrapSpawn(child, ac.signal, 0);

      expect(cmd.status).toBe('running');

      const ok = cmd.background('bg-task-1');
      expect(ok).toBe(true);
      expect(cmd.status).toBe('backgrounded');

      const result = await cmd.result;

      expect(cmd.status).toBe('completed');
      expect(result.backgroundTaskId).toBe('bg-task-1');
      expect(result.code).toBe(0);

      cmd.cleanup();
    });

    it('should return false if not in running state', async () => {
      const ac = new AbortController();
      const child = spawn('true', [], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const cmd = wrapSpawn(child, ac.signal, 0);

      await cmd.result;

      // Already completed
      // すでに完了している
      expect(cmd.background('x')).toBe(false);

      cmd.cleanup();
    });
  });

  // 【補足】「終了完了の関所（barrier）」のテスト群。プロセスを止めるとき、root（シェル本体）の exit だけでなく
  // プロセスツリー全体（子孫）の終了処理 killProcessGroup / terminate が完了するまで result を確定させない、
  // という設計を検証する。vi.useFakeTimers() で setTimeout を偽の時計にし、advanceTimersByTimeAsync で時間を進める。
  describe('termination completion barrier', () => {
    // 【補足】バックグラウンドのタイムアウト（20ms）で停止を試みて失敗した場合:
    //   1. 最初の失敗で onStopFailed(20) が 1 回だけ呼ばれ、状態は backgrounded のまま
    //   2. 1 秒後に 1 回だけ再試行する
    //   3. 再試行が成功すれば timedOut=true で完了、失敗すれば手動の kill() で終わらせる
    // mockRejectedValueOnce で「1 回目（と 2 回目）だけ失敗する」terminate を作っている。
    it.each([true, false])(
      'notifies on the first failed background stop and retries once (recovers=%s)',
      async (recovers) => {
        vi.useFakeTimers();
        const child = Object.assign(new EventEmitter(), {
          pid: 12345,
          stdin: null,
          stdout: null,
          stderr: null,
        }) as ChildProcess;
        const terminate = vi
          .fn(async () => {
            child.emit('exit', 0, null);
          })
          .mockRejectedValueOnce(new Error('first stop failed'));
        if (!recovers) {
          terminate.mockRejectedValueOnce(new Error('retry failed'));
        }
        const command = wrapSpawn(
          child,
          new AbortController().signal,
          0,
          false,
          undefined,
          'bash',
          terminate,
        );
        const onStopFailed = vi.fn();
        try {
          expect(command.background('background-task', 20, onStopFailed)).toBe(true);
          await vi.advanceTimersByTimeAsync(20);
          expect(terminate).toHaveBeenCalledTimes(1);
          expect(onStopFailed).toHaveBeenCalledExactlyOnceWith(20);
          expect(command.status).toBe('backgrounded');

          await vi.advanceTimersByTimeAsync(1000);
          expect(terminate).toHaveBeenCalledTimes(2);
          expect(onStopFailed).toHaveBeenCalledTimes(1);
          if (!recovers) {
            expect(command.status).toBe('backgrounded');
            await command.kill();
          }
          await expect(command.result).resolves.toMatchObject({
            backgroundTaskId: 'background-task',
            timedOut: recovers,
          });
        } finally {
          command.cleanup();
          vi.useRealTimers();
        }
      },
    );

    // 【補足】フォアグラウンドのタイムアウト（10ms）は、バックグラウンド化した時点で破棄され、
    // background(…, 20) で指定した新しい期限（移行時点から 20ms）に置き換わること。
    // 8ms 時点で移行 → 27ms 時点でもまだ止めない → 28ms で terminate、という時間進行で確認する。
    // 2 回目の background() は、すでに backgrounded なので false。
    it('replaces the foreground timer with a deadline from the background transition', async () => {
      vi.useFakeTimers();
      const child = Object.assign(new EventEmitter(), {
        pid: 12345,
        stdin: null,
        stdout: null,
        stderr: null,
      }) as ChildProcess;
      const terminate = vi.fn(async () => {
        child.emit('exit', 0, null);
      });
      const cmd = wrapSpawn(
        child,
        new AbortController().signal,
        10,
        true,
        undefined,
        'bash',
        terminate,
      );
      const onForegroundTimeout = vi.fn();
      cmd.onTimeout?.(onForegroundTimeout);
      try {
        await vi.advanceTimersByTimeAsync(8);
        expect(cmd.background('background-task', 20)).toBe(true);
        await vi.advanceTimersByTimeAsync(19);
        expect(onForegroundTimeout).not.toHaveBeenCalled();
        expect(terminate).not.toHaveBeenCalled();
        expect(cmd.background('background-task', 20)).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(terminate).toHaveBeenCalledTimes(1);
        expect(await cmd.result).toMatchObject({
          code: 0,
          backgroundTaskId: 'background-task',
          timedOut: true,
          timeoutMs: 20,
        });
      } finally {
        cmd.cleanup();
        vi.useRealTimers();
      }
    });

    // 【補足】Node.js では子プロセスの exitCode / signalCode プロパティが、'exit' イベントのリスナー実行より
    // 先に設定されることがある。killProcessGroup に渡す isLeaderExited()（グループリーダー = シェルが終了済みか）は、
    // イベントを待たずにこれらのプロパティも見て判定すること。%j はパラメータを JSON 表記でテスト名に埋め込む指定。
    it.each([
      { exitCode: 0, signalCode: null },
      { exitCode: null, signalCode: 'SIGTERM' },
    ])(
      'reports native child exit state before the exit listener runs: %j',
      async (state) => {
        const killSpy = vi
          .spyOn(processUtils, 'killProcessGroup')
          .mockResolvedValue();
        const child = Object.assign(new EventEmitter(), {
          pid: 12345,
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          exitCode: null,
          signalCode: null,
        }) as unknown as ChildProcess;
        const cmd = wrapSpawn(child, new AbortController().signal, 0);
        await cmd.kill();
        const exited = killSpy.mock.calls[0][0].isLeaderExited;
        expect(exited?.()).toBe(false);
        Object.assign(child, state);
        expect(exited?.()).toBe(true);
        child.emit('exit', state.exitCode, state.signalCode);
        await cmd.result;
        cmd.cleanup();
      },
    );

    // 【補足】中断（abort）・kill()・タイムアウトのどの理由で止めた場合でも、root が exit した後、
    // プロセスツリーの終了（killProcessGroup の Promise）が解決するまで result が確定しないこと。
    // 確定後は code=143（SIGTERM）で、タイムアウトの場合のみ timedOut=true。
    it.each(['abort', 'kill', 'timeout'] as const)(
      'waits for process-tree termination after root exit on %s',
      async (reason) => {
        vi.useFakeTimers();
        let finishKill!: () => void;
        const killSpy = vi
          .spyOn(processUtils, 'killProcessGroup')
          .mockReturnValue(
            new Promise<void>((resolve) => {
              finishKill = resolve;
            }),
          );
        const child = Object.assign(new EventEmitter(), {
          pid: 12345,
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
        }) as unknown as ChildProcess;
        const controller = new AbortController();
        const cmd = wrapSpawn(
          child,
          controller.signal,
          reason === 'timeout' ? 10 : 0,
        );
        let settled = false;
        void cmd.result.then(() => {
          settled = true;
        });
        try {
          if (reason === 'abort') controller.abort();
          else if (reason === 'kill') void cmd.kill();
          else await vi.advanceTimersByTimeAsync(10);
          const isLeaderExited = killSpy.mock.calls[0][0].isLeaderExited;
          expect(isLeaderExited?.()).toBe(false);
          child.emit('exit', null, 'SIGTERM');
          expect(isLeaderExited?.()).toBe(true);
          await Promise.resolve();
          expect(settled).toBe(false);
          finishKill();
          expect(await cmd.result).toMatchObject({
            code: 143,
            timedOut: reason === 'timeout',
          });
          expect(settled).toBe(true);
        } finally {
          finishKill();
          cmd.cleanup();
          vi.useRealTimers();
        }
      },
    );

    // 【補足】プロセスツリーの終了に失敗したら、root の exit と失敗の順序にかかわらず、result は
    // ShellTerminationError（中に通常の結果 result を保持）で reject されること。
    // 以後の kill() も同じエラーを返し、killProcessGroup は再実行しない。
    it.each([true, false])(
      'does not publish a successful terminal result when termination fails (root exits first: %s)',
      async (rootExitsFirst) => {
        let failKill!: (error: Error) => void;
        vi.spyOn(processUtils, 'killProcessGroup').mockReturnValue(
          new Promise<void>((_resolve, reject) => {
            failKill = reject;
          }),
        );
        const child = Object.assign(new EventEmitter(), {
          pid: 12345,
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
        }) as unknown as ChildProcess;
        const cmd = wrapSpawn(child, new AbortController().signal, 0);
        const result = cmd.result.catch((error: unknown) => error);
        const kill = cmd.kill().catch((error: unknown) => error);
        if (rootExitsFirst) child.emit('exit', null, 'SIGTERM');
        failKill(new Error('termination denied'));
        await kill;
        if (!rootExitsFirst) child.emit('exit', null, 'SIGTERM');
        const resultError = (await result) as ShellTerminationError;
        expect(resultError).toBeInstanceOf(ShellTerminationError);
        expect(resultError.message).toBe('termination denied');
        expect(resultError.result).toMatchObject({
          code: 143,
          timedOut: false,
          outputLimitExceeded: false,
          interrupted: true,
        });
        expect(await kill).toEqual(new Error('termination denied'));
        await expect(cmd.kill()).rejects.toThrow('termination denied');
        expect(processUtils.killProcessGroup).toHaveBeenCalledOnce();
        cmd.cleanup();
      },
    );

    // 【補足】バックグラウンド化したコマンドの終了失敗でも、エラーの result に backgroundTaskId が残ること
    // （どのバックグラウンドタスクが失敗したかを UI / 通知側で特定できるように）。
    it('preserves the background task id in a termination error', async () => {
      let failKill!: (error: Error) => void;
      vi.spyOn(processUtils, 'killProcessGroup').mockReturnValue(
        new Promise<void>((_resolve, reject) => {
          failKill = reject;
        }),
      );
      const child = Object.assign(new EventEmitter(), {
        pid: 12345,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      }) as unknown as ChildProcess;
      const cmd = wrapSpawn(child, new AbortController().signal, 0);
      cmd.background('btask');
      const result = cmd.result.catch((error: unknown) => error);
      const kill = cmd.kill().catch((error: unknown) => error);
      try {
        child.emit('exit', null, 'SIGTERM');
        failKill(new Error('termination denied'));
        const error = (await result) as ShellTerminationError;
        expect(error).toBeInstanceOf(ShellTerminationError);
        expect(error.result.backgroundTaskId).toBe('btask');
        await kill;
      } finally {
        failKill?.(new Error('cleanup'));
        cmd.cleanup();
      }
    });

    // 【補足】タイムアウトによる停止が失敗した場合も、エラーの result に timedOut=true が引き継がれること。
    it('carries timeout semantics when termination fails after root exit', async () => {
      vi.useFakeTimers();
      let failKill!: (error: Error) => void;
      vi.spyOn(processUtils, 'killProcessGroup').mockReturnValue(
        new Promise<void>((_resolve, reject) => {
          failKill = reject;
        }),
      );
      const child = Object.assign(new EventEmitter(), {
        pid: 12345,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      }) as unknown as ChildProcess;
      const cmd = wrapSpawn(child, new AbortController().signal, 10);
      const result = cmd.result.catch((error: unknown) => error);
      try {
        await vi.advanceTimersByTimeAsync(10);
        child.emit('exit', null, 'SIGTERM');
        failKill(new Error('termination denied'));
        const error = (await result) as ShellTerminationError;
        expect(error).toBeInstanceOf(ShellTerminationError);
        expect(error.result).toMatchObject({
          code: 143,
          timedOut: true,
          outputLimitExceeded: false,
          interrupted: true,
        });
      } finally {
        failKill?.(new Error('cleanup'));
        cmd.cleanup();
        vi.useRealTimers();
      }
    });
  });

  // 【補足】出力ファイルの上限監視（watchdog）。truncateSync で中身を書かずに上限+1 バイトのファイルを作り、
  // 定期チェック（5 秒間隔）で上限超過を検出 → プロセスグループ（負の PID = グループ指定）に SIGTERM、
  // SIGKILL_TIMEOUT_MS 後に SIGKILL を送ること、結果に outputLimitExceeded と 'output file exceeded 5GB' が入ることを確認する。
  // 暴走したコマンドがディスクを埋め尽くすのを防ぐ仕組み。process.kill はモックし、実際のシグナルは送らない。
  describe('output file cap', { skip: isWindows }, () => {
    it('watches foreground file output and terminates the process group', async () => {
      vi.useFakeTimers();
      const outputDir = mkdtempSync(
        path.join(os.tmpdir(), 'test-output-cap-'),
      );
      const outputPath = path.join(outputDir, 'task.output');
      writeFileSync(outputPath, '');
      truncateSync(outputPath, MAX_TASK_OUTPUT_BYTES + 1);

      const child = Object.assign(new EventEmitter(), {
        pid: 12345,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      }) as unknown as ChildProcess;
      const taskOutput = {
        stdoutToFile: true,
        path: outputPath,
        clear: vi.fn(),
      } as unknown as TaskOutput;
      const killSpy = vi
        .spyOn(process, 'kill')
        .mockImplementation((pid, signal) => {
          if (pid === -12345 && signal === 'SIGTERM') {
            queueMicrotask(() => child.emit('exit', null, 'SIGTERM'));
          }
          return true;
        });

      const cmd = wrapSpawn(
        child,
        new AbortController().signal,
        0,
        false,
        taskOutput,
      );

      try {
        expect(cmd.status).toBe('running');
        await vi.advanceTimersByTimeAsync(5000);
        await vi.waitFor(() =>
          expect(killSpy).toHaveBeenCalledWith(-12345, 'SIGTERM'),
        );
        await vi.advanceTimersByTimeAsync(SIGKILL_TIMEOUT_MS);
        const result = await cmd.result;
        await cmd.kill();

        expect(result.outputLimitExceeded).toBe(true);
        expect(result.interrupted).toBe(true);
        expect(result.stderr).toContain('output file exceeded 5GB');
        expect(killSpy).toHaveBeenCalledWith(-12345, 'SIGTERM');
        expect(killSpy).toHaveBeenCalledWith(-12345, 'SIGKILL');
      } finally {
        cmd.cleanup();
        rmSync(outputDir, { recursive: true, force: true });
        vi.useRealTimers();
      }
    });
  });

  // 【補足】タイムアウト: 期限切れでプロセスを止め、stderr に 'timed out' を入れる（ユーザー中断ではないので interrupted=false）。
  // shouldAutoBackground=true の場合は止める代わりに onTimeout コールバックを呼び、そこでバックグラウンド化できること。
  describe('timeout handling', { skip: isWindows, timeout: 10_000 }, () => {
    it('should kill the process when timeout expires', async () => {
      const ac = new AbortController();
      const child = spawn('sleep', ['30'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const cmd = wrapSpawn(child, ac.signal, 100);

      const result = await cmd.result;

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('timed out');
      expect(result.interrupted).toBe(false);

      cmd.cleanup();
    });

    it('should invoke onTimeout callback when shouldAutoBackground is true', async () => {
      const ac = new AbortController();
      const child = spawn('sleep', ['30'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const cmd = wrapSpawn(child, ac.signal, 100, true);

      const timeoutPromise = new Promise<void>((resolve) => {
        cmd.onTimeout!((backgroundFn) => {
          const ok = backgroundFn('auto-bg-1');
          expect(ok).toBe(true);
          expect(cmd.status).toBe('backgrounded');
          resolve();
        });
      });

      await timeoutPromise;

      // Kill it so the test finishes
      // テストを終わらせるために kill する
      await cmd.kill();
      await cmd.result;

      cmd.cleanup();
    });
  });

  // 【補足】AbortSignal による中断。ただし中断理由（reason）が 'interrupt' の場合は無視してプロセスを続行させる
  // （【推測】UI の割り込み操作など、コマンド自体は止めるべきでない中断を区別するため）。
  describe('abort signal', { skip: isWindows, timeout: 10_000 }, () => {
    it('should kill the process when abort signal fires', async () => {
      const ac = new AbortController();
      const child = spawn('sleep', ['30'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const cmd = wrapSpawn(child, ac.signal, 0);

      expect(cmd.status).toBe('running');

      ac.abort();

      const result = await cmd.result;

      expect(result.code).not.toBe(0);

      cmd.cleanup();
    });

    it('should not kill when abort reason is "interrupt"', async () => {
      const ac = new AbortController();
      const child = spawn('bash', ['-c', 'echo ok; exit 0'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const cmd = wrapSpawn(child, ac.signal, 0);

      ac.abort('interrupt');

      const result = await cmd.result;

      // Process should complete normally since interrupt aborts are ignored
      // 'interrupt' による中断は無視されるので、プロセスは通常どおり完了するはず
      expect(result.stdout.trim()).toBe('ok');
      expect(result.code).toBe(0);

      cmd.cleanup();
    });
  });
});
