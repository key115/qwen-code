/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { evaluatePreToolUseHook } from './preToolUseEvaluation.js';
import type { Config } from '../config/config.js';
import type { HookSystem } from './hookSystem.js';
import type { AnyDeclarativeTool, AnyToolInvocation } from '../tools/tools.js';
import type { ToolCallRequestInfo } from '../tool-executor/types.js';
import { PreToolUseHookOutput } from './types.js';
import { ToolErrorType } from '../tools/tool-error.js';
import type { AggregatedHookResult } from './hookAggregator.js';

// 【補足】このファイルの役割: hooks/preToolUseEvaluation.ts の evaluatePreToolUseHook() を検証する。
// この関数はツール実行の直前に PreToolUse フックを発火し、その結果を
//   - status: 'continue'（実行してよい。ask/allow の判断、引数の書き換え、追加コンテキストを伴うこともある）
//   - status: 'error'（実行を止める。STOP_EXECUTION / POLICY_VIOLATION / INVALID_TOOL_PARAMS）
// のどちらかに変換する。本番では tool-executor/streaming/pre-execution-gate.ts から呼ばれ、
// ユーザーが設定したフック（例: 危険なコマンドを拒否するスクリプト）がツール実行を止められるかどうかを左右する。
// HookSystem・Config・ツールはすべてモックで、フックの出力（PreToolUseHookOutput）だけを差し替えて分岐を確認する。
//
// 【補足】テスト用のツール呼び出し要求を作るヘルパー。Partial<T> は「T の全プロパティを省略可能にした型」で、
// 必要な項目だけ上書きできる（スプレッド構文 ...overrides で既定値にマージ）。
function makeRequest(
  overrides?: Partial<ToolCallRequestInfo>,
): ToolCallRequestInfo {
  return {
    callId: 'call-1',
    name: 'test_tool',
    args: {},
    prompt_id: 'prompt-1',
    ...overrides,
  };
}

// 【補足】複数フックの結果を集約した AggregatedHookResult（hookAggregator.ts）の最小形を作るヘルパー。
// finalOutput を渡した場合だけ設定し、省略時は「フックが何も返さなかった」状態を表す。
function aggregatedHookResult(
  finalOutput?: PreToolUseHookOutput,
): AggregatedHookResult {
  const result: AggregatedHookResult = {
    success: true,
    allOutputs: [],
    errors: [],
    totalDuration: 0,
  };
  if (finalOutput) {
    result.finalOutput = finalOutput;
  }
  return result;
}

