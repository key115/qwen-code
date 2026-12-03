/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: detachedProcessGuard.ts のガードプロセスの「ライフサイクル管理」の単体テスト。
// 実プロセスを使う detachedProcessGuard.test.ts と違い、ここでは node:child_process の spawn をモック化し、
// ガードプロセスを EventEmitter ベースの偽オブジェクト（createGuard）で表す。これにより
// 'exit' / 'close' / 'error' などのイベントを任意のタイミングで発火させ、次の点を決定的に検証できる:
//   - いつガードを起動するか（明示的に有効化された場合だけ、1 つを使い回す、Windows では起動しない）
//   - 停止（stop）と回収待ち（drain）の挙動。ガードが終了しない場合の SIGKILL へのエスカレーション
//   - ガードが異常終了した後の再起動方針（イベントコールバック内で即再起動せず、次のタスク時に遅延再起動）
//   - Electron / Bun バイナリなど実行環境ごとの起動方法
// process.platform は読み取り専用プロパティのため、Object.defineProperty で一時的に書き換え、afterEach で元に戻す。
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  enableDetachedProcessGuard,
  prepareDetachedProcessGuard,
  guardDetachedProcess,
  stopDetachedProcessGuard,
  drainDetachedProcessGuard,
} from './detachedProcessGuard.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
vi.mock('../utils/runLogger.js', () => ({ runLogger: { warn: vi.fn() } }));

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const electron = Object.getOwnPropertyDescriptor(process.versions, 'electron');
let child: ChildProcess;
const children: ChildProcess[] = [];

// 【補足】偽のガードプロセスを作る。stdin の write / end / unref は呼び出し記録用のモック関数。
// Object.assign(new EventEmitter(), {...}) で「イベントを発火できるオブジェクト」に必要なプロパティを足している。
function createGuard(): ChildProcess {
  const input = Object.assign(new EventEmitter(), {
    write: vi.fn(),
    end: vi.fn(),
    unref: vi.fn(),
    destroyed: false,
    writableEnded: false,
  });
  const instance = Object.assign(new EventEmitter(), {
    stdin: input,
    unref: vi.fn(),
    kill: vi.fn(),
  }) as unknown as ChildProcess;
  children.push(instance);
  return instance;
}

// 【補足】既定では POSIX 環境（darwin）として振る舞わせ、spawn は毎回同じ偽ガード child を返す。
// afterEach では drain を開始し、作った全偽ガードに 'exit' を発火させて回収を完了させてから、
// タイマー・環境変数・グローバル・platform / electron の書き換えをすべて元に戻す
// （モジュール内の状態がテスト間で持ち越されないようにするため）。
beforeEach(() => {
  Object.defineProperty(process, 'platform', {
    configurable: true,
    value: 'darwin',
  });
  child = createGuard();
  vi.mocked(spawn).mockReset();
  vi.mocked(spawn).mockReturnValue(child);
});

afterEach(async () => {
  const closing = drainDetachedProcessGuard();
  for (const instance of children.splice(0)) instance.emit('exit', 0, null);
  await Promise.resolve(closing).catch(() => {});
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  Object.defineProperty(process, 'platform', platform);
  if (electron) Object.defineProperty(process.versions, 'electron', electron);
  else delete process.versions['electron'];
});

