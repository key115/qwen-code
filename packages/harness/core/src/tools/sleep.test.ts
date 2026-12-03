/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: sleep.ts の SleepTool（Sleep ツール）のテスト。
// Sleep はモデルが「指定ミリ秒だけ待つ。ただしユーザーの新しい入力が来たら即起きる」ために使うツール。
// 入力の到着は services/messageQueueManager.ts のコマンドキュー（command queue）を購読して検知する。
// ここでは、タイムアウト/入力による起床、対象外入力の無視、中断（abort）時の後片付け、
// 引数検証、そして同一ツール呼び出しの繰り返しを抑止する RepeatedToolCallController
// （tool-executor/streaming/repeated-tool-call.ts）との連携を検証する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import * as queue from '../services/messageQueueManager.js';
import { runWithAgentContext } from '../utils/agentContext.js';
import { SleepTool } from './sleep.js';
import { RepeatedToolCallController } from '../tool-executor/streaming/repeated-tool-call.js';

// 【補足】Sleep が必要とするのはセッション ID だけなので、Config は最小限のスタブで代用する。
// command() はキューに積むコマンドを作るヘルパー。Partial<T> は「T の全プロパティを任意にした型」で、
// overrides で一部だけ上書きできる（スプレッド構文 ...overrides が後勝ち）。
const config = { getSessionId: () => 'main' } as Config;
const command = (overrides: Partial<queue.QueuedCommand> = {}): queue.QueuedCommand => ({
  prompt: 'reply', commandMode: 'prompt', priority: 'next', sessionId: 'main', ...overrides,
});

