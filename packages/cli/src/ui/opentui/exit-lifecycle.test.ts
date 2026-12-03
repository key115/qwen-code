/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: exit-lifecycle.ts の exitSession（OpenTUI 版 CLI の終了処理）を検証する。
// 終了時は次の順序で後始末をしてから process.exit する:
//   1. prepareFileWatchersForProcessExit（ファイル監視を止める準備）
//   2. LLM クライアントへの requestShutdown（進行中の通信の停止要求）
//   3. registerCleanup で登録された後始末関数を登録順に実行（非同期関数も await する）
//   4. process.exit(code)
// 2 回目以降の呼び出しは何もしない（冪等 idempotent）。後始末が例外を投げても終了は続ける。
// process.exit は実際に呼ぶとテストランナーごと終了してしまうため、vi.spyOn で例外 ExitCalled を投げる偽物に置き換える。
import {
  describe,
  expect,
  it,
  vi,
  beforeEach,
  afterEach,
  type MockInstance,
} from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { prepareFileWatchersForProcessExit } from '@qwen-code/qwen-code-core/utils/file-watcher-cleanup.js';
import {
  registerCleanup,
  _resetCleanupFunctionsForTest,
} from '../../utils/cleanup.js';
import {
  exitSession,
  isExitInProgress,
  EXIT_CODE_INTERRUPT,
  EXIT_CODE_TERMINATED,
  _resetExitLifecycleForTest,
} from './exit-lifecycle.js';

// 【補足】core のファイル監視停止関数だけをモックに差し替え、他の export は本物を使う（importOriginal）。
vi.mock(
  '@qwen-code/qwen-code-core/utils/file-watcher-cleanup.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/file-watcher-cleanup.js')
      >();
    return { ...actual, prepareFileWatchersForProcessExit: vi.fn() };
  },
);

// 【補足】process.exit の代わりに投げる例外。終了コードを保持し、「exit が呼ばれた」ことを rejects.toThrow で検出する。
class ExitCalled extends Error {
  readonly code: string | number | null | undefined;

  constructor(code: string | number | null | undefined) {
    super(`process.exit(${code})`);
    this.code = code;
  }
}

describe('exitSession', () => {
  let exitSpy: MockInstance<
    (code?: string | number | null | undefined) => never
  >;
  let requestShutdown: MockInstance<() => void>;
  let config: Config;

  // 【補足】モジュール内のグローバル状態（終了処理中フラグ・登録済み後始末関数）を毎回リセットし、テスト間で漏れないようにする。
  // config は getLlmClient だけを持つ最小の偽物（Config 全体は不要なので as unknown as Config で型を合わせる）。
  beforeEach(() => {
    _resetExitLifecycleForTest();
    _resetCleanupFunctionsForTest();
    vi.mocked(prepareFileWatchersForProcessExit).mockReset();
    requestShutdown = vi.fn();
    config = {
      getLlmClient: () => ({ requestShutdown }),
    } as unknown as Config;
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new ExitCalled(code);
    });
  });

  afterEach(() => {
    exitSpy.mockRestore();
    _resetCleanupFunctionsForTest();
    _resetExitLifecycleForTest();
  });

  it('drains registered cleanups before exiting with the given code', async () => {
    const order: string[] = [];
    registerCleanup(() => {
      order.push('first');
    });
    registerCleanup(async () => {
      order.push('second');
    });

    await expect(exitSession(config, EXIT_CODE_INTERRUPT)).rejects.toThrow(
      ExitCalled,
    );
    expect(order).toEqual(['first', 'second']);
    expect(exitSpy).toHaveBeenCalledWith(EXIT_CODE_INTERRUPT);
  });

  // 【補足】後始末の順序（監視停止 → クライアント停止 → 後始末関数 → exit）を記録して確認する。
  // 監視停止の時点で既に isExitInProgress() が true であることも確認する。
  it('prepares watchers before client shutdown, cleanup and exit', async () => {
    const order: string[] = [];
    vi.mocked(prepareFileWatchersForProcessExit).mockImplementation(() => {
      expect(isExitInProgress()).toBe(true);
      order.push('watchers');
    });
    requestShutdown.mockImplementation(() => {
      order.push('shutdown');
    });
    registerCleanup(() => {
      order.push('cleanup');
    });
    exitSpy.mockImplementation((code) => {
      order.push('exit');
      throw new ExitCalled(code);
    });

    await expect(exitSession(config, 0)).rejects.toThrow(ExitCalled);
    expect(order).toEqual(['watchers', 'shutdown', 'cleanup', 'exit']);
  });

  it('still exits when there is no client to signal', async () => {
    config = { getLlmClient: () => undefined } as unknown as Config;
    await expect(exitSession(config, 1)).rejects.toThrow(ExitCalled);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  // 【補足】終了コードはシグナル由来の慣例に従う: 128 + SIGINT(2) = 130、128 + SIGTERM(15) = 143。
  it('uses signal-style exit codes', () => {
    expect(EXIT_CODE_INTERRUPT).toBe(130);
    expect(EXIT_CODE_TERMINATED).toBe(143);
  });

  it('is idempotent: a second call never re-runs the drain', async () => {
    const cleanup = vi.fn();
    registerCleanup(cleanup);

    await expect(exitSession(config, 0)).rejects.toThrow(ExitCalled);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(isExitInProgress()).toBe(true);

    // The second call returns a pending promise and must not re-run cleanup,
    // re-signal the client, or exit again.
    // 日本語: 2 回目の呼び出しは完了しない（pending の）Promise を返し、後始末の再実行・クライアントへの再通知・再度の exit をしてはならない。
    // 【補足】Promise.race で 20ms だけ待ち、その間に何も再実行されないことを確認している。
    const second = exitSession(config, 0);
    await Promise.race([
      second,
      new Promise((resolve) => setTimeout(resolve, 20)),
    ]);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(prepareFileWatchersForProcessExit).toHaveBeenCalledTimes(1);
    expect(requestShutdown).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledTimes(1);
  });

  it('still exits when a cleanup throws', async () => {
    registerCleanup(() => {
      throw new Error('boom');
    });
    await expect(exitSession(config, 1)).rejects.toThrow(ExitCalled);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});
