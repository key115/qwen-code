/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcess } from 'node:child_process';

// 【補足】このファイルの役割: QwenDaemonProcess（qwenDaemonProcess.ts）のユニットテスト。
// QwenDaemonProcess は `qwen serve`（HTTP デーモン）を子プロセスとして起動・管理するクラスで、
// webview/providers/WebViewProvider.ts で拡張全体に 1 つだけ作られる。
// ここでは主に「デーモン終了をいつリスナーへ通知するか」を検証する:
//   - 稼働中のデーモンが落ちた → exit リスナーへ通知（UI が再接続などを行う）
//   - ワークスペース切り替えで意図的に kill した旧デーモン → 通知しない（クラッシュではない）
//     代わりに superseded リスナー（置き換えられた通知）を呼ぶ
//   - dispose() で終了させた → どちらも通知しない
// 本物のプロセスは起動せず、node:child_process の spawn をモックして偽の子プロセスを返す。

// 【補足】spawn のモック。vi.hoisted で作るので、巻き上げられる vi.mock ファクトリから参照できる。
const spawnMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', () => ({ spawn: spawnMock }));

import { QwenDaemonProcess } from './qwenDaemonProcess.js';

type Listener = (...args: unknown[]) => void;

// 【補足】テスト用の偽の子プロセス。process は QwenDaemonProcess に渡す ChildProcess 互換オブジェクト、
// emitStdout / emitExit はテストから「標準出力にデータが来た」「プロセスが終了した」を発生させる操作、
// listenerCount は登録中のイベントリスナー数を調べる（リスナーの外し忘れ検出用）。
interface FakeChild {
  process: ChildProcess;
  kill: ReturnType<typeof vi.fn>;
  emitStdout: (text: string) => void;
  emitExit: (code: number, signal: string | null) => void;
  listenerCount: (key: string) => number;
}

// 【補足】Node.js の EventEmitter を簡易的に再現した偽の子プロセスを作る。
// イベント名ごとにコールバック配列を Map で保持し、stdout/stderr のイベントは
// "stdout:data" のように接頭辞付きのキーで区別する。
// emit 時に `[...配列]` でコピーしてから回すのは、コールバック内で removeListener されても
// ループ中の配列が変化しないようにするため。
function createFakeChild(): FakeChild {
  const listeners = new Map<string, Listener[]>();
  const on = (key: string, callback: Listener) => {
    const list = listeners.get(key) ?? [];
    list.push(callback);
    listeners.set(key, list);
  };
  const removeListener = (key: string, callback: Listener) => {
    const list = listeners.get(key);
    if (!list) return;
    listeners.set(
      key,
      list.filter((entry) => entry !== callback),
    );
  };
  const kill = vi.fn();
  return {
    kill,
    process: {
      stdout: {
        on: (event: string, cb: Listener) => on(`stdout:${event}`, cb),
        removeListener: (event: string, cb: Listener) =>
          removeListener(`stdout:${event}`, cb),
      },
      stderr: {
        on: (event: string, cb: Listener) => on(`stderr:${event}`, cb),
        removeListener: (event: string, cb: Listener) =>
          removeListener(`stderr:${event}`, cb),
      },
      once: (event: string, cb: Listener) => on(event, cb),
      kill,
      exitCode: null,
    } as unknown as ChildProcess,
    emitStdout(text: string) {
      for (const callback of [...(listeners.get('stdout:data') ?? [])]) {
        callback(Buffer.from(text));
      }
    },
    emitExit(code: number, signal: string | null) {
      for (const callback of [...(listeners.get('exit') ?? [])]) {
        callback(code, signal);
      }
    },
    listenerCount(key: string) {
      return listeners.get(key)?.length ?? 0;
    },
  };
}

// 【補足】デーモンの起動を完了させるヘルパー。start() は子プロセスが
// "qwen serve listening on http://127.0.0.1:<port>" を標準出力へ書くまで待つので、
// その行を偽の stdout に流してから start() の Promise を await する。
async function settle(
  daemon: QwenDaemonProcess,
  child: FakeChild,
  workspace: string,
  port: number,
): Promise<void> {
  const start = daemon.start('/cli.js', workspace);
  child.emitStdout(`qwen serve listening on http://127.0.0.1:${port}\n`);
  await start;
}

