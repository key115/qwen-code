/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import type { InteractiveToolCall } from '../../services/interactive-mod-tool-scheduler.js';
import { createInkToolExecutor } from './ink-tool-executor.js';
import type { ScheduleFn } from './useReactToolScheduler.js';

// 【補足】このファイルの役割: ink-tool-executor.ts の createInkToolExecutor() のユニットテスト。
// createInkToolExecutor は core の共有エージェントループ（runAgentLoop）が使うツール実行器を、
// TUI のツールスケジューラー（useReactToolScheduler の ScheduleFn）の上に載せるアダプター。
// ここでは本物のスケジューラーを使わず、schedule をモック（vi.fn）にして
// 「どの呼び出しが投入されたか」「完了コールバック onBatchComplete を呼んだら run() の Promise が
// どう解決するか」「onSettled / schedulerHold の待ち合わせ順序」を検証する。

// 【補足】テスト用のツール呼び出し要求を作るヘルパー。callId 以外は固定値。
// `as ToolCallRequestInfo` は型アサーション（Java のキャストに近いが実行時チェックはない）。
const request = (callId: string): ToolCallRequestInfo =>
  ({
    callId,
    name: 'read_file',
    args: {},
    isClientInitiated: false,
    prompt_id: 'prompt-1',
  }) as ToolCallRequestInfo;

// 【補足】スケジューラーが報告する「完了済みツール呼び出し」を作るヘルパー。
// nativeAttemptsObserved は Mod ツールミドルウェアが実行試行を記録済みかを表すフラグで、
// 実行器が返す `recorded` の算出に使われる。
const completed = (
  call: ToolCallRequestInfo,
  status: 'success' | 'error' | 'cancelled',
  nativeAttemptsObserved?: boolean,
) =>
  ({
    status,
    request: call,
    response: {
      callId: call.callId,
      responseParts: [],
      resultDisplay: undefined,
      error: undefined,
      errorType: undefined,
    },
    nativeAttemptsObserved,
  }) as unknown as InteractiveToolCall;

// 【補足】ループ側から渡されるフック。beforeLaunch は refuse に含まれる callId だけ false（起動拒否）を返す。
const hooks = (refuse: string[] = []) => ({
  beforeLaunch: vi.fn(
    (call: ToolCallRequestInfo) => !refuse.includes(call.callId),
  ),
  output: vi.fn(),
});

