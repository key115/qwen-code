/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: shared-loop-round.ts の startSharedLoopRound（共有エージェントループを
// 「モデル要求 1 回 + ツールバッチ 1 回」の 1 ラウンドだけ走らせるラッパー）の単体テスト。
// 本体は ui/hooks/use-llm-stream.ts や ACP の Session.ts から呼ばれる。ここでは次を検証する:
// - `model` Promise がモデルのツール呼び出し一覧で確定すること
// - runBatch で渡した executor / シグナル / 起動前チェック（beforeToolLaunch）が使われること
// - 処理済み呼び出し（handled）はリプレイ扱いになり再実行されないこと
// - close 後の runBatch は何もしないこと、モデル要求の失敗が `model` の reject になること
// LLM クライアントとツール実行器は vi.fn のモックで置き換え、実際の API 通信やツール実行は行わない。

import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, expect, it, vi } from 'vitest';
import {
  SendMessageType,
  type Config,
  type LlmClient,
  type ToolCallRequestInfo,
} from '@qwen-code/qwen-code-core';
import { getToolCallFingerprint } from '@qwen-code/qwen-code-core/core/toolCallIdUtils.js';
import type { AgentLoopToolExecutor } from '@qwen-code/qwen-code-core/core/agent-loop.js';
import {
  startSharedLoopRound,
  type SharedLoopRoundOptions,
} from './shared-loop-round.js';

// 【補足】モデルのストリームが返す「ツール呼び出し要求」イベントを作るヘルパー。
// callId だけ変えて、read_file ツールを引数なしで呼ぶ要求を表す。
const call = (callId: string) => ({
  type: 'tool_call_request',
  value: {
    callId,
    providerCallId: callId,
    name: 'read_file',
    args: {},
    isClientInitiated: false,
    prompt_id: 'p1',
  },
});

// 【補足】sendMessageStream が与えたイベントを順に yield するモック LLM クライアントを作る。
// `async function*` は非同期ジェネレーター（for await で消費されるストリーム）。
// 配列に Error を混ぜると、その位置でストリームが例外を投げる＝API 失敗を再現できる。
// `as unknown as LlmClient` は、必要なメソッドだけを持つオブジェクトを型チェック上 LlmClient と
// みなすための二段キャスト（Java のような構造の一致なしのキャストは TS では unknown 経由が必要）。
const clientYielding = (events: Array<Record<string, unknown> | Error>) =>
  ({
    sendMessageStream: vi.fn(async function* () {
      for (const event of events) {
        if (event instanceof Error) throw event;
        yield event;
      }
    }),
    recordCompletedToolCall: vi.fn(),
  }) as unknown as LlmClient;

// 【補足】ラウンドが参照する Config の最小限のスタブ。出力バッチ予算は無制限、記録サービスなし。
const config = {
  getSessionId: () => 'session',
  getToolOutputBatchBudget: () => Number.POSITIVE_INFINITY,
  getChatRecordingService: () => undefined,
} as unknown as Config;

// 【補足】1 ラウンド分のユーザー入力（AgentLoopRound）。テキスト 'hi' を通常のユーザークエリとして送る。
const round = {
  parts: [{ text: 'hi' }],
  promptId: 'p1',
  options: { type: SendMessageType.UserQuery },
};

/** An executor that runs each call to an `ok` result. （各呼び出しを `ok` という結果で完了させる実行器。） */
// 【補足】hooks.beforeLaunch(request, []) が false を返した呼び出しは実行せず結果から外す。
// これにより「起動前チェックで止められた呼び出しは skipped になる」挙動をテストで観測できる。
// run は vi.fn なので、渡された requests やシグナルを mock.calls から検証できる。
const okExecutor = () => {
  const run = vi.fn(
    async (
      requests: ToolCallRequestInfo[],
      _signal: AbortSignal,
      hooks: Parameters<AgentLoopToolExecutor['run']>[2],
    ) =>
      requests.flatMap((request) =>
        hooks.beforeLaunch(request, [])
          ? [
              {
                status: 'success' as const,
                request,
                response: {
                  callId: request.callId,
                  responseParts: [
                    {
                      functionResponse: {
                        id: request.callId,
                        name: request.name,
                        response: { output: 'ok' },
                      },
                    },
                  ],
                  resultDisplay: 'ok',
                  error: undefined,
                  errorType: undefined,
                },
              },
            ]
          : [],
      ),
  );
  return { run };
};

