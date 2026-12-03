/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { errorMonitor } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: bun-pty.ts の「失敗・終了が重なったときの順序と後片付け」を検証するテスト。
// ネイティブアドオン（node:module）、ps コマンド（node:child_process）、fd 入出力（node:fs）をすべてモックし、
// 本物のプロセスや端末には一切触れない（未知のファイル・fd・PID・コマンドへのアクセスは「Blocked ...」で例外にして
// 誤って実環境に触れたらすぐ分かるようにしている）。process.kill もスパイで差し替える。
// 主な検証観点:
// - ネイティブ終了とリソース上限エラー（QWEN_PTY_WRITE_LIMIT）が重なったときの通知順序（error → exit）
// - 購読者や console.error が例外を投げても、他の購読者への通知・fd のクローズ・予算の返却が止まらないこと
// - 書き込みの EAGAIN 再試行のペース配分と、終了時の再試行タイマーの取り消し
// - 強制終了（SIGTERM → 500ms 後に SIGKILL）の送り先と、終了済み・PID 再利用時に余計なシグナルを送らないこと
// 各テストは vi.resetModules() 後に bun-pty.js を動的 import し、モジュール単位の予算カウンターを毎回新しくする。

// 【補足】モックとテストが共有する偽の状態（vi.hoisted で vi.mock より先に作る）。
// - packageName / prebuild: ネイティブアドオンの偽の配置場所。これ以外のパスの読み込みは拒否する。
// - pid / fd: 偽の子プロセス ID とマスター fd（実在しえない大きな値）。
// - retryWrites: true のとき fs.write を受け付ける（false なら書き込み自体を禁止）。
// - captureWrite: true なら write のコールバックを保存してテストが手動で完了させ、false なら即 EAGAIN を返す。
// - processRows: 偽の `ps` 出力（プロセスツリー収集用）。
// - nativeExit / readCallback / writeCallback: テストが手動で呼んで「終了」「読み取り完了」「書き込み完了」を起こす。

const fake = vi.hoisted(() => {
  const packageName = `@lydell/node-pty-${process.platform}-${process.arch}`;
  const prebuild = `/__qwen_mock__/node-pty/prebuilds/${process.platform}-${process.arch}`;
  return {
    packageName,
    prebuild,
    pid: 987654321,
    fd: 987654322,
    retryWrites: false,
    processRows: '',
    captureWrite: false,
    writeCallback: undefined as
      | undefined
      | ((error: NodeJS.ErrnoException | null, bytes: number) => void),
    nativeExit: undefined as
      | undefined
      | ((code: number, signal: number) => void),
    readCallback: undefined as
      | undefined
      | ((error: NodeJS.ErrnoException | null, bytes: number) => void),
    read: vi.fn(),
    close: vi.fn(),
    write: vi.fn(),
    require: vi.fn(),
    resolve: vi.fn(),
  };
});

// 【補足】ネイティブアドオンの偽物。fork の 11 番目の引数（args[10]）が終了コールバックなので保存しておく。
vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:module')>();
  return {
    ...actual,
    createRequire: () =>
      Object.assign(
        (file: string) => {
          fake.require(file);
          if (file !== `${fake.prebuild}/pty.node`)
            throw new Error(`Blocked require: ${file}`);
          return {
            resize: vi.fn(),
            process: vi.fn(() => 'mock'),
            fork: (...args: unknown[]) => {
              if (typeof args[10] !== 'function')
                throw new Error('Missing native exit callback');
              fake.nativeExit = args[10] as typeof fake.nativeExit;
              return { pid: fake.pid, fd: fake.fd, pty: 'mock-only' };
            },
          };
        },
        {
          resolve: (specifier: string) => {
            fake.resolve(specifier);
            if (specifier !== fake.packageName)
              throw new Error(`Blocked resolve: ${specifier}`);
            return '/__qwen_mock__/node-pty/lib/index.js';
          },
        },
      ),
  };
});

