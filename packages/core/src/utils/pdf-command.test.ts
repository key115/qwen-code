/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ChildProcess, spawn } from 'node:child_process';
import type { FileHandle } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execPDFCommandFromHandle, pdfDescriptorPath } from './pdf-command.js';

// 【補足】このファイルの役割: pdf-command.ts の execPDFCommandFromHandle()（開いた PDF ファイルハンドルを
// 子プロセスの fd 3 として渡し、pdftotext 等の外部コマンドを実行するヘルパー）の単体テスト。
// 本番では utils/pdf.ts から呼ばれる。主に「子プロセスのライフサイクル」の正しさを検証する:
//   - 'exit' イベントではなく 'close'（stdout/stderr が閉じ切った時点）まで待って結果を返す
//     （exit の後にも遅れて出力が届くことがあるため、早く resolve すると出力が欠ける）
//   - 中断（abort）・タイムアウト・エラー時は SIGTERM → 100ms 後 SIGKILL と段階的に停止し、close まで待つ
//   - 出力が maxBuffer を超えたら切り詰めて停止する
//   - 既に終了したプロセスの PID には kill を送らない（PID が別プロセスに再利用されている恐れがあるため）
// 本物のプロセスは起動せず、spawn をモックして偽の ChildProcess（イベントを手動で emit できる）を返す。
// 時間経過は vi.useFakeTimers() で仮想化し、advanceTimersByTimeAsync で進める。

// 【補足】node:child_process の他の export は本物のまま、spawn だけを vi.fn() に差し替える。
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));

// 【補足】fd を /proc/self/fd/3（Linux）や /dev/fd/3（macOS）として渡す仕組みのため、それ以外の OS ではスキップ。
describe.skipIf(!['linux', 'darwin'].includes(process.platform))(
  'descriptor PDF command lifetime',
  () => {
    let child: ChildProcess;
    let stdout: PassThrough;
    let stderr: PassThrough;
    // 【補足】本物のファイルを開く必要はなく、fd 番号（37）だけを持つ偽のハンドルで十分。
    const handle = { fd: 37 } as FileHandle;

    beforeEach(() => {
      vi.useFakeTimers();
      stdout = new PassThrough();
      stderr = new PassThrough();
      child = new ChildProcess();
      Object.assign(child, { pid: 12345, stdout, stderr });
      vi.spyOn(child, 'kill').mockReturnValue(true);
      vi.mocked(spawn).mockReturnValue(child);
    });
    afterEach(() => {
      stdout.destroy();
      stderr.destroy();
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    // 【補足】(1) spawn の stdio 4 番目（= 子の fd 3）に元の fd 37 が渡ること、(2) 'exit' 後は未完了のまま待ち、
    // その後に届いた出力も含めて 'close' で完了することを検証する。
    // settled フラグで「Promise がまだ解決していない」ことを観測している。
    it('inherits the original fd and waits past exit for closed stdio', async () => {
      let settled = false;
      const command = execPDFCommandFromHandle(
        'pdftotext',
        ['--', pdfDescriptorPath(), '-'],
        handle,
        {},
      ).then((result) => {
        settled = true;
        return result;
      });
      expect(spawn).toHaveBeenCalledWith(
        'pdftotext',
        ['--', pdfDescriptorPath(), '-'],
        { stdio: ['ignore', 'pipe', 'pipe', 37] },
      );
      stdout.write(Buffer.from('original'));
      child.emit('exit', 0, null);
      await Promise.resolve();
      expect(settled).toBe(false);
      stdout.write(Buffer.from('-late-output'));
      child.emit('close', 0, null);
      expect(await command).toEqual({
        stdout: 'original-late-output',
        stderr: '',
        code: 0,
        maxBufferExceeded: false,
        timedOut: false,
      });
    });

    // 【補足】中断・タイムアウト・spawn エラーの 3 通りで、SIGTERM → (100ms 後) SIGKILL と停止を強め、
    // それでも 'close' が来るまでは結果を返さないこと。最後にタイマーが残っていない（リーク無し）ことも確認する。
    it.each(['abort', 'timeout', 'error'])(
      'keeps %s pending through kill escalation until close',
      async (cause) => {
        const controller = new AbortController();
        let settled = false;
        const command = execPDFCommandFromHandle('pdftotext', [], handle, {
          signal: controller.signal,
          timeout: cause === 'timeout' ? 10 : undefined,
        }).then((result) => {
          settled = true;
          return result;
        });
        if (cause === 'abort') controller.abort();
        else if (cause === 'error')
          child.emit('error', new Error('spawn failed'));
        else await vi.advanceTimersByTimeAsync(10);
        expect(child.kill).toHaveBeenCalledWith('SIGTERM');
        await vi.advanceTimersByTimeAsync(100);
        expect(child.kill).toHaveBeenCalledWith('SIGKILL');
        expect(settled).toBe(false);
        child.emit('close', null, 'SIGTERM');
        expect(await command).toMatchObject({
          code: 1,
          timedOut: cause === 'timeout',
          maxBufferExceeded: false,
        });
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    // 【補足】タイムアウト時刻ちょうどに正常終了した競合ケースでも、正常終了（code 0）として扱うこと。
    it('keeps a clean exit that races the timeout timer', async () => {
      const command = execPDFCommandFromHandle('pdftotext', [], handle, {
        timeout: 10,
      });
      await vi.advanceTimersByTimeAsync(10);
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
      expect(await command).toMatchObject({
        code: 0,
        timedOut: false,
        stdout: '',
      });
    });

    // 【補足】maxBuffer=4 を超える出力は stdout/stderr とも 4 バイトで切り詰め、プロセスを 1 回 kill する。
    // ただし結果は 'close' を待ってから返す（code 1、maxBufferExceeded true）。
    it('bounds both streams but joins close after overflow', async () => {
      let settled = false;
      const command = execPDFCommandFromHandle('pdftotext', [], handle, {
        maxBuffer: 4,
      }).then((result) => {
        settled = true;
        return result;
      });
      stdout.write(Buffer.from('abcdefgh'));
      stderr.write(Buffer.from('12345678'));
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(child.kill).toHaveBeenCalledTimes(1);
      child.emit('close', 0, null);
      expect(await command).toEqual({
        stdout: 'abcd',
        stderr: '1234',
        code: 1,
        maxBufferExceeded: true,
        timedOut: false,
      });
    });

    // 【補足】'exit' 済みのプロセスに後から中断が来ても kill しない。終了済みの PID は OS により別の
    // プロセスへ再割り当てされ得るため、誤って無関係なプロセスを殺さないための安全策。
    it('does not kill a PID after exit when cancellation awaits close', async () => {
      const controller = new AbortController();
      const command = execPDFCommandFromHandle('pdftotext', [], handle, {
        signal: controller.signal,
      });
      child.emit('exit', 0, null);
      controller.abort();
      await vi.advanceTimersByTimeAsync(100);
      expect(child.kill).not.toHaveBeenCalled();
      child.emit('close', 0, null);
      expect(await command).toMatchObject({ code: 1 });
    });

    // 【補足】呼び出し時点で既に中断済みなら、プロセスを起動せずに中断理由のエラーで reject する。
    it('rejects an already cancelled call without spawning', async () => {
      vi.mocked(spawn).mockClear();
      const controller = new AbortController();
      controller.abort(new Error('before-spawn'));
      await expect(
        execPDFCommandFromHandle('pdftotext', [], handle, {
          signal: controller.signal,
        }),
      ).rejects.toThrow('before-spawn');
      expect(spawn).not.toHaveBeenCalled();
    });
  },
);