describe('Sleep', () => {
  // 【補足】準備処理:
  // - vi.useFakeTimers(): setTimeout を偽のタイマーに置き換え、時間経過をテストから操作する
  // - キューをリセットしてテスト間の干渉を防ぐ
  // - subscribeToCommandQueue をスパイし、本物の購読はそのまま行いつつ「購読解除が何回呼ばれたか」を
  //   unsubscribe モックで数えられるようにする（購読のリーク検出用）
  let unsubscribe: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.useFakeTimers();
    queue._resetQueueForTest();
    const subscribe = queue.subscribeToCommandQueue;
    unsubscribe = vi.fn();
    vi.spyOn(queue, 'subscribeToCommandQueue').mockImplementation((listener) => {
      const stop = subscribe(listener);
      return () => { unsubscribe(); stop(); };
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    queue._resetQueueForTest();
    vi.useRealTimers();
  });

  // 【補足】入力が来ないまま 1000ms 経過すると reason='timeout' で終わり、repeatNeutral=true
  // （同じ呼び出しを繰り返しても「無意味な反復」と数えない印）が付くこと、
  // タイマーと購読が確実に後片付けされることを確認する。
  it('times out with actual duration and repeatNeutral, removing timer and subscription', async () => {
    const promise = new SleepTool(config).build({ duration_ms: 1000 }).execute(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1000);
    const result = await promise;
    expect(result.data).toEqual({ reason: 'timeout', elapsedMs: 1000 });
    expect(result.toolUseResult).toEqual(result.data);
    expect(result.repeatNeutral).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  // 【補足】優先度 now / next の入力が来たら即座に起床（reason='input'）すること。
  // また Sleep は入力を「消費しない」（キューに 1 件残る）ことを確認する。入力そのものは
  // 後続のターン処理が取り出すため、Sleep が取ってしまうとユーザー入力が失われる。
  // `as const` は配列要素をリテラル型（'now' | 'next'）として扱わせる TypeScript の構文。
  it.each(['now', 'next'] as const)('wakes on %s input without consuming it', async (priority) => {
    const promise = new SleepTool(config).build({ duration_ms: 1000 }).execute(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(120);
    queue.enqueue(command({ priority }));
    const result = await promise;
    expect(result.data).toEqual({ reason: 'input', elapsedMs: 120 });
    expect(result.repeatNeutral).toBeUndefined();
    expect(queue.getCommandQueue()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  // 【補足】Sleep 開始前から既にキューにある入力（ここではバックグラウンドタスクの完了通知）でも
  // 即座に起床すること（elapsedMs=0）を確認する。
  it('wakes immediately for already queued task notifications', async () => {
    queue.enqueue(command({ commandMode: 'task-notification' }));
    const result = await new SleepTool(config).build({ duration_ms: 1000 }).execute(new AbortController().signal);
    expect(result.data).toEqual({ reason: 'input', elapsedMs: 0 });
    expect(queue.getCommandQueue()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  // 【補足】sessionId を持たない旧形式（legacy）の入力も、このセッション宛てとみなして起床すること。
  it('wakes on legacy input without a session id', async () => {
    queue.enqueue(command({ sessionId: undefined }));
    const result = await new SleepTool(config)
      .build({ duration_ms: 1000 })
      .execute(new AbortController().signal);
    expect(result.data).toEqual({ reason: 'input', elapsedMs: 0 });
    expect(queue.getCommandQueue()).toHaveLength(1);
  });

  // 【補足】入力が残ったまま Sleep を繰り返すと毎回即座に起床するが、その結果には repeatNeutral を
  // 付けない（＝反復として数えられる）ことを確認する。付けてしまうと無限ループを止められなくなる。
  it('does not neutralize repeated immediate wakeups', async () => {
    queue.enqueue(command());
    const tool = new SleepTool(config);
    for (let index = 0; index < 3; index++) {
      const result = await tool.build({ duration_ms: 1000 }).execute(new AbortController().signal);
      expect(result.data).toEqual({ reason: 'input', elapsedMs: 0 });
      expect(result.repeatNeutral).toBeUndefined();
    }
    expect(queue.getCommandQueue()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(unsubscribe).toHaveBeenCalledTimes(3);
  });

  // 【補足】起床の対象外となる入力を列挙し、いずれもタイムアウトまで待つことを確認する:
  // 別セッション宛て、子エージェント宛て（targetAgentId）、優先度 later、スラッシュコマンド（/help）、
  // bash モード、孤立した権限応答（orphaned-permission）。これらはターン途中で消費できない入力。
  it.each([
    { sessionId: 'other' }, { targetAgentId: 'child' }, { priority: 'later' as const },
    { prompt: '/help' }, { commandMode: 'bash' as const }, { commandMode: 'orphaned-permission' as const },
  ])('ignores ineligible input %j', async (overrides) => {
    const promise = new SleepTool(config).build({ duration_ms: 1000 }).execute(new AbortController().signal);
    queue.enqueue(command(overrides));
    await vi.advanceTimersByTimeAsync(1000);
    expect((await promise).data?.['reason']).toBe('timeout');
    expect(queue.getCommandQueue()).toHaveLength(1);
  });

  // 【補足】'/' で始まっても skipSlashCommands=true なら通常のプロンプト扱いになり、起床対象になる。
  // リクエスト準備処理と同じ判定ルールに揃っていることの確認。
  it('honors skipSlashCommands like request preparation', async () => {
    queue.enqueue(command({ prompt: '/not-a-command', skipSlashCommands: true }));
    expect((await new SleepTool(config).build({ duration_ms: 1000 }).execute(new AbortController().signal)).data?.['reason']).toBe('input');
  });

  // 【補足】中断（AbortSignal）時に AbortError で reject され、タイマーが残らないことを確認する。
  // 開始前から中断済みなら購読自体をしないので unsubscribe は 0 回、途中中断なら 1 回。
  it.each([true, false])('cleans up on abort (already aborted: %s)', async (alreadyAborted) => {
    const abort = new AbortController();
    if (alreadyAborted) abort.abort();
    const promise = new SleepTool(config).build({ duration_ms: 1000 }).execute(abort.signal);
    if (!alreadyAborted) abort.abort();
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(vi.getTimerCount()).toBe(0);
    expect(unsubscribe).toHaveBeenCalledTimes(alreadyAborted ? 0 : 1);
  });

  // 【補足】サブエージェント／フォーク内（runWithAgentContext でエージェント文脈を設定）では
  // Sleep を使えず、エラー結果を返すことを確認する。ユーザー入力を待つのはメインセッションだけの役割のため。
  it('rejects execution in fork contexts', async () => {
    const result = await runWithAgentContext({ agentId: 'fork', agentType: 'fork' }, () =>
      new SleepTool(config).build({ duration_ms: 1000 }).execute(new AbortController().signal));
    expect(result.error?.message).toContain('only available in the main session');
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】duration_ms は 1〜43,200,000（12 時間）の整数でなければならない。
  // 範囲外・小数・未指定は build()（パラメータ検証）の時点で例外になることを確認する。
  it.each([0, -1, 1.5, 43_200_001])('rejects invalid duration %s', (duration_ms) => {
    expect(() => new SleepTool(config).build({ duration_ms })).toThrow();
  });

  it('accepts both duration bounds', () => {
    expect(() => new SleepTool(config).build({ duration_ms: 1 })).not.toThrow();
    expect(() => new SleepTool(config).build({ duration_ms: 43_200_000 })).not.toThrow();
  });

  it('rejects a missing duration', () => {
    expect(() => new SleepTool(config).build({} as never)).toThrow();
  });

  // 【補足】本物の RepeatedToolCallController と組み合わせた結合テスト。同じ引数の Sleep を 7 回繰り返す:
  // - timeout モード: 結果が repeatNeutral なので controller.neutralize() され、7 回とも許可される
  // - input モード: 即起床が続くと「同一呼び出しの反復」と判定され、5 回目で
  //   repeated_tool_call_denied として拒否される（完了は 4 回）
  // 待機が本当に行われた呼び出しだけを反復カウントから除外する設計であることを確認している。
  it.each(['timeout', 'input'] as const)('integrates %s results with the real repeated-call controller', async (mode) => {
    const controller = new RepeatedToolCallController({ config: {
      ...config, getPermissionMode: () => 'default', getModel: () => 'test-model',
    } as Config });
    const tool = new SleepTool(config);
    const signal = new AbortController().signal;
    if (mode === 'input') queue.enqueue(command());
    let completed = 0;
    for (let i = 0; i < 7; i++) {
      const block = { type: 'tool_use' as const, id: `sleep_${i}`, name: 'Sleep', input: { duration_ms: 1000 } };
      const check = await controller.check(block, { signal });
      if (!check.allowed) {
        expect(mode).toBe('input');
        expect(check.terminalReason).toBe('repeated_tool_call_denied');
        break;
      }
      const waiting = tool.build(block.input).execute(signal);
      if (mode === 'timeout') await vi.advanceTimersByTimeAsync(1000);
      const result = await waiting;
      if (result.repeatNeutral) controller.neutralize(block);
      completed++;
    }
    expect(completed).toBe(mode === 'timeout' ? 7 : 4);
  });
});