describe('evaluatePreToolUseHook', () => {
  let mockHookSystem: HookSystem;
  let mockConfig: Config;
  let mockTool: AnyDeclarativeTool;
  let mockInvocation: AnyToolInvocation;

  // 【補足】各テストの前にモックを作り直す。
  //   - mockHookSystem.firePreToolUseEvent: テストごとに戻り値を差し替えるフック発火関数
  //   - mockConfig: getHookSystem() でそのモックを返す。MCP 関連は未使用なので空を返す
  //   - mockTool.build: フックが引数を書き換えたときに新しい invocation を作り直すメソッド
  beforeEach(() => {
    mockHookSystem = {
      firePreToolUseEvent: vi.fn(),
    } as unknown as HookSystem;

    mockConfig = {
      getHookSystem: vi.fn().mockReturnValue(mockHookSystem),
      getMcpClientManager: vi.fn().mockReturnValue(undefined),
      getMcpServers: vi.fn().mockReturnValue({}),
    } as unknown as Config;

    mockInvocation = {
      params: { key: 'value' },
    } as unknown as AnyToolInvocation;

    mockTool = {
      build: vi.fn().mockReturnValue(mockInvocation),
    } as unknown as AnyDeclarativeTool;
  });

  // 【補足】フックシステムが無い（フック機能が未設定）なら、何もせず実行を続ける。
  it('should return continue when no hook system is configured', async () => {
    const noHookConfig = {
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getMcpClientManager: vi.fn().mockReturnValue(undefined),
      getMcpServers: vi.fn().mockReturnValue({}),
    } as unknown as Config;

    const result = await evaluatePreToolUseHook(
      noHookConfig,
      mockTool,
      makeRequest(),
      mockInvocation,
    );

    expect(result).toEqual({ status: 'continue' });
  });

  // 【補足】フックが出力を返さなかった場合も、そのまま実行を続ける。
  it('should return continue when hook returns nothing', async () => {
    vi.mocked(mockHookSystem.firePreToolUseEvent).mockResolvedValue(
      aggregatedHookResult(),
    );

    const result = await evaluatePreToolUseHook(
      mockConfig,
      mockTool,
      makeRequest(),
      mockInvocation,
    );

    expect(result).toEqual({ status: 'continue' });
  });

  // 【補足】フックが continue: false（エージェントの処理自体を止める）を返した場合、
  // STOP_EXECUTION エラーになり、理由（getEffectiveReason）がメッセージに含まれる。
  // `as unknown as PreToolUseHookOutput` は、必要なメソッドだけ持つオブジェクトを型だけ合わせるためのキャスト。
  it('should return stop execution error when continue: false', async () => {
    vi.mocked(mockHookSystem.firePreToolUseEvent).mockResolvedValue(
      aggregatedHookResult({
        shouldStopExecution: () => true,
        getEffectiveReason: () => 'Stop immediately',
        getBlockingError: () => ({ blocked: false, reason: '' }),
      } as unknown as PreToolUseHookOutput),
    );

    const result = await evaluatePreToolUseHook(
      mockConfig,
      mockTool,
      makeRequest(),
      mockInvocation,
    );

    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.errorType).toBe(ToolErrorType.STOP_EXECUTION);
      expect(result.error.message).toContain('Stop immediately');
    }
  });

  // 【補足】「処理停止」と「ブロック（拒否）」が同時に返された場合は停止が優先される。
  // 停止は会話全体を止める強い指示なので、個別ツールの拒否より優先度が高い。
  it('should prioritize continue: false over blocking error', async () => {
    vi.mocked(mockHookSystem.firePreToolUseEvent).mockResolvedValue(
      aggregatedHookResult({
        shouldStopExecution: () => true,
        getEffectiveReason: () => 'Stop wins',
        getBlockingError: () => ({
          blocked: true,
          reason: 'This should be ignored',
        }),
      } as unknown as PreToolUseHookOutput),
    );

    const result = await evaluatePreToolUseHook(
      mockConfig,
      mockTool,
      makeRequest(),
      mockInvocation,
    );

    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.errorType).toBe(ToolErrorType.STOP_EXECUTION);
      expect(result.error.message).toContain('Stop wins');
    }
  });

  // 【補足】フックがツール実行をブロックした場合は POLICY_VIOLATION エラーになる。
  // メッセージにはフック名とコマンド（"security-check" / "./check.sh"）を含め、どのフックが拒否したか
  // （attribution: 出所の明示）をユーザーやモデルが分かるようにする。
  it('should return blocking error with attribution when hook blocks', async () => {
    vi.mocked(mockHookSystem.firePreToolUseEvent).mockResolvedValue(
      aggregatedHookResult({
        shouldStopExecution: () => false,
        getBlockingError: () => ({
          blocked: true,
          reason: 'Blocked by policy',
          hookName: 'security-check',
          hookCommand: './check.sh',
        }),
      } as unknown as PreToolUseHookOutput),
    );

    const result = await evaluatePreToolUseHook(
      mockConfig,
      mockTool,
      makeRequest(),
      mockInvocation,
    );

    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.errorType).toBe(ToolErrorType.POLICY_VIOLATION);
      expect(result.error.message).toBe(
        'security-check hook blocking error from command: "./check.sh": Blocked by policy',
      );
    }
  });

  // 【補足】フック名が無い場合は出所を付けず、汎用の「Tool execution blocked: …」形式になる。
  it('should return blocking error without attribution when hookName is missing', async () => {
    vi.mocked(mockHookSystem.firePreToolUseEvent).mockResolvedValue(
      aggregatedHookResult({
        shouldStopExecution: () => false,
        getBlockingError: () => ({
          blocked: true,
          reason: 'Blocked',
        }),
      } as unknown as PreToolUseHookOutput),
    );

    const result = await evaluatePreToolUseHook(
      mockConfig,
      mockTool,
      makeRequest(),
      mockInvocation,
    );

    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.error.message).toBe('Tool execution blocked: Blocked');
    }
  });

  // 【補足】フックが decision: 'ask' を返すと、実行は続行扱いだが hookDecision='ask' として
  // 呼び出し側にユーザー確認を求めさせる。確認ダイアログに出す文言（hookSystemMessage）には、
  // UI 専用の systemMessage ではなく reason が使われることも検証している。
  it('should return ask decision when hook returns ask', async () => {
    vi.mocked(mockHookSystem.firePreToolUseEvent).mockResolvedValue(
      aggregatedHookResult({
        shouldStopExecution: () => false,
        getBlockingError: () => ({ blocked: false }),
        isAskDecision: () => true,
        getAdditionalContext: () => undefined,
        decision: 'ask',
        reason: 'Please confirm this action',
        systemMessage: 'UI-only warning',
      } as unknown as PreToolUseHookOutput),
    );

    const result = await evaluatePreToolUseHook(
      mockConfig,
      mockTool,
      makeRequest(),
      mockInvocation,
    );

    expect(result.status).toBe('continue');
    if (result.status === 'continue') {
      expect(result.hookDecision).toBe('ask');
      expect(result.hookSystemMessage).toBe('Please confirm this action');
    }
  });

  // 【補足】フックが明示的に 'allow' を返した場合、hookDecision='allow' として伝わる
  // （呼び出し側で通常の権限確認を省略する判断材料になる）。
  it('should return allow decision when hook explicitly allows', async () => {
    vi.mocked(mockHookSystem.firePreToolUseEvent).mockResolvedValue(
      aggregatedHookResult({
        shouldStopExecution: () => false,
        getBlockingError: () => ({ blocked: false }),
        isAskDecision: () => false,
        getAdditionalContext: () => undefined,
        decision: 'allow',
      } as unknown as PreToolUseHookOutput),
    );

    const result = await evaluatePreToolUseHook(
      mockConfig,
      mockTool,
      makeRequest(),
      mockInvocation,
    );

    expect(result.status).toBe('continue');
    if (result.status === 'continue') {
      expect(result.hookDecision).toBe('allow');
    }
  });

  // 【補足】フックが updatedInput でツール引数を書き換えた場合:
  //   1. tool.build(書き換え後の引数) で invocation を作り直す（引数の検証も兼ねる）
  //   2. modifiedArgs と newInvocation を結果として返す
  // 元の params にあった removedByHook はフック側で消されたので、元の値とマージして復活させてはいけない
  // （書き換え後の引数をそのまま使う）ことも確認している。
  it('should return modified args when hook modifies tool input', async () => {
    mockInvocation = {
      params: { key: 'value', removedByHook: 'do not restore' },
    } as unknown as AnyToolInvocation;
    const modifiedInput = { key: 'modified' };
    const mockBeforeOutput = new PreToolUseHookOutput({
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: modifiedInput,
      },
    });
    vi.mocked(mockHookSystem.firePreToolUseEvent).mockResolvedValue(
      aggregatedHookResult(mockBeforeOutput),
    );

    const newInvocation = {
      params: modifiedInput,
    } as unknown as AnyToolInvocation;
    vi.mocked(mockTool.build).mockReturnValue(newInvocation);

    const result = await evaluatePreToolUseHook(
      mockConfig,
      mockTool,
      makeRequest(),
      mockInvocation,
    );

    expect(result.status).toBe('continue');
    if (result.status === 'continue') {
      expect(result.modifiedArgs).toEqual(modifiedInput);
      expect(result.newInvocation).toBe(newInvocation);
      expect(mockTool.build).toHaveBeenCalledWith(modifiedInput, undefined);
    }
  });

  // 【補足】書き換え後の引数がツールの検証（build 内）で失敗した場合は INVALID_TOOL_PARAMS エラーにする。
  // フックが不正な引数を作ってもツールがそのまま実行されないようにするため。
  it('should return error when modified args fail validation', async () => {
    const mockBeforeOutput = new PreToolUseHookOutput({
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: { key: 'bad' },
      },
    });
    vi.mocked(mockHookSystem.firePreToolUseEvent).mockResolvedValue(
      aggregatedHookResult(mockBeforeOutput),
    );

    vi.mocked(mockTool.build).mockImplementation(() => {
      throw new Error('Invalid parameter: key');
    });

    const result = await evaluatePreToolUseHook(
      mockConfig,
      mockTool,
      makeRequest(),
      mockInvocation,
    );

    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.errorType).toBe(ToolErrorType.INVALID_TOOL_PARAMS);
      expect(result.error.message).toContain('Invalid parameter: key');
    }
  });

  // 【補足】フックが additionalContext を返した場合、モデルに追加で伝える文脈として結果に含める。
  it('should return additionalContext when hook provides it', async () => {
    const mockBeforeOutput = new PreToolUseHookOutput({
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: 'important context',
      },
    });
    vi.mocked(mockHookSystem.firePreToolUseEvent).mockResolvedValue(
      aggregatedHookResult(mockBeforeOutput),
    );

    const result = await evaluatePreToolUseHook(
      mockConfig,
      mockTool,
      makeRequest(),
      mockInvocation,
    );

    expect(result.status).toBe('continue');
    if (result.status === 'continue') {
      expect(result.additionalContext).toBe('important context');
    }
  });

  // 【補足】updatedInput が無ければ引数は書き換えず、tool.build も呼ばない（無駄な再構築をしない）。
  it('should not return modifiedArgs when hook does not provide tool_input', async () => {
    const mockBeforeOutput = new PreToolUseHookOutput({
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        // No updatedInput
        // updatedInput なし
      },
    });
    vi.mocked(mockHookSystem.firePreToolUseEvent).mockResolvedValue(
      aggregatedHookResult(mockBeforeOutput),
    );

    const result = await evaluatePreToolUseHook(
      mockConfig,
      mockTool,
      makeRequest(),
      mockInvocation,
    );

    expect(result.status).toBe('continue');
    if (result.status === 'continue') {
      expect(result.modifiedArgs).toBeUndefined();
      expect(result.newInvocation).toBeUndefined();
      expect(mockTool.build).not.toHaveBeenCalled();
    }
  });
});
