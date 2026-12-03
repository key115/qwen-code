/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tool-hooks.ts のテスト。ツール実行の前後に走る「フック」
// （ユーザーが設定する外部スクリプト。PreToolUse = 実行前、PostToolUse = 実行後、
// PostToolUseFailure = 失敗時）の出力を、ツール実行パイプラインが扱える形に変換する関数群を検証する。
// 主な呼び出し元は tool-execution-lifecycle.ts / スケジューラーの実行前ゲート【推測】。
import { describe, it, expect, vi } from 'vitest';
import {
  mapHookDecisionToPermission,
  translatePreToolHookOutput,
  translatePostToolHookOutput,
  resolveHookPermissionDecision,
  handlePostToolUseFailure,
  applyFailureHookResult,
} from './tool-hooks.js';
import { DefaultHookOutput, PreToolUseHookOutput } from '../hooks/types.js';
import type { PostToolUseFailureHookResult } from './hook-types.js';
import type { PermissionDecision } from './tool-types.js';
import type { ToolResult } from './tools.js';

// （訳）フックの判定文字列（allow/deny/ask/未指定）を権限判定の値に対応付ける関数。未指定は 'none'（意見なし）。
// ==================== mapHookDecisionToPermission ====================

describe('mapHookDecisionToPermission', () => {
  it('maps allow to allow', () => {
    expect(mapHookDecisionToPermission('allow')).toBe('allow');
  });

  it('maps deny to deny', () => {
    expect(mapHookDecisionToPermission('deny')).toBe('deny');
  });

  it('maps ask to ask', () => {
    expect(mapHookDecisionToPermission('ask')).toBe('ask');
  });

  it('maps undefined to none', () => {
    expect(mapHookDecisionToPermission(undefined)).toBe('none');
  });
});

// （訳）PreToolUse フックの出力を、権限判定・停止フラグ・入力の書き換え・追加コンテキストに変換する関数。
// 【補足】フック出力の continue: false はエージェントの処理自体を止める指示（stop）で、stopReason が理由になる
// （PostToolUse 側の 'translates stop execution' も同じ意味）。
// ==================== translatePreToolHookOutput ====================

describe('translatePreToolHookOutput', () => {
  it('returns undefined for null/undefined input', () => {
    expect(translatePreToolHookOutput(null)).toBeUndefined();
    expect(translatePreToolHookOutput(undefined)).toBeUndefined();
  });

  it('translates a simple allow decision', () => {
    const output = new DefaultHookOutput({ decision: 'allow' });
    const result = translatePreToolHookOutput(output);
    expect(result).toBeDefined();
    expect(result!.hookPermissionResult).toBe('allow');
    expect(result!.stop).toBeUndefined();
    expect(result!.preventContinuation).toBeUndefined();
  });

  // 【補足】deny なら preventContinuation（このツール呼び出しを続行させない）が立ち、理由も渡る。
  it('translates a deny/block decision with reason', () => {
    const output = new DefaultHookOutput({
      decision: 'deny',
      reason: 'forbidden',
    });
    const result = translatePreToolHookOutput(output);
    expect(result!.hookPermissionResult).toBe('deny');
    expect(result!.preventContinuation).toBe(true);
    expect(result!.reason).toBe('forbidden');
  });

  it('translates stop execution', () => {
    const output = new DefaultHookOutput({
      continue: false,
      stopReason: 'halt',
    });
    const result = translatePreToolHookOutput(output);
    expect(result!.stop).toBe(true);
    expect(result!.preventContinuation).toBe(true);
    expect(result!.reason).toBe('halt');
  });

  // 【補足】PreToolUse 専用の出力クラスに限り、updatedInput（ツール引数の書き換え）を取り出す。
  it('extracts modified input from PreToolUseHookOutput', () => {
    const output = new PreToolUseHookOutput({
      hookSpecificOutput: {
        updatedInput: { path: '/new/path' },
      },
    });
    const result = translatePreToolHookOutput(output);
    expect(result!.hookUpdatedInput).toEqual({ path: '/new/path' });
  });

  // 【補足】汎用の出力クラスでは引数の書き換えを受け付けない（フックの種類を取り違えた出力で
  // 引数が勝手に変わるのを防ぐ）。
  it('does not extract modified input from DefaultHookOutput', () => {
    const output = new DefaultHookOutput({
      hookSpecificOutput: {
        tool_input: { path: '/new/path' },
      },
    });
    const result = translatePreToolHookOutput(output);
    expect(result!.hookUpdatedInput).toBeUndefined();
  });

  // 【補足】additionalContext はモデルに追加で伝える文脈情報。
  it('extracts additional context', () => {
    const output = new DefaultHookOutput({
      hookSpecificOutput: {
        additionalContext: 'some context',
      },
    });
    const result = translatePreToolHookOutput(output);
    expect(result!.additionalContext).toBe('some context');
  });
});

