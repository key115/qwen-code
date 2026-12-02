/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FunctionHookRunner } from './functionHookRunner.js';
import {
  DEFAULT_FUNCTION_HOOK_TIMEOUT_MS,
  describeHookTimeout,
} from './hook-timeout.js';
import { HookEventName, HookType } from './types.js';
import type { FunctionHookConfig, HookInput, HookOutput } from './types.js';

// 【補足】このファイルの役割: functionHookRunner.ts の FunctionHookRunner（プロセス内の JS コールバックとして登録された
// 「関数フック」を実行するランナー）のテスト。主に SDK 経由のセッションフックで使われ、hookRunner.ts から呼ばれる。
// コールバックの戻り値（HookOutput / true / false / undefined）を共通の実行結果（success・outcome・output・error）へ変換する規則、
// 例外・タイムアウト・中断（AbortSignal）時の outcome の区別、onHookSuccess コールバック、
// タイムアウト値の解釈が hook-timeout.ts の describeHookTimeout() と一致することを検証する。
//
// 【補足】決して解決しない Promise を返すモック関数を作る。タイムアウトや中断の経路を確実に通すために使う。
// `Promise<never>` は「値を返すことがない」ことを表す型。
const neverSettles = () => vi.fn(() => new Promise<never>(() => {}));

