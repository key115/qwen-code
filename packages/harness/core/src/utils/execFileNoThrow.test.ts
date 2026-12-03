/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import { PassThrough } from 'node:stream';
import { execFileNoThrow } from './execFileNoThrow.js';
import { runLogger } from './runLogger.js';

// 【補足】このファイルの役割: execFileNoThrow.ts のテスト。execFileNoThrow() は子プロセスを実行して
// { stdout, stderr, code, timedOut? } を返し、失敗・タイムアウト・中断でも例外を投げない軽量ラッパー。
// 呼び出し元: services/worktreeService.ts（git worktree 操作）、utils/pdf.ts など。
// 前半は本物の Node.js 子プロセスを使った基本動作、後半は Windows で
// windowsProcessTreeCleanup を指定した場合の「プロセスツリーの後始末」（taskkill /T による孫プロセスまでの終了）を
// child_process をモックして検証する。Windows では親を kill しても孫プロセス（git が起動する ssh など）が残り、
// パイプが開いたままになって CLI が終了できなくなることがあるため、この仕組みがある。

// 【補足】execFile / spawn を「本物を呼ぶスパイ」に差し替える。前半のテストは本物のまま動き、
// 後半の describe では mockReturnValue で偽の子プロセスを返すよう上書きする。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: vi.fn(actual.execFile),
    spawn: vi.fn(actual.spawn),
  };
});

describe('execFileNoThrow', () => {
  // 【補足】options.env で渡した環境変数が子プロセスに届くこと。process.execPath（いま動いている node 自身）で
  // 小さなスクリプトを実行し、環境変数の値を stdout に出させて確認する。
  it('passes an explicit environment to the child process', async () => {
    const result = await execFileNoThrow(
      process.execPath,
      ['-e', 'process.stdout.write(process.env.CLI_EXEC_TEST ?? "")'],
      {
        env: { ...process.env, CLI_EXEC_TEST: 'isolated' },
      },
    );

    expect(result).toEqual({
      stdout: 'isolated',
      stderr: '',
      code: 0,
    });
  });

  // 【補足】子プロセスが孫プロセスを起動し、孫が stdout/stderr を引き継いで（inherit）開いたままにしても、
  // 自前のタイムアウト（40ms）で結果を確定させること。Node.js の execFile 標準のコールバックは
  // パイプが全部閉じるまで呼ばれないため、それに頼ると孫が終わるまで待たされてしまう。
  // 250ms 未満で { code: 1, timedOut: true } が返ることを確認する。
  it('settles at its own deadline even when a descendant keeps pipes open', async () => {
    const script = [
      'const { spawn } = require("node:child_process");',
      'spawn(process.execPath, ["-e", "setTimeout(() => {}, 400)"],',
      '  { stdio: ["ignore", "inherit", "inherit"] });',
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const startedAt = Date.now();

    const result = await execFileNoThrow(process.execPath, ['-e', script], {
      timeout: 40,
    });

    expect(result).toMatchObject({ code: 1, timedOut: true });
    expect(Date.now() - startedAt).toBeLessThan(250);
  });

  // 【補足】AbortSignal で中断されたら、子プロセスの終了を待たずにすぐ code 1 で解決すること（例外にはしない）。
  it('settles promptly when its signal is aborted', async () => {
    const controller = new AbortController();
    const running = execFileNoThrow(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 1000)'],
      { signal: controller.signal },
    );

    controller.abort();

    await expect(running).resolves.toEqual({
      stdout: '',
      stderr: '',
      code: 1,
    });
  });
});

// 【補足】偽の子プロセス（ChildProcess の代役）を作るヘルパー。EventEmitter に pid・終了コード・
// 標準入出力（PassThrough ストリーム）・kill / unref のスパイを足したもの。
// テスト側から emit('exit') などを呼んで、プロセス終了のタイミングを自由に再現できる。
// 親プロセス（git）と、後始末で spawn される taskkill プロセスの両方に使う。
function createTestChild(pid: number) {
  return Object.assign(new EventEmitter(), {
    pid,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
    unref: vi.fn(),
  });
}

