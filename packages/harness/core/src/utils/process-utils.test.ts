/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: process-utils.ts の killProcessGroup()（子プロセスとその子孫をまとめて終了させる関数）の単体テスト。
// エージェントが実行したシェルコマンドの中断・タイムアウト時に、ShellCommand.ts / execFileNoThrow.ts /
// bash/ShellSnapshot.ts / services/terminal/terminalPtyProcess.ts から呼ばれる。
// 処理の概要:
//   - Unix: ps で子孫プロセスを列挙し、リーダー → プロセスグループ（負の PID）→ 既知の子孫 の順にシグナルを送る。
//     escalate: true なら SIGTERM を送り、SIGKILL_TIMEOUT_MS 後もまだ生きていれば SIGKILL に切り替える。
//   - Windows: taskkill /pid <pid> /f /t でプロセスツリーごと終了させる。期限（deadline）付きで、
//     失敗理由（reason）と再試行可否（retryable）を持つ WindowsTaskkillError を投げる。
// 本物のプロセスは起動せず、process.kill を spyOn、ps 実行（spawnAsync）と child_process.spawn をモックし、
// vi.useFakeTimers() で時間経過も擬似的に進めて検証する。実プロセスでの検証は process-utils.integration.test.ts にある。
//
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mock,
  type MockInstance,
} from 'vitest';
import os from 'node:os';
import * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  killProcessGroup,
  SIGKILL_TIMEOUT_MS,
  WindowsTaskkillError,
} from './process-utils.js';
import { spawnAsync } from './shell-utils.js';
import { runLogger } from './runLogger.js';

// 【補足】node:os をモックし、platform() だけを vi.fn に包んで各テストで OS を切り替えられるようにする。
// `import os from 'node:os'`（default）と `import { platform }`（named）の両方の参照に同じ関数を入れている。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const platform = vi.fn(actual.platform);
  return {
    ...actual,
    default: {
      ...actual,
      platform,
    },
    platform,
  };
});
// 【補足】shell-utils.js は自動モック（spawnAsync が vi.fn になる）。node:child_process は本物を返すが、
// モジュールとしてモック化しておくことで、後で vi.spyOn(childProcess, 'spawn') による差し替えが可能になる。
vi.mock('./shell-utils.js');
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
}));