// 【補足】describe.each で同じテスト群を 2 回実行する: kernel=false（従来のループ）と
// kernel=true（イベントバス方式のカーネル、useEventBus）。どちらの実装でも同じ外部挙動になることを保証する。
describe.each([false, true])('startSharedLoopRound (kernel=%s)', (kernel) => {
  // 【補足】共通オプションでラウンドを開始するヘルパー。extra で個々のテストが一部の項目を上書きする。
  const start = (
    client: LlmClient,
    extra: Partial<SharedLoopRoundOptions> = {},
  ) =>
    startSharedLoopRound(client, round, {
      config,
      signal: new AbortController().signal,
      toolSignal: new AbortController().signal,
      deferRecording: true,
      useEventBus: kernel,
      onModelEvent: () => {},
      ...extra,
    });

  // 【補足】ターンが runBatch で渡した executor と handled（処理済み呼び出し）に基づいてバッチが走ること。
  // handled に含まれる 'replayed' は（名前と引数のフィンガープリントが一致するので）再実行されず
  // リプレイとして応答され、'fresh' だけがラウンド開始時の toolSignal の下で実行される。
  // 応答（responses）はモデルが要求した順序のまま 2 件そろうことも確認する。
  it("runs the round's batch on what the turn hands it, under the tool signal", async () => {
    const toolSignal = new AbortController().signal;
    const shared = start(clientYielding([call('fresh'), call('replayed')]), {
      toolSignal,
    });
    expect((await shared.model).calls.map(({ callId }) => callId)).toEqual([
      'fresh',
      'replayed',
    ]);
    const executor = okExecutor();
    const results: string[] = [];
    const batch = await shared.runBatch({
      executor,
      handled: new Map([['replayed', getToolCallFingerprint('read_file', {})]]),
      responded: new Set(),
      onToolResult: ({ request, origin }) => {
        results.push(`${request.callId}:${origin}`);
      },
    });
    // The handled call is answered as a replay; only the other one runs.
    // 処理済みの呼び出しはリプレイとして応答され、もう一方だけが実行される。
    expect(executor.run).toHaveBeenCalledOnce();
    expect(executor.run.mock.calls[0][0].map(({ callId }) => callId)).toEqual([
      'fresh',
    ]);
    expect(executor.run.mock.calls[0][1]).toBe(toolSignal);
    expect(results).toEqual(['replayed:replayed', 'fresh:executed']);
    expect(batch.responses?.map(({ callId }) => callId)).toEqual([
      'fresh',
      'replayed',
    ]);
  });

  // 【補足】バッチ側が toolSignal を持ってきた場合はそれが優先されること、そして beforeToolLaunch が
  // false を返した呼び出し（'second'）は実行されず skipped になることを検証する。
  // deferRecording: false なので、記録はループ側が済ませ、responses の record は空（undefined）になる。
  it('runs the tools under the signal the batch brings, behind its launch check', async () => {
    const toolSignal = new AbortController().signal;
    const shared = start(clientYielding([call('first'), call('second')]), {
      deferRecording: false,
    });
    await shared.model;
    const executor = okExecutor();
    const results: string[] = [];
    const batch = await shared.runBatch({
      executor,
      handled: new Map(),
      responded: new Set(),
      toolSignal,
      beforeToolLaunch: ({ callId }) => callId === 'first',
      onToolResult: ({ request, origin }) => {
        results.push(`${request.callId}:${origin}`);
      },
    });
    expect(executor.run.mock.calls[0][1]).toBe(toolSignal);
    expect(results).toEqual(['first:executed', 'second:skipped']);
    // The batch recorded its results instead of leaving them to the turn.
    // バッチが自分で結果を記録したため、ターン側に記録を任せていない。
    expect(batch.responses?.map(({ record }) => record)).toEqual([
      undefined,
      undefined,
    ]);
  });

  // 【補足】ツールは「ラウンド開始時」ではなく「runBatch を呼んだ時点」の非同期コンテキストで動くこと。
  // AsyncLocalStorage は非同期処理をまたいで値を引き継ぐ仕組み（Java の ThreadLocal に近い）。
  // turn.run('batch', ...) の中で runBatch を呼び、実行器内で getStore() が 'batch' を返すかを見る。
  // これが崩れると、ターンごとのコンテキスト（例: 権限やトレース情報）がツール実行に伝わらない。
  it('runs the tools in the async context the batch was handed over in', async () => {
    const turn = new AsyncLocalStorage<string>();
    const shared = start(clientYielding([call('c1')]));
    await shared.model;
    const executor = okExecutor();
    const contexts: Array<string | undefined> = [];
    await turn.run('batch', () =>
      shared.runBatch({
        executor: {
          run: (requests, signal, hooks) => {
            contexts.push(turn.getStore());
            return executor.run(requests, signal, hooks);
          },
        },
        handled: new Map(),
        responded: new Set(),
        onToolResult: () => {},
      }),
    );
    expect(contexts).toEqual(['batch']);
  });

  // 【補足】ターンが先に close した場合、その後の runBatch はリプレイも含めて何も処理せず、
  // stop: 'surface_ended' を返すこと（runBatch と close は先に呼ばれた方が勝つ）。
  // 実行器・onToolResult が呼ばれず responded も増えないことで、副作用がないことを確認する。
  it('skips the batch, replays included, when the turn closes the round', async () => {
    const responded = new Set<string>();
    const onToolResult = vi.fn();
    const shared = start(clientYielding([call('c1')]));
    await shared.model;
    await shared.close();
    // A batch handed over after the close finds the run already ended.
    // close 後に渡されたバッチは、ループがすでに終わっていることを知る。
    const executor = okExecutor();
    await expect(
      shared.runBatch({
        executor,
        handled: new Map(),
        responded,
        onToolResult,
      }),
    ).resolves.toEqual({ parts: [], stop: 'surface_ended' });
    expect(executor.run).not.toHaveBeenCalled();
    expect(onToolResult).not.toHaveBeenCalled();
    expect(responded.size).toBe(0);
  });

  // 【補足】モデル要求のストリームが途中で例外を投げたら、`model` Promise がその例外で reject されること。
  // 一方で close() は失敗せず正常に解決する（後始末で二次的なエラーを出さない）。
  it("rejects the round's model with the failure of its request", async () => {
    const shared = start(
      clientYielding([{ type: 'content', value: 'a' }, new Error('down')]),
    );
    await expect(shared.model).rejects.toThrow('down');
    await expect(shared.close()).resolves.toBeUndefined();
  });

  // 【補足】ツール呼び出しのないラウンド（テキスト応答だけ）では calls が空で確定し、
  // runBatch は何も実行せず空の parts を返すこと。
  it('ends without a batch for a round with no calls', async () => {
    const shared = start(clientYielding([{ type: 'content', value: 'a' }]));
    expect(await shared.model).toEqual({ calls: [] });
    await expect(
      shared.runBatch({
        executor: okExecutor(),
        handled: new Map(),
        responded: new Set(),
        onToolResult: () => {},
      }),
    ).resolves.toEqual({ parts: [] });
  });
});