describe('FunctionHookRunner', () => {
  let functionRunner: FunctionHookRunner;

  beforeEach(() => {
    functionRunner = new FunctionHookRunner();
    vi.clearAllMocks();
  });

  // 【補足】フックに渡す入力（HookInput）の既定値。キーがスネークケースなのは、フックへ渡す JSON の形式に合わせているため。
  const createMockInput = (overrides: Partial<HookInput> = {}): HookInput => ({
    session_id: 'test-session',
    transcript_path: '/test/transcript',
    cwd: '/test',
    hook_event_name: 'PreToolUse',
    timestamp: '2024-01-01T00:00:00Z',
    ...overrides,
  });

  const createMockConfig = (
    callback: FunctionHookConfig['callback'],
    overrides: Partial<FunctionHookConfig> = {},
  ): FunctionHookConfig => ({
    type: HookType.Function,
    callback,
    errorMessage: 'Hook failed',
    ...overrides,
  });

  /** Runs `callback` as a PreToolUse function hook on the default input. （既定の入力で `callback` を PreToolUse の関数フックとして実行する） */
  const run = (
    callback: FunctionHookConfig['callback'],
    overrides: Partial<FunctionHookConfig> = {},
    // 【補足】execute() の第 4 引数（コンテキスト: signal / messages / toolUseID など）の型を、Parameters<> で取り出して再利用している。
    context?: Parameters<FunctionHookRunner['execute']>[3],
  ) =>
    functionRunner.execute(
      createMockConfig(callback, overrides),
      HookEventName.PreToolUse,
      createMockInput(),
      context,
    );

  // 【補足】execute() の基本動作（成功・失敗・タイムアウト・中断・戻り値の解釈・成功時コールバック）を検証する。
  describe('execute', () => {
    // 【補足】コールバックが HookOutput を返せば成功となり、入力とコンテキスト（未指定なので undefined）がそのまま渡される。
    it('should execute callback successfully', async () => {
      const mockCallback = vi.fn().mockResolvedValue({
        decision: 'allow',
        reason: 'Approved',
      } as HookOutput);

      const result = await run(mockCallback);

      expect(result.success).toBe(true);
      expect(result.outcome).toBe('success');
      expect(result.output?.decision).toBe('allow');
      expect(mockCallback).toHaveBeenCalledWith(createMockInput(), undefined);
    });

    // 【補足】何も返さないコールバックは「続行（continue: true）」として扱う。
    it('should handle callback returning undefined', async () => {
      const result = await run(vi.fn().mockResolvedValue(undefined));

      expect(result.success).toBe(true);
      expect(result.output).toEqual({ continue: true });
    });

    // 【補足】例外時のエラーメッセージは、設定の errorMessage を接頭辞とし、元の例外メッセージも含む。
    it('should handle callback throwing error', async () => {
      const result = await run(
        vi.fn().mockRejectedValue(new Error('Callback error')),
        { errorMessage: 'Custom error message' },
      );

      expect(result.success).toBe(false);
      expect(result.error?.message).toContain('Custom error message');
      expect(result.error?.message).toContain('Callback error');
    });

    // 【補足】timeout（ミリ秒）を過ぎてもコールバックが終わらなければ失敗（timed out）になる。
    it('should handle timeout', async () => {
      const mockCallback = vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ continue: true }), 1000);
          }),
      );

      const result = await run(mockCallback, { timeout: 10 });

      expect(result.success).toBe(false);
      expect(result.error?.message).toContain('timed out');
    });

    // 【補足】実行前から中断済みのシグナルが渡されたら、コールバックを呼ばずに cancelled で失敗する。
    it('should handle abort signal', async () => {
      const controller = new AbortController();
      controller.abort();
      const mockCallback = vi.fn().mockResolvedValue({ continue: true });

      const result = await run(mockCallback, {}, { signal: controller.signal });

      expect(result.success).toBe(false);
      expect(result.error?.message).toContain('cancelled');
      expect(mockCallback).not.toHaveBeenCalled();
    });

    it('should pass correct input to callback', async () => {
      const mockCallback = vi.fn().mockResolvedValue({ continue: true });
      const input = createMockInput({
        session_id: 'custom-session',
        cwd: '/custom/path',
      });

      await functionRunner.execute(
        createMockConfig(mockCallback),
        HookEventName.PreToolUse,
        input,
      );

      expect(mockCallback).toHaveBeenCalledWith(
        expect.objectContaining({
          session_id: 'custom-session',
          cwd: '/custom/path',
        }),
        undefined,
      );
    });

    // 【補足】結果の hookConfig に実行した設定オブジェクトそのものが入る（どのフックの結果か識別するため）。
    it('should include hook id in result', async () => {
      const mockCallback = vi.fn().mockResolvedValue({ continue: true });
      const config = createMockConfig(mockCallback, {
        id: 'my-hook-id',
        name: 'My Hook',
      });

      const result = await functionRunner.execute(
        config,
        HookEventName.PreToolUse,
        createMockInput(),
      );

      expect(result.success).toBe(true);
      expect(result.hookConfig).toEqual(config);
    });

    // 【補足】callback が関数でない場合（JS 側から型を無視して登録された等）は、実行せず 'Invalid callback' で失敗する。
    it('should reject invalid callback', async () => {
      const result = await run(
        'not a function' as unknown as FunctionHookConfig['callback'],
      );

      expect(result.success).toBe(false);
      expect(result.error?.message).toContain('Invalid callback');
    });

    // 【補足】実行中に呼び出し元が中断した場合、コールバックの完了を待たずに失敗（aborted）として返る。
    it('should handle abort signal during execution', async () => {
      const controller = new AbortController();
      // Aborts at 10ms, well before the callback would resolve at 100ms.
      // 10ms で中断する。コールバックが 100ms で解決するよりずっと前。
      const mockCallback = vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(() => controller.abort(), 10);
            setTimeout(() => resolve({ continue: true }), 100);
          }),
      );

      const result = await run(
        mockCallback,
        { timeout: 5000 },
        { signal: controller.signal },
      );

      expect(result.success).toBe(false);
      expect(result.error?.message).toContain('aborted');
    });

    it('should properly clean up resources on success', async () => {
      const result = await run(vi.fn().mockResolvedValue({ continue: true }), {
        timeout: 5000,
      });

      expect(result.success).toBe(true);
      // No timeout should fire after success
      // 成功後にタイムアウトが発火してはならない（タイマーが解除されていることの確認）。
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(result.success).toBe(true);
    });

    // 【補足】true を返すと成功（continue: true）、false を返すとブロック（decision: block、理由は errorMessage）になる。
    it('should support boolean semantics (true=success)', async () => {
      const result = await run(vi.fn().mockResolvedValue(true));

      expect(result.success).toBe(true);
      expect(result.outcome).toBe('success');
      expect(result.output).toEqual({ continue: true });
    });

    it('should support boolean semantics (false=blocking)', async () => {
      const result = await run(vi.fn().mockResolvedValue(false), {
        errorMessage: 'Validation failed',
      });

      expect(result.success).toBe(false);
      expect(result.outcome).toBe('blocking');
      expect(result.output?.continue).toBe(false);
      expect(result.output?.decision).toBe('block');
      expect(result.output?.reason).toBe('Validation failed');
    });

    // 【補足】第 2 引数のコンテキストには messages・toolUseID・signal がまとめて渡される。
    it('should pass context to callback', async () => {
      const mockCallback = vi.fn().mockResolvedValue(true);
      const messages = [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi there' },
      ];

      await run(mockCallback, {}, { messages, toolUseID: 'tool-123' });

      expect(mockCallback).toHaveBeenCalledWith(
        expect.objectContaining({
          session_id: 'test-session',
          cwd: '/test',
        }),
        {
          messages,
          toolUseID: 'tool-123',
          signal: undefined,
        },
      );
    });

    // 【補足】onHookSuccess は成功時だけ結果を引数に呼ばれ、その中で例外が出てもフックの結果（成功）には影響しない。
    it('should call onHookSuccess callback on success', async () => {
      const onSuccess = vi.fn();

      const result = await run(vi.fn().mockResolvedValue(true), {
        onHookSuccess: onSuccess,
      });

      expect(result.success).toBe(true);
      expect(onSuccess).toHaveBeenCalledWith(result);
    });

    it('should not call onHookSuccess on failure', async () => {
      const onSuccess = vi.fn();

      await run(vi.fn().mockRejectedValue(new Error('Test error')), {
        errorMessage: 'Hook failed',
        onHookSuccess: onSuccess,
      });

      expect(onSuccess).not.toHaveBeenCalled();
    });

    it('should handle onHookSuccess error gracefully', async () => {
      const onSuccess = vi.fn().mockImplementation(() => {
        throw new Error('Success callback error');
      });

      const result = await run(vi.fn().mockResolvedValue(true), {
        onHookSuccess: onSuccess,
      });

      expect(result.success).toBe(true);
      expect(onSuccess).toHaveBeenCalled();
    });

    // 【補足】戻り値の decision: 'block' や continue: false は outcome = 'blocking'（success は false）として扱われる。
    it('should determine outcome from HookOutput decision', async () => {
      const result = await run(
        vi.fn().mockResolvedValue({
          decision: 'block',
          reason: 'Security violation',
        }),
      );

      expect(result.success).toBe(false);
      expect(result.outcome).toBe('blocking');
      expect(result.output?.decision).toBe('block');
    });

    it('should determine outcome from HookOutput continue=false', async () => {
      const result = await run(
        vi
          .fn()
          .mockResolvedValue({ continue: false, stopReason: 'Please stop' }),
      );

      expect(result.success).toBe(false);
      expect(result.outcome).toBe('blocking');
      expect(result.output?.continue).toBe(false);
    });

    it('should treat undefined return as success', async () => {
      const result = await run(vi.fn().mockResolvedValue(undefined));

      expect(result.success).toBe(true);
      expect(result.outcome).toBe('success');
      expect(result.output).toEqual({ continue: true });
    });

    // 【補足】async 関数のコールバックでも、コンテキストを受け取り、true を返せば成功になる。
    it('should handle async callback with context', async () => {
      const mockCallback = vi
        .fn()
        .mockImplementation(async (_input, context) => {
          expect(context).toBeDefined();
          expect(context?.messages).toEqual([{ role: 'user' }]);
          return true;
        });

      const result = await run(
        mockCallback,
        {},
        { messages: [{ role: 'user' }] },
      );

      expect(result.success).toBe(true);
      expect(mockCallback).toHaveBeenCalledTimes(1);
    });
  });

  // 【補足】失敗の種類ごとに outcome を正しく区別することを検証する。
  // 自身のタイムアウト → 'timeout'、呼び出し元の中断 → 'cancelled'、コールバックの例外 → 'non_blocking_error'（処理は続行される）。
  // 例外メッセージに 'timed out' という文字列が含まれていても timeout とは判定しない点が重要。
  describe('outcome', () => {
    /** Runs a never-settling callback with a 50ms timeout on fake timers. （偽タイマー上で、決して終わらないコールバックを 50ms のタイムアウトで実行する） */
    const timedOut = async (overrides: Partial<FunctionHookConfig> = {}) => {
      // 【補足】vi.useFakeTimers() で setTimeout を偽物に置き換え、advanceTimersByTimeAsync() で時間を進める。
      // 実時間を待たずに決定的にタイムアウトを起こせる。finally で必ず本物のタイマーに戻す。
      vi.useFakeTimers();
      try {
        const execution = run(neverSettles(), { timeout: 50, ...overrides });
        await vi.advanceTimersByTimeAsync(50);
        return await execution;
      } finally {
        vi.useRealTimers();
      }
    };

    it('reports its own timeout as timeout', async () => {
      const result = await timedOut();

      expect(result.outcome).toBe('timeout');
      expect(result.success).toBe(false);
    });

    it('reports a caller abort during the callback as cancelled', async () => {
      const controller = new AbortController();
      const callback = neverSettles();

      const execution = run(
        callback,
        { timeout: 60_000 },
        { signal: controller.signal },
      );
      await vi.waitFor(() => expect(callback).toHaveBeenCalled());
      controller.abort();
      const result = await execution;

      expect(result.outcome).toBe('cancelled');
      expect(result.success).toBe(false);
    });

    it('reports a callback that throws as a non-blocking error', async () => {
      const result = await run(
        vi.fn().mockRejectedValue(new Error('timed out')),
      );

      expect(result.outcome).toBe('non_blocking_error');
    });

    it('keeps the configured error message prefix on a timeout', async () => {
      const result = await timedOut({ errorMessage: 'Policy check failed' });

      expect(result.error?.message).toBe(
        'Policy check failed: Function hook timed out after 50ms',
      );
    });

    it('reports a caller abort before the callback as cancelled', async () => {
      const controller = new AbortController();
      controller.abort();
      const callback = vi.fn();

      const result = await run(callback, {}, { signal: controller.signal });

      expect(result.outcome).toBe('cancelled');
      expect(callback).not.toHaveBeenCalled();
    });
  });

  // 【補足】実際にタイムアウトする時刻が、表示・ログ用の describeHookTimeout()（hook-timeout.ts）の説明と一致することを検証する。
  // 関数フックの timeout はミリ秒で解釈され、未設定なら DEFAULT_FUNCTION_HOOK_TIMEOUT_MS、0 は使えない値として 1ms 扱いになる。
  describe('timeout matches describeHookTimeout', () => {
    /** On fake timers: still pending after `pendingMs`, and the outcome 1ms later. （偽タイマー上で、`pendingMs` 経過時点でまだ未完了か、およびその 1ms 後の outcome を返す） */
    const runUntil = async (
      overrides: Partial<FunctionHookConfig>,
      pendingMs: number,
    ): Promise<{ pendingAfter: boolean; outcome: string | undefined }> => {
      vi.useFakeTimers();
      try {
        let settled = false;
        const execution = run(neverSettles(), overrides).then((result) => {
          settled = true;
          return result;
        });
        await vi.advanceTimersByTimeAsync(pendingMs);
        const pendingAfter = !settled;
        await vi.advanceTimersByTimeAsync(1);
        const result = await execution;
        return { pendingAfter, outcome: result.outcome };
      } finally {
        vi.useRealTimers();
      }
    };

    it('times out a configured value in milliseconds at the described delay', async () => {
      const described = describeHookTimeout(HookType.Function, 60);
      expect(described.timeoutMs).toBe(60);
      expect(await runUntil({ timeout: 60 }, 59)).toEqual({
        pendingAfter: true,
        outcome: 'timeout',
      });
    });

    it('times out an unconfigured hook at the described default', async () => {
      const described = describeHookTimeout(HookType.Function, undefined);
      expect(described.timeoutMs).toBe(DEFAULT_FUNCTION_HOOK_TIMEOUT_MS);
      expect(await runUntil({}, DEFAULT_FUNCTION_HOOK_TIMEOUT_MS - 1)).toEqual({
        pendingAfter: true,
        outcome: 'timeout',
      });
    });

    it('times out a zero timeout at once, as described', async () => {
      // Real timers: Node runs a 0 ms timer after 1 ms, fake timers do not.
      // 本物のタイマーを使う: Node は 0ms のタイマーを 1ms 後に実行するが、偽タイマーはそうしないため。
      expect(describeHookTimeout(HookType.Function, 0)).toEqual({
        timeoutMs: 1,
        source: 'unusable',
        ignoredConfiguredValue: false,
      });
      const started = Date.now();
      const result = await run(neverSettles(), { timeout: 0 });
      expect(result.outcome).toBe('timeout');
      expect(Date.now() - started).toBeLessThan(1000);
    });
  });
});
