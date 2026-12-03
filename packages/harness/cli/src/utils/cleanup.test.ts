/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { registerExitCancellation } from './cleanup.js';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

// 【補足】このファイルの役割: cleanup.ts（CLI 終了時の後片付けパイプライン）のテスト。cleanup.ts は
// 次のような順序で終了処理を行い、最後にプロセスを止める（gracefulExit → exitOrKill）:
//   1. 初期化処理のキャンセル、各セッションの実行中処理のキャンセル（registerExitCancellation）
//   2. セッションの後始末（drain）を最大 SESSION_DRAIN_TIMEOUT_MS 待つ
//   3. 標準入力の読み捨て → 実行中の子プロセス（シェル等）の終了を上限付きで待つ
//   4. 同期クリーンアップ → SessionEnd フック（ユーザー設定のフック）と通常クリーンアップを同時に開始
//   5. 登録された Config を破棄 → 最後にアプリ共有コンポーネント（disposeApp）を 1 回だけ破棄
// さらにシグナル（SIGINT/SIGTERM/SIGHUP）や端末切断（TTY チェック）からの終了も扱う。
// 終了処理の不具合は「CLI が終了しない」「フックが実行されない」「終了コードが変わる」といった
// 利用者に直接見える問題になるため、順序・タイムアウト・二重実行防止を細かく検証している。
//
// 【補足】モックの意図:
//   - node:worker_threads の isMainThread を差し替え、メインスレッド / Worker スレッドの両方の挙動を試す
//   - core はプロセスガード（切り離した子プロセスの監視）やロガー、実行管理サービスだけの軽いモックにする

const threadHost = vi.hoisted(() => ({ isMainThread: true }));
vi.mock('node:worker_threads', () => threadHost);

vi.mock('@qwen-code/core', () => ({
  stopDetachedProcessGuard: vi.fn(),
  drainDetachedProcessGuard: vi.fn(),
  runLogger: { warn: vi.fn() },
  ExitCodes: { SUCCESS: 0, FATAL_CANCELLATION_ERROR: 130 },
  SessionEndReason: { Clear: 'clear', Other: 'other' },
  sessionLogger: { setExitContext: vi.fn(), event: vi.fn() },
  ExecutionLifecycleService: {
    terminateAll: vi.fn().mockResolvedValue(undefined),
  },
}));

import {
  registerApplicationLifecycle,
  registerCleanup,
  registerSessionEndCleanup,
  registerExitConfig,
  unregisterExitConfig,
  runExitCleanup,
  gracefulExit,
  runExitCleanupWithTimeout,
  registerSyncCleanup,
  runSyncCleanup,
  resetCleanupForTesting,
  setupSignalHandlers,
  setupTtyCheck,
  SESSION_DRAIN_TIMEOUT_MS,
  getExitCleanupTimeoutMs,
} from './cleanup.js';
import {
  ExecutionLifecycleService,
  SessionEndReason,
  sessionLogger,
  stopDetachedProcessGuard,
  drainDetachedProcessGuard,
  runLogger,
} from '@qwen-code/core';