// 【補足】stop はガードの stdin を閉じる（＝ガードに回収を指示する）だけで、タイマーを作らない。
// タイマーが残ると Node のイベントループが終われず、CLI の終了が遅れてしまうため。
it('soft stop closes stdin without starting referenced reaping timers', () => {
  vi.useFakeTimers();
  enableDetachedProcessGuard();
  prepareDetachedProcessGuard();
  expect(stopDetachedProcessGuard()).toBeUndefined();
  expect(child.stdin!.end).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

// 【補足】drain（Worker スレッド上で動くホストの終了処理用）は、ガードが 'exit' するまで完了しない。
// 2 回呼んでも同じ Promise を返す（多重に待ち処理を作らない）ことも確認する。
// `await Promise.resolve()` はマイクロタスクを 1 回進めて、まだ完了していないことを確かめるための待ち。
it('waits for guard exit before completing normal Worker shutdown', async () => {
  enableDetachedProcessGuard();
  prepareDetachedProcessGuard();
  let completed = false;
  const closing = drainDetachedProcessGuard();
  expect(drainDetachedProcessGuard()).toBe(closing);
  void closing.then(() => {
    completed = true;
  });
  await Promise.resolve();
  expect(completed).toBe(false);
  child.emit('exit', 0, null);
  await closing;
  expect(completed).toBe(true);
});

// 【補足】登録用パイプが壊れて（EPIPE）差し替えられた古いガードも、プロセス自体はまだ生きている可能性がある。
// drain は新しいガードだけでなく古いガードの exit も待つことを確認する（現在の参照を外しただけでは回収済みにならない）。
it('still waits for a replaced guard whose registration pipe failed', async () => {
  enableDetachedProcessGuard();
  prepareDetachedProcessGuard();
  child.stdin!.emit('error', new Error('EPIPE'));
  const replacement = createGuard();
  vi.mocked(spawn).mockReturnValue(replacement);
  prepareDetachedProcessGuard();
  let completed = false;
  const closing = drainDetachedProcessGuard().then(() => {
    completed = true;
  });
  replacement.emit('exit', 0, null);
  await Promise.resolve();
  expect(completed).toBe(false);
  child.emit('exit', 0, null);
  await closing;
});

// 【補足】ガードが 1 秒以内に終了しなければ SIGKILL を送る（エスカレーション）。
// ただし kill を送っただけでは完了とせず、実際の 'exit' イベントを待ってから drain が完了することを確認する。
// vi.useFakeTimers() と advanceTimersByTimeAsync で、実時間を待たずに 1 秒経過させている。
it('escalates a stuck guard and waits for the real exit event', async () => {
  vi.useFakeTimers();
  Object.assign(child, { pid: 123 });
  enableDetachedProcessGuard();
  prepareDetachedProcessGuard();
  let completed = false;
  const closing = drainDetachedProcessGuard().then(() => {
    completed = true;
  });
  await vi.advanceTimersByTimeAsync(1000);
  expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  expect(completed).toBe(false);
  child.emit('exit', null, 'SIGKILL');
  await closing;
  vi.useRealTimers();
});

// 【補足】SIGKILL 後さらに 1 秒（計 2 秒）待っても exit が来なければ、drain はエラーで reject する。
// 終了処理が永遠に止まらないよう待ち時間に上限（bounded）を設けている。
it('rejects bounded shutdown when kill never produces an exit event', async () => {
  vi.useFakeTimers();
  Object.assign(child, { pid: 123 });
  enableDetachedProcessGuard();
  prepareDetachedProcessGuard();
  const closing = drainDetachedProcessGuard();
  const rejected = closing.catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(2000);
  expect(await rejected).toMatchObject({
    message: 'Process guard did not exit after SIGKILL',
  });
  // The process can still deliver a late exit after the bounded failure.
  // 上限時間で失敗した後でも、プロセスから遅れて exit が届くことはあり得る（届いても問題ないことを確認）。
  child.emit('exit', null, 'SIGKILL');
  vi.useRealTimers();
});

// 【補足】起動タイミングの検証:
//   - enable していなければ prepare しても起動しない
//   - enable しただけでは起動しない（不要なプロセスを作らない）
//   - prepare を 2 回呼んでもガードは 1 つだけ（使い回す）
//   - タスク登録はガードの stdin に "+<PID>\n" を書く
it('does not spawn on opt-in or without opt-in, and reuses one guard for tasks', () => {
  prepareDetachedProcessGuard();
  expect(spawn).not.toHaveBeenCalled();
  enableDetachedProcessGuard();
  enableDetachedProcessGuard();
  expect(spawn).not.toHaveBeenCalled();
  prepareDetachedProcessGuard();
  prepareDetachedProcessGuard();
  expect(spawn).toHaveBeenCalledOnce();
  const task = Object.assign(new EventEmitter(), { pid: 123 });
  guardDetachedProcess(task as ChildProcess);
  expect(child.stdin!.write).toHaveBeenCalledWith('+123\n');
});

// 【補足】ガードは「タスクを起動する直前（prepare）」にだけ作る。起動済みタスクの登録時に後から作ることはしない
// （ガードを後から作ると、その間に親が死んだ場合の保護が抜け落ちるため、作る時点を一箇所に限定している）。
it('does not lazily create a guard after a task has already spawned', () => {
  enableDetachedProcessGuard();
  guardDetachedProcess(
    Object.assign(new EventEmitter(), { pid: 123 }) as ChildProcess,
  );
  expect(spawn).not.toHaveBeenCalled();
});

// 【補足】stop 後は prepare しても再起動しない（終了処理中に新たなガードを作らない）。
// stop の 2 回目は何もしない（stdin.end は 1 回のみ）。再度 enable すれば新しいガードを起動できる。
it('disables late preparation on stop, and permits a new explicit opt-in', () => {
  enableDetachedProcessGuard();
  prepareDetachedProcessGuard();
  stopDetachedProcessGuard();
  stopDetachedProcessGuard();
  expect(child.stdin!.end).toHaveBeenCalledOnce();
  prepareDetachedProcessGuard();
  expect(spawn).toHaveBeenCalledOnce();
  enableDetachedProcessGuard();
  prepareDetachedProcessGuard();
  expect(spawn).toHaveBeenCalledTimes(2);
});

// 【補足】Windows には POSIX のプロセスグループ（負の PID への kill）が無いため、ガードを起動しない。
it('does not spawn on Windows', () => {
  Object.defineProperty(process, 'platform', {
    configurable: true,
    value: 'win32',
  });
  enableDetachedProcessGuard();
  prepareDetachedProcessGuard();
  expect(spawn).not.toHaveBeenCalled();
});

// 【補足】Electron（VS Code 拡張など）上で動く場合、process.execPath は Electron 本体を指す。
// ELECTRON_RUN_AS_NODE=1 を付けて「Node として」起動させないと GUI アプリが起動してしまう。
// 継承した '0' を上書きしつつ、他の環境変数（QWEN_GUARD_ENV_TEST）は保持されることを確認する。
it('launches Electron in Node mode while preserving inherited environment', () => {
  Object.defineProperty(process.versions, 'electron', {
    configurable: true,
    value: 'test',
  });
  vi.stubEnv('ELECTRON_RUN_AS_NODE', '0');
  vi.stubEnv('QWEN_GUARD_ENV_TEST', 'preserved');
  enableDetachedProcessGuard();
  prepareDetachedProcessGuard();
  expect(spawn).toHaveBeenCalledWith(
    process.execPath,
    ['--eval', expect.any(String)],
    expect.objectContaining({
      windowsHide: true,
      env: expect.objectContaining({
        ELECTRON_RUN_AS_NODE: '1',
        QWEN_GUARD_ENV_TEST: 'preserved',
      }),
    }),
  );
});

// 【補足】Electron 外でも、親から引き継いだ ELECTRON_RUN_AS_NODE=1 は削除せずそのまま渡す。
it('preserves an inherited Electron Node-mode flag outside Electron', () => {
  delete process.versions['electron'];
  vi.stubEnv('ELECTRON_RUN_AS_NODE', '1');
  enableDetachedProcessGuard();
  prepareDetachedProcessGuard();
  expect(spawn).toHaveBeenCalledWith(
    process.execPath,
    expect.any(Array),
    expect.objectContaining({
      env: expect.objectContaining({ ELECTRON_RUN_AS_NODE: '1' }),
    }),
  );
});

// 【補足】Bun で単一バイナリにコンパイルされた CLI（Bun.main が '/$bunfs/' で始まる）は --eval を使えないため、
// 専用の隠しオプション --internal-process-guard でガードとして起動する。
it('uses the internal entry for a compiled Bun binary', () => {
  vi.stubGlobal('Bun', { main: '/$bunfs/root/qwen' });
  enableDetachedProcessGuard();
  prepareDetachedProcessGuard();
  expect(spawn).toHaveBeenCalledWith(
    process.execPath,
    ['--internal-process-guard'],
    expect.any(Object),
  );
});

// 【補足】ガードの障害パターン 4 種と、それを偽ガードに発生させる failGuard。
//   spawn-error: 起動失敗（EAGAIN）/ exit・close: 予期しない終了 / pipe-error: 登録パイプの破損（EPIPE）
// `as const` で配列をリテラル型の読み取り専用タプルにし、`(typeof faults)[number]` でその要素のユニオン型を得ている。
const faults = ['spawn-error', 'exit', 'close', 'pipe-error'] as const;
type GuardFault = (typeof faults)[number];
function failGuard(instance: ChildProcess, fault: GuardFault): void {
  if (fault === 'pipe-error') {
    instance.stdin!.emit(
      'error',
      Object.assign(new Error('broken pipe'), { code: 'EPIPE' }),
    );
  } else if (fault === 'spawn-error') {
    instance.emit(
      'error',
      Object.assign(new Error('resource unavailable'), { code: 'EAGAIN' }),
    );
  } else {
    instance.emit(fault, 1, null);
  }
}

// 【補足】障害が起きても、イベントコールバック内で即座に再起動はしない（再起動ループの防止）。
// 次のタスクの prepare 時に初めて新しいガードを起動し、そのタスクは新ガードにだけ登録されることを確認する。
it.each(faults)(
  'retries only on the next task after %s and registers it with the replacement',
  (fault) => {
    const replacement = createGuard();
    enableDetachedProcessGuard();
    prepareDetachedProcessGuard();
    failGuard(child, fault);
    expect(spawn).toHaveBeenCalledOnce(); // No eager restart loop. （即時の再起動ループはしない）
    vi.mocked(spawn).mockReturnValue(replacement);
    prepareDetachedProcessGuard();
    expect(spawn).toHaveBeenCalledTimes(2);
    const task = Object.assign(new EventEmitter(), { pid: 456 });
    guardDetachedProcess(task as ChildProcess);
    expect(replacement.stdin!.write).toHaveBeenCalledExactlyOnceWith('+456\n');
    expect(child.stdin!.write).not.toHaveBeenCalled();
  },
);

it.each(faults)(
  // 【補足】新ガードに差し替わった後で古いガードから遅れてイベントが届いても、
  // 新ガードの参照を外したり余計に再起動したりしない（spawn は 2 回のまま）ことを確認する。
  'ignores late %s from the old guard after a replacement starts',
  (fault) => {
    enableDetachedProcessGuard();
    prepareDetachedProcessGuard();
    failGuard(child, 'spawn-error');
    const replacement = createGuard();
    vi.mocked(spawn).mockReturnValue(replacement);
    prepareDetachedProcessGuard();
    failGuard(child, fault);
    prepareDetachedProcessGuard();
    expect(spawn).toHaveBeenCalledTimes(2);
    guardDetachedProcess(
      Object.assign(new EventEmitter(), { pid: 789 }) as ChildProcess,
    );
    expect(replacement.stdin!.write).toHaveBeenCalledExactlyOnceWith('+789\n');
  },
);

// 【補足】stop 後に障害イベントが来ても再起動しない。
it.each(faults)('does not restart on %s after stop', (fault) => {
  enableDetachedProcessGuard();
  prepareDetachedProcessGuard();
  stopDetachedProcessGuard();
  failGuard(child, fault);
  prepareDetachedProcessGuard();
  expect(spawn).toHaveBeenCalledOnce();
});

// 【補足】spawn が同期的に例外を投げた場合、例外は呼び出し側へ伝わるが、内部状態は壊れず次回は再試行できる。
it('can retry after a synchronous spawn exception', () => {
  enableDetachedProcessGuard();
  vi.mocked(spawn).mockImplementationOnce(() => {
    throw new Error('spawn threw');
  });
  expect(prepareDetachedProcessGuard).toThrow('spawn threw');
  prepareDetachedProcessGuard();
  expect(spawn).toHaveBeenCalledTimes(2);
});

// 【補足】古いガードに登録したタスク（PID 123）の close 通知（"-123"）は、元のパイプにだけ送られ、
// 新ガードには書き込まれない（新ガードは自分の登録 "+456" だけを受け取る）ことを確認する。
// 新ガードが知らない PID の通知を受けて誤動作するのを防ぐ。
it('keeps old task close notifications on the original registration pipe', () => {
  enableDetachedProcessGuard();
  prepareDetachedProcessGuard();
  const oldTask = Object.assign(new EventEmitter(), { pid: 123 });
  guardDetachedProcess(oldTask as ChildProcess);
  failGuard(child, 'pipe-error');
  const replacement = createGuard();
  vi.mocked(spawn).mockReturnValue(replacement);
  prepareDetachedProcessGuard();
  guardDetachedProcess(
    Object.assign(new EventEmitter(), { pid: 456 }) as ChildProcess,
  );
  oldTask.emit('close');
  expect(replacement.stdin!.write).toHaveBeenCalledExactlyOnceWith('+456\n');
});