// 【補足】ps 以外のコマンド実行は禁止し、ps には fake.processRows を返す（子孫プロセスの列挙に使われる）。
vi.mock('node:child_process', () => ({
  spawnSync: (command: string) => {
    if (command !== 'ps') throw new Error(`Blocked command: ${command}`);
    return { status: 0, stdout: fake.processRows };
  },
}));

// 【補足】node:fs の偽物。read はコールバックを保存するだけで完了させない（読み取りが常に「実行中」になる）。
// write は retryWrites のときだけ受け付け、captureWrite に応じてコールバックを保存するか即 EAGAIN で返す。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: (file: string) => {
      if (file !== `${fake.prebuild}/spawn-helper`)
        throw new Error(`Blocked existsSync: ${file}`);
      return true;
    },
    read: (...args: unknown[]) => {
      fake.read(...args);
      if (args[0] !== fake.fd) throw new Error('Blocked unknown read FD');
      fake.readCallback = args[5] as typeof fake.readCallback;
    },
    write: (...args: unknown[]) => {
      fake.write(...args);
      if (!fake.retryWrites || args[0] !== fake.fd) {
        throw new Error('Blocked unexpected fs.write');
      }
      const callback = args[3];
      if (typeof callback !== 'function')
        throw new Error('Missing write callback');
      if (fake.captureWrite)
        fake.writeCallback = callback as typeof fake.writeCallback;
      else
        callback(
          Object.assign(new Error('mock EAGAIN'), { code: 'EAGAIN' }),
          0,
        );
    },
    closeSync: (fd: number) => {
      fake.close(fd);
      if (fd !== fake.fd) throw new Error('Blocked unknown close FD');
    },
  };
});

