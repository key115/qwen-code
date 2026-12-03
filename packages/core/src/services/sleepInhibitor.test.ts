/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { acquireSleepInhibitor, SleepInhibitor } from './sleepInhibitor.js';
import { PassThrough } from 'node:stream';

// 【補足】このファイルの役割: sleepInhibitor.ts（長時間処理中に OS のスリープを抑止する仕組み）の単体テスト。
// 本物のプロセスは起動せず、SleepInhibitor のコンストラクタに偽の spawn・logger・platform・env を注入して
// （依存性注入）、以下を検証する:
// - Linux では最初に `systemd-inhibit --help` を実行して --no-ask-password 対応を調べ、その後で本体を起動する
// - 参照カウント: 複数回 acquire しても子プロセスは 1 つで、最後の release で kill される
// - SSH 経由のヘッドレス環境ではスキップ、macOS/Windows では別コマンドを使う
// - 起動失敗・kill 失敗・予期しない終了が起きても例外を投げず（fail open）、本来の処理を止めない

// 【補足】偽の spawn に注入する障害の指定。テストごとに必要なものだけを設定する。
interface Faults {
  /** Every `spawn` call throws this. （spawn の呼び出しが毎回この例外を投げる） */
  spawnError?: Error;
  /** The inhibitor child's `kill()` throws this. （抑止用子プロセスの `kill()` がこの例外を投げる） */
  killError?: Error;
  /** A failed spawn (e.g. ENOENT) leaves the child without a pid. （spawn 失敗時（ENOENT など）は子プロセスに pid が無い状態になる） */
  pidless?: boolean;
}

// 【補足】抑止用の常駐子プロセス（systemd-inhibit / caffeinate 等）の偽物を作る。
// killed は getter で、kill() が成功した後だけ true になる。kill はスパイなので呼び出し回数を検証できる。
function createChild({ killError, pidless }: Faults): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  let killed = false;
  Object.defineProperty(child, 'killed', {
    get: () => killed,
  });
  // `pid` is readonly on ChildProcess, so define it rather than assign.
  // ChildProcess の `pid` は読み取り専用（readonly）なので、代入ではなく defineProperty で定義する。
  Object.defineProperty(child, 'pid', { value: pidless ? undefined : 4242 });
  child.kill = vi.fn(() => {
    if (killError) throw killError;
    killed = true;
    return true;
  });
  return child;
}

// 【補足】`systemd-inhibit --help` の実行を模擬する偽プロセス。queueMicrotask（現在の同期処理が終わった直後に
// 実行される）で help の出力を stdout に書き、'close' を発火する。SleepInhibitor はこの出力に
// --no-ask-password が含まれるかを見て、本体起動時の引数を決める。
function createHelpChild(output: string): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.defineProperty(child, 'stdout', { value: stdout });
  Object.defineProperty(child, 'stderr', { value: stderr });
  Object.defineProperty(child, 'pid', { value: 9999 });
  Object.defineProperty(child, 'killed', { value: false });
  child.kill = vi.fn(() => true);
  queueMicrotask(() => {
    stdout.write(output);
    stdout.end();
    child.emit('close', 0, null);
  });
  return child;
}

// 【補足】コマンドが見つからない（ENOENT）場合を模擬する偽プロセス。pid は無く、次のマイクロタスクで 'error' を発火する。
function createErrorChild(): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  Object.defineProperty(child, 'pid', { value: undefined });
  Object.defineProperty(child, 'killed', { value: false });
  child.kill = vi.fn(() => true);
  queueMicrotask(() => child.emit('error', new Error('ENOENT')));
  return child;
}