// 【補足】Windows のプロセスツリー後始末のテスト。実装（cleanupWindowsProcessTree）の要点:
//   - タイムアウト/中断時、結果はすぐ返し（code 1）、後始末は裏で独立して進める。
//   - process-utils.ts の killProcessGroup が taskkill を spawn してツリーごと終了させる。
//   - 全体の予算（budget）は 4500ms（WINDOWS_CLEANUP_TIMEOUT_MS）、taskkill 1 回は 2000ms、
//     終了確認の猶予は 500ms。リトライは合計 2 回まで（再度 abort されても回数は累積）。
//   - taskkill が失敗したら直接 child.kill() にフォールバックし、最後に unref() とストリーム破棄で
//     「このプロセスのせいで Node.js が終了できない」状態をなくす。
//   - 経過を runLogger に 'termination_command_succeeded' / 'cleanup_unconfirmed' 等の形式で記録する。
// 時間は偽タイマー（setTimeout / clearTimeout / performance を偽装）で制御する。
describe('execFileNoThrow Windows process-tree cleanup', () => {
  // 【補足】process.platform は読み取り専用プロパティなので、元のプロパティ記述子を保存して
  // Object.defineProperty で 'win32' に書き換え、afterEach で元に戻す。末尾の `!` は「undefined ではない」という非 null アサーション。
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let parent: ReturnType<typeof createTestChild>;
  let taskkills: Array<ReturnType<typeof createTestChild>>;

  // 【補足】実装は後始末時に process-utils.js を動的 import する。初回ロードの時間が偽タイマー下の
  // テストに影響しないよう、事前に読み込んでモジュールキャッシュに載せておく。
  beforeAll(async () => {
    await import('./process-utils.js');
  });

  // 【補足】親 = pid 1234 の偽 git プロセス、taskkills = 1 回目・2 回目の taskkill 用の偽プロセス。
  // spawn が呼ばれるたびに、呼び出し回数に応じて taskkills の要素を順に返す。
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.spyOn(os, 'platform').mockReturnValue('win32');
    vi.spyOn(runLogger, 'debug').mockImplementation(() => undefined);
    vi.spyOn(runLogger, 'warn').mockImplementation(() => undefined);
    parent = createTestChild(1234);
    taskkills = [createTestChild(2345), createTestChild(2346)];
    vi.mocked(childProcess.execFile).mockReturnValue(
      parent as unknown as childProcess.ChildProcess,
    );
    vi.mocked(childProcess.spawn).mockImplementation(
      () => taskkills[vi.mocked(childProcess.spawn).mock.calls.length - 1] as unknown as childProcess.ChildProcess,
    );
  });

  afterEach(async () => {
    await vi.runAllTimersAsync();
    Object.defineProperty(process, 'platform', platformDescriptor);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  // 【補足】テスト用ヘルパー:
  // start(): ツリー後始末を有効にして `git status --short` を実行し、中断用 controller と結果 Promise を返す。
  // completeQuery(): execFile に渡されたコールバック（第 4 引数）を直接呼び、子プロセスの完了を模擬する。
  // exitTaskkill(): index 番目の taskkill プロセスが指定コードで終了したことを模擬する。
  function start(timeout = 1000) {
    const controller = new AbortController();
    const result = execFileNoThrow('git', ['status', '--short'], {
      timeout,
      signal: controller.signal,
      windowsProcessTreeCleanup: { source: 'system-context' },
    });
    return { controller, result };
  }

  function completeQuery(error: childProcess.ExecFileException | null = null) {
    const callback = vi.mocked(childProcess.execFile).mock.calls[0][3] as unknown as (
      error: childProcess.ExecFileException | null,
      stdout: string,
      stderr: string,
    ) => void;
    callback(error, 'query output', '');
  }

  function exitTaskkill(index: number, code: number) {
    taskkills[index].exitCode = code;
    taskkills[index].emit('exit', code, null);
    taskkills[index].emit('close', code, null);
  }

  // 【補足】正常終了時は後始末を一切行わない（spawn / kill / unref なし）。また、ツリー後始末を使う場合は
  // signal を execFile に渡さない（Node.js 標準の abort は親だけを kill し、孫が残るため自前で処理する）。
  it('preserves normal results without starting cleanup or forwarding the abort signal', async () => {
    const { result } = start();
    expect(vi.mocked(childProcess.execFile).mock.calls[0][2]).not.toHaveProperty('signal');
    completeQuery();
    await expect(result).resolves.toEqual({
      code: 0,
      stdout: 'query output',
      stderr: '',
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(childProcess.spawn).not.toHaveBeenCalled();
    expect(parent.kill).not.toHaveBeenCalled();
    expect(parent.unref).not.toHaveBeenCalled();
  });

  // 【補足】コマンドが普通に失敗（終了コード 2）した場合も後始末は不要で、コードがそのまま返る。
  it('preserves ordinary failures without invoking tree cleanup', async () => {
    const { result } = start();
    completeQuery(Object.assign(new Error('query failed'), { code: 2 }));
    await expect(result).resolves.toMatchObject({ code: 2 });
    expect(childProcess.spawn).not.toHaveBeenCalled();
    expect(parent.kill).not.toHaveBeenCalled();
  });

  // 【補足】タイムアウト（20ms）時の流れ:
  // 1. 結果 { timedOut: true } はすぐ返り、taskkill が 1 回 spawn される（親への直接 kill はしない）。
  // 2. 後から子プロセスのコールバックが来ても結果は変わらない。
  // 3. taskkill 成功 → 親の exit を確認 → unref・ストリーム破棄で後始末完了、成功ログが出る。
  // 4. 最後にタイマーが 1 つも残っていない（getTimerCount() === 0）＝ CLI の終了を妨げない。
  it('returns its original timeout result while tree cleanup finishes independently', async () => {
    const { result } = start(20);
    await vi.advanceTimersByTimeAsync(20);
    await expect(result).resolves.toEqual({ code: 1, stdout: '', stderr: '', timedOut: true });
    expect(childProcess.spawn).toHaveBeenCalledOnce();
    expect(parent.kill).not.toHaveBeenCalled();
    completeQuery();
    exitTaskkill(0, 0);
    parent.exitCode = 1;
    parent.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(parent.unref).toHaveBeenCalledOnce();
    expect(parent.stdout.destroyed).toBe(true);
    expect(parent.kill).not.toHaveBeenCalled();
    expect(runLogger.debug).toHaveBeenCalledWith(expect.stringContaining('termination_command_succeeded'));
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】後始末の期限は開始時点から 4500ms で固定（途中で延長しない）ことの確認。
  // 最初のログ出力中に 2200ms 経過させるので、予算タイマーは残り 4500 - 2200 = 2300ms でセットされる。
  // taskkill が成功しても親の exit が確認できないまま予算切れになれば、
  // 'leader_exit_unconfirmed'（親の終了を確認できず）の警告を出して unref で打ち切る。
  it('uses the original deadline and warns if the budget timer wins finalization', async () => {
    vi.mocked(runLogger.debug).mockImplementationOnce(() => {
      vi.advanceTimersByTime(2200);
    });
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const { controller } = start(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(timer).toHaveBeenCalledWith(expect.any(Function), 2300);
    await vi.advanceTimersByTimeAsync(1950);
    exitTaskkill(0, 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(runLogger.debug).toHaveBeenCalledWith(
      expect.stringContaining('termination_command_succeeded'),
    );
    expect(parent.unref).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(350);
    expect(parent.unref).toHaveBeenCalledOnce();
    expect(runLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('reason=leader_exit_unconfirmed'),
    );
    expect(childProcess.spawn).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】リトライ回数は累積で最大 2 回:
  // 1 回目の taskkill 失敗（コード 1）→ 2 回目を spawn。その間に再度 abort されても新たな後始末は始めない。
  // 2 回目も失敗 → 親への直接 kill にフォールバック → 500ms 後に unref して完了。
  // 完了後に遅れて届くイベント（close / exit / error）や再 abort では、spawn・kill・ログが増えないことも確認する。
  it('keeps one cumulative retry budget after a failure and repeated cancellation', async () => {
    const { controller, result } = start();
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    exitTaskkill(0, 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(childProcess.spawn).toHaveBeenCalledTimes(2);
    expect(parent.kill).not.toHaveBeenCalled();
    controller.abort();
    exitTaskkill(1, 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(parent.kill).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(500);
    await expect(result).resolves.toEqual({ code: 1, stdout: '', stderr: '' });
    expect(parent.unref).toHaveBeenCalledOnce();
    expect(parent.stderr.destroyed).toBe(true);
    const logCount = vi.mocked(runLogger.debug).mock.calls.length;
    taskkills[0].emit('close', 0, null);
    parent.emit('exit', 0, null);
    parent.emit('error', new Error('late error'));
    controller.abort();
    await vi.advanceTimersByTimeAsync(5000);
    expect(childProcess.spawn).toHaveBeenCalledTimes(2);
    expect(parent.kill).toHaveBeenCalledOnce();
    expect(vi.mocked(runLogger.debug).mock.calls).toHaveLength(logCount);
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】taskkill 自体が 2000ms 以内に終わらない（ハングした）場合: taskkill を kill し、リトライせず、
  // 親を直接 kill する。その後に taskkill が成功コードで終了しても「成功」には格上げしない（ログも出さない）。
  it('bounds a taskkill without close, does not retry it, and does not promote late success', async () => {
    const { controller, result } = start();
    controller.abort();
    await vi.advanceTimersByTimeAsync(2000);
    expect(taskkills[0].kill).toHaveBeenCalledOnce();
    expect(parent.kill).toHaveBeenCalledOnce();
    expect(childProcess.spawn).toHaveBeenCalledOnce();
    expect(runLogger.warn).toHaveBeenCalledWith(expect.stringContaining('cleanup_unconfirmed'));
    taskkills[0].exitCode = 0;
    taskkills[0].emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(500);
    await expect(result).resolves.toEqual({ code: 1, stdout: '', stderr: '' });
    expect(parent.unref).toHaveBeenCalledOnce();
    expect(taskkills[0].unref).toHaveBeenCalledOnce();
    expect(runLogger.debug).not.toHaveBeenCalledWith(expect.stringContaining('termination_command_succeeded'));
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】中断時点で親（leader）が既に終了していれば taskkill も PID 指定の kill もしない。
  // 終了済みプロセスの PID は OS が別プロセスに再利用している可能性があり、無関係なプロセスを殺す危険があるため。
  it('reports an already-exited leader as unconfirmed without taskkill or PID-based fallback', async () => {
    const { controller } = start();
    parent.exitCode = 0;
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(childProcess.spawn).not.toHaveBeenCalled();
    expect(parent.kill).not.toHaveBeenCalled();
    expect(runLogger.warn).toHaveBeenCalledWith(expect.stringContaining('reason=leader_exited'));
    expect(parent.unref).toHaveBeenCalledOnce();
  });

  // 【補足】1 回目の taskkill が失敗しても、その間に親が終了していれば 2 回目は行わない（同じく PID 再利用対策）。
  it('does not retry after the leader exits during a failed attempt', async () => {
    const { controller } = start();
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    exitTaskkill(0, 1);
    parent.exitCode = 0;
    parent.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(childProcess.spawn).toHaveBeenCalledOnce();
    expect(parent.kill).not.toHaveBeenCalled();
    expect(parent.unref).toHaveBeenCalledOnce();
  });

  // 【補足】タイマーが遅延した（イベントループが詰まった）場合に備え、単調増加時計 performance.now() で期限を再確認する。
  // taskkill の成功が届いた時点で既に 4501ms（期限 4500ms 超過）なら成功扱いにせず、直接 kill にフォールバックする。
  it('checks the monotonic deadline before accepting a result when timers are delayed', async () => {
    const { controller } = start();
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    vi.spyOn(performance, 'now').mockReturnValue(4501);
    exitTaskkill(0, 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(childProcess.spawn).toHaveBeenCalledOnce();
    expect(parent.kill).toHaveBeenCalledOnce();
    expect(parent.unref).toHaveBeenCalledOnce();
    expect(runLogger.debug).not.toHaveBeenCalledWith(expect.stringContaining('termination_command_succeeded'));
  });

  // 【補足】最後の手段の child.kill() 自体が false（シグナル送信失敗）を返しても、それ以上リトライせず、
  // 'requested=false' と 'leader_exit_unconfirmed' の警告を残して unref で終える。
  it('logs an unsuccessful direct-process fallback without retrying cleanup', async () => {
    const { controller } = start();
    parent.kill.mockReturnValue(false);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    exitTaskkill(0, 1);
    await vi.advanceTimersByTimeAsync(0);
    exitTaskkill(1, 1);
    await vi.advanceTimersByTimeAsync(500);
    expect(parent.kill).toHaveBeenCalledOnce();
    expect(runLogger.warn).toHaveBeenCalledWith(expect.stringContaining('requested=false'));
    expect(runLogger.warn).toHaveBeenCalledWith(expect.stringContaining('leader_exit_unconfirmed'));
    expect(parent.unref).toHaveBeenCalledOnce();
  });

  // 【補足】後方互換: windowsProcessTreeCleanup を指定しない（opt-in しない）呼び出し元は、Windows でも従来どおり
  // signal を execFile に渡し、中断時は親を kill するだけ（taskkill は使わない）。
  it('keeps the previous Windows behavior for callers without opt-in', async () => {
    const controller = new AbortController();
    const result = execFileNoThrow('git', [], { signal: controller.signal });
    expect(vi.mocked(childProcess.execFile).mock.calls[0][2]).toHaveProperty('signal', controller.signal);
    controller.abort();
    await expect(result).resolves.toEqual({ code: 1, stdout: '', stderr: '' });
    expect(parent.kill).toHaveBeenCalledOnce();
    expect(childProcess.spawn).not.toHaveBeenCalled();
  });

  // 【補足】Windows 以外（linux）では opt-in されていても無視し、従来の挙動（signal を渡して親を kill）のまま。
  it('keeps the previous non-Windows behavior even when opt-in is provided', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const { controller, result } = start();
    expect(vi.mocked(childProcess.execFile).mock.calls[0][2]).toHaveProperty('signal', controller.signal);
    controller.abort();
    await expect(result).resolves.toEqual({ code: 1, stdout: '', stderr: '' });
    expect(parent.kill).toHaveBeenCalledOnce();
    expect(childProcess.spawn).not.toHaveBeenCalled();
  });
});