// 【補足】各テストの前に偽の状態をリセットし、vi.resetModules() で bun-pty.js のモジュール状態（予算など）も捨てる。
beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  fake.nativeExit = undefined;
  fake.readCallback = undefined;
  fake.retryWrites = false;
  fake.processRows = '';
  fake.captureWrite = false;
  fake.writeCallback = undefined;
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// 【補足】読み取りが実行中の状態でネイティブ終了が届くと、終了通知はすぐには出さず「保留（parked）」して
// 残り出力の排出を待つ（タイマー 1 個）。その間に書き込み上限超過が起きた場合:
// 1. 'error'（QWEN_PTY_WRITE_LIMIT）→ 保留していた本物の終了（exitCode 3）の順で通知される
// 2. 予算はすべて返却され、保留タイマーも消える。fd は読み取り完了（EIO）まで閉じない
// 3. 2 回目のネイティブ終了（9, 15）は無視され、最初の記録が保たれる。kill は一度も呼ばれない
// 'error' 購読者が例外を投げる場合（throwingSubscriber: true）でも同じ結果になることを両方のケースで確認する。
it.skipIf(process.platform === 'win32').each([false, true])(
  'preserves parked native exit and failure precedence (throwing subscriber: %s)',
  async (throwingSubscriber) => {
    vi.useFakeTimers();
    // Guard is installed BEFORE importing the real production module.
    // 日本語: 本番モジュールを import する「前」にガード（process.kill の差し替え）を入れておく。
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('Blocked process.kill');
    });
    const { spawn, getPtyBudgetStats } = await import('./bun-pty.js');
    expect(getPtyBudgetStats()).toEqual({
      activePtys: 0,
      pausedHoldBytes: 0,
      writeQueueBytes: 0,
    });
    const pty = spawn('mock-command-never-executed', [], {
      env: {},
      limits: { writeQueueBytes: 4096 },
    });
    try {
      expect(fake.resolve).toHaveBeenCalledExactlyOnceWith(fake.packageName);
      expect(fake.require).toHaveBeenCalledExactlyOnceWith(
        `${fake.prebuild}/pty.node`,
      );
      expect(fake.read).toHaveBeenCalledTimes(1);
      expect(pty.stats.readInFlight).toBe(true);
      expect(getPtyBudgetStats().activePtys).toBe(1);
      const order: string[] = [];
      const errors: Array<{ code?: string }> = [];
      const exits: unknown[] = [];
      const subscriberError = new Error(
        'injected synchronous error subscriber',
      );
      pty.on('error', (error) => {
        errors.push(error);
        order.push('error');
        if (throwingSubscriber) throw subscriberError;
      });
      pty.onExit((event) => {
        exits.push(event);
        order.push('exit');
      });
      fake.nativeExit!(3, 0);
      expect(order).toEqual([]);
      expect(vi.getTimerCount()).toBe(1);
      expect(() => pty.write(Buffer.alloc(8192))).not.toThrow();
      expect(order).toEqual(['error', 'exit']);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        code: 'QWEN_PTY_WRITE_LIMIT',
        limitKind: 'write-queue-per-pty',
        limit: 4096,
        acceptedBytes: 0,
        hasUndeliveredData: false,
      });
      expect(exits).toEqual([{ exitCode: 3, signal: 0 }]);
      expect(pty.stats).toMatchObject({
        resourceFailed: true,
        nativeExitRecord: { exitCode: 3, signal: 0 },
        readInFlight: true,
        writeQueuedBytes: 0,
      });
      expect(getPtyBudgetStats()).toEqual({
        activePtys: 0,
        pausedHoldBytes: 0,
        writeQueueBytes: 0,
      });
      expect(fake.close).not.toHaveBeenCalled();
      expect(fake.write).not.toHaveBeenCalled();
      expect(kill).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      fake.readCallback!(
        Object.assign(new Error('mock EIO'), { code: 'EIO' }),
        0,
      );
      fake.readCallback = undefined;
      expect(fake.close).toHaveBeenCalledExactlyOnceWith(fake.fd);
      expect(pty.stats.readInFlight).toBe(false);
      fake.nativeExit!(9, 15);
      pty.write(Buffer.alloc(8192));
      vi.runAllTimers();
      expect(order).toEqual(['error', 'exit']);
      expect(pty.stats.nativeExitRecord).toEqual({ exitCode: 3, signal: 0 });
      expect(fake.read).toHaveBeenCalledTimes(1);
      expect(fake.close).toHaveBeenCalledTimes(1);
      expect(kill).not.toHaveBeenCalled();
    } finally {
      fake.readCallback?.(
        Object.assign(new Error('mock cleanup EIO'), { code: 'EIO' }),
        0,
      );
    }
  },
);

// 【補足】書き込みが EAGAIN（今は書けない）で返ると、短い間隔で再試行する（20ms で 5 回の再試行 = 計 6 回）。
// 読み取りの終了（end-pump）またはリソース上限による失敗（resource-failure）のどちらで終わっても、
// 再試行タイマーが取り消され、それ以上書き込まれないことを確認する。
it.skipIf(process.platform === 'win32').each(['end-pump', 'resource-failure'])(
  'paces EAGAIN writes and cancels the retry on %s',
  async (ending) => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('Blocked process.kill');
    });
    const { spawn, getPtyBudgetStats } = await import('./bun-pty.js');
    const pty = spawn('mock-command-never-executed', [], {
      env: {},
      limits: { writeQueueBytes: 4096 },
    });
    try {
      fake.retryWrites = true;
      pty.write('input');
      expect(fake.write).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(20);
      expect(fake.write).toHaveBeenCalledTimes(6);
      expect(vi.getTimerCount()).toBe(1);
      if (ending === 'resource-failure') {
        pty.on('error', vi.fn());
        fake.nativeExit!(3, 0);
        pty.write(Buffer.alloc(8192));
        expect(pty.stats.resourceFailed).toBe(true);
      }
      fake.readCallback!(
        Object.assign(new Error('mock EIO'), { code: 'EIO' }),
        0,
      );
      fake.readCallback = undefined;
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(1000);
      expect(fake.write).toHaveBeenCalledTimes(6);
      expect(fake.close).toHaveBeenCalledExactlyOnceWith(fake.fd);
      expect(kill).not.toHaveBeenCalled();
      expect(getPtyBudgetStats()).toEqual({
        activePtys: 0,
        pausedHoldBytes: 0,
        writeQueueBytes: 0,
      });
    } finally {
      fake.readCallback?.(
        Object.assign(new Error('mock cleanup EIO'), { code: 'EIO' }),
        0,
      );
    }
  },
);