describe('createInkToolExecutor', () => {
  // 【補足】基本動作: 拒否されなかった a/b/c だけが 1 回の schedule 呼び出しにまとめて投入され、
  // signal とモデル上書き値がそのまま渡り、完了時に onSettled が 1 回呼ばれ、
  // 結果の recorded が「success かつ nativeAttemptsObserved=true」または「cancelled」で true になることを確認する。
  it('schedules the launched calls as one batch and returns them settled', async () => {
    const onSettled = vi.fn();
    const schedule = vi.fn<ScheduleFn>(
      (requests, _signal, _modelOverride, onBatchComplete) => {
        const calls = requests as ToolCallRequestInfo[];
        void onBatchComplete?.([
          completed(calls[0], 'success', true),
          completed(calls[1], 'cancelled'),
          completed(calls[2], 'error'),
        ]);
      },
    );
    const signal = new AbortController().signal;
    const executor = createInkToolExecutor(schedule, 'model\0', onSettled);

    const settled = await executor.run(
      [request('a'), request('b'), request('c'), request('refused')],
      signal,
      hooks(['refused']),
    );

    expect(schedule).toHaveBeenCalledOnce();
    expect(schedule.mock.calls[0][0]).toEqual([
      request('a'),
      request('b'),
      request('c'),
    ]);
    expect(schedule.mock.calls[0][1]).toBe(signal);
    expect(schedule.mock.calls[0][2]).toBe('model\0');
    expect(onSettled).toHaveBeenCalledOnce();
    expect(
      settled.map(({ request, status, recorded }) => [
        request.callId,
        status,
        recorded,
      ]),
    ).toEqual([
      // The middleware counted a; the TUI counts the cancelled b itself.
      // a はミドルウェアが記録済み、キャンセルされた b は TUI 自身が記録済みとして数える
      // （c はどちらにも該当しないので recorded=false）。
      ['a', 'success', true],
      ['b', 'cancelled', true],
      ['c', 'error', false],
    ]);
  });

  // 【補足】onSettled が同期的に例外を投げても run() の Promise は解決し（ループが止まらない）、
  // 例外自体はスケジューラーのコールバック（onBatchComplete の戻り Promise）へ伝わることを確認する。
  it('settles the batch when onSettled throws', async () => {
    let callbackResult: Promise<void> | undefined;
    const schedule = vi.fn<ScheduleFn>(
      (requests, _signal, _modelOverride, onBatchComplete) => {
        const calls = requests as ToolCallRequestInfo[];
        callbackResult = onBatchComplete?.([completed(calls[0], 'success')]);
      },
    );
    const executor = createInkToolExecutor(schedule, undefined, () => {
      throw new Error('Chat not initialized');
    });

    const settled = await executor.run(
      [request('a')],
      new AbortController().signal,
      hooks(),
    );

    expect(settled.map(({ request }) => request.callId)).toEqual(['a']);
    await expect(callbackResult).rejects.toThrow('Chat not initialized');
  });

  // 【補足】onSettled が Promise を返す場合: スケジューラーのコールバック自体はすぐ返るが、
  // run() は onSettled の Promise が解決（release()）するまで解決しないことを確認する。
  // `let release!: () => void;` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
  it("settles the batch once onSettled's promise does, without holding the scheduler's callback", async () => {
    let callbackResult: Promise<void> | undefined;
    const schedule = vi.fn<ScheduleFn>(
      (requests, _signal, _modelOverride, onBatchComplete) => {
        const calls = requests as ToolCallRequestInfo[];
        callbackResult = onBatchComplete?.([completed(calls[0], 'success')]);
      },
    );
    let release!: () => void;
    const executor = createInkToolExecutor(
      schedule,
      undefined,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    let settled = false;
    const run = executor
      .run([request('a')], new AbortController().signal, hooks())
      .then((calls) => {
        settled = true;
        return calls;
      });

    await callbackResult;
    await Promise.resolve();
    expect(settled).toBe(false);

    release();
    expect((await run).map(({ request }) => request.callId)).toEqual(['a']);
  });

  // 【補足】schedulerHold を渡した場合は逆の関係になる: run()（バッチ）はすぐ解決するが、
  // スケジューラーのコールバックは hold が解決するまで返らない。これによりスケジューラーは
  // 呼び出し側が次の行動を決めるまでキュー内の次バッチを始めない。
  // `await Promise.resolve()` はマイクロタスクを 1 回進めて、未解決であることを確かめるための待ち。
  it("holds the scheduler's callback until the hold settles, without holding the batch", async () => {
    let callbackResult: Promise<void> | undefined;
    const schedule = vi.fn<ScheduleFn>(
      (requests, _signal, _modelOverride, onBatchComplete) => {
        const calls = requests as ToolCallRequestInfo[];
        callbackResult = onBatchComplete?.([completed(calls[0], 'success')]);
      },
    );
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const executor = createInkToolExecutor(schedule, undefined, vi.fn(), hold);

    const settled = await executor.run(
      [request('a')],
      new AbortController().signal,
      hooks(),
    );
    let returned = false;
    void callbackResult!.then(() => {
      returned = true;
    });
    await Promise.resolve();
    expect(settled.map(({ request }) => request.callId)).toEqual(['a']);
    expect(returned).toBe(false);

    release();
    await callbackResult;
    expect(returned).toBe(true);
  });

  // 【補足】onSettled が返した Promise が reject しても、ログに出すだけで run() は正常に解決することを確認する。
  it('settles the batch when the promise onSettled returns rejects', async () => {
    const schedule = vi.fn<ScheduleFn>(
      (requests, _signal, _modelOverride, onBatchComplete) => {
        const calls = requests as ToolCallRequestInfo[];
        void onBatchComplete?.([completed(calls[0], 'success')]);
      },
    );
    const executor = createInkToolExecutor(schedule, undefined, () =>
      Promise.reject(new Error('lost')),
    );

    const settled = await executor.run(
      [request('a')],
      new AbortController().signal,
      hooks(),
    );

    expect(settled.map(({ request }) => request.callId)).toEqual(['a']);
  });

  // 【補足】beforeLaunch で全件拒否された場合は schedule を呼ばず、空配列で即解決することを確認する。
  it('schedules nothing when every launch is refused', async () => {
    const schedule = vi.fn<ScheduleFn>();
    const executor = createInkToolExecutor(schedule, undefined, vi.fn());

    const settled = await executor.run(
      [request('a')],
      new AbortController().signal,
      hooks(['a']),
    );

    expect(settled).toEqual([]);
    expect(schedule).not.toHaveBeenCalled();
  });
});