describe('QwenDaemonProcess exit notification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】ワークスペース A で起動 → B で start() すると A の子プロセスは kill され B が起動する。
  // その後 A が終了しても exit リスナーは呼ばれず、B（稼働中）が終了したときだけ呼ばれることを確認する。
  // spawnMock.mockReturnValueOnce を連ねると、1 回目の spawn は childA、2 回目は childB を返す。
  it('does not report the exit of a child superseded by a workspace switch', async () => {
    const childA = createFakeChild();
    const childB = createFakeChild();
    spawnMock
      .mockReturnValueOnce(childA.process)
      .mockReturnValueOnce(childB.process);

    const daemon = new QwenDaemonProcess();
    const onExit = vi.fn();
    daemon.addExitListener(onExit);

    await settle(daemon, childA, '/workspace-a', 4101);

    // A multi-root window opening a chat against another root respawns the
    // daemon and kills the first child; that child's later exit is not a
    // crash of the live daemon.
    //
    // 日本語
    // マルチルートのウィンドウで別のルートに対してチャットを開くと、デーモンを起動し直し、
    // 最初の子プロセスは kill される。その子プロセスが後から終了しても、
    // それは稼働中のデーモンのクラッシュではない。
    const startB = daemon.start('/cli.js', '/workspace-b');
    childB.emitStdout('qwen serve listening on http://127.0.0.1:4102\n');
    await startB;

    expect(childA.kill).toHaveBeenCalled();
    childA.emitExit(0, 'SIGTERM');
    expect(onExit).not.toHaveBeenCalled();

    // The live daemon dying is still reported.
    // （稼働中のデーモンが落ちた場合は、引き続き通知される）
    childB.emitExit(1, null);
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  // 【補足】exit リスナーは複数登録でき、稼働中のデーモンが落ちたら全員に 1 回ずつ通知される。
  it('notifies every registered listener when the live daemon exits', async () => {
    const childA = createFakeChild();
    spawnMock.mockReturnValueOnce(childA.process);

    const daemon = new QwenDaemonProcess();
    const first = vi.fn();
    const second = vi.fn();
    daemon.addExitListener(first);
    daemon.addExitListener(second);

    await settle(daemon, childA, '/workspace-a', 4101);
    childA.emitExit(1, null);

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  // 【補足】addExitListener() が返すハンドルの dispose() で登録解除した後は通知されない。
  // 解除が効かないと、閉じた Webview パネルなどに通知が届き続けメモリリークや誤動作になる。
  it('does not notify listeners whose subscription was disposed', async () => {
    const childA = createFakeChild();
    spawnMock.mockReturnValueOnce(childA.process);

    const daemon = new QwenDaemonProcess();
    const onExit = vi.fn();
    const handle = daemon.addExitListener(onExit);

    await settle(daemon, childA, '/workspace-a', 4101);
    handle.dispose();
    childA.emitExit(1, null);

    expect(onExit).not.toHaveBeenCalled();
  });

  // 【補足】拡張の終了時など dispose() で意図的に止めた場合は、異常終了として通知しない。
  it('does not report the exit of a child killed by dispose()', async () => {
    const childA = createFakeChild();
    spawnMock.mockReturnValueOnce(childA.process);

    const daemon = new QwenDaemonProcess();
    const onExit = vi.fn();
    daemon.addExitListener(onExit);

    await settle(daemon, childA, '/workspace-a', 4101);

    daemon.dispose();
    childA.emitExit(0, 'SIGTERM');

    expect(onExit).not.toHaveBeenCalled();
  });

  // 【補足】ワークスペース切り替え時には、旧デーモンに接続していた利用者へ
  // superseded リスナーで「旧ランタイムはもう無い」と伝える。新しい start() を呼んだ時点
  // （B の起動完了を待つ前）で 1 回だけ呼ばれ、旧デーモンの終了で重ねて呼ばれないことを確認する。
  it('notifies superseded listeners when a workspace switch replaces the live daemon', async () => {
    const childA = createFakeChild();
    const childB = createFakeChild();
    spawnMock
      .mockReturnValueOnce(childA.process)
      .mockReturnValueOnce(childB.process);

    const daemon = new QwenDaemonProcess();
    const onExit = vi.fn();
    const onSuperseded = vi.fn();
    daemon.addExitListener(onExit);
    daemon.addSupersededListener(onSuperseded);

    await settle(daemon, childA, '/workspace-a', 4101);

    // The switch must tell hosts still bound to the old runtime that it is
    // gone — the suppressed exit notification never reaches them.
    //
    // 日本語
    // 切り替え時には、まだ旧ランタイムに紐づいているホスト（接続側）へ、それが
    // 無くなったことを伝えなければならない。旧デーモンの exit 通知は抑止されるので、
    // それだけではホストに届かないからである。
    const startB = daemon.start('/cli.js', '/workspace-b');
    expect(onSuperseded).toHaveBeenCalledTimes(1);

    childB.emitStdout('qwen serve listening on http://127.0.0.1:4102\n');
    await startB;

    childA.emitExit(0, 'SIGTERM');
    expect(onExit).not.toHaveBeenCalled();
    expect(onSuperseded).toHaveBeenCalledTimes(1);
  });

  // 【補足】dispose() は置き換え（supersede）ではないので superseded リスナーも呼ばない。
  it('does not treat dispose() as a supersede', async () => {
    const childA = createFakeChild();
    spawnMock.mockReturnValueOnce(childA.process);

    const daemon = new QwenDaemonProcess();
    const onSuperseded = vi.fn();
    daemon.addSupersededListener(onSuperseded);

    await settle(daemon, childA, '/workspace-a', 4101);
    daemon.dispose();

    expect(onSuperseded).not.toHaveBeenCalled();
  });

  it('stops retaining daemon output once startup settles', async () => {
    const childA = createFakeChild();
    spawnMock.mockReturnValueOnce(childA.process);

    const daemon = new QwenDaemonProcess();
    await settle(daemon, childA, '/workspace-a', 4101);

    // The daemon logs continuously for the whole IDE session; keeping the
    // data handlers attached would retain every byte in the extension host.
    //
    // 日本語
    // デーモンは IDE を使っている間ずっとログを出し続ける。data ハンドラーを
    // 付けたままにすると、その全バイトを拡張ホスト（extension host）のメモリに保持し続けてしまう。
    // 【補足】そのため起動完了（待ち受け URL を検出）後は stdout/stderr の data リスナーを
    // 外していることを、リスナー数 0 で確認する。
    expect(childA.listenerCount('stdout:data')).toBe(0);
    expect(childA.listenerCount('stderr:data')).toBe(0);
  });
});