// 【補足】errorMonitor（node:events の特別なシンボル。'error' リスナーより先に呼ばれる監視専用イベント）と
// 'error' の購読者のうち 1 つ目が例外を投げても:
// - write() や書き込みコールバックの外へ例外が漏れない（thrown が空）
// - 2 つ目の購読者・once 購読者・monitor にも同じ元のエラーオブジェクトが届く
// - once 購読者は 1 回で外れる（最終的なリスナー数は 2）
// ことを、保留中の書き込み上限超過と、書き込みコールバックのエラー（ENOSPC、2 回）の 2 経路で確認する。
it
  .skipIf(process.platform === 'win32')
  .each(['parked-write-limit', 'write-callback-error'])(
  'contains throwing subscriber and delivers original error to later/once subscribers on %s',
  async (mode) => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('Blocked process.kill');
    });
    const { spawn, getPtyBudgetStats } = await import('./bun-pty.js');
    const pty = spawn('mock-command-never-executed', [], {
      env: {},
      limits: { writeQueueBytes: 4096 },
    });
    const original: Array<Error & { code?: string }> = [];
    const thrown: unknown[] = [];
    const second = vi.fn();
    const once = vi.fn();
    const monitor = vi.fn();
    pty.on(errorMonitor, () => {
      throw new Error('injected monitor');
    });
    pty.on(errorMonitor, monitor);
    const sentinel = new Error('injected first subscriber throws');
    pty.on('error', (error) => {
      original.push(error);
      throw sentinel;
    });
    pty.on('error', second);
    pty.once('error', once);
    try {
      if (mode === 'parked-write-limit') {
        fake.nativeExit!(3, 0);
        try {
          pty.write(Buffer.alloc(8192));
        } catch (e) {
          thrown.push(e);
        }
      } else {
        fake.retryWrites = true;
        fake.captureWrite = true;
        for (let i = 0; i < 2; i++) {
          pty.write('input');
          expect(fake.writeCallback).toBeTypeOf('function');
          try {
            fake.writeCallback!(
              Object.assign(new Error('injected ENOSPC'), { code: 'ENOSPC' }),
              0,
            );
          } catch (e) {
            thrown.push(e);
          }
        }
      }
    } finally {
      fake.readCallback?.(
        Object.assign(new Error('mock EIO'), { code: 'EIO' }),
        0,
      );
      fake.readCallback = undefined;
      expect(kill).not.toHaveBeenCalled();
      expect(getPtyBudgetStats()).toEqual({
        activePtys: 0,
        pausedHoldBytes: 0,
        writeQueueBytes: 0,
      });
    }
    expect(thrown).toEqual([]);
    expect(original).toHaveLength(mode === 'parked-write-limit' ? 1 : 2);
    expect(second).toHaveBeenCalledTimes(original.length);
    for (const [index, error] of original.entries()) {
      expect(second.mock.calls[index]![0]).toBe(error);
      expect(monitor.mock.calls[index]![0]).toBe(error);
    }
    expect(monitor).toHaveBeenCalledTimes(original.length);
    expect(once).toHaveBeenCalledExactlyOnceWith(original[0]);
    expect(pty.listenerCount('error')).toBe(2);
  },
);

