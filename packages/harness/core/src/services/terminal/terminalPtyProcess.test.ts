/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { killProcessGroup } from '../../utils/process-utils.js';
import {
  ENV_TERMINAL_PTY_BACKEND,
  spawnTerminalPtyProcess,
} from './terminalPtyProcess.js';

// 【補足】このファイルの役割: terminalPtyProcess.ts の node-helper バックエンドの終了処理（kill）を、
// Windows を模擬した環境でモックを使って検証する単体テスト。
// 実際の子プロセスは起動せず、spawn() が偽の子プロセス（EventEmitter + stdin/stdout/stderr の PassThrough）を返すようにする。
// 検証する kill() の流れ（Windows の場合）:
//   1. ヘルパーの stdin を閉じて「終了してほしい」と伝える（グレースフル終了）
//   2. 1250ms（CONPTY_CLOSE_GRACE_MS）以内に exit すれば終わり
//   3. 期限切れなら killProcessGroup で（ヘルパーのプロセスツリーごと）強制終了する
// 1250ms は CLI 全体の終了予算 2 秒の中で taskkill を起動する余裕を残すための値。

// 【補足】spawn だけモック関数に差し替え、他の child_process の機能は本物を残す（importOriginal で元モジュールを展開）。
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));
// 【補足】プロセスツリーの強制終了（Windows なら taskkill）を実行させないためのモック。呼ばれ方だけ検証する。
vi.mock('../../utils/process-utils.js', () => ({
  killProcessGroup: vi.fn(),
}));

// 【補足】process.platform は読み取り専用プロパティなので、元のプロパティ記述子を保存しておき、
// テスト中は defineProperty で 'win32' に差し替え、afterEach で元に戻す。
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
// 【補足】AbortSignal.timeout(1250) の代わりに返す手動制御のシグナル。deadline.abort() で「期限切れ」を即座に再現できる。
let deadline: AbortController;
let child: EventEmitter & {
  pid: number;
  exitCode: number | null;
  signalCode: string | null;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
};

beforeEach(() => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  vi.stubEnv(ENV_TERMINAL_PTY_BACKEND, '');
  deadline = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  child = Object.assign(new EventEmitter(), {
    pid: 100,
    exitCode: null,
    signalCode: null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  // 【補足】ヘルパーは起動直後に stdout へ `{"type":"ready","pid":...}` を 1 行書く約束になっている。
  // spawn() が戻った直後（マイクロタスク）に ready を流し、spawnTerminalPtyProcess の起動待ちを完了させる。
  // ここでの pid 200 は PTY 内のシェルの pid、child.pid 100 はヘルパープロセス自身の pid。
  vi.mocked(spawn).mockImplementation(() => {
    queueMicrotask(() => child.stdout.write('{"type":"ready","pid":200}\n'));
    return child as unknown as ReturnType<typeof spawn>;
  });
  vi.mocked(killProcessGroup).mockResolvedValue();
});

afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function openPty() {
  return spawnTerminalPtyProcess('cmd.exe', [], {
    name: 'xterm',
    cols: 80,
    rows: 24,
    cwd: process.cwd(),
    env: {},
  });
}

// 【補足】Windows では環境変数未指定でもヘルパー方式になること、kill() が stdin を閉じた後
// 子プロセスの 'exit' イベントまで待ってから完了すること（強制終了は呼ばない）を確認する。
// ヘルパーが {"type":"exit"} メッセージを送っただけではまだ完了しない点がポイント。
it('uses the helper by default on Windows and waits for graceful exit', async () => {
  const pty = await openPty();
  expect(spawn).toHaveBeenCalled();
  const stopped = vi.fn();
  const closing = Promise.resolve(pty.kill()).then(stopped);
  child.stdout.write('{"type":"exit","exitCode":0,"signal":0}\n');
  await Promise.resolve();
  expect(child.stdin.writableEnded).toBe(true);
  expect(stopped).not.toHaveBeenCalled();
  child.exitCode = 0;
  child.emit('exit', 0, null);
  await closing;
  expect(stopped).toHaveBeenCalledOnce();
  expect(killProcessGroup).not.toHaveBeenCalled();
});

// 【補足】ヘルパーが応答しない場合、1250ms の期限切れで killProcessGroup が「ヘルパーの pid」に対して
// 1 回だけ呼ばれることを確認する（PTY 内シェルの pid ではない）。
// isLeaderExited コールバックは、ヘルパーが既に終了したかを taskkill 側で判定するためのもので、
// child.exitCode の変化に追従することも検証している。
it('forces only the silent helper tree before the 2 second shutdown deadline', async () => {
  const pty = await openPty();
  const closing = pty.kill();
  expect(AbortSignal.timeout).toHaveBeenCalledWith(1250);
  deadline.abort();
  await closing;
  expect(killProcessGroup).toHaveBeenCalledExactlyOnceWith({
    pid: child.pid,
    isLeaderExited: expect.any(Function),
  });
  expect(child.pid).not.toBe(pty.pid);
  const exited = vi.mocked(killProcessGroup).mock.calls[0][0].isLeaderExited!;
  expect(exited()).toBe(false);
  child.exitCode = 0;
  expect(exited()).toBe(true);
});

// 【補足】強制終了自体が失敗したとき、エラーを握りつぶさず kill() の呼び出し元へ伝播させることを確認する。
it('reports a failed tree termination to the caller', async () => {
  const pty = await openPty();
  vi.mocked(killProcessGroup).mockRejectedValueOnce(new Error('taskkill failed'));
  const closing = pty.kill();
  deadline.abort();
  await expect(closing).rejects.toThrow('taskkill failed');
});