// （訳）PostToolUse フックの出力を、停止・ブロッキングエラー・追加コンテキストに変換する関数。
// ==================== translatePostToolHookOutput ====================

describe('translatePostToolHookOutput', () => {
  it('returns undefined for null/undefined input', () => {
    expect(translatePostToolHookOutput(null)).toBeUndefined();
    expect(translatePostToolHookOutput(undefined)).toBeUndefined();
  });

  it('translates stop execution', () => {
    const output = new DefaultHookOutput({
      continue: false,
      stopReason: 'done',
    });
    const result = translatePostToolHookOutput(output);
    expect(result!.stop).toBe(true);
    expect(result!.reason).toBe('done');
  });

  // 【補足】実行後フックの deny は「結果に問題がある」というブロッキングエラー（モデルに伝えるエラー）になる。
  it('translates blocking error', () => {
    const output = new DefaultHookOutput({
      decision: 'deny',
      reason: 'bad result',
    });
    const result = translatePostToolHookOutput(output);
    expect(result!.blockingError).toBe('bad result');
  });

  it('translates additional context', () => {
    const output = new DefaultHookOutput({
      hookSpecificOutput: {
        additionalContext: 'extra info',
      },
    });
    const result = translatePostToolHookOutput(output);
    expect(result!.additionalContexts).toEqual(['extra info']);
  });

  // 【補足】何も指示しないフック出力でも undefined ではなく空の結果を返す（呼び出し側の分岐を単純にするため【推測】）。
  it('returns empty result for no-op hook output', () => {
    const output = new DefaultHookOutput({});
    const result = translatePostToolHookOutput(output);
    expect(result).toBeDefined();
    expect(result!.stop).toBeUndefined();
    expect(result!.blockingError).toBeUndefined();
    expect(result!.additionalContexts).toBeUndefined();
  });
});

// （訳）フックの判定と権限ポリシーの判定を合成し、最終判定とその出所（source）を決める関数。
// 【補足】優先順位: フックの deny > ポリシーの deny > フックの allow / ask > ポリシーの判定 > 既定の allow。
// ask は 'ask_user'（ユーザーに確認）に変換される。source は判定の出所（'hook' / 'permission' / 'default'）。
// ==================== resolveHookPermissionDecision ====================

describe('resolveHookPermissionDecision', () => {
  it('hook deny overrides everything', () => {
    const policy: PermissionDecision = { decision: 'allow' };
    const result = resolveHookPermissionDecision('deny', policy);
    expect(result.decision).toBe('deny');
    expect(result.source).toBe('hook');
  });

  // 【補足】フックが allow と言っても、ポリシーの deny は覆せない（フックで制限を回避させない）。
  it('policy deny overrides hook allow', () => {
    const policy: PermissionDecision = {
      decision: 'deny',
      reason: 'policy says no',
    };
    const result = resolveHookPermissionDecision('allow', policy);
    expect(result.decision).toBe('deny');
    expect(result.source).toBe('permission');
    expect(result.reason).toBe('policy says no');
  });

  it('hook allow passes when policy is not deny', () => {
    const policy: PermissionDecision = { decision: 'ask_user' };
    const result = resolveHookPermissionDecision('allow', policy);
    expect(result.decision).toBe('allow');
    expect(result.source).toBe('hook');
  });

  it('hook ask produces ask_user', () => {
    const policy: PermissionDecision = { decision: 'allow' };
    const result = resolveHookPermissionDecision('ask', policy);
    expect(result.decision).toBe('ask_user');
    expect(result.source).toBe('hook');
  });

  it('hook none falls through to policy', () => {
    const policy: PermissionDecision = {
      decision: 'ask_user',
      reason: 'need confirmation',
    };
    const result = resolveHookPermissionDecision('none', policy);
    expect(result.decision).toBe('ask_user');
    expect(result.source).toBe('permission');
  });

  // 【補足】どちらも意見が無ければ allow（source: 'default'）。
  it('defaults to allow when both are undefined', () => {
    const result = resolveHookPermissionDecision(undefined, undefined);
    expect(result.decision).toBe('allow');
    expect(result.source).toBe('default');
  });

  it('hook deny overrides policy deny (hook is source)', () => {
    const policy: PermissionDecision = { decision: 'deny', reason: 'policy' };
    const result = resolveHookPermissionDecision('deny', policy);
    expect(result.decision).toBe('deny');
    expect(result.source).toBe('hook');
  });
});

