/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { AsyncHookRegistry, generateHookId } from './asyncHookRegistry.js';
import { HookEventName } from './types.js';

// 【補足】このファイルの役割: asyncHookRegistry.ts の AsyncHookRegistry（バックグラウンド実行中の非同期フックの台帳）のテスト。
// AsyncHookRegistry は hookRunner.ts が async: true のコマンドフックを起動するときに登録し、hookSystem.ts 経由で
// 完了出力を次のターンへ渡す。ここでは登録・出力の蓄積・完了/失敗/タイムアウト時の後処理、セッション単位の取得と消去、
// 同時実行数の上限、定期タイムアウト確認タイマーの開始/停止を検証する。
//
// 【補足】`Parameters<F>[0]` は関数型 F の第 1 引数の型を取り出すユーティリティ型。
// `AsyncHookRegistry['register']` はメソッドの型を参照する（インデックスアクセス型）。register() の引数型を再定義せずに使い回すため。
type HookEntry = Parameters<AsyncHookRegistry['register']>[0];

/** A fresh PostToolUse hook in session-1; cases override what they vary. （session-1 の新しい PostToolUse フック。各テストは変えたい項目だけ上書きする） */
// 【補足】Partial<T> は T の全プロパティを省略可能にした型。スプレッド構文 `...overrides` で既定値を上書きする（テストデータビルダー）。
const entry = (overrides: Partial<HookEntry> = {}): HookEntry => ({
  hookId: 'test-hook-1',
  hookName: 'Test Hook',
  hookEvent: HookEventName.PostToolUse,
  sessionId: 'session-1',
  startTime: Date.now(),
  timeout: 60000,
  stdout: '',
  stderr: '',
  ...overrides,
});

/** Hook `test-hook-<n>` named `Hook <n>`. （ID が `test-hook-<n>`、名前が `Hook <n>` のフック） */
const hookN = (n: number, overrides: Partial<HookEntry> = {}) =>
  entry({ hookId: `test-hook-${n}`, hookName: `Hook ${n}`, ...overrides });