// 【補足】'error' の購読者が 1 つもないときは console.error に出力するフォールバックがある。
// その console.error 自体が例外を投げても、保留中の終了通知と fd のクローズ・予算の返却が行われることを確認する。
it.skipIf(process.platform === 'win32')(
  'contains a failing console fallback without skipping parked exit or cleanup',
  async () => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('Blocked process.kill');
    });
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('injected diagnostic sink');
    });
    const { spawn, getPtyBudgetStats } = await import('./bun-pty.js');
    const pty = spawn('mock-command-never-executed', [], {
      env: {},
      limits: { writeQueueBytes: 4096 },
    });
    const exit = vi.fn();
    pty.onExit(exit);
    try {
      fake.nativeExit!(3, 0);
      expect(() => pty.write(Buffer.alloc(8192))).not.toThrow();
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ code: 'QWEN_PTY_WRITE_LIMIT' }),
      );
      expect(exit).toHaveBeenCalledExactlyOnceWith({ exitCode: 3, signal: 0 });
    } finally {
      fake.readCallback?.(
        Object.assign(new Error('mock EIO'), { code: 'EIO' }),
        0,
      );
      fake.readCallback = undefined;
    }
    expect(fake.close).toHaveBeenCalledExactlyOnceWith(fake.fd);
    expect(kill).not.toHaveBeenCalled();
    expect(getPtyBudgetStats()).toEqual({
      activePtys: 0,
      pausedHoldBytes: 0,
      writeQueueBytes: 0,
    });
  },
);

// 【補足】書き込みキューの上限超過には pty ごと（per-pty）とプロセス全体（process）の 2 種類がある。
// どちらでも、キューに残っていた未送信の入力が破棄されたことを hasUndeliveredData: true と
// メッセージ（"undelivered input was discarded"）で報告し、出力側（output）と誤記しないことを確認する。
// processPtyBudget はモジュール全体で共有されるので、finally で必ず元の値に戻す。
it.skipIf(process.platform === 'win32').each(['per-pty', 'process'])(
  'reports discarded queued input on the %s write cap',
  async (scope) => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('Blocked process.kill');
    });
    const { spawn, getPtyBudgetStats, processPtyBudget } = await import(
      './bun-pty.js'
    );
    const original = processPtyBudget.totalWriteQueueBytes;
    const pty = spawn('mock-command-never-executed', [], {
      env: {},
      limits: { writeQueueBytes: scope === 'per-pty' ? 4096 : 8192 },
    });
    const errors: Array<
      Error & {
        code?: string;
        limitKind?: string;
        acceptedBytes?: number;
        hasUndeliveredData?: boolean;
      }
    > = [];
    pty.on('error', (error) => errors.push(error));
    try {
      if (scope === 'process') processPtyBudget.totalWriteQueueBytes = 4096;
      fake.retryWrites = true;
      fake.captureWrite = true;
      pty.write(Buffer.alloc(4096));
      expect(pty.stats.writeQueuedBytes).toBe(4096);
      expect(fake.writeCallback).toBeTypeOf('function');
      pty.pause();
      const readBuffer = fake.read.mock.calls.at(-1)![1] as Buffer;
      Buffer.from('held').copy(readBuffer);
      fake.readCallback!(null, 4);
      expect(getPtyBudgetStats()).toEqual({
        activePtys: 1,
        pausedHoldBytes: 4,
        writeQueueBytes: 4096,
      });
      fake.nativeExit!(3, 0);
      pty.write('x');
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        code: 'QWEN_PTY_WRITE_LIMIT',
        limitKind: `write-queue-${scope}`,
        acceptedBytes: 4096,
        hasUndeliveredData: true,
      });
      expect(errors[0]!.message).toContain('undelivered input was discarded');
      expect(errors[0]!.message).not.toContain('undelivered output');
      expect(pty.stats.writeQueuedBytes).toBe(0);
      expect(fake.write).toHaveBeenCalledTimes(1);
      expect(getPtyBudgetStats()).toEqual({
        activePtys: 0,
        pausedHoldBytes: 0,
        writeQueueBytes: 0,
      });
    } finally {
      processPtyBudget.totalWriteQueueBytes = original;
      fake.writeCallback?.(
        Object.assign(new Error('mock EIO'), { code: 'EIO' }),
        0,
      );
      fake.writeCallback = undefined;
      fake.readCallback?.(
        Object.assign(new Error('mock EIO'), { code: 'EIO' }),
        0,
      );
      fake.readCallback = undefined;
    }
    expect(fake.close).toHaveBeenCalledExactlyOnceWith(fake.fd);
    expect(kill).not.toHaveBeenCalled();
    expect(getPtyBudgetStats()).toEqual({
      activePtys: 0,
      pausedHoldBytes: 0,
      writeQueueBytes: 0,
    });
  },
);

