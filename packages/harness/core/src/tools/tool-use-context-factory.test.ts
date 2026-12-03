/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tool-use-context-factory.ts のテスト。ツール実行時に各ツールへ渡す
// 「ツール使用コンテキスト（ToolUseContext: 中断シグナル、出力更新コールバック、設定、呼び出し ID など）」を
// 作るファクトリ関数を検証する。
//   - createToolUseContext: 不変（Object.freeze 済み）のコンテキストを作る
//   - createChildToolUseContext: 親から派生した子コンテキストを作る。子は独自の AbortController を持ち、
//     親が中断されれば子も中断されるが、子の中断は親に波及しない（中断の一方向伝播）。
//     cleanup() で親→子の伝播用リスナーを外す（外さないと親に参照が残りメモリリークの原因になる）。
import { describe, it, expect } from 'vitest';
import {
  createToolUseContext,
  createChildToolUseContext,
} from './tool-use-context-factory.js';
import type { Config } from '../config/config.js';

describe('createToolUseContext', () => {
  // 【補足】必須は signal（AbortSignal）だけ。省略したフィールドは undefined。凍結されているので後から書き換えられない。
  it('creates a frozen context with required signal', () => {
    const ac = new AbortController();
    const ctx = createToolUseContext({ signal: ac.signal });

    expect(ctx.signal).toBe(ac.signal);
    expect(ctx.updateOutput).toBeUndefined();
    expect(ctx.options).toBeUndefined();
    expect(ctx.abortController).toBeUndefined();
    expect(ctx.config).toBeUndefined();
    expect(Object.isFrozen(ctx)).toBe(true);
  });

  it('includes all supplied optional fields', () => {
    const ac = new AbortController();
    const updateOutput = () => {};
    const options = { shellExecutionConfig: {} as never };
    const config = {} as Config;

    const ctx = createToolUseContext({
      signal: ac.signal,
      abortController: ac,
      updateOutput,
      options,
      config,
      callId: 'call-123',
      toolCallScopeId: 'sched-456',
    });

    expect(ctx.signal).toBe(ac.signal);
    expect(ctx.abortController).toBe(ac);
    expect(ctx.updateOutput).toBe(updateOutput);
    expect(ctx.options).toBe(options);
    expect(ctx.config).toBe(config);
    expect(ctx.callId).toBe('call-123');
    expect(ctx.toolCallScopeId).toBe('sched-456');
  });
});

describe('createChildToolUseContext', () => {
  // 【補足】拡張機能の実行記録（extensionExecutionRawRecord）と開始時刻は子ごとに独立する。
  // 子は空の記録から始まり、子に書き込んでも親や兄弟の子には影響しない（共有オブジェクトにしない）。
  it('isolates extension facts and timing from the parent and siblings', () => {
    const parent = createToolUseContext({
      signal: new AbortController().signal,
      extensionExecutionRawRecord: { skillName: 'outer', taskId: 'parent' },
      extensionStartedAtMonotonicMs: 10,
    });
    const first = createChildToolUseContext(parent);
    const second = createChildToolUseContext(parent);
    expect(first.ctx.extensionExecutionRawRecord).toEqual({});
    expect(first.ctx.extensionExecutionRawRecord).not.toBe(second.ctx.extensionExecutionRawRecord);
    Object.assign(first.ctx.extensionExecutionRawRecord!, { taskId: 'child' });
    expect(parent.extensionExecutionRawRecord).toEqual({ skillName: 'outer', taskId: 'parent' });
    expect(second.ctx.extensionExecutionRawRecord).toEqual({});
    expect(first.ctx.extensionStartedAtMonotonicMs).toBeUndefined();
    first.cleanup();
    second.cleanup();
  });
  it('creates a child context with independent AbortController', () => {
    const parent = new AbortController();
    const parentCtx = createToolUseContext({
      signal: parent.signal,
      abortController: parent,
      config: {} as Config,
      callId: 'call-parent',
      toolCallScopeId: 'sched-parent',
    });

    const { ctx: childCtx, cleanup } = createChildToolUseContext(parentCtx);

      // （訳）子は親とは別のシグナルを持つ
    // Child has a different signal
    expect(childCtx.signal).not.toBe(parentCtx.signal);
      // （訳）ただし、それ以外のフィールドは親から引き継ぐ
    // But inherits other fields
    expect(childCtx.config).toBe(parentCtx.config);
    expect(childCtx.callId).toBe('call-parent');
    expect(childCtx.toolCallScopeId).toBe('sched-parent');
    expect(Object.isFrozen(childCtx)).toBe(true);

    cleanup();
  });

  it('child is aborted when parent aborts', () => {
    const parent = new AbortController();
    const parentCtx = createToolUseContext({
      signal: parent.signal,
      abortController: parent,
    });

    const { ctx: childCtx } = createChildToolUseContext(parentCtx);
    expect(childCtx.signal.aborted).toBe(false);

    parent.abort('parent cancel');
    expect(childCtx.signal.aborted).toBe(true);
  });

  it('aborting child does not affect parent', () => {
    const parent = new AbortController();
    const parentCtx = createToolUseContext({
      signal: parent.signal,
      abortController: parent,
    });

    const { ctx: childCtx } = createChildToolUseContext(parentCtx);
    childCtx.abortController!.abort('child cancel');

    expect(parent.signal.aborted).toBe(false);
  });

  // 【補足】cleanup 後は親が中断しても子に伝播しない（子の処理が終わった後のリスナー解除を確認）。
  it('cleanup prevents parent abort from propagating to child', () => {
    const parent = new AbortController();
    const parentCtx = createToolUseContext({
      signal: parent.signal,
      abortController: parent,
    });

    const { ctx: childCtx, cleanup } = createChildToolUseContext(parentCtx);
    cleanup();

    parent.abort('late parent cancel');
    expect(childCtx.signal.aborted).toBe(false);
  });
});