describe('AsyncHookRegistry', () => {
  let registry: AsyncHookRegistry;

  beforeEach(() => {
    registry = new AsyncHookRegistry();
  });

  // 【補足】ID が毎回異なり、`hook_<時刻>_<乱数>` 形式であることを確認する。
  describe('generateHookId', () => {
    it('should generate unique hook IDs', () => {
      const id1 = generateHookId();
      const id2 = generateHookId();
      expect(id1).not.toBe(id2);
      expect(id1).toMatch(/^hook_\d+_[a-z0-9]+$/);
    });
  });

  // 【補足】登録すると渡した hookId が返り、実行中フックありの状態になる。
  describe('register', () => {
    it('should register a new async hook', () => {
      const hookId = registry.register(entry());

      expect(hookId).toBe('test-hook-1');
      expect(registry.hasRunningHooks()).toBe(true);
    });
  });

  // 【補足】実行中フックの stdout / stderr を逐次更新できる（undefined を渡した側は変更しない）。
  describe('updateOutput', () => {
    it('should update stdout', () => {
      registry.register(entry());

      registry.updateOutput('test-hook-1', 'stdout data', undefined);

      const pending = registry.getPendingHooks();
      expect(pending[0].stdout).toBe('stdout data');
    });

    it('should update stderr', () => {
      registry.register(entry());

      registry.updateOutput('test-hook-1', undefined, 'stderr data');

      const pending = registry.getPendingHooks();
      expect(pending[0].stderr).toBe('stderr data');
    });
  });

  // 【補足】完了すると実行中一覧から外れる。stdout が JSON で systemMessage を含む場合は、
  // 次のターンへ渡す保留出力（getPendingOutput）に 'system' 種別のメッセージとして積まれる。
  describe('complete', () => {
    it('should mark hook as completed and remove from pending', () => {
      registry.register(entry());

      registry.complete('test-hook-1', { continue: true });

      expect(registry.hasRunningHooks()).toBe(false);
    });

    it('should process JSON output for system message', () => {
      registry.register(
        entry({ stdout: '{"systemMessage": "Build completed"}' }),
      );

      registry.complete('test-hook-1');

      const output = registry.getPendingOutput();
      expect(output.messages.length).toBe(1);
      expect(output.messages[0].message).toBe('Build completed');
      expect(output.messages[0].type).toBe('system');
    });
  });

  // 【補足】失敗時は実行中から外れ、エラー内容を含む 'error' 種別のメッセージが保留出力に積まれる。
  describe('fail', () => {
    it('should mark hook as failed and add error message', () => {
      registry.register(entry());

      registry.fail('test-hook-1', new Error('Hook failed'));

      expect(registry.hasRunningHooks()).toBe(false);
      const output = registry.getPendingOutput();
      expect(output.messages.length).toBe(1);
      expect(output.messages[0].type).toBe('error');
      expect(output.messages[0].message).toContain('Hook failed');
    });
  });

  // 【補足】タイムアウト時の後処理（エラー設定・警告メッセージ・子プロセスの終了）を検証する。
  describe('timeout', () => {
    /** Times out a hook that owns a mock child process, returned for checks. （モックの子プロセスを持つフックをタイムアウトさせ、検証用にそのモックを返す） */
    const timeOutWithProcess = (killed: boolean) => {
      // 【補足】本物の ChildProcess は使わず、kill / once / killed だけを持つ偽オブジェクトを用意する。
      // `as unknown as ChildProcess` は型を無理やり合わせる二段階の型アサーション（実行時には何もしない）。
      const mockProcess = { killed, kill: vi.fn(), once: vi.fn() };
      registry.register(
        entry({
          timeout: 1000,
          process:
            mockProcess as unknown as import('child_process').ChildProcess,
        }),
      );
      registry.timeout('test-hook-1');
      return mockProcess;
    };

    it('should mark hook as timed out', () => {
      registry.register(entry({ timeout: 1500 }));
      const [hook] = registry.getPendingHooks();

      registry.timeout('test-hook-1');

      expect(registry.hasRunningHooks()).toBe(false);
      // The registered timeout is in milliseconds; both messages report seconds.
      // 登録時のタイムアウトはミリ秒だが、2 つのメッセージはどちらも秒単位で表示する。
      expect(hook?.error?.message).toBe('Hook timed out after 1.5s');
      const output = registry.getPendingOutput();
      expect(output.messages.length).toBe(1);
      expect(output.messages[0].type).toBe('warning');
      expect(output.messages[0].message).toBe(
        'Async hook Test Hook timed out after 1.5s',
      );
    });

    // 【補足】まず SIGTERM で穏やかに終了を促し、'exit' イベントを once で監視していることを確認する。
    // 'exit' の監視は、2 秒後に SIGKILL を送るタイマーをプロセス終了時に解除するためのもの（asyncHookRegistry.ts の timeout() 参照）。
    it('should terminate process on timeout', () => {
      const mockProcess = timeOutWithProcess(false);

      expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM');
      expect(mockProcess.once).toHaveBeenCalledWith(
        'exit',
        expect.any(Function),
      );
    });

    // 【補足】既に終了済みのプロセスに二重に kill を送らないことを確認する。
    it('should not call kill if process is already killed', () => {
      expect(timeOutWithProcess(true).kill).not.toHaveBeenCalled();
    });
  });

  describe('getPendingHooks', () => {
    it('should return all pending hooks', () => {
      registry.register(hookN(1));
      registry.register(hookN(2));

      const pending = registry.getPendingHooks();
      expect(pending.length).toBe(2);
    });
  });

  // 【補足】複数セッションが同じレジストリを共有するので、セッション ID で絞り込めることを確認する。
  describe('getPendingHooksForSession', () => {
    it('should return hooks for specific session', () => {
      registry.register(hookN(1));
      registry.register(hookN(2, { sessionId: 'session-2' }));

      const session1Hooks = registry.getPendingHooksForSession('session-1');
      expect(session1Hooks.length).toBe(1);
      expect(session1Hooks[0].hookId).toBe('test-hook-1');
    });
  });

  // 【補足】保留出力は「取得すると同時にクリア」される（同じ出力を 2 回 LLM に渡さないため）。JSON でない stdout もメッセージになる。
  describe('getPendingOutput', () => {
    it('should return and clear pending output', () => {
      registry.register(entry({ stdout: 'plain text output' }));

      registry.complete('test-hook-1');

      const output1 = registry.getPendingOutput();
      expect(output1.messages.length).toBe(1);
      const output2 = registry.getPendingOutput();
      expect(output2.messages.length).toBe(0);
    });
  });

  // 【補足】セッション終了時などに、そのセッションのフックだけを消去し、他セッションのフックは残すことを確認する。
  describe('clearSession', () => {
    it('should clear all hooks for a session', () => {
      registry.register(hookN(1));
      registry.register(hookN(2, { sessionId: 'session-2' }));

      registry.clearSession('session-1');

      const pending = registry.getPendingHooks();
      expect(pending.length).toBe(1);
      expect(pending[0].sessionId).toBe('session-2');
    });
  });

  // 【補足】開始時刻＋timeout を過ぎたフックを一括でタイムアウト扱いにすることを確認する。
  describe('checkTimeouts', () => {
    it('should timeout expired hooks', () => {
      // Started 70s ago with a 60s timeout.
      // 70 秒前に開始し、タイムアウトは 60 秒。
      registry.register(entry({ startTime: Date.now() - 70000 }));

      registry.checkTimeouts();

      expect(registry.hasRunningHooks()).toBe(false);
      expect(registry.hasPendingOutput()).toBe(true);
    });
  });

  // 【補足】同時実行数の上限（maxConcurrentHooks）を超える登録は null を返して拒否される。
  // 完了・失敗で枠が空けば再び登録できる。暴走したフック設定でプロセスが大量に起動されるのを防ぐための制限。
  describe('concurrency limits', () => {
    it('should respect maxConcurrentHooks limit', () => {
      const limitedRegistry = new AsyncHookRegistry({ maxConcurrentHooks: 2 });

      expect(limitedRegistry.register(hookN(1))).toBe('test-hook-1');
      expect(limitedRegistry.register(hookN(2))).toBe('test-hook-2');
      expect(limitedRegistry.register(hookN(3))).toBeNull();
    });

    it('should allow registration after hook completes', () => {
      const limitedRegistry = new AsyncHookRegistry({ maxConcurrentHooks: 1 });

      limitedRegistry.register(hookN(1));
      expect(limitedRegistry.register(hookN(2))).toBeNull();

      limitedRegistry.complete('test-hook-1');

      expect(limitedRegistry.register(hookN(2))).toBe('test-hook-2');
    });

    it('should report correct running count', () => {
      const limitedRegistry = new AsyncHookRegistry({ maxConcurrentHooks: 5 });

      expect(limitedRegistry.getRunningCount()).toBe(0);
      expect(limitedRegistry.canAcceptMore()).toBe(true);

      limitedRegistry.register(hookN(1));

      expect(limitedRegistry.getRunningCount()).toBe(1);
      expect(limitedRegistry.canAcceptMore()).toBe(true);

      limitedRegistry.fail('test-hook-1', new Error('test'));

      expect(limitedRegistry.getRunningCount()).toBe(0);
    });
  });

  // 【補足】enableAutoTimeoutCheck で setInterval による定期確認が始まり、stopTimeoutChecker() で停止できることを確認する。
  describe('auto timeout checker', () => {
    it('should start and stop timeout checker', () => {
      const autoRegistry = new AsyncHookRegistry({
        enableAutoTimeoutCheck: true,
        timeoutCheckInterval: 100,
      });
      autoRegistry.register(entry({ startTime: Date.now() - 70000 }));

      // Stop the checker before it can run, so it cannot interfere with other
      // tests: the expired hook is still there until checked by hand.
      // 確認タイマーが動く前に止めて、他のテストに干渉しないようにする。
      // そのため期限切れのフックは、手動で確認するまで残っている。
      autoRegistry.stopTimeoutChecker();
      expect(autoRegistry.hasRunningHooks()).toBe(true);

      autoRegistry.checkTimeouts();
      expect(autoRegistry.hasRunningHooks()).toBe(false);
    });

    it('should stop timeout checker on stopTimeoutChecker call', () => {
      const autoRegistry = new AsyncHookRegistry({
        enableAutoTimeoutCheck: true,
        timeoutCheckInterval: 50,
      });

      autoRegistry.stopTimeoutChecker();

      // A second stop is harmless.
      // 2 回目の停止呼び出しも無害（例外を投げない）。
      expect(() => autoRegistry.stopTimeoutChecker()).not.toThrow();
    });
  });
});