// （訳）ツール失敗時に PostToolUseFailure ハンドラーを呼び、回復結果や詳しいエラーを受け取る関数。
// ==================== handlePostToolUseFailure ====================

describe('handlePostToolUseFailure', () => {
  it('returns undefined when no handler is provided', async () => {
    const result = await handlePostToolUseFailure(
      'test-tool',
      new Error('oops'),
      {},
    );
    expect(result).toBeUndefined();
  });

  it('calls the handler and returns its result', async () => {
    const recoveredResult: ToolResult = {
      llmContent: 'recovered',
      returnDisplay: 'recovered',
    };
    const handler = vi.fn().mockResolvedValue({
      recoveredResult,
    } satisfies PostToolUseFailureHookResult);

    const result = await handlePostToolUseFailure(
      'test-tool',
      new Error('oops'),
      { key: 'value' },
      handler,
    );

    expect(handler).toHaveBeenCalledWith('test-tool', expect.any(Error), {
      key: 'value',
    });
    expect(result?.recoveredResult).toBe(recoveredResult);
  });

  // 【補足】ハンドラー自体が失敗しても例外を外に出さない。失敗処理の失敗で元のエラーが隠れるのを防ぐ。
  it('swallows handler errors and returns undefined', async () => {
    const handler = vi.fn().mockRejectedValue(new Error('handler crashed'));
    const result = await handlePostToolUseFailure(
      'test-tool',
      new Error('original'),
      {},
      handler,
    );
    expect(result).toBeUndefined();
  });

  // 【補足】enhancedError はより分かりやすく書き直したエラーメッセージ。
  it('returns enhanced error from handler', async () => {
    const handler = vi.fn().mockResolvedValue({
      enhancedError: 'Better error message: file not found at /path',
    } satisfies PostToolUseFailureHookResult);

    const result = await handlePostToolUseFailure(
      'test-tool',
      new Error('original'),
      {},
      handler,
    );
    expect(result?.enhancedError).toBe(
      'Better error message: file not found at /path',
    );
  });
});

// （訳）失敗時フックの結果を適用し、「回復した結果」か「（強化された）エラー」かを返す関数。
// 【補足】戻り値は recovered: true/false で判別するユニオン型（判別可能なユニオン）。
// if (applied.recovered) で絞り込むと、TypeScript が result / error のどちらがあるかを型で判断できる。
// ==================== applyFailureHookResult ====================

describe('applyFailureHookResult', () => {
  const originalError = new Error('original error');

  it('returns original error when no failure result', () => {
    const applied = applyFailureHookResult(undefined, originalError);
    expect(applied.recovered).toBe(false);
    if (!applied.recovered) {
      expect(applied.error).toBe(originalError);
    }
  });

  it('returns original error when failure result is empty', () => {
    const applied = applyFailureHookResult({}, originalError);
    expect(applied.recovered).toBe(false);
    if (!applied.recovered) {
      expect(applied.error).toBe(originalError);
    }
  });

  it('returns recovered result when provided', () => {
    const recoveredResult: ToolResult = {
      llmContent: 'recovered content',
      returnDisplay: 'recovered display',
    };
    const applied = applyFailureHookResult({ recoveredResult }, originalError);
    expect(applied.recovered).toBe(true);
    if (applied.recovered) {
      expect(applied.result).toBe(recoveredResult);
    }
  });

  // 【補足】強化エラーは新しい Error になり、cause に元のエラーが入る（原因を辿れるようにする）。
  it('returns enhanced error when provided', () => {
    const applied = applyFailureHookResult(
      { enhancedError: 'enhanced message' },
      originalError,
    );
    expect(applied.recovered).toBe(false);
    if (!applied.recovered) {
      expect(applied.error.message).toBe('enhanced message');
      expect(applied.error.cause).toBe(originalError);
    }
  });

  // 【補足】回復結果と強化エラーの両方があれば回復を優先する。
  it('prioritizes recovery over enhanced error', () => {
    const recoveredResult: ToolResult = {
      llmContent: 'recovered',
      returnDisplay: 'recovered',
    };
    const applied = applyFailureHookResult(
      { recoveredResult, enhancedError: 'should be ignored' },
      originalError,
    );
    expect(applied.recovered).toBe(true);
  });
});