// 【補足】テスト用の SleepInhibitor 一式を組み立てる。
// - platform/env: 対象 OS と環境変数（SSH 判定や子プロセスに渡す環境変数の検証用）
// - noAskPasswordSupported: --help 出力に --no-ask-password を含める(true)/含めない(false)/
//   --help 自体が ENOENT で失敗する(null)
// - faults: 偽 spawn に注入する障害
// 偽 spawn は `--help` 呼び出しならヘルプ用プロセス、それ以外なら抑止用プロセスを返し、後者を children に記録する。
// 戻り値の children[0] が最初に起動された抑止プロセスになる。
function createHarness(
  platform: NodeJS.Platform = 'linux',
  env: NodeJS.ProcessEnv = {},
  noAskPasswordSupported: boolean | null = true,
  faults: Faults = {},
) {
  const children: ChildProcess[] = [];
  const helpOutput = noAskPasswordSupported
    ? 'systemd-inhibit [OPTIONS...] COMMAND ...\n\n  --no-ask-password    Do not attempt interactive authorization\n'
    : 'systemd-inhibit [OPTIONS...] COMMAND ...\n\n  --what=WHAT          Operations to inhibit\n';
  const spawn = vi.fn(
    (command: string, args: string[], _options?: SpawnOptions) => {
      if (faults.spawnError) throw faults.spawnError;
      if (command === 'systemd-inhibit' && args[0] === '--help') {
        if (noAskPasswordSupported === null) {
          return createErrorChild();
        }
        return createHelpChild(helpOutput);
      }
      const child = createChild(faults);
      children.push(child);
      return child;
    },
  );
  const logger = {
    debug: vi.fn(),
    warn: vi.fn(),
  };
  const inhibitor = new SleepInhibitor({ platform, env, spawn, logger });
  return { children, inhibitor, logger, spawn };
}

