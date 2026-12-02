/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: process-registry.ts の ProcessRegistry / TrackedChild（デーモンが起動する
// ACP 子プロセスとその子孫を数え、シャットダウン時に確実に終了させるレジストリ）の単体テスト。
// 実プロセスは使わず、次のものをモック・偽物に置き換えて OS の挙動を再現する:
// - node:child_process の execFile（非同期の `ps` / `taskkill`）と spawnSync（同期版）
// - process.kill（プロセスグループへのシグナル送信。負の PID はグループ宛て、シグナル 0 は生存確認）
// - process.platform（Linux / macOS(darwin) / Windows(win32) の分岐を切り替える）
// - 子プロセス本体（EventEmitter に pid / kill を付けた fakeChild。'exit' 等のイベントを手動で発火）
// 偽のタイマー（vi.useFakeTimers）で、SIGTERM → 5 秒の猶予 → SIGKILL → 10 秒の全体期限という
// 時間経過を早送りして検証する。実プロセスでの検証は process-registry.process.test.ts が担当する。
// ps 出力の各行は「pid ppid pgid [state [nlwp]]」（state: S=待機中, Z=ゾンビ / nlwp: スレッド数）。
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.hoisted() は、vi.mock() のファクトリー（モジュール読み込み時＝ファイル先頭へ巻き上げて
// 実行される）からも参照できるよう、変数の初期化を巻き上げる。vi.mock() は node:child_process の
// 本物（importOriginal）を土台に、execFile と spawnSync だけを差し替える。
const mockExecFile = vi.hoisted(() => vi.fn());
const mockSpawnSync = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: mockExecFile,
    spawnSync: mockSpawnSync,
  };
});

// 【補足】テスト対象の import は vi.mock() の後に書く（モックが適用された child_process を使わせるため。
// vi.mock() 自体は巻き上げられるので順序は保証されるが、読み手に意図を示す配置）。
import { ProcessRegistry, ProcessExitError } from './process-registry.js';

// 【補足】process.platform は読み取り専用プロパティなので、元のプロパティ記述子を保存しておき、
// テストごとに Object.defineProperty で差し替え・復元する。PS / TASKKILL は本体と同じ絶対パス。
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const PS = '/bin/ps';
const TASKKILL = `${process.env['SystemRoot'] || 'C:\\Windows'}\\System32\\taskkill.exe`;

// 【補足】execFile のコールバックの型（エラー、標準出力、標準エラー）。
type StringExecCallback = (
  error: Error | null,
  stdout: string,
  stderr: string,
) => void;

// 【補足】ChildProcess の偽物。EventEmitter に pid・exitCode・signalCode・kill() を足したもので、
// `as unknown as ChildProcess` で型を強制変換している（必要な部分だけを持つ偽物のため）。
function fakeChild(pid: number | undefined): ChildProcess {
  return Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => true),
  }) as unknown as ChildProcess;
}

// 【補足】各テストの後で、偽タイマー・スパイ・モックの状態と process.platform を元に戻す。
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  mockExecFile.mockReset();
  mockSpawnSync.mockReset();
  Object.defineProperty(process, 'platform', originalPlatform);
});

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    configurable: true,
    enumerable: true,
    value: platform,
  });
}

// 【補足】非同期 ps（execFile）が指定のプロセス表を即座に返すようにする。args[3] がコールバック
// （execFile(file, args, options, callback) の 4 番目）。
function setAsyncProcessTable(stdout: string): void {
  mockExecFile.mockImplementation((...args: unknown[]) => {
    const callback = args[3] as StringExecCallback;
    callback(null, stdout, '');
    return new EventEmitter();
  });
}

// 【補足】同期 ps（spawnSync）が指定のプロセス表を返すようにする。
function setSyncProcessTable(stdout: string): void {
  mockSpawnSync.mockReturnValue({
    error: undefined,
    status: 0,
    stderr: '',
    stdout,
  });
}

// 【補足】code プロパティ付きのシステムエラー（ESRCH: プロセスなし、EPERM: 権限なし等）を作る。
function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

// 【補足】process.kill をモックし、プロセスグループの生死を aliveGroups 集合で表現する:
// - シグナル 0（生存確認）: 集合に無ければ ESRCH を投げる（＝消滅済み）。
// - それ以外のシグナル: onSignal コールバックに通知し、テスト側で集合からの削除や 'exit' 発火を行う。
function mockGroupKills(
  aliveGroups: Set<number>,
  onSignal: (group: number, signal?: NodeJS.Signals | number) => void,
) {
  return vi.spyOn(process, 'kill').mockImplementation(((
    pid: number,
    signal?: NodeJS.Signals | number,
  ) => {
    const group = -pid;
    if (signal === 0) {
      if (!aliveGroups.has(group)) throw errno('ESRCH');
      return true;
    }
    onSignal(group, signal);
    return true;
  }) as typeof process.kill);
}

