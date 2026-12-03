/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tool-execution-lifecycle.ts の runToolUseLifecycle() のテスト。
// runToolUseLifecycle は「1 回のツール呼び出し」を次の段階で実行するパイプライン:
//   1. 実行時検証（invocation.validateBeforePermission。例: 編集前にファイルを読んだか）
//   2. 実行前ゲート（preExecutionGate: BeforeTool フック・ポリシー・ユーザー確認）
//   3. 実行（execute）
//   4. 実行後処理（postExecution: AfterTool フック等）
// 結果の stage（'validation' / 'pre-gate' / 'execution' / 'post-hook' / 'abort'）で、どの段階で
// 止まったかを呼び出し元に伝える。主な呼び出し元は streaming-tool-executor.ts。
// 各段階のコールバックはすべて引数で注入されるため、テストでは vi.fn() のモックを渡して
// 「呼ばれたか・呼ばれた順番・結果がどう伝わるか」を検証する。中断（AbortSignal）の扱いも重点。
import { describe, it, expect, vi } from 'vitest';
import {
  runToolUseLifecycle,
  type ToolUseLifecycleOptions,
  type PreExecutionOutcome,
} from './tool-execution-lifecycle.js';
import type { ToolCallRequestInfo } from '../tool-executor/types.js';
import type {
  AnyDeclarativeTool,
  AnyToolInvocation,
  ToolResult,
} from './tools.js';

// ---------------------------------------------------------------------------
// ヘルパー（テスト用のダミーオブジェクトを作る関数群）
// Helpers
// ---------------------------------------------------------------------------

function makeRequest(name = 'test_tool'): ToolCallRequestInfo {
  return {
    callId: `call-${name}`,
    name,
    args: {},
    prompt_id: 'test',
  };
}

// 【補足】ツール定義のダミー。必要なプロパティだけ持つオブジェクトを `as unknown as` で型変換している
// （TypeScript の型チェックを通すための強制キャスト。Java の無検査キャストに近い）。
function makeTool(name = 'test_tool'): AnyDeclarativeTool {
  return {
    name,
    isConcurrencySafe: vi.fn().mockReturnValue(true),
    build: vi.fn(),
  } as unknown as AnyDeclarativeTool;
}

function makeInvocation(): AnyToolInvocation {
  return {
    params: {},
    getDescription: () => 'test',
    toolLocations: () => [],
    execute: async () => ({
      llmContent: 'test result',
      returnDisplay: 'test result',
    }),
  } as unknown as AnyToolInvocation;
}

function makeSuccessResult(content = 'test result'): ToolResult {
  return {
    llmContent: content,
    returnDisplay: content,
  };
}

function makeErrorResult(message = 'tool error'): ToolResult {
  return {
    llmContent: message,
    returnDisplay: message,
    error: { message, type: undefined },
  };
}