// 【補足】本物の PTY を使うテスト（bun-pty.test.ts）で使っている後片付けフック cleanupPtys を、
// このモック環境で動かし、本番コードの予算返却が正しく行われることを確認する（返却漏れがあれば cleanupPtys が失敗する）。
it.skipIf(process.platform === 'win32').each(['per-pty', 'process'])(
  'runs the native-suite cleanup hook against production refunds on the %s cap',
  async (scope) => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('Blocked process.kill');
    });
    const { spawn, getPtyBudgetStats, processPtyBudget } = await import(
      './bun-pty.js'
    );
    const { cleanupPtys } = await import('./bun-pty-test-utils.js');
    const original = processPtyBudget.totalWriteQueueBytes;
    const pty = spawn('mock-command-never-executed', [], {
      env: {},
      limits: { writeQueueBytes: scope === 'per-pty' ? 4096 : 8192 },
    });
    pty.on('error', () => {});
    try {
      if (scope === 'process') processPtyBudget.totalWriteQueueBytes = 4096;
      fake.retryWrites = true;
      fake.captureWrite = true;
      pty.write(Buffer.alloc(4096));
      pty.pause();
      const readBuffer = fake.read.mock.calls.at(-1)![1] as Buffer;
      Buffer.from('held').copy(readBuffer);
      fake.readCallback!(null, 4);
      expect(getPtyBudgetStats()).toEqual({
        activePtys: 1,
        pausedHoldBytes: 4,
        writeQueueBytes: 4096,
      });
      fake.nativeExit!(3, 0);
      pty.write('x');

      // Use the very same cleanup implementation registered by the native
      // suite. Handle rejection before advancing time, then rethrow it so a
      // production refund leak fails at the cleanup assertion itself.
      // 日本語: ネイティブ側のテストスイートが登録しているのとまったく同じ後片付け実装を使う。
      // 時間を進める前に reject を処理しておき、その後で投げ直す。これにより本番コードの予算返却漏れは
      // 後片付けの検証そのもので失敗として現れる。
      const cleanup = cleanupPtys([pty]).then(
        () => ({ error: undefined }),
        (error: unknown) => ({ error }),
      );
      await vi.advanceTimersByTimeAsync(5_000);
      const { error } = await cleanup;
      if (error) throw error;
    } finally {
      processPtyBudget.totalWriteQueueBytes = original;
      fake.writeCallback?.(
        Object.assign(new Error('mock EIO'), { code: 'EIO' }),
        0,
      );
      fake.readCallback?.(
        Object.assign(new Error('mock EIO'), { code: 'EIO' }),
        0,
      );
      fake.writeCallback = undefined;
      fake.readCallback = undefined;
    }
    expect(fake.close).toHaveBeenCalledExactlyOnceWith(fake.fd);
    expect(kill).not.toHaveBeenCalled();
  },
);