describe('ProcessRegistry', () => {
  // 【補足】起動数の上限判定（admission）は、spawn 前の予約（reserve）も含む committedProcessCount で
  // 行わなければならないことを確認する。attach 済みだけを数える activeProcessCount では、同時に起動
  // しようとした 2 つがどちらも 0 に見えて両方通ってしまう。cancel() で枠が戻り、2 回呼んでも二重に
  // 減らないことも確認する。
  it('counts unattached reservations, which is what admission must key on', () => {
    const registry = new ProcessRegistry();
    expect(registry.committedProcessCount).toBe(0);

    // Two spawns racing: both reserve before either attaches. This is the
    // invariant an admission check rests on — `activeProcessCount` shows
    // neither of them yet, so keying off it would let both through.
    //
    // 日本語
    // 2 つの起動が競合: どちらも attach する前に予約する。これが起動数判定の拠り所となる不変条件 —
    // `activeProcessCount` にはまだどちらも現れないので、それを基準にすると両方とも通してしまう。
    const first = registry.reserve();
    const second = registry.reserve();
    expect(registry.activeProcessCount).toBe(0);
    expect(registry.committedProcessCount).toBe(2);

    first.attach(fakeChild(1));
    expect(registry.committedProcessCount).toBe(2);

    // A cancelled reservation releases its slot; leaking it would inflate the
    // count for every later spawn.
    //
    // 日本語
    // キャンセルされた予約は枠を解放する。解放し漏れると、以降のすべての起動で数が水増しされてしまう。
    second.cancel();
    expect(registry.committedProcessCount).toBe(1);
    second.cancel();
    expect(registry.committedProcessCount).toBe(1);
  });

  // 【補足】枠が解放されるのは terminate() を開始した時ではなく、プロセスが実際に終了（'exit'）した時で
  // あることを確認する。registryReleased（レジストリから外れたことを表す Promise）もその時点で解決する。
  it('releases a committed slot on exit, not when terminate starts', async () => {
    const registry = new ProcessRegistry();
    const child = fakeChild(4321);
    const tracked = registry.reserve().attach(child);
    const released = vi.fn();
    void tracked.registryReleased.then(released);
    expect(registry.committedProcessCount).toBe(1);

    // Winding down still occupies the pool: the process is alive and its
    // memory is still resident, so a swap legitimately counts twice.
    //
    // 日本語
    // 終了処理中もプールを占有する: プロセスは生きていてメモリにも残っているので、入れ替え時に二重に
    // 数えるのは正当である。
    const terminating = tracked.terminate();
    await Promise.resolve();
    expect(registry.committedProcessCount).toBe(1);

    expect(released).not.toHaveBeenCalled();
    child.emit('exit', 0, null);
    await terminating;
    await tracked.registryReleased;
    expect(released).toHaveBeenCalledOnce();
    expect(registry.committedProcessCount).toBe(0);
  });

  // 【補足】pid が無いまま 'error'（実行ファイルが見つからない ENOENT など＝起動失敗）になった場合は、
  // プロセスは存在しないとみなし、exited が undefined で解決して数からも外れることを確認する。
  it('classifies an error without a pid as no process', async () => {
    const registry = new ProcessRegistry();
    const child = fakeChild(undefined);
    const tracked = registry.reserve().attach(child);

    child.emit('error', new Error('ENOENT'));

    await expect(tracked.exited).resolves.toBeUndefined();
    expect(registry.activeProcessCount).toBe(0);
  });

  // 【補足】起動（'spawn'）後の 'error' はプロセスが生きている可能性があるため、それだけでは終了扱いに
  // せず、実際の 'exit' を待ってから終了コード付きで exited を解決することを確認する。
  it('waits for raw exit after a post-spawn error', async () => {
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    const tracked = registry.reserve().attach(child);
    let settled = false;
    void tracked.exited.then(() => {
      settled = true;
    });

    child.emit('spawn');
    child.emit('error', new Error('post-spawn transport error'));
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(registry.activeProcessCount).toBe(1);

    child.emit('exit', 1, null);
    await expect(tracked.exited).resolves.toEqual({
      exitCode: 1,
      signalCode: null,
    });
    expect(registry.activeProcessCount).toBe(0);
  });

  // 【補足】shutdown() の時間経過: 即座に SIGTERM → 5 秒後に SIGKILL → さらに 5 秒（開始から 10 秒）で
  // 期限切れのエラー。終了が確認できない子は数に残り続ける。2 回目の shutdown() は同じ Promise を返す（冪等）。
  it('uses one TERM/KILL/deadline timeline and fails when exit is unconfirmed', async () => {
    vi.useFakeTimers();
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    registry.reserve().attach(child);

    const shutdown = registry.shutdown();
    const result = shutdown.catch((error: unknown) => error);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');

    await vi.advanceTimersByTimeAsync(5_000);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(result).resolves.toMatchObject({
      message: 'ACP child process shutdown failed',
    });
    expect(registry.activeProcessCount).toBe(1);
    expect(registry.shutdown()).toBe(shutdown);
  });

  // 【補足】終了コード 0 で 'exit' した場合だけ shutdown() が正常に解決すること、シャットダウン後
  // （draining 状態）は reserve() が例外になり新規起動を受け付けないことを確認する。
  it('reports clean shutdown only after raw exit', async () => {
    vi.useFakeTimers();
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    registry.reserve().attach(child);

    const shutdown = registry.shutdown();
    child.emit('exit', 0, null);

    await expect(shutdown).resolves.toBeUndefined();
    expect(registry.activeProcessCount).toBe(0);
    expect(() => registry.reserve()).toThrow('draining');
  });

  // 【補足】SIGKILL で強制終了された場合は、終了はしたが「不正終了」として shutdown() が失敗すること
  // （数からは外れる）。
  it('reports an exit caused by the forced SIGKILL as unclean', async () => {
    vi.useFakeTimers();
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    registry.reserve().attach(child);

    const shutdown = registry.shutdown();
    const result = shutdown.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    child.emit('exit', null, 'SIGKILL');

    await expect(result).resolves.toMatchObject({
      message: 'ACP child process shutdown failed',
    });
    expect(registry.activeProcessCount).toBe(0);
    expect(registry.shutdown()).toBe(shutdown);
  });

  // 【補足】ツリー所有（ownsProcessTree: true）の Linux での terminate():
  // 1. 非同期 ps（Linux では nlwp 列付き）でプロセス表を取得し、ルート 1234 の子孫のグループ 1236 を発見する
  //    （1235 はルートと同じグループ 1234）。
  // 2. 両グループに SIGTERM を送り、5 秒の猶予後に SIGKILL へ格上げする。
  // 3. ルートが SIGKILL で死んだので ProcessExitError（exited uncleanly）で終わるが、数からは外れる。
  // ps の timeout: 0 は execFile 側のタイムアウトを無効にし、本体の独自タイマーで管理していることを示す。
  it('terminates every process group discovered in the owned tree', async () => {
    vi.useFakeTimers();
    setPlatform('linux');
    setAsyncProcessTable(
      ['1234 1 1234', '1235 1234 1234', '1236 1234 1236'].join('\n'),
    );
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });
    const aliveGroups = new Set([1234, 1236]);
    const killSpy = mockGroupKills(aliveGroups, (group, signal) => {
      if (signal === 'SIGKILL') {
        aliveGroups.delete(group);
        if (group === 1234) child.emit('exit', null, 'SIGKILL');
      }
    });

    const terminating = tracked.terminate().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(mockExecFile).toHaveBeenCalledWith(
      PS,
      ['-A', '-o', 'pid=,ppid=,pgid=,state=,nlwp='],
      expect.objectContaining({ encoding: 'utf8', timeout: 0 }),
      expect.any(Function),
    );
    expect(killSpy).toHaveBeenCalledWith(-1236, 'SIGTERM');
    expect(killSpy).toHaveBeenCalledWith(-1234, 'SIGTERM');

    await vi.advanceTimersByTimeAsync(5_000);
    await expect(terminating).resolves.toBeInstanceOf(ProcessExitError);
    await expect(terminating).resolves.toMatchObject({
      message: expect.stringContaining('exited uncleanly during shutdown'),
    });
    expect(killSpy).toHaveBeenCalledWith(-1236, 'SIGKILL');
    expect(killSpy).toHaveBeenCalledWith(-1234, 'SIGKILL');
    expect(registry.activeProcessCount).toBe(0);
  });

  // 【補足】macOS（darwin）で、ps の出力が期限（2 秒）前に届いた場合は、ps を止めるためのタイマーが
  // 解除され（getTimerCount が 0）、後から ps に SIGTERM が送られないことを確認する。
  it('cancels the query timer when output arrives before its deadline', async () => {
    vi.useFakeTimers();
    setPlatform('darwin');
    const ps = fakeChild(4321);
    mockExecFile.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as StringExecCallback;
      callback(null, '1234 1 1234 S\n', '');
      return ps;
    });
    const child = fakeChild(1234);
    const tracked = new ProcessRegistry()
      .reserve()
      .attach(child, { ownsProcessTree: true });
    const aliveGroups = new Set([1234]);
    mockGroupKills(aliveGroups, (group, signal) => {
      if (signal === 'SIGTERM') {
        aliveGroups.delete(group);
        child.emit('exit', 0, null);
      }
    });

    await tracked.terminate();

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ps.kill).not.toHaveBeenCalled();
  });

  // 【補足】ps が 2 秒の期限を過ぎると ps に SIGTERM を送るが、その後に届いた完全な出力は採用され、
  // 発見した子孫グループ 1236 にもシグナルが送られることを確認する（darwin では nlwp 列を要求しない）。
  // `let finishSnapshot!:` は後で必ず代入されることを示す確定代入アサーション。
  it('reads the complete process table after a late query timeout', async () => {
    vi.useFakeTimers();
    setPlatform('darwin');
    const ps = fakeChild(4321);
    let finishSnapshot!: StringExecCallback;
    mockExecFile.mockImplementation((...args: unknown[]) => {
      finishSnapshot = args[3] as StringExecCallback;
      return ps;
    });
    const child = fakeChild(1234);
    const tracked = new ProcessRegistry()
      .reserve()
      .attach(child, { ownsProcessTree: true });
    const aliveGroups = new Set([1234, 1236]);
    const killSpy = mockGroupKills(aliveGroups, (group, signal) => {
      if (signal === 'SIGTERM') {
        aliveGroups.delete(group);
        if (group === 1234) child.emit('exit', 0, null);
      }
    });

    const terminating = tracked.terminate();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(ps.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ps.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    expect(mockExecFile).toHaveBeenCalledWith(
      PS,
      ['-A', '-o', 'pid=,ppid=,pgid=,state='],
      expect.objectContaining({ timeout: 0, maxBuffer: 8 * 1024 * 1024 }),
      expect.any(Function),
    );
    finishSnapshot(null, '1234 1 1234 S\n1236 1234 1236 S\n', '');

    await expect(terminating).resolves.toBeUndefined();
    expect(killSpy).toHaveBeenCalledWith(-1236, 'SIGTERM');
    expect(killSpy).toHaveBeenCalledWith(-1234, 'SIGTERM');
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】ps の期限切れ後、(a) ps が失敗として終了した、(b) ps への kill 自体が例外を投げた、の
  // どちらの場合でも、terminate() はその ps のエラーを含むメッセージで失敗し、タイマーが残らないことを確認する。
  it.each(['signal exit', 'kill throws'])(
    'rejects a query timeout when %s',
    async (failure) => {
      vi.useFakeTimers();
      setPlatform('darwin');
      const ps = fakeChild(4321);
      const queryError = new Error('ps timeout failure');
      mockExecFile.mockImplementation((...args: unknown[]) => {
        const callback = args[3] as StringExecCallback;
        vi.mocked(ps.kill).mockImplementation(() => {
          if (failure === 'kill throws') throw queryError;
          callback(queryError, '1234 1 1234 S\n', '');
          return true;
        });
        return ps;
      });
      const child = fakeChild(1234);
      const tracked = new ProcessRegistry()
        .reserve()
        .attach(child, { ownsProcessTree: true });
      const aliveGroups = new Set([1234]);
      mockGroupKills(aliveGroups, (group, signal) => {
        if (signal === 'SIGTERM') {
          aliveGroups.delete(group);
          child.emit('exit', 0, null);
        }
      });
      const terminating = tracked.terminate().catch((error: unknown) => error);

      await vi.advanceTimersByTimeAsync(2_000);

      expect(ps.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
      await expect(terminating).resolves.toMatchObject({
        message: expect.stringContaining('ps timeout failure'),
      });
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  // 【補足】ルートが SIGTERM で終了しても、子孫グループ 1236 が生きている間は terminate() は完了せず、
  // レジストリからも外れないことを確認する。5 秒後の SIGKILL で 1236 が消えて初めて完了する。
  it('does not treat root exit as tree teardown completion', async () => {
    vi.useFakeTimers();
    setPlatform('linux');
    setAsyncProcessTable(['1234 1 1234', '1236 1234 1236'].join('\n'));
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });
    const aliveGroups = new Set([1234, 1236]);
    mockGroupKills(aliveGroups, (group, signal) => {
      if (signal === 'SIGTERM' && group === 1234) {
        aliveGroups.delete(1234);
        child.emit('exit', 0, null);
      }
      if (signal === 'SIGKILL') aliveGroups.delete(group);
    });
    const released = vi.fn();
    void tracked.registryReleased.then(released);
    let settled = false;
    const terminating = tracked.terminate().then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);
    expect(released).not.toHaveBeenCalled();
    expect(registry.activeProcessCount).toBe(1);

    await vi.advanceTimersByTimeAsync(4_000);
    await terminating;
    await tracked.registryReleased;
    expect(released).toHaveBeenCalledOnce();
    expect(registry.activeProcessCount).toBe(0);
  });

  // 【補足】process.kill がすべて成功を返す（＝グループが常に生きている）場合、10 秒の全体期限で
  // 'did not exit with its owned process groups within 10000ms' のエラーになり、数に残り続けることを確認する。
  it('fails at the total deadline when an owned group survives', async () => {
    vi.useFakeTimers();
    setPlatform('linux');
    setAsyncProcessTable('1234 1 1234 S 1');
    const registry = new ProcessRegistry();
    const tracked = registry
      .reserve()
      .attach(fakeChild(1234), { ownsProcessTree: true });
    vi.spyOn(process, 'kill').mockReturnValue(true);

    const terminating = tracked.terminate().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(terminating).resolves.toMatchObject({
      message: expect.stringContaining(
        'did not exit with its owned process groups within 10000ms',
      ),
    });
    expect(registry.activeProcessCount).toBe(1);
  });

  // 【補足】ルートの終了後に同じ PID 1234 が別プロセス（グループ 7777）に再利用されていても、ps を再実行して
  // 所有範囲を広げない（7777 を殺さない）ことを確認する。PID 再利用による無関係プロセスの誤殺を防ぐ。
  // processTables は ps の呼び出し回数ごとに返す表で、2 つ目は使われない（ps は 1 回だけ）。
  it('does not expand ownership from a reused root pid after root exit', async () => {
    vi.useFakeTimers();
    setPlatform('linux');
    const processTables = [
      ['1234 1 1234', '1236 1234 1236'].join('\n'),
      ['1234 1 7777', '1236 1 1236'].join('\n'),
    ];
    mockExecFile.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as StringExecCallback;
      callback(null, processTables[mockExecFile.mock.calls.length - 1], '');
      return new EventEmitter();
    });
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });
    const aliveGroups = new Set([1234, 1236]);
    const killSpy = mockGroupKills(aliveGroups, (group, signal) => {
      if (signal === 'SIGTERM' && group === 1234) {
        aliveGroups.delete(group);
        child.emit('exit', 0, null);
      }
      if (signal === 'SIGKILL') aliveGroups.delete(group);
    });

    const terminating = tracked.terminate();
    await vi.advanceTimersByTimeAsync(5_000);
    await terminating;

    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(killSpy).not.toHaveBeenCalledWith(-7777, 'SIGKILL');
    expect(killSpy).toHaveBeenCalledWith(-1236, 'SIGKILL');
  });

  // 【補足】terminate() を呼ぶ前にルートが予期せず終了したら、ルートのグループに即座に SIGKILL を送り、
  // グループが消えたらレジストリから外すことを確認する。
  it('force-kills the owned root group after an unexpected root exit', async () => {
    setPlatform('linux');
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    registry.reserve().attach(child, { ownsProcessTree: true });
    let groupAlive = true;
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((
      _pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      if (signal === 0) {
        if (!groupAlive) throw errno('ESRCH');
        return true;
      }
      if (signal === 'SIGKILL') groupAlive = false;
      return true;
    }) as typeof process.kill);

    child.emit('exit', 0, null);
    await Promise.resolve();

    expect(killSpy).toHaveBeenCalledWith(-1234, 'SIGKILL');
    expect(registry.activeProcessCount).toBe(0);
  });

  // 【補足】ルート終了後に terminate() を開始した場合も、既知のグループが消えるまで完了を待つことを確認する。
  it('waits for known groups when termination starts after root exit', async () => {
    vi.useFakeTimers();
    setPlatform('linux');
    setAsyncProcessTable('1234 1 1234 S 1');
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });
    let groupAlive = true;
    vi.spyOn(process, 'kill').mockImplementation(((_pid: number, signal) => {
      if (signal === 0 && !groupAlive) throw errno('ESRCH');
      return true;
    }) as typeof process.kill);

    child.emit('exit', 0, null);
    let settled = false;
    const terminating = tracked.terminate().then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);
    expect(registry.activeProcessCount).toBe(1);
    expect(mockExecFile).toHaveBeenCalled();

    groupAlive = false;
    await vi.advanceTimersByTimeAsync(50);
    await terminating;
    expect(registry.activeProcessCount).toBe(0);
  });

  // 【補足】Linux で、SIGKILL 後もグループ 1236 がシグナル 0 には応答し続けるが、ps で見るとメンバーが
  // ゾンビ（Z。終了済みで親の回収待ち）だけである場合、そのグループは終了済みとみなしてレジストリから
  // 外すことを確認する。ps は (1) 初回、(2) 格上げ時の再収集、(3) ゾンビ判定の 3 回呼ばれる。
  it('releases a Linux process group containing only zombies after escalation', async () => {
    vi.useFakeTimers();
    setPlatform('linux');
    const processTables = [
      ['1234 1 1234 S 1', '1236 1234 1236 S 1'].join('\n'),
      ['1234 1 1234 S 1', '1236 1234 1236 S 1'].join('\n'),
      '1236 1 1236 Z 1',
    ];
    mockExecFile.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as StringExecCallback;
      const index = Math.min(
        mockExecFile.mock.calls.length - 1,
        processTables.length - 1,
      );
      callback(null, processTables[index], '');
      return new EventEmitter();
    });
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });
    const aliveGroups = new Set([1234, 1236]);
    mockGroupKills(aliveGroups, (group, signal) => {
      if (signal === 'SIGKILL' && group === 1234) {
        aliveGroups.delete(group);
        child.emit('exit', null, 'SIGKILL');
      }
    });

    const terminating = tracked.terminate().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(terminating).resolves.toMatchObject({
      message: expect.stringContaining('exited uncleanly during shutdown'),
    });
    expect(mockExecFile).toHaveBeenCalledTimes(3);
    expect(registry.activeProcessCount).toBe(0);
  });

  // 【補足】予期せず終了したルートのグループがゾンビだけなら、即座にレジストリから外すことを確認する。
  it('releases an unexpectedly exited Linux root whose group is zombie-only', async () => {
    vi.useFakeTimers();
    setPlatform('linux');
    setAsyncProcessTable('1235 1 1234 Z 1');
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    registry.reserve().attach(child, { ownsProcessTree: true });
    vi.spyOn(process, 'kill').mockReturnValue(true);

    child.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(0);

    expect(registry.activeProcessCount).toBe(0);
  });

  // 【補足】一方、(a) リーダーはゾンビだがスレッド数（nlwp）が 2 で生きたスレッドが残っている、
  // (b) ゾンビのほかに生きたメンバー（S）がいる、の場合はまだ終了扱いにせず数に残し、グループが実際に
  // 消えて（ESRCH）から外すことを確認する。
  it.each([
    ['zombie leader with live threads', '1235 1 1234 Z 2'],
    [
      'zombie group with a live member',
      ['1235 1 1234 Z 1', '1236 1 1234 S 1'].join('\n'),
    ],
  ])('keeps a Linux %s committed', async (_case, processTable) => {
    vi.useFakeTimers();
    setPlatform('linux');
    setAsyncProcessTable(processTable);
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    registry.reserve().attach(child, { ownsProcessTree: true });
    let groupAlive = true;
    vi.spyOn(process, 'kill').mockImplementation(((_pid: number, signal) => {
      if (signal === 0 && !groupAlive) throw errno('ESRCH');
      return true;
    }) as typeof process.kill);

    child.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(0);
    expect(registry.activeProcessCount).toBe(1);

    groupAlive = false;
    await vi.advanceTimersByTimeAsync(250);
    expect(registry.activeProcessCount).toBe(0);
  });

  // 【補足】ps が失敗（EIO）してプロセス状態を確認できない場合は、安全側に倒して数に残し続け、
  // グループが実際に消えてから外すことを確認する。
  it('keeps a group committed when its process state cannot be queried', async () => {
    vi.useFakeTimers();
    setPlatform('linux');
    mockExecFile.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as StringExecCallback;
      callback(errno('EIO'), '', '');
      return new EventEmitter();
    });
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    registry.reserve().attach(child, { ownsProcessTree: true });
    let groupAlive = true;
    vi.spyOn(process, 'kill').mockImplementation(((_pid: number, signal) => {
      if (signal === 0 && !groupAlive) throw errno('ESRCH');
      return true;
    }) as typeof process.kill);

    child.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(250);
    expect(registry.activeProcessCount).toBe(1);

    groupAlive = false;
    await vi.advanceTimersByTimeAsync(250);
    expect(registry.activeProcessCount).toBe(0);
  });

  // 【補足】ツリー所有でも pid が無い（起動失敗）場合は、ツリー終了ではなく直接の子だけの終了処理
  // （child.kill('SIGTERM')）にフォールバックすることを確認する。
  it('uses direct-child teardown when a tree-owned child has no pid', async () => {
    const registry = new ProcessRegistry();
    const child = fakeChild(undefined);
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });

    const terminating = tracked.terminate();
    child.emit('error', errno('ENOENT'));

    await expect(terminating).resolves.toBeUndefined();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(registry.activeProcessCount).toBe(0);
  });

  // 【補足】killSync()（同期版）は spawnSync で ps を実行し（タイムアウト 2 秒）、発見したすべての
  // グループに SIGKILL を送ること、グループへの送信が成功すれば child.kill は使わないことを確認する。
  it('synchronously snapshots and force-kills owned process groups', () => {
    setPlatform('linux');
    setSyncProcessTable(
      ['1234 1 1234', '1235 1234 1234', '1236 1234 1236'].join('\n'),
    );
    const child = fakeChild(1234);
    const tracked = new ProcessRegistry()
      .reserve()
      .attach(child, { ownsProcessTree: true });
    const killSpy = vi.spyOn(process, 'kill').mockReturnValue(true);

    tracked.killSync();

    expect(mockSpawnSync).toHaveBeenCalledWith(
      PS,
      ['-A', '-o', 'pid=,ppid=,pgid=,state=,nlwp='],
      expect.objectContaining({ encoding: 'utf8', timeout: 2_000 }),
    );
    expect(killSpy).toHaveBeenCalledWith(-1236, 'SIGKILL');
    expect(killSpy).toHaveBeenCalledWith(-1234, 'SIGKILL');
    expect(child.kill).not.toHaveBeenCalled();
  });

  // 【補足】registry.killAllSync() は複数の子プロセスに対して同期 ps を 1 回だけ実行し、その結果を共有する
  // こと（同期処理はイベントループを止めるので回数を抑える）、その後の個別の killSync() でも ps を
  // 再実行しないことを確認する。
  it('shares one synchronous snapshot across registry force-kills', () => {
    setPlatform('linux');
    setSyncProcessTable(
      ['1234 1 1234', '1236 1234 1236', '2234 1 2234'].join('\n'),
    );
    const registry = new ProcessRegistry();
    const first = registry
      .reserve()
      .attach(fakeChild(1234), { ownsProcessTree: true });
    registry.reserve().attach(fakeChild(2234), { ownsProcessTree: true });
    const killSpy = vi.spyOn(process, 'kill').mockReturnValue(true);

    registry.killAllSync();
    first.killSync();

    expect(mockSpawnSync).toHaveBeenCalledTimes(1);
    expect(killSpy).toHaveBeenCalledWith(-1236, 'SIGKILL');
    expect(killSpy).toHaveBeenCalledWith(-1234, 'SIGKILL');
    expect(killSpy).toHaveBeenCalledWith(-2234, 'SIGKILL');
  });

  // 【補足】terminate() の途中でルートが終了した後でも、killAllSync() は（同期 ps を実行せずに）既知の
  // グループへ SIGKILL を送れること、つまり終了済みのルートの追跡情報がまだレジストリに残っていることを確認する。
  it('keeps an exited root reachable by registry synchronous teardown', async () => {
    vi.useFakeTimers();
    setPlatform('linux');
    setAsyncProcessTable(['1234 1 1234', '1236 1234 1236'].join('\n'));
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    const tracked = registry.reserve().attach(child, { ownsProcessTree: true });
    const aliveGroups = new Set([1234, 1236]);
    const killSpy = mockGroupKills(aliveGroups, (group, signal) => {
      if (signal === 'SIGKILL') aliveGroups.delete(group);
    });

    const terminating = tracked.terminate();
    await vi.advanceTimersByTimeAsync(0);
    child.emit('exit', 0, null);

    registry.killAllSync();
    await vi.advanceTimersByTimeAsync(50);
    await terminating;

    expect(mockSpawnSync).not.toHaveBeenCalled();
    expect(killSpy).toHaveBeenCalledWith(-1236, 'SIGKILL');
    expect(killSpy).toHaveBeenCalledWith(-1234, 'SIGKILL');
    expect(registry.activeProcessCount).toBe(0);
  });

  // 【補足】同期スナップショットでルート 1234 がグループリーダーでない（pgid が 999）場合、グループ宛ての
  // kill は無関係なプロセスを巻き込む恐れがあるため一切行わず、直接の子への SIGKILL だけにすることを確認する。
  it('rejects a non-leader root in the shared synchronous snapshot', () => {
    setPlatform('linux');
    setSyncProcessTable(['1234 1 999', '1236 1234 1236'].join('\n'));
    const registry = new ProcessRegistry();
    const child = fakeChild(1234);
    registry.reserve().attach(child, { ownsProcessTree: true });
    const killSpy = vi.spyOn(process, 'kill').mockReturnValue(true);

    registry.killAllSync();

    expect(killSpy).not.toHaveBeenCalledWith(-1234, expect.anything());
    expect(killSpy).not.toHaveBeenCalledWith(-999, expect.anything());
    expect(killSpy).not.toHaveBeenCalledWith(-1236, expect.anything());
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  // 【補足】グループへのシグナル送信が EPERM で失敗した場合、直接の子（ルート）に SIGTERM を送る
  // フォールバックを行い、それでも「could not send SIGTERM」として失敗を報告することを確認する。
  it('falls back to the direct root when its POSIX group signal fails', async () => {
    setPlatform('linux');
    setAsyncProcessTable('1234 1 1234');
    const child = fakeChild(1234);
    vi.mocked(child.kill).mockImplementation(() => {
      child.emit('exit', 0, null);
      return true;
    });
    vi.spyOn(process, 'kill').mockImplementation(((
      _pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      if (signal === 0) throw errno('ESRCH');
      throw errno('EPERM');
    }) as typeof process.kill);
    const tracked = new ProcessRegistry()
      .reserve()
      .attach(child, { ownsProcessTree: true });

    await expect(tracked.terminate()).rejects.toThrow('could not send SIGTERM');
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  // 【補足】ps が使えない・空出力・解析不能・出力が上限で切り詰められた、の各ケースでは、ルートの
  // グループだけで終了処理を続けた上で、「process-tree snapshot failed」として失敗を報告することを確認する
  // （子孫を把握しきれなかったことを隠さない）。`$name` はテスト名にオブジェクトの name を埋め込む書式。
  it.each([
    { name: 'unavailable command', error: errno('ENOENT'), stdout: '' },
    { name: 'empty output', error: null, stdout: '' },
    { name: 'malformed output', error: null, stdout: 'not a process table' },
    {
      name: 'truncated output',
      error: errno('ERR_CHILD_PROCESS_STDIO_MAXBUFFER'),
      stdout: '1234 1 1234 S',
    },
  ])(
    'rejects an unverified snapshot ($name) after the root-group fallback',
    async ({ error, stdout }) => {
      setPlatform('linux');
      mockExecFile.mockImplementation((...args: unknown[]) => {
        const callback = args[3] as StringExecCallback;
        callback(error, stdout, '');
        return new EventEmitter();
      });
      const child = fakeChild(1234);
      let rootAlive = true;
      vi.spyOn(process, 'kill').mockImplementation(((
        _pid: number,
        signal?: NodeJS.Signals | number,
      ) => {
        if (signal === 0) {
          if (!rootAlive) throw errno('ESRCH');
          return true;
        }
        if (signal === 'SIGTERM') {
          rootAlive = false;
          child.emit('exit', 0, null);
        }
        return true;
      }) as typeof process.kill);
      const tracked = new ProcessRegistry()
        .reserve()
        .attach(child, { ownsProcessTree: true });

      await expect(tracked.terminate()).rejects.toThrow(
        'process-tree snapshot failed',
      );
    },
  );

  // 【補足】非同期スナップショットでもルートがグループリーダーでなければ、グループ宛ての kill を行わず
  // 直接の子に SIGTERM を送り、「was not an isolated process-group leader」で失敗することを確認する。
  it('does not trust a tree snapshot when the root is not its group leader', async () => {
    setPlatform('linux');
    setAsyncProcessTable(['1234 1 999', '1236 1234 1236'].join('\n'));
    const child = fakeChild(1234);
    vi.mocked(child.kill).mockImplementation(() => {
      child.emit('exit', 0, null);
      return true;
    });
    const killSpy = vi.spyOn(process, 'kill').mockReturnValue(true);
    const tracked = new ProcessRegistry()
      .reserve()
      .attach(child, { ownsProcessTree: true });

    await expect(tracked.terminate()).rejects.toThrow(
      'was not an isolated process-group leader',
    );
    expect(killSpy).not.toHaveBeenCalledWith(-1234, expect.anything());
    expect(killSpy).not.toHaveBeenCalledWith(-999, expect.anything());
    expect(killSpy).not.toHaveBeenCalledWith(-1236, expect.anything());
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  // 【補足】非同期 ps の実行中に killSync()（同期の強制終了）が割り込んだ場合、同期 ps の結果で SIGKILL を
  // 送り、その後に届いた非同期 ps の結果（PID 再利用などで内容が変わっている可能性がある）は信用しない
  // （グループ 7777 を殺さない、SIGTERM も送らない）ことを確認する。
  it('does not trust an in-flight snapshot after synchronous escalation', async () => {
    setPlatform('linux');
    let finishSnapshot: StringExecCallback | undefined;
    mockExecFile.mockImplementation((...args: unknown[]) => {
      finishSnapshot = args[3] as StringExecCallback;
      return new EventEmitter();
    });
    setSyncProcessTable(['1234 1 1234', '1236 1234 1236'].join('\n'));
    const child = fakeChild(1234);
    const aliveGroups = new Set([1234, 1236]);
    const killSpy = mockGroupKills(aliveGroups, (group, signal) => {
      if (signal === 'SIGKILL') {
        aliveGroups.delete(group);
        if (group === 1234) child.emit('exit', null, 'SIGKILL');
      }
    });
    const tracked = new ProcessRegistry()
      .reserve()
      .attach(child, { ownsProcessTree: true });
    const terminating = tracked.terminate().catch((error: unknown) => error);

    tracked.killSync();
    finishSnapshot?.(null, ['1234 1 1234', '7776 1234 7777'].join('\n'), '');
    await terminating;

    expect(killSpy).not.toHaveBeenCalledWith(expect.any(Number), 'SIGTERM');
    expect(killSpy).not.toHaveBeenCalledWith(-7777, 'SIGKILL');
    expect(killSpy).toHaveBeenCalledWith(-1236, 'SIGKILL');
    expect(killSpy).toHaveBeenCalledWith(-1234, 'SIGKILL');
  });

  // 【補足】Windows では、絶対パスの taskkill.exe を /f /t /pid で実行してツリーごと終了させ、
  // child.kill は使わないことを確認する。
  it('uses the absolute Windows taskkill path for asynchronous teardown', async () => {
    setPlatform('win32');
    const child = fakeChild(1234);
    mockExecFile.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as StringExecCallback;
      callback(null, '', '');
      child.emit('exit', 0, null);
      return new EventEmitter();
    });
    const tracked = new ProcessRegistry()
      .reserve()
      .attach(child, { ownsProcessTree: true });

    await tracked.terminate();

    expect(mockExecFile).toHaveBeenCalledWith(
      TASKKILL,
      ['/f', '/t', '/pid', '1234'],
      expect.objectContaining({ windowsHide: true, timeout: 2_000 }),
      expect.any(Function),
    );
    expect(child.kill).not.toHaveBeenCalled();
  });

  // 【補足】taskkill が失敗したら直接の子を SIGKILL し、「process-tree cleanup failed」として報告することを確認する。
  it('falls back to the direct child when Windows taskkill fails', async () => {
    setPlatform('win32');
    const child = fakeChild(1234);
    mockExecFile.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as StringExecCallback;
      callback(errno('EACCES'), '', '');
      return new EventEmitter();
    });
    vi.mocked(child.kill).mockImplementation(() => {
      child.emit('exit', null, 'SIGKILL');
      return true;
    });
    const tracked = new ProcessRegistry()
      .reserve()
      .attach(child, { ownsProcessTree: true });

    await expect(tracked.terminate()).rejects.toThrow(
      'process-tree cleanup failed',
    );
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  // 【補足】同期版でも taskkill を（1 回だけ）試し、失敗（status: 1）したら直接の子を SIGKILL すること、
  // 2 回目の killSync() では taskkill を再実行しないことを確認する。
  it('uses synchronous Windows taskkill before the direct fallback', () => {
    setPlatform('win32');
    mockSpawnSync.mockReturnValue({
      error: undefined,
      status: 1,
      stderr: '',
      stdout: '',
    });
    const child = fakeChild(1234);
    const tracked = new ProcessRegistry()
      .reserve()
      .attach(child, { ownsProcessTree: true });

    tracked.killSync();
    tracked.killSync();

    expect(mockSpawnSync).toHaveBeenCalledOnce();
    expect(mockSpawnSync).toHaveBeenCalledWith(
      TASKKILL,
      ['/f', '/t', '/pid', '1234'],
      expect.objectContaining({ windowsHide: true, timeout: 2_000 }),
    );
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });
});
