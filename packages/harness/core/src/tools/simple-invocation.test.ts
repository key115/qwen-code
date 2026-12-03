/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: simple-invocation.ts の SimpleInvocation クラスのテスト。
// SimpleInvocation は「execute コールバック 1 つを渡すだけでツール呼び出し（invocation）を作れる」
// 汎用実装で、define-tool.ts の defineTool() から使われる。
// ここでは 2 種類の実行入口を検証する:
// - executeWithContext(ctx): 上流から渡された ToolUseContext をそのままコールバックへ渡す
// - execute(signal, updateOutput, options): 旧来のバラバラな引数から最小限の ctx を組み立てる
import { describe, it, expect, vi } from 'vitest';
import {
  SimpleInvocation,
  type SimpleInvocationConfig,
} from './simple-invocation.js';
import type { ToolUseContext } from './tool-types.js';
import type { ToolResult, ExecuteOptions } from './tools.js';

interface TestParams {
  path: string;
}

// 【補足】テスト用のヘルパー。任意の execute 関数を受け取り、ツール名 'test-tool' の
// SimpleInvocation を生成する。params を省略すると { path: '/test' } になる（デフォルト引数）。
function createTestInvocation(
  executeFn: SimpleInvocationConfig<TestParams, ToolResult>['execute'],
  params: TestParams = { path: '/test' },
) {
  const config: SimpleInvocationConfig<TestParams, ToolResult> = {
    execute: executeFn,
  };
  return new SimpleInvocation<TestParams, ToolResult>(
    params,
    config,
    'test-tool',
  );
}

describe('SimpleInvocation', () => {
  describe('executeWithContext', () => {
    // 【補足】executeWithContext() は ctx を分解・再構築せず「同じオブジェクト」を渡すことを検証する。
    // toBe は参照の同一性（Java の == 相当）を比較する。callId や toolCallScopeId、config が
    // 失われると、ツール内部でどの呼び出しかの識別や設定参照ができなくなるため重要。
    // `as unknown as X` は型を強制変換するテスト用の手段（実物の Config を作らずに済ませる）。
    it('should pass the full ctx to the callback preserving all fields', async () => {
      let receivedCtx: ToolUseContext | undefined;
      const invocation = createTestInvocation(async (_params, ctx) => {
        receivedCtx = ctx;
        return { llmContent: 'ok', returnDisplay: 'ok' };
      });

      const signal = new AbortController().signal;
      const updateOutput = vi.fn();
      const ctx: ToolUseContext = {
        signal,
        updateOutput,
        options: {
          shellExecutionConfig:
            {} as unknown as ExecuteOptions['shellExecutionConfig'],
        },
        config: {
          getProjectRoot: () => '/root',
        } as unknown as ToolUseContext['config'],
        callId: 'call-123',
        toolCallScopeId: 'sched-456',
      };

      await invocation.executeWithContext(ctx);

      expect(receivedCtx).toBe(ctx);
      expect(receivedCtx!.callId).toBe('call-123');
      expect(receivedCtx!.toolCallScopeId).toBe('sched-456');
      expect(receivedCtx!.config).toBeDefined();
    });

    // 【補足】コンストラクタで渡したパラメータがそのままコールバックの第 1 引数に届くことを確認する。
    it('should pass params correctly', async () => {
      let receivedParams: TestParams | undefined;
      const invocation = createTestInvocation(
        async (params, _ctx) => {
          receivedParams = params;
          return { llmContent: 'ok', returnDisplay: 'ok' };
        },
        { path: '/my/path' },
      );

      const ctx: ToolUseContext = { signal: new AbortController().signal };
      await invocation.executeWithContext(ctx);

      expect(receivedParams).toEqual({ path: '/my/path' });
    });
  });

  describe('execute (scattered arguments signature)', () => {
    // 【補足】旧来の execute(signal, updateOutput, options) で呼んだ場合、
    // { signal, updateOutput, options } だけの最小 ctx が作られることを確認する。
    it('should construct a minimal ctx from scatter params', async () => {
      let receivedCtx: ToolUseContext | undefined;
      const invocation = createTestInvocation(async (_params, ctx) => {
        receivedCtx = ctx;
        return { llmContent: 'ok', returnDisplay: 'ok' };
      });

      const signal = new AbortController().signal;
      const updateOutput = vi.fn();
      await invocation.execute(signal, updateOutput, {
        shellExecutionConfig:
          {} as unknown as ExecuteOptions['shellExecutionConfig'],
      });

      expect(receivedCtx!.signal).toBe(signal);
      expect(receivedCtx!.updateOutput).toBe(updateOutput);
      expect(receivedCtx!.options).toBeDefined();
      // The scattered-arguments signature does not carry callId/toolCallScopeId.
      // バラバラな引数の呼び出し形式には callId / toolCallScopeId が含まれないため undefined になる。
      expect(receivedCtx!.callId).toBeUndefined();
      expect(receivedCtx!.toolCallScopeId).toBeUndefined();
    });
  });
});