// 【補足】生きている PTY への kill() は、指定したシグナル（省略時は SIGHUP）をそのまま子の PID に送ること。
it.skipIf(process.platform === 'win32').each([undefined, 'SIGTERM'])(
  'still forwards %s when killing a live PTY',
  async (signal) => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('Blocked process.kill');
    });
    const { spawn } = await import('./bun-pty.js');
    const pty = spawn('mock-command-never-executed', [], { env: {} });
    try {
      expect(() => pty.kill(signal)).not.toThrow();
      expect(kill).toHaveBeenCalledExactlyOnceWith(
        fake.pid,
        signal ?? 'SIGHUP',
      );
      fake.nativeExit!(0, 0);
    } finally {
      fake.readCallback?.(
        Object.assign(new Error('mock EIO'), { code: 'EIO' }),
        0,
      );
      fake.readCallback = undefined;
    }
    expect(fake.close).toHaveBeenCalledExactlyOnceWith(fake.fd);
  },
);

// 【補足】ネイティブ終了後、またはリソース上限による強制終了の後は、kill() を呼んでもシグナルを送らないこと。
// 終了済みの PID は OS により別プロセスへ再利用されうるので、送ると無関係なプロセスを殺してしまう。
// リソース上限による強制終了では、まずプロセスグループ（-pid）と本体に SIGTERM、500ms 後に SIGKILL を送る。
it
  .skipIf(process.platform === 'win32')
  .each(['native-exit', 'resource-failure'])(
  'does not signal again after %s',
  async (terminal) => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('Blocked process.kill');
    });
    const { spawn } = await import('./bun-pty.js');
    const pty = spawn('mock-command-never-executed', [], {
      env: {},
      limits: { writeQueueBytes: 4096 },
    });
    pty.on('error', () => {});
    try {
      if (terminal === 'native-exit') {
        fake.nativeExit!(0, 0);
        expect(kill).not.toHaveBeenCalled();
      } else {
        pty.write(Buffer.alloc(8192));
        await vi.advanceTimersByTimeAsync(500);
        expect(kill.mock.calls).toEqual([
          [-fake.pid, 'SIGTERM'],
          [fake.pid, 'SIGTERM'],
          [-fake.pid, 'SIGKILL'],
          [fake.pid, 'SIGKILL'],
        ]);
      }
      kill.mockClear();
      pty.kill('SIGKILL');
      expect(kill).not.toHaveBeenCalled();
    } finally {
      fake.readCallback?.(
        Object.assign(new Error('mock EIO'), { code: 'EIO' }),
        0,
      );
      fake.readCallback = undefined;
    }
    expect(fake.close).toHaveBeenCalledExactlyOnceWith(fake.fd);
  },
);