describe('process-utils', () => {
  let mockProcessKill: MockInstance;
  let mockSpawnAsync: Mock;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    // 【補足】process.kill を実際には何も送らないモックにする（テストランナー自身を殺さないため）。
    // 戻り値 true は「シグナル送信成功」を表す。
    mockProcessKill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    mockSpawnAsync = vi.mocked(spawnAsync);
    mockSpawnAsync.mockResolvedValue({ stdout: '', stderr: '' });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('killProcessGroup', () => {
    // 【補足】リーダーが既に終了している場合、正の PID は別の無関係なプロセスに再利用されている可能性がある。
    // そのため個別 PID には触れず、プロセスグループ（-1234）への SIGTERM と生存確認（シグナル 0）だけを行うことを検証する。
    it('does not inspect or signal an exited leader whose PID may be reused', async () => {
      vi.mocked(os.platform).mockReturnValue('linux');
      mockProcessKill.mockImplementation((pid, signal) => {
        if (pid === -1234 && signal === 0)
          throw Object.assign(new Error('gone'), { code: 'ESRCH' });
        return true; // Positive PID now belongs to an unrelated process. （正の PID は今や無関係なプロセスのものになっている）
      });
      const kill = killProcessGroup({
        pid: 1234,
        escalate: true,
        isLeaderExited: () => true,
      });
      await vi.advanceTimersByTimeAsync(SIGKILL_TIMEOUT_MS);
      await kill;
      expect(mockSpawnAsync).not.toHaveBeenCalled();
      expect(mockProcessKill.mock.calls).toEqual([
        [-1234, 'SIGTERM'],
        [-1234, 0],
      ]);
    });

    // 【補足】ps で子孫を列挙している最中にリーダーが終了したら、その列挙結果（PID の一覧）は古く信用できないので捨てる。
    it('discards a descendant snapshot if the original leader exits during enumeration', async () => {
      let exited = false;
      mockSpawnAsync.mockImplementation(async () => {
        exited = true;
        return { stdout: '1234 1\n9999 1234', stderr: '' };
      });
      await killProcessGroup({ pid: 1234, isLeaderExited: () => exited });
      expect(mockProcessKill.mock.calls).toEqual([[-1234, 'SIGKILL']]);
    });

    // 【補足】リーダー終了後も、すでに把握している「グループ外へ逃げた子孫」（1235）は記録し続け、
    // エスカレーション時に SIGKILL で確実に終了させることを検証する。
    it('keeps known escaped descendants for escalation after the leader exits', async () => {
      let exited = false;
      let forced = false;
      mockSpawnAsync.mockResolvedValue({
        stdout: '1234 1\n1235 1234',
        stderr: '',
      });
      mockProcessKill.mockImplementation((pid, signal) => {
        if (pid === -1234 && signal === 'SIGTERM') exited = true;
        if (pid === 1235 && signal === 'SIGKILL') forced = true;
        if (signal === 0 && (pid === -1234 || (pid === 1235 && forced)))
          throw Object.assign(new Error('gone'), { code: 'ESRCH' });
        return true;
      });
      const kill = killProcessGroup({
        pid: 1234,
        escalate: true,
        isLeaderExited: () => exited,
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(SIGKILL_TIMEOUT_MS);
      await kill;
      expect(mockSpawnAsync).toHaveBeenCalledOnce();
      expect(
        mockProcessKill.mock.calls.filter(([, signal]) => signal !== 0),
      ).toEqual([
        [1234, 'SIGTERM'],
        [-1234, 'SIGTERM'],
        [1235, 'SIGTERM'],
        [-1234, 'SIGKILL'],
        [1235, 'SIGKILL'],
      ]);
      expect(mockProcessKill).not.toHaveBeenCalledWith(1234, 0);
    });

    // 【補足】Windows でもリーダーが終了済みなら taskkill を実行しない（PID 再利用で別プロセスを殺す事故を防ぐ）。
    it('does not taskkill a Windows leader already known to have exited', async () => {
      vi.mocked(os.platform).mockReturnValue('win32');
      await expect(
        killProcessGroup({ pid: 1234, isLeaderExited: () => true }),
      ).rejects.toThrow('leader');
      expect(mockSpawnAsync).not.toHaveBeenCalled();
    });

    it('should use taskkill on Windows', async () => {
      vi.mocked(os.platform).mockReturnValue('win32');

      await killProcessGroup({ pid: 1234 });

      expect(mockSpawnAsync).toHaveBeenCalledWith(
        'taskkill',
        ['/pid', '1234', '/f', '/t'],
        { windowsHide: true, timeout: 2000 },
      );
      expect(mockProcessKill).not.toHaveBeenCalled();
    });

    // 【補足】taskkill の失敗は握りつぶさず、呼び出し元に例外として伝えることを検証する。
    it.each(['Access is denied', 'taskkill ENOENT', 'process not found'])(
      'propagates Windows termination failure: %s',
      async (message) => {
        vi.mocked(os.platform).mockReturnValue('win32');
        mockSpawnAsync.mockRejectedValueOnce(new Error(message));
        await expect(killProcessGroup({ pid: 1234 })).rejects.toThrow(message);
      },
    );

    // 【補足】windowsTaskkill: { deadline } を渡したときの「期限付き taskkill」。spawn した taskkill 子プロセスの
    // exit / close / error イベントと時間経過の組み合わせで、成功・失敗理由・再試行可否・後始末（リスナー解除、
    // ストリーム破棄、unref）が正しく行われるかを細かく検証する。deadline は performance.now() 基準の単調時刻。
    describe('bounded Windows taskkill', () => {
      let child: ReturnType<typeof createTaskkillChild>;
      let mockSpawn: MockInstance;
      let deadline: number;

      beforeEach(() => {
        vi.mocked(os.platform).mockReturnValue('win32');
        child = createTaskkillChild();
        mockSpawn = vi.spyOn(childProcess, 'spawn').mockReturnValue(
          child as unknown as ReturnType<typeof childProcess.spawn>,
        );
        deadline = performance.now() + 4500;
      });

      // 【補足】期限内に終了コード 0 で終わったら成功。taskkill 子プロセスへの強制 kill は不要。
      it.each(['exit', 'close'])('accepts an on-time successful %s', async (event) => {
        const kill = killProcessGroup({
          pid: 1234,
          windowsTaskkill: { deadline },
        });
        await vi.advanceTimersByTimeAsync(100);
        child.exitCode = 0;
        child.emit(event, 0, null);
        await expect(kill).resolves.toBeUndefined();
        expect(mockSpawn).toHaveBeenCalledWith(
          'taskkill',
          ['/pid', '1234', '/f', '/t'],
          { windowsHide: true, env: expect.any(Object) },
        );
        expect(mockSpawnAsync).not.toHaveBeenCalled();
        expect(child.kill).not.toHaveBeenCalled();
        expectTaskkillReleased(child);
      });

      // 【補足】終了コードが 0 以外と確定した場合は retryable: true（再試行で成功しうる）。stderr の内容は cause に入る。
      it.each(['exit', 'close'])('makes a confirmed nonzero %s retryable', async (event) => {
        const kill = killProcessGroup({
          pid: 1234,
          windowsTaskkill: { deadline },
        });
        const failure = kill.catch((error: unknown) => error);
        child.stderr.write('Access is denied');
        child.exitCode = 1;
        child.emit(event, 1, null);
        const error = await failure;
        expect(error).toBeInstanceOf(WindowsTaskkillError);
        expect(error).toMatchObject({
          reason: 'taskkill_exit_1',
          retryable: true,
          cause: expect.objectContaining({ message: 'Access is denied' }),
        });
        expect(child.kill).not.toHaveBeenCalled();
        expectTaskkillReleased(child);
      });

      // 【補足】終了コードが不明（null）のまま close した場合は、状況が分からないので再試行不可とする。
      it('does not make an unknown close status retryable', async () => {
        const failure = killProcessGroup({
          pid: 1234,
          windowsTaskkill: { deadline },
        }).catch((error: unknown) => error);
        child.emit('close', null, null);
        expect(await failure).toMatchObject({
          reason: 'taskkill_exit_unknown',
          retryable: false,
        });
        expect(child.kill).not.toHaveBeenCalled();
        expectTaskkillReleased(child);
      });

      it('rejects an exited leader without starting taskkill', async () => {
        const error = await killProcessGroup({
          pid: 1234,
          isLeaderExited: () => true,
          windowsTaskkill: { deadline },
        }).catch((error: unknown) => error);
        expect(error).toBeInstanceOf(WindowsTaskkillError);
        expect(error).toMatchObject({ reason: 'leader_exited', retryable: false });
        expect(mockSpawn).not.toHaveBeenCalled();
        expect(mockSpawnAsync).not.toHaveBeenCalled();
      });

      it('does not spawn after the overall deadline', async () => {
        const now = performance.now();
        await expect(
          killProcessGroup({ pid: 1234, windowsTaskkill: { deadline: now } }),
        ).rejects.toMatchObject({
          reason: 'deadline_exceeded',
          retryable: false,
          cleanupDeadline: now,
        });
        expect(mockSpawn).not.toHaveBeenCalled();
      });

      // 【補足】taskkill 自体が応答しない場合、2000ms で打ち切って taskkill 子プロセスを SIGKILL し、
      // 残り時間（全体期限まで、最大 500ms）で後始末を待つ。全体期限 4500ms と 2300ms の両方で上限が守られることを検証する。
      it.each([4500, 2300])('bounds a no-close timeout and cleanup by %ims', async (totalMs) => {
        const start = performance.now();
        const failure = killProcessGroup({
          pid: 1234,
          windowsTaskkill: { deadline: start + totalMs },
        }).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(1999);
        expect(child.kill).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        const error = await failure;
        expect(error).toBeInstanceOf(WindowsTaskkillError);
        expect(error).toMatchObject({
          reason: 'taskkill_timeout',
          retryable: false,
          cleanupDeadline: start + Math.min(totalMs, 2500),
        });
        expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
        expect(mockProcessKill).not.toHaveBeenCalled();
        expect(child.unref).not.toHaveBeenCalled();
        expect(child.listenerCount('exit')).toBe(1);
        expect(child.listenerCount('close')).toBe(1);
        const cleanupMs = Math.min(totalMs, 2500) - 2000;
        child.stderr.write('late diagnostic output');
        await vi.advanceTimersByTimeAsync(cleanupMs - 1);
        expect(child.stderr.destroyed).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expectTaskkillReleased(child);
        expect(child.kill).toHaveBeenCalledTimes(1);
        expect(mockSpawn).toHaveBeenCalledTimes(1);
        expect(() => child.emit('error', new Error('after release'))).not.toThrow();
      });

      // 【補足】全体期限が 600ms しか残っていなければ、2000ms ではなく残り時間で打ち切る。
      it('uses the remaining overall deadline rather than another 2000ms', async () => {
        const start = performance.now();
        const failure = killProcessGroup({
          pid: 1234,
          windowsTaskkill: { deadline: start + 600 },
        }).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(600);
        expect(await failure).toMatchObject({
          reason: 'deadline_exceeded',
          retryable: false,
          cleanupDeadline: start + 600,
        });
        expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
        expectTaskkillReleased(child);
      });

      // 【補足】一度タイムアウトで失敗が確定したら、後から成功イベントが届いても結果を成功に書き換えない。
      it('never upgrades a timeout when success arrives during cleanup', async () => {
        const resolved = vi.fn();
        const rejected = vi.fn((error: unknown) => error);
        const result = killProcessGroup({
          pid: 1234,
          windowsTaskkill: { deadline },
        }).then(resolved, rejected);
        await vi.advanceTimersByTimeAsync(2000);
        const error = await result;
        await vi.advanceTimersByTimeAsync(100);
        child.exitCode = 0;
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
        expect(await result).toBe(error);
        expect(error).toMatchObject({ reason: 'taskkill_timeout', retryable: false });
        expect(resolved).not.toHaveBeenCalled();
        expect(rejected).toHaveBeenCalledTimes(1);
        expectTaskkillReleased(child);
      });

      // 【補足】タイマーの遅延（イベントループが詰まった等）で成功イベントが遅れて処理された場合も、
      // 壁時計（Date）ではなく単調時刻（performance.now）で期限超過を判定することを検証する。
      it.each(['exit', 'close'])('checks monotonic time before a late successful %s when the timer is delayed', async (event) => {
        const now = vi.spyOn(performance, 'now').mockReturnValue(100);
        const failure = killProcessGroup({
          pid: 1234,
          windowsTaskkill: { deadline: 4600 },
        }).catch((error: unknown) => error);
        vi.setSystemTime(new Date('2000-01-01'));
        now.mockReturnValue(2100);
        child.exitCode = 0;
        child.emit(event, 0, null);
        expect(await failure).toMatchObject({
          reason: 'taskkill_timeout',
          retryable: false,
          cleanupDeadline: 2600,
        });
        expect(child.kill).not.toHaveBeenCalled();
        expectTaskkillReleased(child);
      });

      it('checks the overall deadline in a delayed error handler', async () => {
        const now = vi.spyOn(performance, 'now').mockReturnValue(100);
        const failure = killProcessGroup({
          pid: 1234,
          windowsTaskkill: { deadline: 600 },
        }).catch((error: unknown) => error);
        now.mockReturnValue(601);
        child.emit('error', new Error('taskkill ENOENT'));
        expect(await failure).toMatchObject({
          reason: 'deadline_exceeded',
          retryable: false,
          cleanupDeadline: 600,
        });
        expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
        expectTaskkillReleased(child);
      });

      // 【補足】exitCode / signalCode で既に終了が確定している taskkill 子プロセスには kill を送らない。
      it.each(['exitCode', 'signalCode'] as const)('does not kill a child whose %s already confirms exit', async (field) => {
        const failure = killProcessGroup({
          pid: 1234,
          windowsTaskkill: { deadline },
        }).catch((error: unknown) => error);
        if (field === 'exitCode') child.exitCode = 1;
        else child.signalCode = 'SIGKILL';
        await vi.advanceTimersByTimeAsync(2000);
        expect(await failure).toMatchObject({ reason: 'taskkill_timeout', retryable: false });
        expect(child.kill).not.toHaveBeenCalled();
        expectTaskkillReleased(child);
      });

      // 【補足】taskkill 子プロセスへの kill が false を返す／例外を投げる場合でも、警告を出しつつ後始末が期限内に終わること。
      it.each(['false', 'throw'])('bounds cleanup when child.kill returns %s', async (mode) => {
        const warning = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
        child.kill.mockImplementation(() => {
          if (mode === 'throw') throw Object.assign(new Error('denied'), { code: 'EPERM' });
          return false;
        });
        const failure = killProcessGroup({
          pid: 1234,
          windowsTaskkill: { deadline },
        }).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(2000);
        expect(await failure).toMatchObject({ reason: 'taskkill_timeout', retryable: false });
        expect(warning).toHaveBeenCalledWith(expect.stringContaining('termination request'));
        child.emit('error', new Error('kill failed'));
        await vi.advanceTimersByTimeAsync(500);
        expectTaskkillReleased(child);
        expect(child.kill).toHaveBeenCalledTimes(1);
        expect(mockSpawn).toHaveBeenCalledTimes(1);
      });

      it('makes a synchronous spawn failure non-retryable', async () => {
        mockSpawn.mockImplementation(() => {
          throw new Error('taskkill ENOENT');
        });
        const error = await killProcessGroup({
          pid: 1234,
          windowsTaskkill: { deadline },
        }).catch((error: unknown) => error);
        expect(error).toBeInstanceOf(WindowsTaskkillError);
        expect(error).toMatchObject({
          reason: 'taskkill_spawn_error: Error: taskkill ENOENT',
          retryable: false,
        });
        expect(mockSpawn).toHaveBeenCalledTimes(1);
        expect(mockSpawnAsync).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      });

      // 【補足】error イベントは、終了が確定している（exitCode あり）場合だけ再試行可能とする。
      it.each([false, true])('only makes an error retryable with confirmed exit=%s', async (exited) => {
        const failure = killProcessGroup({
          pid: 1234,
          windowsTaskkill: { deadline },
        }).catch((error: unknown) => error);
        const cause = new Error('taskkill ENOENT');
        if (exited) child.exitCode = 1;
        child.emit('error', cause);
        expect(await failure).toMatchObject({
          reason: 'taskkill_error: taskkill ENOENT',
          retryable: exited,
          cause,
        });
        expectTaskkillReleased(child);
        expect(mockSpawn).toHaveBeenCalledTimes(1);
      });

      // 【補足】セキュリティ上重要: taskkill には必要最小限の環境変数（SYSTEMROOT, PATH）だけを渡し、
      // トークン等の秘密情報を引き継がないこと。また taskkill の出力やコマンドライン（/pid）をログやエラーに
      // 残さないことを検証する。Windows の環境変数名は大文字小文字を区別しないため、両方の綴りで試す。
      it.each([
        ['SYSTEMROOT', 'PATH'],
        ['SystemRoot', 'Path'],
      ])(
        'sanitizes %s / %s environment keys without logging secrets',
        async (systemRootKey, pathKey) => {
          vi.stubEnv('SURFACE', 'Github');
          vi.stubEnv('PROCESS_UTILS_TEST_TOKEN', 'do-not-pass-this-secret');
          for (const key of Object.keys(process.env)) {
            if (['SYSTEMROOT', 'PATH'].includes(key.toUpperCase())) {
              vi.stubEnv(key, undefined);
            }
          }
          vi.stubEnv(systemRootKey, 'C:\\Windows');
          vi.stubEnv(pathKey, 'C:\\Windows\\System32');
          const debug = vi.spyOn(runLogger, 'debug').mockImplementation(() => {});
          const warning = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
          const failure = killProcessGroup({
            pid: 1234,
            windowsTaskkill: { deadline },
          }).catch((error: unknown) => error);
          const env = mockSpawn.mock.calls[0][2].env as NodeJS.ProcessEnv;
          const normalizedEnv = Object.fromEntries(
            Object.entries(env).map(([key, value]) => [key.toUpperCase(), value]),
          );
          expect(normalizedEnv['PROCESS_UTILS_TEST_TOKEN']).toBeUndefined();
          expect(normalizedEnv['SYSTEMROOT']).toBe('C:\\Windows');
          expect(normalizedEnv['PATH']).toBe('C:\\Windows\\System32');
          expect(env).not.toBe(process.env);
          child.stderr.write('private complete taskkill output');
          child.exitCode = 1;
          child.emit('exit', 1, null);
          const error = await failure;
          expect(String(error)).not.toContain('private complete taskkill output');
          const logs = [...debug.mock.calls, ...warning.mock.calls]
            .flat()
            .join('\n');
          expect(logs).not.toContain('private complete taskkill output');
          expect(logs).not.toContain('do-not-pass-this-secret');
          expect(logs).not.toContain('/pid');
          expectTaskkillReleased(child);
        },
      );
    });

    // 【補足】Unix の既定動作: ps で子孫を列挙したうえで、プロセスグループ全体に SIGKILL を送る。
    it('should kill the process group on Unix with SIGKILL by default', async () => {
      vi.mocked(os.platform).mockReturnValue('linux');

      await killProcessGroup({ pid: 1234 });

      expect(mockSpawnAsync).toHaveBeenCalledWith(
        'ps',
        ['-A', '-o', 'pid=', '-o', 'ppid='],
        { cwd: '/', timeout: 500 },
      );
      expect(mockProcessKill).toHaveBeenCalledWith(-1234, 'SIGKILL');
    });

    // 【補足】ps の出力（pid ppid）から親子関係を再帰的にたどり、孫（1236）まで含めて個別にシグナルを送る。無関係な 2000 には送らない。
    it('should signal every recursively enumerated descendant on Unix', async () => {
      vi.mocked(os.platform).mockReturnValue('linux');
      mockSpawnAsync.mockResolvedValue({
        stdout: ['1234 1', '1235 1234', '1236 1235', '2000 1'].join('\n'),
        stderr: '',
      });

      await killProcessGroup({ pid: 1234 });

      expect(mockProcessKill).toHaveBeenCalledWith(-1234, 'SIGKILL');
      expect(mockProcessKill).toHaveBeenCalledWith(1235, 'SIGKILL');
      expect(mockProcessKill).toHaveBeenCalledWith(1236, 'SIGKILL');
      expect(mockProcessKill).not.toHaveBeenCalledWith(2000, 'SIGKILL');
    });

    it('should use escalation on Unix if requested', async () => {
      vi.mocked(os.platform).mockReturnValue('linux');

      const killPromise = killProcessGroup({
        pid: 1234,
        escalate: true,
      });

      await vi.advanceTimersByTimeAsync(0);

      // The leader must receive SIGTERM before the group can wake its children.
      // リーダーが先に SIGTERM を受け取らないと、プロセスグループへのシグナルで子が目覚めてしまう（順序が重要）。
      expect(mockProcessKill.mock.calls[0]).toEqual([1234, 'SIGTERM']);
      expect(mockProcessKill).toHaveBeenCalledWith(-1234, 'SIGTERM');

      // Advance time
      // 時間を進める
      await vi.advanceTimersByTimeAsync(SIGKILL_TIMEOUT_MS);

      // Second call should be SIGKILL
      // 2 回目のシグナルは SIGKILL のはず
      expect(mockProcessKill).toHaveBeenCalledWith(-1234, 'SIGKILL');
      const forceSignals = mockProcessKill.mock.calls.filter(
        ([, signal]) => signal === 'SIGKILL',
      );
      expect(forceSignals.slice(0, 2)).toEqual([
        [1234, 'SIGKILL'],
        [-1234, 'SIGKILL'],
      ]);
      expect(mockSpawnAsync).toHaveBeenCalledTimes(2);

      await killPromise;
    });

    // 【補足】SIGTERM 後の生存確認（シグナル 0）でグループもリーダーも消えていれば、SIGKILL へエスカレーションしない。
    it('should not escalate after both the process group and leader exit', async () => {
      vi.mocked(os.platform).mockReturnValue('linux');
      mockProcessKill.mockImplementation((_pid, signal) => {
        if (signal === 0) {
          throw Object.assign(new Error('process not found'), {
            code: 'ESRCH',
          });
        }
        return true;
      });

      await killProcessGroup({
        pid: 1234,
        escalate: true,
      });

      expect(mockProcessKill).toHaveBeenCalledWith(-1234, 'SIGTERM');
      expect(mockProcessKill).toHaveBeenCalledWith(-1234, 0);
      expect(mockProcessKill).toHaveBeenCalledWith(1234, 0);
      expect(mockProcessKill).not.toHaveBeenCalledWith(-1234, 'SIGKILL');
      expect(mockSpawnAsync).toHaveBeenCalledTimes(1);
    });

    it('still signals the leader when its process group is unavailable', async () => {
      vi.mocked(os.platform).mockReturnValue('linux');
      mockProcessKill.mockImplementation((pid) => {
        if (pid < 0) throw new Error('ESRCH');
        return true;
      });

      await killProcessGroup({ pid: 1234 });

      // Failed group kill
      // プロセスグループへの kill は失敗する
      expect(mockProcessKill).toHaveBeenCalledWith(-1234, 'SIGKILL');
      // The individual leader was already signalled before trying the group.
      // リーダー個別へのシグナルは、グループへ送る前に既に送られている
      expect(mockProcessKill).toHaveBeenCalledWith(1234, 'SIGKILL');
      expect(mockProcessKill.mock.calls[0]).toEqual([1234, 'SIGKILL']);
    });

    it('signals the leader before a group broadcast or any known descendant', async () => {
      vi.mocked(os.platform).mockReturnValue('darwin');
      mockSpawnAsync.mockResolvedValue({
        stdout: '1234 1\n1235 1234\n1236 1235',
        stderr: '',
      });
      mockProcessKill.mockImplementation((_pid, signal) => {
        if (signal === 0)
          throw Object.assign(new Error('gone'), { code: 'ESRCH' });
        return true;
      });
      await killProcessGroup({ pid: 1234, escalate: true });
      expect(
        mockProcessKill.mock.calls.filter(([, signal]) => signal !== 0),
      ).toEqual([
        [1234, 'SIGTERM'],
        [-1234, 'SIGTERM'],
        [1235, 'SIGTERM'],
        [1236, 'SIGTERM'],
      ]);
    });

    it('should still signal the process group when descendant enumeration fails', async () => {
      vi.mocked(os.platform).mockReturnValue('linux');
      mockSpawnAsync.mockRejectedValueOnce(new Error('ps failed'));

      await killProcessGroup({ pid: 1234 });

      expect(mockProcessKill).toHaveBeenCalledWith(-1234, 'SIGKILL');
    });

    // 【補足】PID 1（init）などを誤って kill するとシステム全体に影響するため、危険な PID は何もせずに拒否する。
    it('should reject unsafe process IDs before enumerating descendants', async () => {
      vi.mocked(os.platform).mockReturnValue('linux');

      await killProcessGroup({ pid: 1 });

      expect(mockSpawnAsync).not.toHaveBeenCalled();
      expect(mockProcessKill).not.toHaveBeenCalled();
    });
  });
});

// 【補足】taskkill 子プロセス（ChildProcess）の偽物を作る。EventEmitter に標準入出力ストリームや kill/unref を足したもの。
function createTaskkillChild() {
  return Object.assign(new EventEmitter(), {
    pid: 9876,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
    unref: vi.fn(),
  });
}

// 【補足】taskkill 子プロセスの後始末が完了したことの共通アサーション:
// exit/close リスナーが外れ、error リスナーは 1 つ残る（後から来た error で落ちないため）、
// ストリームが破棄され、unref() でイベントループを保持しなくなり、残りタイマーが 0 であること。
function expectTaskkillReleased(child: ReturnType<typeof createTaskkillChild>) {
  expect(child.listenerCount('exit')).toBe(0);
  expect(child.listenerCount('close')).toBe(0);
  expect(child.listenerCount('error')).toBe(1);
  expect(child.stderr.listenerCount('data')).toBe(0);
  expect(child.stdin.destroyed).toBe(true);
  expect(child.stdout.destroyed).toBe(true);
  expect(child.stderr.destroyed).toBe(true);
  expect(child.unref).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
}