describe('cleanup', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    threadHost.isMainThread = true;
    vi.mocked(stopDetachedProcessGuard).mockReturnValue(undefined);
    vi.mocked(drainDetachedProcessGuard).mockResolvedValue(undefined);
    vi.mocked(ExecutionLifecycleService.terminateAll).mockResolvedValue(
      undefined,
    );
    // 【補足】cleanup.ts はモジュール内の変数（登録済み関数や「終了処理中」フラグ）で状態を持つので、
    // テストごとに resetCleanupForTesting() で初期化している。
    resetCleanupForTesting();
  });

  // Any test below that arms fake timers must not leak them into the next
  // one: a failed assertion skips the test-local restore, which would turn a
  // single failure into a cascade of timeouts.
  // 以下のテストが使う模擬タイマーを次のテストに残さない。
  // 検証に失敗すると各テスト内の復元処理が飛ばされ、１件の失敗が
  // 連続したタイムアウトになるため。
  afterEach(() => {
    vi.useRealTimers();
  });

  it('awaits guard reaping only in a Worker', async () => {
    // 【補足】Worker スレッドで動く場合だけ、切り離した子プロセスのガードが終了する（reaping = 回収）まで
    // 待ってから後片付けを完了することを確認。resolve を外に持ち出した Promise で「まだ終わっていない」状態を作り、
    // guardExited() を呼ぶまで finished が false のままであることを見る。
    // `let guardExited!: () => void;` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
    threadHost.isMainThread = false;
    let guardExited!: () => void;
    vi.mocked(drainDetachedProcessGuard).mockReturnValue(
      new Promise<void>((resolve) => {
        guardExited = resolve;
      }),
    );
    let finished = false;
    const closing = runExitCleanup().then(() => {
      finished = true;
    });
    await vi.waitFor(() =>
      expect(drainDetachedProcessGuard).toHaveBeenCalledOnce(),
    );
    expect(finished).toBe(false);
    guardExited();
    await closing;
    expect(finished).toBe(true);
  });

  it.each([0, 130])(
    'preserves exit code %i when Worker reaping fails',
    // 【補足】Worker で子プロセスの回収が失敗しても、指定した終了コード（0 / 130）がすべての
    // process.exit 呼び出しで保たれ、失敗が警告ログに記録されることを確認する。
    // process.exit は例外を投げるスパイに置き換え、本当に終了しないようにしている。
    async (code) => {
      threadHost.isMainThread = false;
      const oldExitCode = process.exitCode;
      vi.mocked(drainDetachedProcessGuard).mockRejectedValue(
        new Error('guard did not exit'),
      );
      const stopped = new Error('process exited');
      const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
        throw stopped;
      });
      try {
        const closing = gracefulExit(code).catch((error: unknown) => error);
        expect(await closing).toBe(stopped);
        // A Worker retries process.exit twice when a reaping failure leaves the
        // first attempt unmet, so the exit code is preserved across attempts.
        // 子プロセスの回収に失敗して最初の終了要求が実行されなかった場合、Worker は
        // process.exit を２回試みる。どちらでも同じ終了コードを使う。
        expect(exit).toHaveBeenCalledTimes(3);
        expect(exit).toHaveBeenCalledWith(code);
        expect(runLogger.warn).toHaveBeenCalledWith(
          '[cleanup] child reaping failed',
          expect.objectContaining({ child: 'guard' }),
        );
      } finally {
        exit.mockRestore();
        process.exitCode = oldExitCode;
      }
    },
  );

  it('does not start child draining in main-thread CLI, ACP or Daemon cleanup', async () => {
    // 【補足】メインスレッド（通常の CLI、ACP、Daemon）ではガードを停止するだけで、回収待ち（drain）はしない。
    vi.mocked(drainDetachedProcessGuard).mockReturnValue(Promise.resolve());
    await runExitCleanup();
    expect(stopDetachedProcessGuard).toHaveBeenCalledOnce();
    expect(drainDetachedProcessGuard).not.toHaveBeenCalled();
  });

  it('先取消初始化，保留共享服务供 SessionEnd 使用，最后只释放一次', async () => {
    // 【補足】テスト名の訳:「まず初期化をキャンセルし、共有サービスは SessionEnd のために残しておき、
    // 最後に 1 回だけ解放する」。実行順序が cancel → SessionEnd → Config 破棄 → framework（共有部品の破棄）
    // になること、SessionEnd や Config 破棄の時点では共有サービスがまだ生きていること、
    // runExitCleanup() を 2 回呼んでも同じ Promise が返る（二重実行しない）ことを確認する。
    const order: string[] = [];
    const abort = new AbortController();
    let sharedAlive = true;
    const dispose = vi.fn(async () => {
      order.push('framework');
      sharedAlive = false;
    });
    registerApplicationLifecycle({
      cancelInitialization: () => {
        order.push('cancel');
        abort.abort();
      },
      dispose,
    });
    registerSessionEndCleanup(async () => {
      expect(abort.signal.aborted).toBe(true);
      expect(sharedAlive).toBe(true);
      order.push('SessionEnd');
    });
    registerExitConfig({
      dispose: async () => {
        expect(sharedAlive).toBe(true);
        order.push('Config');
      },
    } as never);
    const closing = runExitCleanup();
    expect(runExitCleanup()).toBe(closing);
    await closing;
    expect(order).toEqual(['cancel', 'SessionEnd', 'Config', 'framework']);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('should run a registered synchronous function', async () => {
    const cleanupFn = vi.fn();
    registerCleanup(cleanupFn);

    await runExitCleanup();

    expect(cleanupFn).toHaveBeenCalledTimes(1);
  });

  it('does not retain cleanup for a project that has already been replaced', async () => {
    // 【補足】registerCleanup() は登録解除関数を返す。プロジェクトを切り替えて解除した古い後片付けは、
    // 終了時に実行されないことを確認する。
    const previousProject = vi.fn();
    const currentProject = vi.fn();
    const unregister = registerCleanup(previousProject);
    unregister();
    registerCleanup(currentProject);
    await runExitCleanup();
    expect(previousProject).not.toHaveBeenCalled();
    expect(currentProject).toHaveBeenCalled();
  });

  it('should run a registered asynchronous function', async () => {
    const cleanupFn = vi.fn().mockResolvedValue(undefined);
    registerCleanup(cleanupFn);

    await runExitCleanup();

    expect(cleanupFn).toHaveBeenCalledTimes(1);
  });

  it('should run multiple registered functions', async () => {
    const syncFn = vi.fn();
    const asyncFn = vi.fn().mockResolvedValue(undefined);

    registerCleanup(syncFn);
    registerCleanup(asyncFn);

    await runExitCleanup();

    expect(syncFn).toHaveBeenCalledTimes(1);
    expect(asyncFn).toHaveBeenCalledTimes(1);
  });

  it('starts SessionEnd without waiting for a slow general cleanup', async () => {
    // 【補足】通常の後片付けが終わらない（Promise が解決しない）状態でも、SessionEnd フックは同時に
    // 開始されることを確認。順番に待つと、遅い後片付けがフックの持ち時間を食いつぶしてしまうため。
    let finishGeneralCleanup!: () => void;
    const generalCleanup = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishGeneralCleanup = resolve;
        }),
    );
    const sessionEndCleanup = vi.fn().mockResolvedValue(undefined);
    registerCleanup(generalCleanup);
    registerSessionEndCleanup(sessionEndCleanup);

    const cleanup = runExitCleanup();

    await vi.waitFor(() => {
      expect(generalCleanup).toHaveBeenCalledTimes(1);
      expect(sessionEndCleanup).toHaveBeenCalledTimes(1);
      expect(sessionEndCleanup).toHaveBeenCalledWith('other');
    });

    finishGeneralCleanup();
    await cleanup;
  });

  it('passes the requested reason to SessionEnd cleanup', async () => {
    // 【補足】終了理由（例: /clear による Clear）が SessionEnd フックにそのまま渡ることを確認。
    const sessionEndCleanup = vi.fn().mockResolvedValue(undefined);
    registerSessionEndCleanup(sessionEndCleanup);

    await runExitCleanup({ sessionEndReason: SessionEndReason.Clear });

    expect(sessionEndCleanup).toHaveBeenCalledWith(SessionEndReason.Clear);
  });

  it('should share one in-flight cleanup across concurrent callers', async () => {
    // 【補足】単一実行（single-flight）の確認。後片付けの実行中に別の呼び出し（例: SIGTERM 受信）が来ても、
    // 新しく実行せず同じ Promise を返す。後片付け関数が 2 回実行されると、二重解放などの不具合になる。
    let finishCleanup!: () => void;
    const cleanupFn = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishCleanup = resolve;
        }),
    );
    registerCleanup(cleanupFn);

    const firstCleanup = runExitCleanup({
      exitCode: 0,
      exitReason: 'natural_end',
    });
    await vi.waitFor(() => {
      expect(cleanupFn).toHaveBeenCalledTimes(1);
    });

    const secondCleanup = runExitCleanup({
      exitCode: 143,
      exitReason: 'signal_term',
    });

    expect(secondCleanup).toBe(firstCleanup);
    expect(cleanupFn).toHaveBeenCalledTimes(1);

    finishCleanup();
    await Promise.all([firstCleanup, secondCleanup]);
    expect(cleanupFn).toHaveBeenCalledTimes(1);
  });

  it('waits for active executions to terminate before registered cleanup', async () => {
    // 【補足】実行中のシェルコマンド等（ExecutionLifecycleService が管理）の終了を待ってから、
    // 登録された後片付けを実行する。子プロセスが使っているリソースを先に片付けないため。
    let finishTermination!: () => void;
    vi.mocked(ExecutionLifecycleService.terminateAll).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishTermination = resolve;
        }),
    );
    const cleanupFn = vi.fn();
    registerCleanup(cleanupFn);

    const cleanupPromise = runExitCleanup();
    await vi.waitFor(() => {
      expect(ExecutionLifecycleService.terminateAll).toHaveBeenCalledTimes(1);
    });
    expect(cleanupFn).not.toHaveBeenCalled();

    finishTermination();
    await cleanupPromise;
    expect(cleanupFn).toHaveBeenCalledTimes(1);
  });

  it('starts SessionEnd after the execution termination grace period', async () => {
    // 【補足】子プロセスの終了が永遠に終わらなくても、猶予時間（2 秒 = EXECUTION_TERMINATION_TIMEOUT_MS）が
    // 過ぎれば SessionEnd を開始する。1999ms ではまだ呼ばれず、2000ms で呼ばれることを偽タイマーで確認する。
    vi.useFakeTimers();
    vi.mocked(ExecutionLifecycleService.terminateAll).mockImplementation(
      () =>
        new Promise<void>(() => {
          /* never resolves */
          // 完了しない Promise
        }),
    );
    const sessionEndCleanup = vi.fn().mockResolvedValue(undefined);
    registerSessionEndCleanup(sessionEndCleanup);

    const cleanup = runExitCleanup();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(sessionEndCleanup).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await cleanup;
    expect(sessionEndCleanup).toHaveBeenCalledTimes(1);
  });

  it('should terminate executions after draining stdin and before other cleanup', async () => {
    // 【補足】順序の確認: 標準入力の読み捨て（drain）→ 子プロセス終了（terminateAll）→ 同期クリーンアップ →
    // 通常クリーンアップ。stdin.resume() の呼び出しを 'drain' として記録しており、それが 2 回あることも
    // 期待値に含めている（drainStdin() 以外の経路でも resume されるため【推測】）。
    const callOrder: string[] = [];

    // Cleanup function
    // 後片付け用の関数。
    registerCleanup(() => {
      callOrder.push('cleanup');
    });

    // Sync cleanup function (e.g. setRawMode(false))
    // 同期的な後片付け関数（例 setRawMode(false)）。
    registerSyncCleanup(() => {
      callOrder.push('sync');
    });
    vi.mocked(ExecutionLifecycleService.terminateAll).mockImplementation(
      async () => {
        callOrder.push('terminateAll');
      },
    );

    // Mock stdin.resume to track drainStdin
    // drainStdin の呼び出しを確認するため stdin.resume をモックにする。
    const originalResume = process.stdin.resume;
    process.stdin.resume = vi.fn().mockImplementation(() => {
      callOrder.push('drain');
      return process.stdin;
    });

    // Mock stdin properties for drainStdin
    // drainStdin 用に stdin のプロパティをモックにする。
    const originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', {
      value: true,
      configurable: true,
    });

    try {
      await runExitCleanup();
    } finally {
      process.stdin.resume = originalResume;
      Object.defineProperty(process.stdin, 'isTTY', {
        value: originalIsTTY,
        configurable: true,
      });
    }

    expect(callOrder).toEqual([
      'drain',
      'drain',
      'terminateAll',
      'sync',
      'cleanup',
    ]);
  });

  it('should continue running cleanup functions even if one throws an error', async () => {
    // 【補足】1 つの後片付けが例外を投げても、残りの後片付けは実行され、全体も例外にならない。
    const errorFn = vi.fn().mockImplementation(() => {
      throw new Error('test error');
    });
    const successFn = vi.fn();
    registerCleanup(errorFn);
    registerCleanup(successFn);

    await expect(runExitCleanup()).resolves.not.toThrow();

    expect(errorFn).toHaveBeenCalledTimes(1);
    expect(successFn).toHaveBeenCalledTimes(1);
  });

  it('disposes borrowed resources before disposing the config', async () => {
    // 【補足】Config が持つ権限サービス（permission）などの借用リソースを、Config 本体より先に破棄する順序の確認。
    const callOrder: string[] = [];
    const config = {
      permission: {
        dispose: vi.fn(async () => {
          callOrder.push('drainShadow');
        }),
      },
      dispose: vi.fn(async () => {
        callOrder.push('dispose');
      }),
    };

    registerExitConfig(config as never);
    await runExitCleanup({ exitCode: 0, exitReason: 'natural_end' });

    expect(callOrder).toEqual(['drainShadow', 'dispose']);
  });

  it('disposes every registered session config on exit', async () => {
    const firstConfig = { dispose: vi.fn().mockResolvedValue(undefined) };
    const secondConfig = { dispose: vi.fn().mockResolvedValue(undefined) };
    registerExitConfig(firstConfig as never);
    registerExitConfig(secondConfig as never);

    await runExitCleanup({ exitCode: 0, exitReason: 'natural_end' });

    expect(firstConfig.dispose).toHaveBeenCalledTimes(1);
    expect(secondConfig.dispose).toHaveBeenCalledTimes(1);
  });

  it('does not dispose a config unregistered before exit', async () => {
    // 【補足】すでに終了して登録解除したセッションの Config は、プロセス終了時に二重に破棄しない。
    const endedSession = { dispose: vi.fn().mockResolvedValue(undefined) };
    const liveSession = { dispose: vi.fn().mockResolvedValue(undefined) };
    registerExitConfig(endedSession as never);
    registerExitConfig(liveSession as never);
    unregisterExitConfig(endedSession as never);

    await runExitCleanup({ exitCode: 0, exitReason: 'natural_end' });

    expect(endedSession.dispose).not.toHaveBeenCalled();
    expect(liveSession.dispose).toHaveBeenCalledTimes(1);
  });

  it('bounds a stuck finalizer, preserves notification budget and never disposes borrowed resources', async () => {
    // 【補足】セッションの後始末（finalizer）が永遠に終わらない場合のシナリオ:
    //   1. 全体のタイムアウトは drain 10 秒 + 子プロセス終了 2 秒 + 基本 5 秒 + SessionEnd フック 3 秒
    //   2. drain が 10 秒でタイムアウトしても、SessionEnd フック（通知）は実行される（持ち時間を確保）
    //   3. ただし、まだ誰かが使っている可能性がある Config や共有部品は破棄せず（dispose 未呼び出し）、
    //      通常クリーンアップも行わず、エラーとして終了処理を失敗させる
    //   4. 切り離した子プロセスのガードは停止し、drain タイムアウトを診断ログに残す
    vi.useFakeTimers();
    const hook = vi.fn(async () => { await new Promise((resolve) => setTimeout(resolve, 3_000)); });
    const dispose = vi.fn();
    const general = vi.fn();
    registerExitCancellation(() => new Promise<void>(() => {}));
    registerSessionEndCleanup(hook);
    registerCleanup(general);
    registerApplicationLifecycle({ cancelInitialization: vi.fn(), dispose });
    const config = { dispose, getHookSystem: () => ({ getSessionEndTimeoutMs: () => 3_000 }) };
    registerExitConfig(config as never);
    expect(getExitCleanupTimeoutMs()).toBe(SESSION_DRAIN_TIMEOUT_MS + 2_000 + 5_000 + 3_000);
    const result = runExitCleanup().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(SESSION_DRAIN_TIMEOUT_MS);
    expect(hook).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await result).toBeInstanceOf(Error);
    expect(general).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
    expect(stopDetachedProcessGuard).toHaveBeenCalledOnce();
    expect(sessionLogger.event).toHaveBeenCalledWith(expect.objectContaining({ type: 'cli.exit.drain_timeout' }));
  });

  it('preserves a failure discovered during a successful host close', async () => {
    // 【補足】gracefulExit(0)（成功で終了）を要求しても、終了処理中に process.exitCode=1 が設定されたら
    // 終了コード 1 で終わる（後から見つかった失敗を成功で上書きしない）。
    const oldExitCode = process.exitCode;
    const exit = vi.spyOn(process, 'exit').mockReturnValue(undefined as never);
    registerExitCancellation(async () => { process.exitCode = 1; });
    try {
      await gracefulExit(0);
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    } finally { exit.mockRestore(); process.exitCode = oldExitCode; }
  });

  it('forcibly exits with failure after a stuck finalizer instead of reporting success', async () => {
    // 【補足】後始末が止まったままの場合、成功（0）ではなく失敗（1）で強制終了する。
    vi.useFakeTimers();
    const oldExitCode = process.exitCode;
    const stopped = new Error('process exited');
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw stopped; });
    registerExitCancellation(() => new Promise<void>(() => {}));
    try {
      const closing = gracefulExit(0).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(SESSION_DRAIN_TIMEOUT_MS);
      expect(await closing).toBe(stopped);
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    } finally { exit.mockRestore(); process.exitCode = oldExitCode; }
  });

  it('should report completed when bounded cleanup finishes before timeout', async () => {
    // 【補足】runExitCleanupWithTimeout は期限内に完了すれば true、期限切れなら false を返す。
    const cleanupFn = vi.fn().mockResolvedValue(undefined);
    registerCleanup(cleanupFn);

    await expect(runExitCleanupWithTimeout({ timeoutMs: 1000 })).resolves.toBe(
      true,
    );

    expect(cleanupFn).toHaveBeenCalledTimes(1);
  });

  it('should report timeout when bounded cleanup does not finish', async () => {
    vi.useFakeTimers();
    const cleanupFn = vi.fn(
      () =>
        new Promise<void>(() => {
          /* never resolves */
          // 完了しない Promise
        }),
    );
    registerCleanup(cleanupFn);

    const resultPromise = runExitCleanupWithTimeout({ timeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);

    await expect(resultPromise).resolves.toBe(false);
    expect(cleanupFn).toHaveBeenCalledTimes(1);
  });

  it('does not let a stuck config dispose block a bounded exit', async () => {
    // 【補足】Config の破棄が終わらなくても、期限付きの後片付けは期限（1 秒）で false を返して抜けられる。
    vi.useFakeTimers();
    let finishDispose!: () => void;
    const config = {
      dispose: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishDispose = resolve;
          }),
      ),
    };
    registerExitConfig(config as never);

    const boundedCleanup = runExitCleanupWithTimeout({ timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(boundedCleanup).resolves.toBe(false);
    expect(config.dispose).toHaveBeenCalledTimes(1);

    // Losing the race abandons the wait, not the pipeline. Rejoin the in-flight
    // promise and let the dispose settle so the pass cannot outlive this test.
    // 先にタイムアウトしても、止まるのは待機だけ。進行中の Promise に
    // 再合流して破棄処理の終了まで待ち、このテストの後に処理を残さない。
    const inFlightCleanup = runExitCleanup();
    finishDispose();
    await inFlightCleanup;
  });

  // 【補足】終了処理の持ち時間（budget）の計算を、2 つの入口（runExitCleanupWithTimeout = bounded、
  // gracefulExit = graceful）の両方で同じテストにかける。持ち時間は概ね
  //   セッションの drain（最大 10 秒。実際に掛かった分だけ）+ 子プロセス終了 2 秒 + 基本 5 秒 + SessionEnd フック時間
  // で、drain が早く終われば余った drain 時間は捨てる（後ろの段階に持ち越さない）。
  // process.exit は例外を投げるスパイにして、gracefulExit が本当に終了しないようにする。
  describe.each(['bounded', 'graceful'] as const)(
    '%s drain budget',
    (entrypoint) => {
      let previousExitCode: typeof process.exitCode;
      let restoreExit: () => void;
      const exited = new Error('process exited');

      beforeEach(() => {
        vi.useFakeTimers();
        previousExitCode = process.exitCode;
        const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
          throw exited;
        });
        restoreExit = () => exit.mockRestore();
      });

      afterEach(() => {
        restoreExit();
        process.exitCode = previousExitCode;
      });

      // 【補足】entrypoint に応じて bounded / graceful のどちらかの入口で終了処理を開始するヘルパー。
      function start(timeoutMs?: number): Promise<unknown> {
        const options = timeoutMs === undefined ? {} : { timeoutMs };
        return entrypoint === 'bounded'
          ? runExitCleanupWithTimeout(options)
          : gracefulExit(0, options).catch((error: unknown) => {
              if (error !== exited) throw error;
            });
      }

      // 【補足】権限サービスの破棄が finish() を呼ぶまで終わらない Config を登録するヘルパー
      // （終了処理を意図的に止めて、期限の効き方を観察するため）。hookBudget は SessionEnd フックの持ち時間。
      function holdConfigExit(hookBudget = 0) {
        let finish!: () => void;
        const permissionDispose = vi.fn(
          () =>
            new Promise<void>((resolve) => {
              finish = resolve;
            }),
        );
        const config = {
          permission: { dispose: permissionDispose },
          dispose: vi.fn().mockResolvedValue(undefined),
          getHookSystem: () => ({ getSessionEndTimeoutMs: () => hookBudget }),
        };
        registerExitConfig(config as never);
        return { config, finish: () => finish() };
      }

      it.each([0, 100, 9_900])(
        'discards unused drain time after a %ims finalizer',
        // 【補足】drain に 0 / 100 / 9900ms 掛かった場合、その後の持ち時間は常に 10 秒（2+5+3 秒）。
        // drain 終了直後に権限サービスの破棄が始まり、10 秒後に期限切れで抜ける。
        // 期限切れなので Config 本体の破棄はされず、最後にタイマーが残っていないことも確認する。
        async (drainMs) => {
          const session = holdConfigExit(3_000);
          if (drainMs > 0) {
            registerExitCancellation(
              () =>
                new Promise<void>((resolve) => setTimeout(resolve, drainMs)),
            );
          }
          let settled = false;
          const result = start().then(() => {
            settled = true;
          });
          await vi.advanceTimersByTimeAsync(drainMs);
          expect(session.config.permission.dispose).toHaveBeenCalledOnce();
          await vi.advanceTimersByTimeAsync(9_999);
          expect(settled).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          await result;
          expect(settled).toBe(true);
          expect(session.config.dispose).not.toHaveBeenCalled();
          if (entrypoint === 'graceful')
            expect(process.exit).toHaveBeenCalledExactlyOnceWith(0);
          session.finish();
          await runExitCleanup();
          expect(vi.getTimerCount()).toBe(0);
        },
      );

      it.each([false, true])(
        'preserves hook time after drain (stuck=%s)',
        // 【補足】drain が 9.9 秒で終わる場合も、10 秒でタイムアウトする（stuck）場合も、その直後に
        // SessionEnd フックが開始され、フックの持ち時間 3 秒が丸ごと確保されることを確認する。
        // stuck の場合は終了コード 1、Config は破棄せず、drain タイムアウトを診断ログに記録する。
        async (stuck) => {
          registerExitCancellation(
            () =>
              new Promise<void>((resolve) => {
                if (!stuck) setTimeout(resolve, 9_900);
              }),
          );
          const hook = vi.fn(
            () => new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
          );
          registerSessionEndCleanup(hook);
          const dispose = vi.fn();
          registerExitConfig({
            dispose,
            getHookSystem: () => ({ getSessionEndTimeoutMs: () => 3_000 }),
          } as never);
          let settled = false;
          const result = start()
            .catch(() => undefined)
            .then(() => {
              settled = true;
            });
          const drainMs = stuck ? SESSION_DRAIN_TIMEOUT_MS : 9_900;
          await vi.advanceTimersByTimeAsync(drainMs - 1);
          expect(hook).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          expect(hook).toHaveBeenCalledOnce();
          await vi.advanceTimersByTimeAsync(2_999);
          expect(settled).toBe(false);
          expect(process.exit).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          await result;
          if (stuck) {
            expect(process.exit).toHaveBeenCalledExactlyOnceWith(1);
            expect(dispose).not.toHaveBeenCalled();
            expect(sessionLogger.event).toHaveBeenCalledWith(
              expect.objectContaining({ type: 'cli.exit.drain_timeout' }),
            );
          } else {
            expect(dispose).toHaveBeenCalledOnce();
          }
          expect(vi.getTimerCount()).toBe(0);
        },
      );

      it('does not renew the cleanup budget when joining after drain has finished', async () => {
        // 【補足】すでに進行中の後片付け（開始から 4 秒経過）に後から合流しても、持ち時間はリセットされず、
        // 元の期限（開始から 7 秒 = 2+5 秒）で抜ける。合流のたびに延長されると終了がいつまでも遅れるため。
        const session = holdConfigExit();
        const inFlight = runExitCleanup();
        await vi.advanceTimersByTimeAsync(4_000);
        let settled = false;
        const result = start().then(() => {
          settled = true;
        });
        await vi.advanceTimersByTimeAsync(2_999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await result;
        expect(settled).toBe(true);
        session.finish();
        await inFlight;
        expect(vi.getTimerCount()).toBe(0);
      });

      it.each([500, 20_000])(
        'preserves an explicit %ims timeout across the drain boundary',
        // 【補足】呼び出し側が timeoutMs を明示した場合は、drain の有無にかかわらずその値がそのまま期限になる。
        async (timeoutMs) => {
          const session = holdConfigExit();
          registerExitCancellation(
            () => new Promise<void>((resolve) => setTimeout(resolve, 100)),
          );
          let settled = false;
          const result = start(timeoutMs).then(() => {
            settled = true;
          });
          await vi.advanceTimersByTimeAsync(timeoutMs - 1);
          expect(settled).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          await result;
          expect(settled).toBe(true);
          session.finish();
          await runExitCleanup();
          expect(vi.getTimerCount()).toBe(0);
        },
      );
    },
  );

  it('preserves the execution and cleanup allowance when hook planning fails', async () => {
    // 【補足】SessionEnd フックの持ち時間の取得が例外になっても、既定の持ち時間（子プロセス 2 秒 + 基本 5 秒）は
    // 確保される。6 秒掛かる後片付けが、5 秒時点ではまだ未完了、6 秒で完了（true）になることを確認する。
    vi.useFakeTimers();
    const config = {
      getHookSystem: () => ({
        getSessionEndTimeoutMs: () => {
          throw new Error('invalid hook plan');
        },
      }),
      dispose: vi.fn().mockResolvedValue(undefined),
    };
    registerExitConfig(config as never);
    registerCleanup(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 6_000);
        }),
    );

    let result: boolean | undefined;
    const cleanup = runExitCleanupWithTimeout().then((value) => {
      result = value;
    });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(result).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1_000);
    await cleanup;
    expect(result).toBe(true);
  });

  it('extends the default timeout by the largest SessionEnd budget across sessions', async () => {
    // 【補足】複数セッションの Config が登録されているとき、SessionEnd フックの持ち時間は最大のもの（60 秒）を採用する。
    vi.useFakeTimers();
    const shortBudgetConfig = {
      getHookSystem: () => ({
        getSessionEndTimeoutMs: () => 10_000,
      }),
      dispose: vi.fn().mockResolvedValue(undefined),
    };
    const longBudgetConfig = {
      getHookSystem: () => ({
        getSessionEndTimeoutMs: () => 60_000,
      }),
      dispose: vi.fn().mockResolvedValue(undefined),
    };
    registerExitConfig(shortBudgetConfig as never);
    registerExitConfig(longBudgetConfig as never);
    registerCleanup(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 60_000);
        }),
    );

    let result: boolean | undefined;
    const cleanup = runExitCleanupWithTimeout().then((value) => {
      result = value;
    });

    // Past the short-budget default (2s + 5s + 10s) but within the largest.
    // 短い待ち時間の既定値（2s + 5s + 10s）を過ぎ、最も長い上限には達していない時点。
    await vi.advanceTimersByTimeAsync(20_000);
    expect(result).toBeUndefined();

    await vi.advanceTimersByTimeAsync(45_000);
    await cleanup;
    expect(result).toBe(true);
  });

  it('should keep running cleanup functions after the timeout fires', async () => {
    // 【補足】期限切れで runExitCleanupWithTimeout が false を返しても、裏の後片付けは中断されず続行する。
    // 遅い slowFn が終わった後、次に登録された laterFn も実行されることを確認する。
    let resolveSlow!: () => void;
    const slowFn = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSlow = resolve;
        }),
    );
    const laterFn = vi.fn();
    registerCleanup(slowFn);
    registerCleanup(laterFn);

    const result = await runExitCleanupWithTimeout({ timeoutMs: 10 });
    expect(result).toBe(false);
    expect(slowFn).toHaveBeenCalledTimes(1);
    expect(laterFn).not.toHaveBeenCalled();

    resolveSlow();
    // Yield so the for-await loop in runExitCleanup can pick up laterFn.
    // runExitCleanup の for-await ループが laterFn を受け取れるよう、実行権を一度譲る。
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(laterFn).toHaveBeenCalledTimes(1);
  });

  describe('sync cleanup', () => {
    // 【補足】同期クリーンアップ（例: 端末の raw モード解除）は、非同期処理が使えない場面でも確実に実行できるよう
    // 別枠で管理されている。1 つが例外を投げても残りは実行される。
    it('should run registered sync functions', async () => {
      const syncFn = vi.fn();
      registerSyncCleanup(syncFn);
      runSyncCleanup();
      expect(syncFn).toHaveBeenCalledTimes(1);
    });

    it('should continue running sync cleanup functions even if one throws', async () => {
      const errorFn = vi.fn().mockImplementation(() => {
        throw new Error('test error');
      });
      const successFn = vi.fn();
      registerSyncCleanup(errorFn);
      registerSyncCleanup(successFn);

      expect(() => runSyncCleanup()).not.toThrow();
      expect(errorFn).toHaveBeenCalledTimes(1);
      expect(successFn).toHaveBeenCalledTimes(1);
    });
  });
});