// 【補足】「所有する子孫プロセス」へのフォールバック: 強制終了時には ps で子孫を列挙して記録しておき、
// リーダー（PTY の直接の子）が終了・回収された後でも、SIGTERM に応じない子孫へ 500ms 後に SIGKILL を送る。
// ただし回収された PID が別プロセスに再利用された場合（開始時刻 'recycled-root' が記録と異なる）は、
// その PID やその新しい子（unrelatedPid）にはシグナルを送らない。ps の行は「pid 親pid [scope] 開始時刻」の形式。
// mode ごとの違い:
// - exit-before-fallback: SIGTERM 送信後、SIGKILL の前にリーダーが終了
// - exit-during-term-group: グループへの SIGTERM 送信中にリーダーが終了（本体への SIGTERM は省略される）
// - exit-during-kill-group: グループへの SIGKILL 送信中にリーダーが終了
// - still-live-after-fd-close: fd が閉じてもリーダーが生きている（全員に SIGKILL）
it
  .skipIf(process.platform === 'win32')
  .each([
    'exit-before-fallback',
    'exit-during-term-group',
    'exit-during-kill-group',
    'still-live-after-fd-close',
  ])(
  'preserves owned-child fallback after %s without signalling a reaped leader',
  async (mode) => {
    vi.useFakeTimers();
    let descendantAlive = true;
    const childPid = fake.pid + 1;
    const unrelatedPid = fake.pid + 2;
    const scope =
      process.platform === 'linux' || process.platform === 'darwin'
        ? `${fake.pid} `
        : '';
    const row = (pid: number, parent: number, started: string) =>
      `${pid} ${parent} ${scope}${started}`;
    fake.processRows = [
      row(fake.pid, 1, 'old-root'),
      row(childPid, fake.pid, 'old-child'),
    ].join('\n');
    const reapLeader = () => {
      fake.nativeExit!(0, 15);
      fake.processRows = [
        row(fake.pid, 1, 'recycled-root'),
        row(childPid, 1, 'old-child'),
        row(unrelatedPid, fake.pid, 'new-child'),
      ].join('\n');
    };
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (![fake.pid, -fake.pid, childPid, unrelatedPid].includes(pid))
        throw new Error('Blocked unknown PID');
      if (pid === childPid && signal === 'SIGKILL') descendantAlive = false;
      if (
        pid === -fake.pid &&
        ((mode === 'exit-during-term-group' && signal === 'SIGTERM') ||
          (mode === 'exit-during-kill-group' && signal === 'SIGKILL'))
      ) {
        reapLeader();
      }
      return true;
    });
    const { spawn, getPtyBudgetStats } = await import('./bun-pty.js');
    const pty = spawn('mock-command-never-executed', [], {
      env: {},
      limits: { writeQueueBytes: 4096 },
    });
    try {
      expect(fake.nativeExit).toBeTypeOf('function');
      pty.on('error', vi.fn());
      pty.write(Buffer.alloc(8192));
      expect(kill.mock.calls).toEqual(
        mode === 'exit-during-term-group'
          ? [
              [-fake.pid, 'SIGTERM'],
              [childPid, 'SIGTERM'],
            ]
          : [
              [-fake.pid, 'SIGTERM'],
              [fake.pid, 'SIGTERM'],
              [childPid, 'SIGTERM'],
            ],
      );
      expect(vi.getTimerCount()).toBe(1);
      if (mode === 'exit-before-fallback') reapLeader();
      // Native leader exit does not prove TERM-resistant descendants exited.
      // 日本語: ネイティブのリーダー終了は、SIGTERM に応じない子孫が終了したことの証明にはならない。
      expect(descendantAlive).toBe(true);
      // Closing the fd and refunding budgets must preserve owned-child cleanup.
      // 日本語: fd を閉じて予算を返却しても、所有する子プロセスの後片付けは維持されなければならない。
      fake.readCallback!(
        Object.assign(new Error('mock EIO'), { code: 'EIO' }),
        0,
      );
      expect(fake.close).toHaveBeenCalledExactlyOnceWith(fake.fd);
      expect(getPtyBudgetStats()).toEqual({
        activePtys: 0,
        pausedHoldBytes: 0,
        writeQueueBytes: 0,
      });
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(499);
      expect(
        kill.mock.calls.filter(([, signal]) => signal === 'SIGKILL'),
      ).toEqual([]);
      expect(descendantAlive).toBe(true);
      vi.advanceTimersByTime(1);
      expect(
        kill.mock.calls.filter(([, signal]) => signal === 'SIGKILL'),
      ).toEqual(
        mode === 'still-live-after-fd-close'
          ? [
              [-fake.pid, 'SIGKILL'],
              [fake.pid, 'SIGKILL'],
              [childPid, 'SIGKILL'],
            ]
          : mode === 'exit-during-kill-group'
            ? [
                [-fake.pid, 'SIGKILL'],
                [childPid, 'SIGKILL'],
              ]
            : [[childPid, 'SIGKILL']],
      );
      expect(kill.mock.calls.some(([pid]) => pid === unrelatedPid)).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      expect(descendantAlive).toBe(false);
      const signals = kill.mock.calls.slice();
      fake.nativeExit!(0, 15);
      vi.advanceTimersByTime(1000);
      expect(kill.mock.calls).toEqual(signals);
    } finally {
      if (pty.stats.readInFlight) {
        fake.readCallback!(
          Object.assign(new Error('cleanup EIO'), { code: 'EIO' }),
          0,
        );
      }
      fake.nativeExit!(0, 15);
    }
  },
);
