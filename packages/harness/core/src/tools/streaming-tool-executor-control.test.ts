/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: streaming-tool-executor.ts の StreamingToolExecutor（STE）の
// 「実行の受け入れ制御（admission）」に絞ったテスト。
// STE はモデルの応答ストリームから届くツール呼び出しを順次受け取り、
// 読み取り専用ツール（並行実行して安全）は同時実行数の上限まで並べて走らせ、
// 書き込み系ツール（並行実行が危険）は前後を区切る排他的なバリア（barrier）として扱うスケジューラ。
// ここでは同時実行数の上限、FIFO 順序、キャンセル時に新しい実行を始めないことを検証する。
// 主な利用元: codemode/scope.ts、tool-executor/streaming/ 配下。
import { describe, expect, it, vi } from 'vitest';
import {
  StreamingToolExecutor,
  type ToolExecutionResult,
} from './streaming-tool-executor.js';
import { defineDeclarativeTool } from './define-tool.js';
import { Kind, type ToolResult } from './tools.js';

const result: ToolResult = { llmContent: 'done', returnDisplay: 'done' };
// 【補足】外から resolve できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// ツールの完了タイミングをテスト側で細かく制御するために使う。
// `let resolve!:` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
function deferred() {
  let resolve!: (value: ToolResult) => void;
  const promise = new Promise<ToolResult>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
// 【補足】並行実行可能な読み取りツール（read）と、並行実行不可の書き込みツール（write）のテスト用定義。
// isConcurrencySafe() の戻り値で STE のスケジューリングが変わる。
const Safe = defineDeclarativeTool({
  name: 'read',
  displayName: 'read',
  description: '',
  kind: Kind.Read,
  parameterSchema: { type: 'object' },
  isConcurrencySafe: () => true,
  execute: async () => result,
});
const Write = defineDeclarativeTool({
  name: 'write',
  displayName: 'write',
  description: '',
  kind: Kind.Edit,
  parameterSchema: { type: 'object' },
  isConcurrencySafe: () => false,
  execute: async () => result,
});
const read = new Safe(undefined);
const write = new Write(undefined);
const request = (name: string, callId: string) => ({
  name,
  callId,
  args: {},
  prompt_id: 'test',
});
// 【補足】getRemainingResults() は非同期イテレーター（for await で回す）で、完了した結果を順に返す。
// それを全部配列に集めるヘルパー。
async function collect(executor: StreamingToolExecutor) {
  const results: ToolExecutionResult[] = [];
  for await (const item of executor.getRemainingResults()) results.push(item);
  return results;
}

describe('STE execution admission', () => {
  // 【補足】maxConcurrency=2 で [read0, read1, read2, write3, read4] を投入したときの開始順を検証する:
  // 1. read0, read1 が同時に開始（上限 2）
  // 2. read1 完了 → 空き枠で read2 開始
  // 3. read2 完了しても write3 は始まらない（read0 がまだ実行中。書き込みは排他実行のため）
  // 4. read0 完了 → write3 単独で開始
  // 5. write3 完了 → read4 開始（write の後ろの read は追い越さない＝FIFO）
  // vi.waitFor は条件が満たされるまで非同期に再試行するユーティリティ。
  it('bounds safe calls and keeps write barriers in FIFO order', async () => {
    const waits = Array.from({ length: 5 }, deferred);
    const starts: string[] = [];
    const executor = new StreamingToolExecutor({
      parentSignal: new AbortController().signal,
      maxConcurrency: 2,
      resolveTool: (name) => (name === 'read' ? read : write),
      executeTool: async (_invocation, req) => {
        starts.push(req.callId);
        return waits[Number(req.callId)].promise;
      },
    });
    ['read', 'read', 'read', 'write', 'read'].forEach((name, index) =>
      executor.addTool(request(name, String(index))),
    );
    executor.seal();
    await vi.waitFor(() => expect(starts).toEqual(['0', '1']));
    waits[1].resolve(result);
    await vi.waitFor(() => expect(starts).toEqual(['0', '1', '2']));
    waits[2].resolve(result);
    await Promise.resolve();
    expect(starts).toEqual(['0', '1', '2']);
    waits[0].resolve(result);
    await vi.waitFor(() => expect(starts).toEqual(['0', '1', '2', '3']));
    waits[3].resolve(result);
    await vi.waitFor(() => expect(starts).toEqual(['0', '1', '2', '3', '4']));
    waits[4].resolve(result);
    expect(await collect(executor)).toHaveLength(5);
  });
  // 【補足】1 件目の完了コールバック（onToolCompleted）内で cancelAll() した場合、
  // 1 件目の完了で枠が空いても、待機中の 2〜4 件目を開始せず not_started で終わることを確認する。
  // 受け入れを閉じる処理が枠解放より先に行われないと、キャンセル直後に余計なツールが走ってしまう。
  it('closes admission before cancellation callbacks can free a slot', async () => {
    const waiting = deferred();
    const execute = vi.fn(async () => waiting.promise);
    const executor: StreamingToolExecutor = new StreamingToolExecutor({
      parentSignal: new AbortController().signal,
      resolveTool: () => read,
      maxConcurrency: 1,
      executeTool: execute,
      onToolCompleted: (completed) => {
        if (completed.request.callId === '0') executor.cancelAll('denied');
      },
    });
    for (let i = 0; i < 4; i++) executor.addTool(request('read', String(i)));
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    waiting.resolve(result);
    executor.seal();
    const results = await collect(executor);
    expect(execute).toHaveBeenCalledOnce();
    expect(results.slice(1).map((item) => item.settlement)).toEqual([
      'not_started',
      'not_started',
      'not_started',
    ]);
  });
  // 【補足】状態が queued になった瞬間のコールバック内で cancelAll() した場合でも、
  // そのツールは実行されず not_started になることを確認する（再入呼び出しへの耐性）。
  it('does not start a queued tool when cancellation itself completes another queued tool', async () => {
    const execute = vi.fn(async () => result);
    const executor: StreamingToolExecutor = new StreamingToolExecutor({
      parentSignal: new AbortController().signal,
      resolveTool: () => read,
      executeTool: execute,
      onStatusChange: (_request, status) => {
        if (status === 'queued') executor.cancelAll();
      },
    });
    executor.addTool(request('read', 'cancel-before-start'));
    executor.seal();
    expect((await collect(executor))[0].settlement).toBe('not_started');
    expect(execute).not.toHaveBeenCalled();
  });
  // 【補足】親の AbortSignal が最初から中断済みの場合: 1 件目はキャンセル扱いで結果が返り、
  // 以降の addTool() は「cancelAll 済み」として例外を投げることを確認する。
  it('rejects new calls after cancellation and handles an already aborted parent', async () => {
    const controller = new AbortController();
    controller.abort();
    const execute = vi.fn(async () => result);
    const executor = new StreamingToolExecutor({
      parentSignal: controller.signal,
      resolveTool: () => read,
      executeTool: execute,
    });
    executor.addTool(request('read', '0'));
    expect(() => executor.addTool(request('read', '1'))).toThrow(/cancelAll/);
    executor.seal();
    expect((await collect(executor))[0].cancelled).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });
});