describe('signal and TTY handling', () => {
  // 【補足】シグナル（SIGINT / SIGTERM / SIGHUP）と端末切断の検知のテスト群。
  // process.on をスパイして登録されたハンドラーを Map に記録し、テストから直接呼び出して
  // 「シグナルを受け取った」状況を再現する。process.exit は何もしないモックにする。
  let processOnHandlers: Map<
    string,
    Array<(...args: unknown[]) => void | Promise<void>>
  >;

  beforeEach(() => {
    process.exitCode = undefined;
    processOnHandlers = new Map();
    resetCleanupForTesting();
    vi.mocked(ExecutionLifecycleService.terminateAll).mockResolvedValue(
      undefined,
    );

    vi.spyOn(process, 'on').mockImplementation(
      (event: string | symbol, handler: (...args: unknown[]) => void) => {
        if (typeof event === 'string') {
          const handlers = processOnHandlers.get(event) || [];
          handlers.push(handler);
          processOnHandlers.set(event, handlers);
        }
        return process;
      },
    );

    vi.spyOn(process, 'exit').mockImplementation((() => {
      // Don't actually exit
      // 実際にプロセスを終了させない。
    }) as typeof process.exit);
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    processOnHandlers.clear();
  });

  describe('setupSignalHandlers', () => {
    it('should register handlers for SIGHUP, SIGTERM, and SIGINT', () => {
      setupSignalHandlers();

      expect(processOnHandlers.has('SIGHUP')).toBe(true);
      expect(processOnHandlers.has('SIGTERM')).toBe(true);
      expect(processOnHandlers.has('SIGINT')).toBe(true);
    });

    it('should gracefully shutdown when SIGHUP is received', async () => {
      // 【補足】SIGHUP（端末が閉じられた）では終了コード 129（POSIX の慣例 128 + シグナル番号 1）で終了する。
      setupSignalHandlers();

      const sighupHandlers = processOnHandlers.get('SIGHUP') || [];
      expect(sighupHandlers.length).toBeGreaterThan(0);

      await sighupHandlers[0]?.();

      expect(process.exit).toHaveBeenCalledWith(129);
    });

    it('should register SIGTERM handler that can trigger shutdown', () => {
      setupSignalHandlers();

      const sigtermHandlers = processOnHandlers.get('SIGTERM') || [];
      expect(sigtermHandlers.length).toBeGreaterThan(0);
      // eslint-disable-next-line eslint-js/no-restricted-syntax
      expect(typeof sigtermHandlers[0]).toBe('function');
    });

    it('lets a signal own final exit while non-terminal cleanup is running', async () => {
      // 【補足】通常終了の後片付けの途中で SIGTERM が来た場合、後片付けを二重に走らせず（1 回のまま）、
      // 最終的な process.exit はシグナル側が 1 回だけ、終了コード 143（128 + 15）で行う。
      let finishCleanup!: () => void;
      const cleanupFn = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishCleanup = resolve;
          }),
      );
      registerCleanup(cleanupFn);

      const naturalCleanup = runExitCleanup();
      await vi.waitFor(() => {
        expect(cleanupFn).toHaveBeenCalledTimes(1);
      });

      setupSignalHandlers();
      const sigtermHandlers = processOnHandlers.get('SIGTERM') || [];
      const signalShutdown = sigtermHandlers.at(-1)?.();

      expect(cleanupFn).toHaveBeenCalledTimes(1);
      expect(process.exit).not.toHaveBeenCalled();

      finishCleanup();
      await Promise.all([naturalCleanup, signalShutdown]);

      expect(process.exit).toHaveBeenCalledTimes(1);
      expect(process.exit).toHaveBeenCalledWith(143);
    });

    it('keeps the signal exit code when signal shutdown starts first', async () => {
      // 【補足】先にシグナルで終了が始まった後に通常終了（コード 0）が要求されても、シグナルの終了コード 143 が優先される。
      let finishCleanup!: () => void;
      const cleanupFn = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishCleanup = resolve;
          }),
      );
      registerCleanup(cleanupFn);
      setupSignalHandlers();

      const sigtermHandlers = processOnHandlers.get('SIGTERM') || [];
      const signalShutdown = sigtermHandlers.at(-1)?.();
      await vi.waitFor(() => {
        expect(cleanupFn).toHaveBeenCalledTimes(1);
      });

      const naturalShutdown = gracefulExit(0, {
        exitReason: 'natural_end',
      });
      finishCleanup();
      await Promise.all([signalShutdown, naturalShutdown]);

      expect(process.exit).toHaveBeenCalledWith(143);
      expect(process.exit).not.toHaveBeenCalledWith(0);
    });

    it('pins the exit code and forces exit when cleanup has no active handles', async () => {
      // 【補足】後片付けが完了しない（しかもタイマー等のハンドルも無いので Node が勝手に終了しかねない）場合でも、
      // 先に process.exitCode=42 を設定しておき、期限（1 秒）後に process.exit(42) で強制終了する。
      vi.useFakeTimers();
      registerCleanup(
        () =>
          new Promise<void>(() => {
            // Deliberately unresolved and creates no event-loop handle.
            // 意図的に未解決にし、イベントループのハンドルを作らない。
          }),
      );

      const shutdown = gracefulExit(42, { timeoutMs: 1_000 });
      expect(process.exitCode).toBe(42);

      await vi.advanceTimersByTimeAsync(1_000);
      await shutdown;

      expect(process.exit).toHaveBeenCalledWith(42);
      vi.useRealTimers();
    });

    it('should allow a configured SessionEnd budget beyond five seconds', async () => {
      // 【補足】SessionEnd フックの持ち時間を 60 秒に設定していれば、基本の 5 秒を過ぎても終了せず、
      // 8 秒掛かるフックの完了を待ってから終了する。
      vi.useFakeTimers();
      const config = {
        getHookSystem: () => ({
          getSessionEndTimeoutMs: () => 60_000,
        }),
        dispose: vi.fn().mockResolvedValue(undefined),
      };
      registerExitConfig(config as never);
      registerSessionEndCleanup(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(resolve, 8_000);
          }),
      );
      setupSignalHandlers();

      const sigtermHandlers = processOnHandlers.get('SIGTERM') || [];
      const shutdown = sigtermHandlers.at(-1)?.();

      await vi.advanceTimersByTimeAsync(5_000);
      expect(process.exit).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(3_000);
      await shutdown;
      expect(process.exit).toHaveBeenCalledWith(143);
      vi.useRealTimers();
    });

    it('does not let a stuck general cleanup prevent SessionEnd from completing', async () => {
      // 【補足】通常の後片付けが永遠に終わらなくても SessionEnd フックは 8 秒で完了でき、
      // 全体はフックの持ち時間を含む期限が来たところで終了コード 143 で強制終了する。
      vi.useFakeTimers();
      const config = {
        getHookSystem: () => ({
          getSessionEndTimeoutMs: () => 60_000,
        }),
        dispose: vi.fn().mockResolvedValue(undefined),
      };
      let sessionEndCompleted = false;
      registerExitConfig(config as never);
      registerCleanup(
        () =>
          new Promise<void>(() => {
            /* never resolves */
            // 完了しない Promise
          }),
      );
      registerSessionEndCleanup(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(() => {
              sessionEndCompleted = true;
              resolve();
            }, 8_000);
          }),
      );
      setupSignalHandlers();

      const sigtermHandlers = processOnHandlers.get('SIGTERM') || [];
      const shutdown = sigtermHandlers.at(-1)?.();

      await vi.advanceTimersByTimeAsync(8_000);
      expect(sessionEndCompleted).toBe(true);
      expect(process.exit).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(57_000);
      expect(process.exit).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(SESSION_DRAIN_TIMEOUT_MS + 2_000);
      await shutdown;
      expect(process.exit).toHaveBeenCalledWith(143);
      vi.useRealTimers();
    });

    it('runs SessionEnd once when shutdown receives repeated signals', async () => {
      // 【補足】Ctrl+C の連打のように同じシグナルが繰り返し来ても、SessionEnd も process.exit も 1 回だけ。
      let finishSessionEnd!: () => void;
      const sessionEndCleanup = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishSessionEnd = resolve;
          }),
      );
      registerSessionEndCleanup(sessionEndCleanup);
      setupSignalHandlers();

      const sigtermHandlers = processOnHandlers.get('SIGTERM') || [];
      const firstShutdown = sigtermHandlers.at(-1)?.();
      const secondShutdown = sigtermHandlers.at(-1)?.();

      await vi.waitFor(() => {
        expect(sessionEndCleanup).toHaveBeenCalledTimes(1);
      });
      finishSessionEnd();
      await Promise.all([firstShutdown, secondShutdown]);

      expect(sessionEndCleanup).toHaveBeenCalledTimes(1);
      expect(process.exit).toHaveBeenCalledTimes(1);
    });
  });

  describe('setupTtyCheck', () => {
    // 【補足】setupTtyCheck() は 30 秒ごとに stdin が読めるか・stdout に書けるかを確認し、端末が失われた
    // （親のターミナルが閉じて孤児になった）場合に終了コード 129 で終了する。放置するとプロセスが残り続けるため。
    // stdin.readable / stdout.writable を Object.defineProperty で書き換えて状況を作り、偽タイマーで時間を進める。
    let originalStdinReadable: boolean | undefined;
    let originalStdoutWritable: boolean | undefined;

    beforeEach(() => {
      originalStdinReadable = process.stdin.readable;
      originalStdoutWritable = process.stdout.writable;
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
      Object.defineProperty(process.stdin, 'readable', {
        value: originalStdinReadable,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(process.stdout, 'writable', {
        value: originalStdoutWritable,
        writable: true,
        configurable: true,
      });
    });

    it('should return a cleanup function', () => {
      const cleanup = setupTtyCheck();
      expect(typeof cleanup).toBe('function');
      cleanup();
    });

    it('should not exit when stdin and stdout streams are healthy', async () => {
      Object.defineProperty(process.stdin, 'readable', {
        value: true,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(process.stdout, 'writable', {
        value: true,
        writable: true,
        configurable: true,
      });

      const cleanup = setupTtyCheck();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(process.exit).not.toHaveBeenCalled();
      cleanup();
    });

    it('should exit with 129 when stdout becomes unwritable (orphan TTY)', async () => {
      Object.defineProperty(process.stdin, 'readable', {
        value: true,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(process.stdout, 'writable', {
        value: false,
        writable: true,
        configurable: true,
      });

      const cleanup = setupTtyCheck();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(process.exit).toHaveBeenCalledWith(129);
      cleanup();
    });

    it('should exit with 129 when stdin becomes unreadable', async () => {
      Object.defineProperty(process.stdin, 'readable', {
        value: false,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(process.stdout, 'writable', {
        value: true,
        writable: true,
        configurable: true,
      });

      const cleanup = setupTtyCheck();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(process.exit).toHaveBeenCalledWith(129);
      cleanup();
    });

    it('should not fire before the 30s interval elapses', async () => {
      Object.defineProperty(process.stdin, 'readable', {
        value: false,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(process.stdout, 'writable', {
        value: false,
        writable: true,
        configurable: true,
      });

      const cleanup = setupTtyCheck();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(process.exit).not.toHaveBeenCalled();
      cleanup();
    });

    it('cleanup function should stop the interval', () => {
      const cleanup = setupTtyCheck();
      cleanup();
      vi.advanceTimersByTime(60_000);
      expect(process.exit).not.toHaveBeenCalled();
    });
  });

  describe('signal exit codes', () => {
    // 【補足】シグナルごとの終了コード: SIGINT=130、SIGTERM=143、SIGHUP=129（いずれも 128 + シグナル番号）。
    it('should exit 130 (FATAL_CANCELLATION_ERROR) on SIGINT', async () => {
      setupSignalHandlers();
      const handlers = processOnHandlers.get('SIGINT') || [];
      void handlers.at(-1)?.();
      await vi.waitFor(() => {
        expect(process.exit).toHaveBeenCalledWith(130);
      });
    });

    it('should exit 143 on SIGTERM (POSIX 128+15)', async () => {
      setupSignalHandlers();
      const handlers = processOnHandlers.get('SIGTERM') || [];
      await handlers.at(-1)?.();
      expect(process.exit).toHaveBeenCalledWith(143);
    });

    it('should exit 129 on SIGHUP (POSIX 128+1)', async () => {
      setupSignalHandlers();
      const handlers = processOnHandlers.get('SIGHUP') || [];
      await handlers.at(-1)?.();
      expect(process.exit).toHaveBeenCalledWith(129);
    });
  });
});

describe('early exit cancellation', () => {
  // 【補足】registerExitCancellation() で登録したキャンセル処理が、後片付けの待ちより前に 1 回だけ実行されることを確認。
  // 登録解除済みのキャンセル（removed）は呼ばれず、runExitCleanup() を同時に 2 回呼んでもキャンセルは 1 回。
  // 後片付け（cleanup）は、キャンセルで解決される pending を待つので、順序は cancel → cleanup になる。
  // ここでは await import() でモジュールを取り直しているが、vi.mock 済みなので同じモック実装が使われる。
  it('cancels in-flight work before cleanup waits for it, and only once', async () => {
    const { resetCleanupForTesting, registerCleanup, runExitCleanup } = await import('./cleanup.js');
    resetCleanupForTesting();
    const { ExecutionLifecycleService } = await import('@qwen-code/core');
    vi.mocked(ExecutionLifecycleService.terminateAll).mockResolvedValue(undefined);
    const events: string[] = [];
    let resolve!: () => void;
    const pending = new Promise<void>((done) => { resolve = done; });
    const removed = registerExitCancellation(() => { events.push('removed'); });
    removed();
    registerExitCancellation(() => { events.push('cancel'); resolve(); });
    registerCleanup(async () => { await pending; events.push('cleanup'); });
    await Promise.all([runExitCleanup(), runExitCleanup()]);
    expect(events).toEqual(['cancel', 'cleanup']);
    resetCleanupForTesting();
  });
});

it('waits for cancelled session finalizers before disposing shared resources', async () => {
  // 【補足】キャンセル処理が返した Promise（セッションの後始末）が完了するまで、共有リソースを破棄する
  // 後片付け（dispose）を実行しないことを確認する。後始末中のセッションが使っているリソースを先に壊さないため。
  const { resetCleanupForTesting, registerCleanup, runExitCleanup } = await import('./cleanup.js');
  const { ExecutionLifecycleService } = await import('@qwen-code/core');
  resetCleanupForTesting();
  vi.mocked(ExecutionLifecycleService.terminateAll).mockResolvedValue(undefined);
  let finish!: () => void;
  const drained = new Promise<void>((resolve) => { finish = resolve; });
  const dispose = vi.fn();
  registerExitCancellation(() => drained);
  registerCleanup(dispose);
  const closing = runExitCleanup();
  await Promise.resolve();
  expect(dispose).not.toHaveBeenCalled();
  finish();
  await closing;
  expect(dispose).toHaveBeenCalledOnce();
  resetCleanupForTesting();
});