describe('SleepInhibitor', () => {
  // 【補足】Linux の基本フロー（参照カウント）の検証。
  // 1. acquire を 2 回呼んでも、同期的に起動されるのは --help の確認だけ。
  // 2. 確認完了後（非同期）に systemd-inhibit 本体が 1 回だけ、sleep 抑止・block モードで起動される。
  //    --why には最初の acquire の理由が入り、stdio: 'ignore'（入出力を使わない）、windowsHide で起動。
  // 3. 1 回目の release では kill されず、2 回目（最後）の release で kill される。
  it('starts systemd-inhibit on linux and stops it after the final release', async () => {
    const { children, inhibitor, spawn } = createHarness('linux');

    const first = inhibitor.acquire('working');
    const second = inhibitor.acquire('working again');

    // Initially only the --help probe is spawned
    // 最初は --help による確認（probe）だけが起動される
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0]![0]).toBe('systemd-inhibit');
    expect(spawn.mock.calls[0]![1]).toEqual(['--help']);

    // After probe completes, the real inhibitor spawns
    // 確認が終わった後に、本来の抑止プロセスが起動される（vi.waitFor は条件が満たされるまで繰り返し待つ）
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    expect(spawn).toHaveBeenCalledWith(
      'systemd-inhibit',
      [
        '--no-ask-password',
        '--what=sleep',
        '--who=Qwen Code',
        '--why=working',
        '--mode=block',
        'sleep',
        'infinity',
      ],
      expect.objectContaining({
        env: expect.any(Object),
        stdio: 'ignore',
        windowsHide: true,
      }),
    );
    expect(inhibitor.getActiveCount()).toBe(2);

    first.release();
    expect(children[0]!.kill).not.toHaveBeenCalled();
    expect(inhibitor.isRunning()).toBe(true);

    second.release();
    expect(children[0]!.kill).toHaveBeenCalledTimes(1);
    expect(inhibitor.getActiveCount()).toBe(0);
    expect(inhibitor.isRunning()).toBe(false);
  });

  // 【補足】SSH 接続（SSH_CONNECTION あり）かつ画面なし（DISPLAY なし）の Linux は「リモートサーバー上で動いている」
  // とみなし、スリープ抑止を行わない（sleepInhibitor.ts の isHeadlessSshSession() 参照）。
  // ただし参照カウントは通常どおり増減し、スキップのログは 1 回だけ出ることを確認する。
  it('skips systemd-inhibit for headless SSH sessions on Linux', () => {
    const { inhibitor, logger, spawn } = createHarness('linux', {
      SSH_CONNECTION: '10.0.0.1 55555 10.0.0.2 22',
    });

    const first = inhibitor.acquire('working over SSH');
    const second = inhibitor.acquire('more SSH work');

    expect(spawn).not.toHaveBeenCalled();
    expect(inhibitor.isRunning()).toBe(false);
    expect(inhibitor.getActiveCount()).toBe(2);
    expect(logger.debug).toHaveBeenCalledWith(
      'Sleep inhibition skipped for headless SSH session.',
    );
    expect(logger.debug).toHaveBeenCalledTimes(1);

    first.release();
    second.release();
    expect(inhibitor.getActiveCount()).toBe(0);
  });

  // 【補足】SSH でも DISPLAY（X11 転送などの表示サーバー）がある場合はヘッドレスではないので起動する。
  it('starts systemd-inhibit for SSH sessions with a display server', async () => {
    const { inhibitor, spawn } = createHarness('linux', {
      SSH_TTY: '/dev/pts/3',
      DISPLAY: ':10',
    });

    const handle = inhibitor.acquire('forwarded display work');

    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    expect(spawn).toHaveBeenCalledWith(
      'systemd-inhibit',
      expect.arrayContaining(['--what=sleep']),
      expect.any(Object),
    );
    handle.release();
  });

  // 【補足】SSH ではないローカルのヘッドレス（DISPLAY なし）環境では起動する。スキップは SSH の場合だけ。
  it('starts systemd-inhibit for local headless Linux sessions', async () => {
    const { inhibitor, spawn } = createHarness('linux');

    const handle = inhibitor.acquire('local headless work');

    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    expect(spawn).toHaveBeenCalledWith(
      'systemd-inhibit',
      expect.arrayContaining(['--what=sleep']),
      expect.any(Object),
    );
    handle.release();
  });

  // 【補足】子プロセスに渡す環境変数は「許可リストで選んだもの」だけ。systemd-inhibit が D-Bus に
  // 接続するのに必要な DBUS_SESSION_BUS_ADDRESS は渡し、無関係な変数（秘密情報かもしれない）は渡さない。
  // spawn.mock.calls[1] は 2 回目の spawn（本体起動）の引数、[2] はその第 3 引数（SpawnOptions）。
  it('forwards a curated environment instead of an empty env', async () => {
    const { inhibitor, spawn } = createHarness('linux', {
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      SOME_UNRELATED_SECRET: 'secret',
    });

    const handle = inhibitor.acquire();
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    const env = spawn.mock.calls[1]![2]!.env as NodeJS.ProcessEnv;
    // D-Bus address required by systemd-inhibit must be forwarded.
    // systemd-inhibit が必要とする D-Bus のアドレスは引き継がれなければならない。
    expect(env['DBUS_SESSION_BUS_ADDRESS']).toBe(
      'unix:path=/run/user/1000/bus',
    );
    // Arbitrary parent env vars must NOT be forwarded.
    // 親プロセスの任意の環境変数は引き継いではならない。
    expect(env).not.toHaveProperty('SOME_UNRELATED_SECRET');
    handle.release();
  });

  // 【補足】macOS は `caffeinate -is`（アイドルスリープとシステムスリープを抑止）、Windows は PowerShell で
  // Win32 API の SetThreadExecutionState を呼ぶスクリプトを使う。これらは --help の確認がないので同期的に起動される。
  // `as const` で配列の各要素をリテラル型に固定し、platform 引数の型（NodeJS.Platform）に合わせている。
  it.each([
    ['uses caffeinate on macOS', 'darwin', 'caffeinate', ['-is']],
    [
      'uses a PowerShell SetThreadExecutionState helper on Windows',
      'win32',
      'powershell.exe',
      expect.arrayContaining([
        expect.stringContaining('SetThreadExecutionState'),
      ]),
    ],
  ] as const)('%s', (_title, platform, command, args) => {
    const { inhibitor, spawn } = createHarness(platform);

    const handle = inhibitor.acquire();

    expect(spawn).toHaveBeenCalledWith(command, args, expect.any(Object));
    handle.release();
  });

  // 【補足】同じハンドルで release を 2 回呼んでも、参照カウントが負にならず kill も 1 回だけであること。
  // 呼び出し側が finally などで二重に release しても安全であることの保証。
  it('ignores duplicate releases', async () => {
    const { children, inhibitor } = createHarness('linux');

    const handle = inhibitor.acquire();
    await vi.waitFor(() => expect(inhibitor.isRunning()).toBe(true));
    handle.release();
    handle.release();

    expect(inhibitor.getActiveCount()).toBe(0);
    expect(children[0]!.kill).toHaveBeenCalledTimes(1);
  });

  // 【補足】fail open（失敗しても本来の処理は続行する）の検証。spawn が同期的に例外を投げても acquire/release は
  // 例外を投げず、debug ログを残すだけ。スリープ抑止は補助機能なので、これが原因でエージェントを止めてはいけない。
  it('fails open when spawning throws', () => {
    const { inhibitor, logger } = createHarness('linux', {}, true, {
      spawnError: new Error('missing command'),
    });

    const handle = inhibitor.acquire();

    expect(() => handle.release()).not.toThrow();
    expect(logger.debug).toHaveBeenCalledWith(
      'Failed to spawn sleep inhibitor: missing command',
    );
    expect(inhibitor.getActiveCount()).toBe(0);
  });

  // 【補足】起動後に子プロセスが非同期の 'error' イベント（権限不足 EPERM 等）を出した場合、
  // 実行中フラグを下ろしてログに残すこと（'error' を購読していないと Node は例外としてプロセスを落とす）。
  it('handles async error events from the spawned child', async () => {
    const { children, inhibitor, logger } = createHarness('linux');

    const handle = inhibitor.acquire();
    await vi.waitFor(() => expect(children).toHaveLength(1));
    children[0]!.emit('error', new Error('EPERM'));

    expect(inhibitor.isRunning()).toBe(false);
    expect(logger.debug).toHaveBeenCalledWith(
      'Failed to start sleep inhibitor: EPERM',
    );
    handle.release();
  });

  // 【補足】抑止プロセスが使用中に勝手に終了した場合、ログを残して停止状態になり、次の acquire で
  // 再起動される（spawn が 3 回目＝ --help + 1 本目 + 2 本目）ことを確認する。
  it('restarts after an unexpected exit when acquired again', async () => {
    const { children, inhibitor, logger, spawn } = createHarness('linux');

    const first = inhibitor.acquire('initial work');
    await vi.waitFor(() => expect(children).toHaveLength(1));
    children[0]!.emit('exit', 1, null);

    expect(inhibitor.isRunning()).toBe(false);
    expect(logger.debug).toHaveBeenCalledWith(
      'Sleep inhibitor exited while active: code=1 signal=null',
    );

    const second = inhibitor.acquire('more work');
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(3));
    expect(inhibitor.isRunning()).toBe(true);

    first.release();
    second.release();
  });

  // 【補足】acquireSleepInhibitor(config) は設定で明示的に有効化されていなければ何もしないハンドルを返す。
  // 設定値が false の場合に加え、getter 自体が存在しない config（古い/テスト用の Config）でも落ちないことを確認する。
  // `{} as {...}` は空オブジェクトを型アサーションで無理やりその型に見せかける書き方（Java のキャストに近いが実行時検査はない）。
  it('returns a no-op handle when config does not explicitly enable it', () => {
    const disabled = acquireSleepInhibitor({
      getPreventSystemSleepEnabled: () => false,
    });
    const missingGetter = acquireSleepInhibitor(
      {} as {
        getPreventSystemSleepEnabled: () => boolean;
      },
    );

    expect(() => disabled.release()).not.toThrow();
    expect(() => missingGetter.release()).not.toThrow();
  });

  // 【補足】dispose()（プロセス終了時などの後始末）は、未 release のハンドルが残っていても子プロセスを kill し、
  // 参照カウントを 0 に戻す。2 回呼んでも安全（冪等）であることを確認する。
  it('dispose kills the active child, resets state, and is idempotent', async () => {
    const { children, inhibitor } = createHarness('linux');

    inhibitor.acquire('work');
    inhibitor.acquire('more work');
    await vi.waitFor(() => expect(inhibitor.isRunning()).toBe(true));
    expect(inhibitor.getActiveCount()).toBe(2);

    inhibitor.dispose();
    expect(children[0]!.kill).toHaveBeenCalledTimes(1);
    expect(inhibitor.getActiveCount()).toBe(0);
    expect(inhibitor.isRunning()).toBe(false);

    // Second dispose is a no-op and must not throw or re-kill.
    // 2 回目の dispose は何もしない。例外を投げたり、再度 kill したりしてはならない。
    expect(() => inhibitor.dispose()).not.toThrow();
    expect(children[0]!.kill).toHaveBeenCalledTimes(1);
  });

  // 【補足】release 時に kill() が例外（ESRCH: 対象プロセスが既に存在しない等）を投げても、呼び出し元に
  // 伝播させず warn ログに留め、参照カウントは 0 に戻すこと。
  it('does not propagate when child.kill() throws during release', async () => {
    const { children, inhibitor, logger } = createHarness('linux', {}, true, {
      killError: new Error('ESRCH'),
    });

    const handle = inhibitor.acquire();
    await vi.waitFor(() => expect(children).toHaveLength(1));
    expect(() => handle.release()).not.toThrow();
    expect(logger.warn).toHaveBeenCalledWith(
      'Failed to stop sleep inhibitor: ESRCH',
    );
    expect(inhibitor.getActiveCount()).toBe(0);
  });

  it('does not kill a child whose spawn failed (no pid)', async () => {
    // Mimics the container sandbox: `systemd-inhibit` is absent, so spawn fails
    // with ENOENT on the next tick and the child never gets a pid. `kill()` on a
    // pidless child (here via the synchronous release before the error event)
    // would SIGTERM the caller's own process group and abort the run.
    //
    // 日本語
    // コンテナのサンドボックス環境を模擬する: `systemd-inhibit` が存在しないため、spawn は次のティックで
    // ENOENT として失敗し、子プロセスには pid が付かない。pid の無い子プロセスに対して `kill()` を呼ぶと
    // （ここでは error イベントより前に同期的に release した場合）、呼び出し元自身のプロセスグループに
    // SIGTERM が送られ、実行全体が中断してしまう。
    // 【補足】ここでは --help の確認も失敗させ（null）、さらに本体の子プロセスも pid なしにしている。
    // kill が一度も呼ばれないことが、エージェント自身を巻き込んで落とさないことの保証になる。
    const { children, inhibitor, spawn } = createHarness('linux', {}, null, {
      pidless: true,
    });

    const handle = inhibitor.acquire('executing tool');
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));

    handle.release();

    expect(children[0]!.kill).not.toHaveBeenCalled();
    expect(inhibitor.getActiveCount()).toBe(0);
    expect(inhibitor.isRunning()).toBe(false);
  });

  // 【補足】古い（既に新しいものに置き換わった）子プロセスから遅れて 'error' が届いても、現在の子プロセスの
  // 状態に影響しないこと。イベントハンドラが「自分が今の子プロセスか」を確認していないと、
  // 正常に動いている 2 本目が停止扱いになってしまう。
  it('ignores a late error event from an already-replaced child', async () => {
    const { children, inhibitor, logger, spawn } = createHarness('linux');

    const first = inhibitor.acquire();
    await vi.waitFor(() => expect(children).toHaveLength(1));
    // First child exits, so this.child is cleared and a re-acquire respawns.
    // 1 本目の子プロセスが終了するので this.child がクリアされ、再度 acquire すると起動し直される。
    children[0]!.emit('exit', 0, null);
    const second = inhibitor.acquire();
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(3));
    expect(inhibitor.isRunning()).toBe(true);

    logger.debug.mockClear();
    // A late error from the stale first child must be ignored: it must not
    // flip spawnFailedForCurrentRun nor clear the current (second) child.
    // 古い 1 本目から遅れて届いたエラーは無視されなければならない: spawnFailedForCurrentRun を
    // 切り替えたり、現在の（2 本目の）子プロセスをクリアしたりしてはならない。
    children[0]!.emit('error', new Error('ESRCH'));
    expect(logger.debug).not.toHaveBeenCalledWith(
      'Failed to start sleep inhibitor: ESRCH',
    );
    expect(inhibitor.isRunning()).toBe(true);

    first.release();
    second.release();
  });

  // 【補足】未対応 OS（FreeBSD 等）では何も起動せず、「未対応」のログは最初の 1 回だけ出す（ラッチ＝一度立てたら
  // 戻さないフラグ）。acquire のたびにログが出てうるさくならないようにするため。
  it('latches on an unsupported platform so it only checks once', () => {
    const { inhibitor, logger, spawn } = createHarness(
      'freebsd' as NodeJS.Platform,
    );

    const first = inhibitor.acquire();
    const second = inhibitor.acquire();

    expect(spawn).not.toHaveBeenCalled();
    expect(inhibitor.isRunning()).toBe(false);
    expect(
      logger.debug.mock.calls.filter((call) =>
        String(call[0]).includes('unsupported on platform'),
      ),
    ).toHaveLength(1);

    first.release();
    second.release();
  });

  // 【補足】--why=（抑止理由。`systemd-inhibit --list` 等で他ユーザーにも見える）に渡す文字列の無害化。
  // NUL や改行などの制御文字を除去し、長さを 120 文字以内に切り詰めることを確認する。
  it('sanitizes the systemd-inhibit reason (strips control chars, caps length)', async () => {
    const { inhibitor, spawn } = createHarness('linux');

    const handle = inhibitor.acquire(`run\x00 tool\n${'x'.repeat(200)}`);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    const args = spawn.mock.calls[1]![1] as string[];
    const why = args.find((arg) => arg.startsWith('--why='))!;

    // eslint-disable-next-line no-control-regex
    expect(why).not.toMatch(/[\x00-\x1f\x7f]/);
    expect(why.length).toBeLessThanOrEqual('--why='.length + 120);

    handle.release();
  });

  // 【補足】--no-ask-password（認可が必要なときに対話的なパスワード入力を求めない）は、--help 出力に
  // 含まれる場合だけ付ける。古い systemd は未知のオプションでエラーになるため、事前に確認している。
  // --help が失敗した場合（null）も付けない。'$label' はオブジェクト形式の it.each でテスト名にプロパティを埋め込む記法。
  it.each([
    {
      support: true,
      expected: true,
      label: 'includes --no-ask-password when supported',
    },
    {
      support: false,
      expected: false,
      label: 'omits --no-ask-password when not supported',
    },
    {
      support: null,
      expected: false,
      label: 'omits --no-ask-password when unavailable',
    },
  ])('$label', async ({ support, expected }) => {
    const { inhibitor, spawn } = createHarness('linux', {}, support);

    const handle = inhibitor.acquire('working');
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    const args = spawn.mock.calls[1]![1] as string[];

    if (expected) {
      expect(args[0]).toBe('--no-ask-password');
    } else {
      expect(args).not.toContain('--no-ask-password');
    }
    expect(args).toContain('--what=sleep');

    handle.release();
  });

  // 【補足】「使用中に抑止プロセスが終了した」ログの重複抑制（exitedWhileActiveLogged フラグ）の検証。
  // 環境の問題で抑止プロセスが何度も即終了するとき、毎回ログを出さないようにする。
  describe('exitedWhileActiveLogged dedup latch', () => {
    // 【補足】参照カウントが 0 にならないまま再起動→再度終了しても、ログは 1 回だけ。
    it('logs exit-while-active exactly once per active run', async () => {
      const { children, inhibitor, logger } = createHarness('linux');

      const first = inhibitor.acquire('work');
      await vi.waitFor(() => expect(children).toHaveLength(1));
      children[0]!.emit('exit', 1, null);

      expect(logger.debug).toHaveBeenCalledWith(
        'Sleep inhibitor exited while active: code=1 signal=null',
      );

      const second = inhibitor.acquire('more work');
      await vi.waitFor(() => expect(children).toHaveLength(2));
      children[1]!.emit('exit', 1, null);

      // The latch prevents logging the exit message a second time.
      // ラッチ（一度立つと戻らないフラグ）により、終了メッセージが 2 回目に記録されることはない。
      expect(
        logger.debug.mock.calls.filter((call) =>
          String(call[0]).includes('Sleep inhibitor exited while active:'),
        ),
      ).toHaveLength(1);

      first.release();
      second.release();
    });

    // 【補足】全ハンドルが release されて参照カウントが 0 になればフラグはリセットされ、
    // 次の使用期間（run）で再び終了ログが 1 回出せることを確認する。
    it('resets the latch after all handles are released', async () => {
      const { children, inhibitor, logger } = createHarness('linux');

      const first = inhibitor.acquire('work');
      await vi.waitFor(() => expect(children).toHaveLength(1));
      children[0]!.emit('exit', 1, null);

      expect(logger.debug).toHaveBeenCalledWith(
        'Sleep inhibitor exited while active: code=1 signal=null',
      );

      // Release all handles → activeCount drops to 0 → latch resets.
      // 全ハンドルを release → activeCount が 0 になる → ラッチがリセットされる。
      first.release();
      logger.debug.mockClear();

      const second = inhibitor.acquire('new work');
      await vi.waitFor(() => expect(children).toHaveLength(2));
      children[1]!.emit('exit', 2, null);

      expect(logger.debug).toHaveBeenCalledWith(
        'Sleep inhibitor exited while active: code=2 signal=null',
      );

      second.release();
    });
  });
});