// 【補足】runToolUseLifecycle に渡すオプションの既定値。overrides で一部だけ差し替えられる。
// execute は既定で成功結果を返すモック。
function defaultOptions(
  overrides?: Partial<ToolUseLifecycleOptions>,
): ToolUseLifecycleOptions {
  const ac = new AbortController();
  return {
    invocation: makeInvocation(),
    request: makeRequest(),
    tool: makeTool(),
    signal: overrides?.signal ?? ac.signal,
    execute: vi.fn().mockResolvedValue(makeSuccessResult()),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// テスト本体
// Tests
// ---------------------------------------------------------------------------

describe('runToolUseLifecycle', () => {
  describe('basic execution', () => {
    it('executes successfully with no gates', async () => {
      const result = await runToolUseLifecycle(defaultOptions());

      expect(result.result).toBeDefined();
      expect(result.result!.llmContent).toBe('test result');
      expect(result.error).toBeUndefined();
      expect(result.cancelled).toBe(false);
      expect(result.stage).toBe('execution');
    });

    // 【補足】execute コールバックが invocation と中断シグナル（AbortSignal）を受け取ることを確認。
    it('passes invocation and signal to execute callback', async () => {
      const executeFn = vi.fn().mockResolvedValue(makeSuccessResult());
      const invocation = makeInvocation();
      const ac = new AbortController();

      await runToolUseLifecycle(
        defaultOptions({
          invocation,
          signal: ac.signal,
          execute: executeFn,
        }),
      );

      expect(executeFn).toHaveBeenCalledWith(invocation, ac.signal);
    });

    // 【補足】例外ではなく ToolResult.error で返された失敗も error として報告される（結果本体も残る）。
    it('reports error from ToolResult.error field', async () => {
      const result = await runToolUseLifecycle(
        defaultOptions({
          execute: vi
            .fn()
            .mockResolvedValue(makeErrorResult('something broke')),
        }),
      );

      expect(result.result).toBeDefined();
      expect(result.error).toBeDefined();
      expect(result.error!.message).toBe('something broke');
      expect(result.cancelled).toBe(false);
      expect(result.stage).toBe('execution');
    });
  });

  // 【補足】中断（AbortController.abort()）がどの時点で起きても cancelled として扱われることの検証。
  // toolDenialKind は中断の種類: 開始前なら 'cancelled'、実行中/実行後なら 'interrupted'。
  describe('abort handling', () => {
    it('returns cancelled if signal already aborted before start', async () => {
      const ac = new AbortController();
      ac.abort('already cancelled');

      const result = await runToolUseLifecycle(
        defaultOptions({ signal: ac.signal }),
      );

      expect(result.cancelled).toBe(true);
      expect(result.stage).toBe('abort');
      expect(result.toolDenialKind).toBe('cancelled');
      expect(result.error!.message).toContain('cancelled');
    });

    // 【補足】ゲートの最中に中断されたら、ゲートが proceed を返しても実行に進まない。
    it('returns cancelled if signal aborted during pre-execution gate', async () => {
      const ac = new AbortController();

      const preExecutionGate = vi.fn().mockImplementation(async () => {
        ac.abort('user abort');
        return { status: 'proceed' } as PreExecutionOutcome;
      });

      const result = await runToolUseLifecycle(
        defaultOptions({ signal: ac.signal, preExecutionGate }),
      );

      expect(result.cancelled).toBe(true);
      expect(result.stage).toBe('abort');
    });

    it('returns cancelled if execute throws AbortError', async () => {
      const ac = new AbortController();

      const execute = vi.fn().mockImplementation(async () => {
        ac.abort();
        throw new DOMException('Aborted', 'AbortError');
      });

      const result = await runToolUseLifecycle(
        defaultOptions({ signal: ac.signal, execute }),
      );

      expect(result.cancelled).toBe(true);
      expect(result.stage).toBe('execution');
      expect(result.toolDenialKind).toBe('interrupted');
    });

    // 【補足】実行は完了したがその直後に中断された場合も cancelled。ただし結果は捨てずに残す。
    it('returns cancelled if signal aborted after execution completes', async () => {
      const ac = new AbortController();

      const execute = vi.fn().mockImplementation(async () => {
        ac.abort();
        return makeSuccessResult();
      });

      const result = await runToolUseLifecycle(
        defaultOptions({ signal: ac.signal, execute }),
      );

      expect(result.cancelled).toBe(true);
      expect(result.stage).toBe('execution');
      expect(result.toolDenialKind).toBe('interrupted');
      // （訳）キャンセル扱いでも結果は取得できる
      // The result is still available even though cancelled
      expect(result.result).toBeDefined();
    });
  });

  // 【補足】実行前ゲートの各結果（proceed / denied / cancelled / hook-error / 例外）の扱いを検証する。
  describe('pre-execution gate', () => {
    // 【補足】実行時検証で失敗したら、ゲート（＝ユーザーへの確認）も実行もせず stage 'validation' で返す。
    // 確認ダイアログを出す前に弾くことで、どうせ失敗する呼び出しでユーザーを煩わせない。
    it('returns runtime validation errors before invoking the gate', async () => {
      const validationResult = makeErrorResult('read the file first');
      const validateBeforePermission = vi
        .fn()
        .mockResolvedValue(validationResult);
      const invocation = {
        ...makeInvocation(),
        validateBeforePermission,
      } as AnyToolInvocation;
      const preExecutionGate = vi.fn();
      const execute = vi.fn();

      const result = await runToolUseLifecycle(
        defaultOptions({ invocation, preExecutionGate, execute }),
      );

      expect(validateBeforePermission).toHaveBeenCalledWith(
        expect.objectContaining({
          signal: expect.any(AbortSignal),
          callId: 'call-test_tool',
        }),
      );
      expect(preExecutionGate).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(result.result).toBe(validationResult);
      expect(result.error?.message).toBe('read the file first');
      expect(result.stage).toBe('validation');
    });

    it('runs the gate after runtime validation succeeds', async () => {
      const callOrder: string[] = [];
      const invocation = {
        ...makeInvocation(),
        validateBeforePermission: vi.fn().mockImplementation(async () => {
          callOrder.push('validation');
          return undefined;
        }),
      } as AnyToolInvocation;
      const preExecutionGate = vi.fn().mockImplementation(async () => {
        callOrder.push('gate');
        return { status: 'proceed' } as PreExecutionOutcome;
      });
      const execute = vi.fn().mockImplementation(async () => {
        callOrder.push('execute');
        return makeSuccessResult();
      });

      await runToolUseLifecycle(
        defaultOptions({ invocation, preExecutionGate, execute }),
      );

      expect(callOrder).toEqual(['validation', 'gate', 'execute']);
    });

    it('proceeds when gate returns proceed', async () => {
      const preExecutionGate = vi
        .fn()
        .mockResolvedValue({ status: 'proceed' } as PreExecutionOutcome);

      const result = await runToolUseLifecycle(
        defaultOptions({ preExecutionGate }),
      );

      expect(preExecutionGate).toHaveBeenCalled();
      expect(result.result).toBeDefined();
      expect(result.stage).toBe('execution');
    });

    // 【補足】denied の場合は実行せず、拒否理由（toolDenialKind / userFeedback / decisionReason 等）を
    // 結果にそのまま引き継ぐ。これらはモデルへの返答や権限ログに使われる。
    it('blocks execution when gate returns denied', async () => {
      const executeFn = vi.fn();
      const preExecutionGate = vi.fn().mockResolvedValue({
        status: 'denied',
        error: new Error('Policy violation'),
        toolDenialKind: 'permission-rule',
        userFeedback: 'Use a different approach',
        decisionReasonType: 'mode',
        decisionReason: 'Denied by configured mode',
      } as PreExecutionOutcome);

      const result = await runToolUseLifecycle(
        defaultOptions({ preExecutionGate, execute: executeFn }),
      );

      expect(executeFn).not.toHaveBeenCalled();
      expect(result.result).toBeUndefined();
      expect(result.error!.message).toBe('Policy violation');
      expect(result.cancelled).toBe(false);
      expect(result.stage).toBe('pre-gate');
      expect(result.toolDenialKind).toBe('permission-rule');
      expect(result.userFeedback).toBe('Use a different approach');
      expect(result.decisionReasonType).toBe('mode');
      expect(result.decisionReason).toBe('Denied by configured mode');
    });

    // 【補足】ゲートが deny と同時にターン全体を中断した場合、中断（cancelled）ではなく
    // deny（拒否）として扱う。モデルに「拒否された」という情報を正しく伝えるため。
    it('preserves a denied outcome when the gate also aborts the turn', async () => {
      const ac = new AbortController();
      const executeFn = vi.fn();
      const preExecutionGate = vi.fn().mockImplementation(async () => {
        ac.abort();
        return {
          status: 'denied',
          error: new Error('Denied by PermissionRequest hook'),
        } as PreExecutionOutcome;
      });

      const result = await runToolUseLifecycle(
        defaultOptions({
          signal: ac.signal,
          preExecutionGate,
          execute: executeFn,
        }),
      );

      expect(executeFn).not.toHaveBeenCalled();
      expect(ac.signal.aborted).toBe(true);
      expect(result.error?.message).toBe('Denied by PermissionRequest hook');
      expect(result.cancelled).toBe(false);
      expect(result.stage).toBe('pre-gate');
    });

    // 【補足】cancelled（確認プロンプトが回答なしで中断された）なら cancelled: true。
    it('cancels execution when gate returns cancelled', async () => {
      const executeFn = vi.fn();
      const preExecutionGate = vi.fn().mockResolvedValue({
        status: 'cancelled',
        error: new Error('User denied execution'),
      } as PreExecutionOutcome);

      const result = await runToolUseLifecycle(
        defaultOptions({ preExecutionGate, execute: executeFn }),
      );

      expect(executeFn).not.toHaveBeenCalled();
      expect(result.cancelled).toBe(true);
      expect(result.error!.message).toBe('User denied execution');
      expect(result.stage).toBe('pre-gate');
    });

    // 【補足】フック自体の評価が失敗した場合も実行はしない（安全側に倒す）。
    it('handles hook-error outcome', async () => {
      const executeFn = vi.fn();
      const preExecutionGate = vi.fn().mockResolvedValue({
        status: 'hook-error',
        error: new Error('Hook crashed'),
      } as PreExecutionOutcome);

      const result = await runToolUseLifecycle(
        defaultOptions({ preExecutionGate, execute: executeFn }),
      );

      expect(executeFn).not.toHaveBeenCalled();
      expect(result.error!.message).toBe('Hook crashed');
      expect(result.cancelled).toBe(false);
      expect(result.stage).toBe('pre-gate');
    });

    it('catches thrown errors from gate', async () => {
      const preExecutionGate = vi
        .fn()
        .mockRejectedValue(new Error('gate explosion'));

      const result = await runToolUseLifecycle(
        defaultOptions({ preExecutionGate }),
      );

      expect(result.error!.message).toBe('gate explosion');
      expect(result.stage).toBe('pre-gate');
    });

    // 【補足】ゲートは (invocation, request, tool, signal, 第 5 引数) で呼ばれる。第 5 引数はこのテストでは undefined。
    it('passes correct arguments to gate', async () => {
      const invocation = makeInvocation();
      const request = makeRequest('my_tool');
      const tool = makeTool('my_tool');
      const ac = new AbortController();

      const preExecutionGate = vi
        .fn()
        .mockResolvedValue({ status: 'proceed' } as PreExecutionOutcome);

      await runToolUseLifecycle(
        defaultOptions({
          invocation,
          request,
          tool,
          signal: ac.signal,
          preExecutionGate,
        }),
      );

      expect(preExecutionGate).toHaveBeenCalledWith(
        invocation,
        request,
        tool,
        ac.signal,
        undefined,
      );
    });

    // 【補足】ゲート（フック等）が引数を書き換えた（modifiedArgs）場合、tool.build() で invocation を
    // 作り直してから実行する。request.args も更新され、結果の invocation は作り直したものになる。
    // 例: フックがパスを /tmp/original から /tmp/modified に差し替えるケース。
    it('rebuilds invocation with modified args before execute', async () => {
      const originalInvocation = makeInvocation();
      const rebuiltInvocation = {
        ...makeInvocation(),
        params: { path: '/tmp/modified' },
      } as AnyToolInvocation;
      const request = makeRequest('my_tool');
      request.args = { path: '/tmp/original' };
      const tool = makeTool('my_tool');
      (tool.build as ReturnType<typeof vi.fn>).mockReturnValue(
        rebuiltInvocation,
      );
      const execute = vi.fn().mockResolvedValue(makeSuccessResult());
      const modifiedArgs = { path: '/tmp/modified' };

      const result = await runToolUseLifecycle(
        defaultOptions({
          invocation: originalInvocation,
          request,
          tool,
          preExecutionGate: vi.fn().mockResolvedValue({
            status: 'proceed',
            modifiedArgs,
          } as PreExecutionOutcome),
          execute,
        }),
      );

      expect(tool.build).toHaveBeenCalledWith(modifiedArgs, undefined);
      expect(request.args).toEqual(modifiedArgs);
      expect(execute).toHaveBeenCalledWith(
        rebuiltInvocation,
        expect.anything(),
      );
      expect(result.invocation).toBe(rebuiltInvocation);
    });
  });

  // 【補足】execute が例外を投げても runToolUseLifecycle 自体は例外を投げず、error に変換して返す。
  describe('execution errors', () => {
    it('catches thrown errors from execute', async () => {
      const execute = vi.fn().mockRejectedValue(new Error('execution boom'));

      const result = await runToolUseLifecycle(defaultOptions({ execute }));

      expect(result.result).toBeUndefined();
      expect(result.error!.message).toBe('execution boom');
      expect(result.cancelled).toBe(false);
      expect(result.stage).toBe('execution');
    });

    // 【補足】文字列など Error 以外が throw されても message に変換される。
    it('wraps non-Error throws', async () => {
      const execute = vi.fn().mockRejectedValue('string error');

      const result = await runToolUseLifecycle(defaultOptions({ execute }));

      expect(result.error!.message).toBe('string error');
    });
  });

  // 【補足】postExecution（AfterTool フック等）は実行が成功したときだけ呼ばれる。
  describe('post-execution callback', () => {
    it('calls postExecution after successful execution', async () => {
      const invocation = makeInvocation();
      const request = makeRequest();
      const tool = makeTool();
      const toolResult = makeSuccessResult('done');
      const postExecution = vi.fn();

      await runToolUseLifecycle(
        defaultOptions({
          invocation,
          request,
          tool,
          execute: vi.fn().mockResolvedValue(toolResult),
          postExecution,
        }),
      );

      expect(postExecution).toHaveBeenCalledWith(
        invocation,
        request,
        tool,
        toolResult,
      );
    });

    it('does not call postExecution if pre-gate blocks', async () => {
      const postExecution = vi.fn();
      const preExecutionGate = vi.fn().mockResolvedValue({
        status: 'denied',
        error: new Error('blocked'),
      } as PreExecutionOutcome);

      await runToolUseLifecycle(
        defaultOptions({ preExecutionGate, postExecution }),
      );

      expect(postExecution).not.toHaveBeenCalled();
    });

    it('does not call postExecution if execution throws', async () => {
      const postExecution = vi.fn();
      const execute = vi.fn().mockRejectedValue(new Error('boom'));

      await runToolUseLifecycle(defaultOptions({ execute, postExecution }));

      expect(postExecution).not.toHaveBeenCalled();
    });

    it('reports post-hook error while preserving result', async () => {
      const toolResult = makeSuccessResult('good result');
      const postExecution = vi
        .fn()
        .mockRejectedValue(new Error('after-hook failed'));

      const result = await runToolUseLifecycle(
        defaultOptions({
          execute: vi.fn().mockResolvedValue(toolResult),
          postExecution,
        }),
      );

      // （訳）実行後フックが失敗しても、実行結果は保持される
      // Result is preserved even when post-hook fails
      expect(result.result).toBe(toolResult);
      expect(result.error!.message).toBe('after-hook failed');
      expect(result.cancelled).toBe(false);
      expect(result.stage).toBe('post-hook');
    });
  });

  // 【補足】ゲート → 実行 → 実行後処理 の順序を記録して確認する統合的なテスト。
  describe('full pipeline', () => {
    it('runs gate → execute → post-execution in order', async () => {
      const callOrder: string[] = [];

      const preExecutionGate = vi.fn().mockImplementation(async () => {
        callOrder.push('gate');
        return { status: 'proceed' } as PreExecutionOutcome;
      });

      const execute = vi.fn().mockImplementation(async () => {
        callOrder.push('execute');
        return makeSuccessResult();
      });

      const postExecution = vi.fn().mockImplementation(async () => {
        callOrder.push('post');
      });

      const result = await runToolUseLifecycle(
        defaultOptions({ preExecutionGate, execute, postExecution }),
      );

      expect(callOrder).toEqual(['gate', 'execute', 'post']);
      expect(result.result).toBeDefined();
      expect(result.error).toBeUndefined();
    });
  });
});
