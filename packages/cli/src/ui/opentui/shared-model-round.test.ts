/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: shared-model-round.ts の sharedModelRound() を検証する。
// この関数は OpenTUI のライブセッション（live-session.ts）が core の共有エージェントループ
// （packages/core/src/core/agent-loop.ts の runAgentLoop）で「LLM への 1 回のリクエスト＋
// そのツール呼び出しのバッチ実行」を行うための橋渡しで、ループ側の push 型イベントを
// ターン側の pull 型（for await で 1 つずつ読む）ストリームに変換している。
// 検証の柱:
//  1. イベントの順序・1 件ずつの受け渡し（先読みしない）
//  2. リトライ時の古いツール呼び出しの破棄、ループ検出時の停止理由
//  3. 読むのをやめた／途中で閉じた／エラーのときに LLM のストリームが確実に閉じられること
//  4. ツールバッチの実行（runBatch）とリプレイ（同じ呼び出しの再送）への応答
//  5. イベントバス方式（kernel=true）と従来方式（kernel=false）の両方で同じ挙動になること

import { describe, expect, it, vi } from 'vitest';
import {
  SendMessageType,
  type Config,
  type LlmClient,
  type ServerLlmStreamEvent,
  type ToolCallRequestInfo,
} from '@qwen-code/qwen-code-core';
import {
  runAgentLoop,
  type AgentLoopToolExecutor,
} from '@qwen-code/qwen-code-core/core/agent-loop.js';
import { getToolCallFingerprint } from '@qwen-code/qwen-code-core/core/toolCallIdUtils.js';
import {
  sharedModelRound,
  type SharedRoundOptions,
} from './shared-model-round.js';

// 【補足】runAgentLoop を「本物の実装をそのまま呼ぶ spy」に差し替える（部分モック）。
// importOriginal で本物のモジュールを取り込み、runAgentLoop だけ vi.fn(本物) で包むので、
// 挙動は変えずに「何回・どんな引数で呼ばれたか」を後で検証できる。
vi.mock(
  '@qwen-code/qwen-code-core/core/agent-loop.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/core/agent-loop.js')
      >();
    return { ...actual, runAgentLoop: vi.fn(actual.runAgentLoop) };
  },
);

// 【補足】LLM が「read_file ツールを呼びたい」と返したことを表すストリームイベントを作る。
const call = (callId: string) => ({
  type: 'tool_call_request',
  value: { callId, name: 'read_file', args: {} },
});

// 【補足】読み手（ターン）が途中でイテレーターを閉じた（events.return()）とき、LLM プロバイダー側の
// 後片付け（ジェネレーターの finally 内の await）が終わらなくても、close は最大 10 秒で打ち切られる
// ことを検証する（【推測】core の event-bus/conversation.ts の CANCEL_SETTLEMENT_CAP_MS = 10_000 に対応）。
// この 3 つのテストは useEventBus: true（イベントバス方式）固定で実行している。
// 偽タイマー（vi.useFakeTimers）で時間を進め、9,999ms ではまだ、10,000ms で閉じることを確認する。
// あわせて: プロバイダーに渡した signal は中断（abort）されるが、親の signal は中断しない
// （ターン全体をキャンセルしたわけではないため）。
it('bounds early consumer close while the provider is still cleaning up', async () => {
  vi.useFakeTimers();
  try {
    let finishCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => (finishCleanup = resolve));
    const parent = new AbortController();
    let providerSignal: AbortSignal | undefined;
    const client = {
      async *sendMessageStream(_parts: unknown, signal: AbortSignal) {
        providerSignal = signal;
        try {
          yield { type: 'content', value: 'a' };
        } finally {
          await cleanup;
        }
      },
    } as unknown as LlmClient;
    const shared = sharedModelRound(client, round, parent.signal, {
      config,
      duplicates: { handled: new Map(), responded: new Set() },
      useEventBus: true,
      beforeBatch: () => {},
    });
    const events = shared.events[Symbol.asyncIterator]();
    await events.next();
    const closed = vi.fn();
    void events.return?.().then(closed);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(closed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(closed).toHaveBeenCalledWith({ done: true, value: undefined });
    expect(providerSignal?.aborted).toBe(true);
    expect(parent.signal.aborted).toBe(false);
    expect(shared.result()).toBeUndefined();
    finishCleanup();
    await vi.advanceTimersByTimeAsync(0);
  } finally {
    vi.useRealTimers();
  }
});

// 【補足】まだ最初のイベントが来ていない（next() が待機中）状態で return() が呼ばれても、
// キャンセルがきちんと仕掛けられ、10 秒以内に next/return の両方が done で終わることを確認する。
// 非同期ジェネレーターでは return() が先行する next() の後ろに並ぶため、待たされて永遠に
// 閉じられない、という事態を防ぐ必要がある。
it('arms cancellation even when iterator return is queued behind next', async () => {
  vi.useFakeTimers();
  try {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => (release = resolve));
    const client = {
      async *sendMessageStream() {
        await waiting;
        yield { type: 'content', value: 'late' };
      },
    } as unknown as LlmClient;
    const shared = sharedModelRound(
      client,
      round,
      new AbortController().signal,
      {
        config,
        duplicates: { handled: new Map(), responded: new Set() },
        useEventBus: true,
        beforeBatch: () => {},
      },
    );
    const events = shared.events[Symbol.asyncIterator]();
    const next = events.next();
    await vi.advanceTimersByTimeAsync(0);
    const closed = vi.fn();
    void events.return?.().then(closed);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(closed).toHaveBeenCalledWith({ done: true, value: undefined });
    await expect(next).resolves.toEqual({ done: true, value: undefined });
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(shared.result()).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

// 【補足】親の signal を中断し、その打ち切り期限（10 秒）が過ぎた後で close() したときでも、
// ターンに差し出し済み（offered）のイベントの待ちが解放され、LLM のストリームが閉じられる
// （progress.closed=true）ことを確認する。リソースリークの防止。
it('releases an offered event when close follows the parent abort deadline', async () => {
  vi.useFakeTimers();
  try {
    const parent = new AbortController();
    const { client, progress } = fakeClient([{ type: 'content', value: 'a' }]);
    const shared = sharedModelRound(client, round, parent.signal, {
      config,
      duplicates: { handled: new Map(), responded: new Set() },
      useEventBus: true,
      beforeBatch: () => {},
    });
    await shared.events[Symbol.asyncIterator]().next();
    parent.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    await shared.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(progress).toEqual({ pulled: 1, closed: true });
  } finally {
    vi.useRealTimers();
  }
});

/** A client whose one stream yields `events`, noting how far it got. （1 本のストリームで `events` を順に返し、どこまで読まれたかを記録する偽クライアント） */
// 【補足】progress.pulled: 取り出されたイベント数（先読みの有無を検証するのに使う）。
// progress.closed: ストリーム（非同期ジェネレーター）の finally が走った＝閉じられたか。
// events に Error を入れると、その位置でストリームが例外を投げる。
function fakeClient(events: Array<Record<string, unknown> | Error>) {
  const progress = { pulled: 0, closed: false };
  const sendMessageStream = vi.fn(async function* (
    _parts: unknown,
    _signal: AbortSignal,
    _promptId: string,
    _options: unknown,
  ) {
    try {
      for (const event of events) {
        progress.pulled++;
        if (event instanceof Error) throw event;
        yield event;
      }
    } finally {
      progress.closed = true;
    }
  });
  return {
    client: {
      sendMessageStream,
      recordCompletedToolCall: vi.fn(),
    } as unknown as LlmClient,
    sendMessageStream,
    progress,
  };
}

// 【補足】テストで送る 1 ラウンド分のリクエスト（ユーザーの質問 "hi"、プロンプト ID 'p1'）。
// 【補足】const 宣言はファイル後方にあるが、各テストが実行される時点では初期化済みなので参照できる。
const round = {
  parts: [{ text: 'hi' }],
  promptId: 'p1',
  options: { type: SendMessageType.UserQuery },
};

// 【補足】runAgentLoop が参照する最小限の Config スタブ。ツール出力の予算は無制限、記録サービスは無し。
const config = {
  getSessionId: () => 'session',
  getToolOutputBatchBudget: () => Number.POSITIVE_INFINITY,
  getChatRecordingService: () => undefined,
} as unknown as Config;

/** An executor that runs each call to an `ok` result. （各呼び出しを `ok` という結果で完了させる実行器） */
// 【補足】hooks.beforeLaunch(request) が true を返した呼び出しだけを成功扱いにし、
// false（重複などで実行しない）なら結果を返さない。本物のツールスケジューラーの代役。
const okExecutor = (): AgentLoopToolExecutor & {
  run: ReturnType<typeof vi.fn>;
} => ({
  run: vi.fn(async (requests, _signal, hooks) =>
    requests.flatMap((request: ToolCallRequestInfo) =>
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
  ),
});

// 【補足】以下の全テストを kernel=false（従来方式）と kernel=true（イベントバス方式、useEventBus）の
// 2 通りで実行し、どちらでも同じ挙動になることを保証する。
describe.each([false, true])('sharedModelRound (kernel=%s)', (kernel) => {
  // 【補足】既定オプションでラウンドを開くヘルパー。extra で一部だけ上書きできる。
  const open = (
    client: LlmClient,
    signal = new AbortController().signal,
    extra: Partial<SharedRoundOptions> = {},
  ) =>
    sharedModelRound(client, round, signal, {
      config,
      duplicates: { handled: new Map(), responded: new Set() },
      useEventBus: kernel,
      beforeBatch: () => {},
      ...extra,
    });

  // 【補足】リクエストがそのまま LLM クライアントに渡り、イベントが順番どおりに届き、
  // 終了後の result() にツール呼び出しが入ることを確認する。
  // kernel=true ではキャンセル用に合成した別の AbortSignal が渡るため、signal は any で比較する。
  it('sends the round as given and hands over its events in order', async () => {
    const { client, sendMessageStream } = fakeClient([
      { type: 'content', value: 'a' },
      call('c1'),
      { type: 'finished', value: {} },
    ]);
    const signal = new AbortController().signal;
    const shared = open(client, signal);
    const seen: ServerLlmStreamEvent[] = [];
    for await (const event of shared.events) seen.push(event);
    expect(sendMessageStream).toHaveBeenCalledExactlyOnceWith(
      round.parts,
      kernel ? expect.any(AbortSignal) : signal,
      'p1',
      round.options,
    );
    expect(seen.map((event) => event.type)).toEqual([
      'content',
      'tool_call_request',
      'finished',
    ]);
    expect(shared.result()).toEqual({ calls: [call('c1').value] });
    await shared.close();
  });

  // 【補足】先読みしないこと（バックプレッシャー）の確認。ターンが前のイベントを受け取るまで
  // 次のイベントを LLM ストリームから取り出さない。これにより UI の処理ペースが従来と変わらない。
  it('reads the next event only once the turn took the one before', async () => {
    const { client, progress } = fakeClient([
      { type: 'content', value: 'a' },
      { type: 'content', value: 'b' },
    ]);
    const shared = open(client);
    const events = shared.events[Symbol.asyncIterator]();
    await events.next();
    // Give the round every chance to read ahead.
    // ラウンドに先読みする機会を十分に与える（マイクロタスクを 10 回進める）。それでも 1 件しか読まれないはず。
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(progress.pulled).toBe(1);
    await events.next();
    expect(progress.pulled).toBe(2);
    await events.return?.();
  });

  // 【補足】ストリーム途中で 'retry'（再試行）イベントが来たら、それ以前の試行のツール呼び出し（stale）は
  // 捨て、再試行後の呼び出し（fresh）だけを実行対象にする。古い呼び出しを実行すると二重実行になる。
  it('keeps only the calls of the attempt a retry replaced them with', async () => {
    const { client } = fakeClient([
      call('stale'),
      { type: 'retry' },
      call('fresh'),
    ]);
    const shared = open(client);
    for await (const _ of shared.events) {
      // drain
    }
    expect(shared.result()?.calls.map((c) => c.callId)).toEqual(['fresh']);
    await shared.close();
  });

  // 【補足】LLM が同じ操作を繰り返すループを検出したら（'loop_detected'）、result に停止理由が入る。
  // ターン側はこれを見てツールを実行せずに止まる。
  it('reports the stop reason of a round that detected a loop', async () => {
    const { client } = fakeClient([call('c1'), { type: 'loop_detected' }]);
    const shared = open(client);
    for await (const _ of shared.events) {
      // drain
    }
    expect(shared.result()).toEqual({
      calls: [call('c1').value],
      stop: 'loop_detected',
    });
  });

  // 【補足】for await を break で抜ける（＝ユーザーの中断などで読むのをやめる）と、LLM の
  // ストリームも閉じられ、未完了なので result は undefined のまま。
  it("closes the client's stream when the turn stops reading", async () => {
    const { client, progress } = fakeClient([
      { type: 'content', value: 'a' },
      { type: 'content', value: 'b' },
    ]);
    const shared = open(client);
    for await (const _ of shared.events) break;
    expect(progress.closed).toBe(true);
    expect(progress.pulled).toBe(1);
    expect(shared.result()).toBeUndefined();
  });

  // 【補足】LLM クライアントの例外は握りつぶさずターン側の for await にそのまま投げ直す。
  // エラーは「キャンセル」ではないので、渡した signal は中断されていないことも確認する。
  it("rethrows the client's error", async () => {
    const { client, sendMessageStream } = fakeClient([
      { type: 'content', value: 'a' },
      new Error('provider failed'),
    ]);
    const shared = open(client);
    const seen: string[] = [];
    await expect(
      (async () => {
        for await (const event of shared.events) seen.push(event.type);
      })(),
    ).rejects.toThrow('provider failed');
    expect(seen).toEqual(['content']);
    expect(shared.result()).toBeUndefined();
    expect(sendMessageStream.mock.calls[0][1].aborted).toBe(false);
  });

  // 【補足】runBatch(executor) で渡した実行器でツールが 1 回だけ実行され、runAgentLoop は
  // モデル送信とツール実行を合わせて 1 回の呼び出し（maxRounds: 1）で済ませていることを確認する。
  // keepCancelledResults / deferRecording は、キャンセル結果の保持と記録の後回し（ターン側で記録する）を指定するフラグ。
  it("runs the round's batch on the executor the turn hands it, in one loop call", async () => {
    const loop = vi.mocked(runAgentLoop);
    loop.mockClear();
    const { client } = fakeClient([call('c1')]);
    const signal = new AbortController().signal;
    const shared = open(client, signal);
    for await (const _ of shared.events) {
      // drain
    }
    const executor = okExecutor();
    const batch = await shared.runBatch(executor);
    expect(executor.run).toHaveBeenCalledOnce();
    expect(executor.run.mock.calls[0][1]).toBe(signal);
    expect(batch.stop).toBeUndefined();
    expect(batch.responses?.map(({ callId }) => callId)).toEqual(['c1']);
    expect(loop).toHaveBeenCalledOnce();
    expect(loop.mock.calls[0][0]).toMatchObject({
      maxRounds: 1,
      useEventBus: kernel,
      keepCancelledResults: true,
      deferRecording: true,
    });
  });

  // 【補足】リプレイ（すでに処理済みの同一 callId・同一内容の呼び出しが再び来た）の場合は、
  // ツールを再実行せずにその場で応答（answered に記録）する。duplicates.handled に
  // c1 の指紋（ツール名＋引数から作る getToolCallFingerprint）を入れて「処理済み」を再現している。
  it('answers a replay in place without running the executor', async () => {
    const { client } = fakeClient([call('c1')]);
    const shared = sharedModelRound(
      client,
      round,
      new AbortController().signal,
      {
        config,
        duplicates: {
          handled: new Map([['c1', getToolCallFingerprint('read_file', {})]]),
          responded: new Set(),
        },
        useEventBus: kernel,
        beforeBatch: () => {},
      },
    );
    for await (const _ of shared.events) {
      // drain
    }
    const executor = okExecutor();
    const batch = await shared.runBatch(executor);
    expect(executor.run).not.toHaveBeenCalled();
    expect(shared.answered.map(({ request }) => request.callId)).toEqual([
      'c1',
    ]);
    expect(batch.responses?.map(({ callId }) => callId)).toEqual(['c1']);
  });

  // 【補足】beforeBatch フックは「実行すべきツール呼び出しがある」ときだけ、runBatch 後に 1 回呼ばれる。
  // 表形式で 3 ケース: 呼び出しあり → 1 回、テキストのみ → 0 回、ループ検出で停止 → 0 回。
  it('calls beforeBatch only when the turn hands off a batch to run', async () => {
    for (const [events, expected] of [
      [[call('c1')], 1],
      [[{ type: 'content', value: 'a' }], 0],
      [[call('c1'), { type: 'loop_detected' }], 0],
    ] as const) {
      const { client } = fakeClient([...events]);
      const beforeBatch = vi.fn();
      const shared = open(client, undefined, { beforeBatch });
      for await (const _ of shared.events) {
        // drain
      }
      expect(beforeBatch).not.toHaveBeenCalled();
      await shared.runBatch(okExecutor());
      expect(beforeBatch).toHaveBeenCalledTimes(expected);
    }
  });

  // 【補足】ターンが実行器を渡さずに close() したら、バッチは何も実行せず停止理由
  // 'surface_ended'（表示側が終わった）で完了する。待ち続けてハングしないことの確認。
  it('settles the run, running nothing, when the turn closes the round', async () => {
    const { client } = fakeClient([call('c1')]);
    const beforeBatch = vi.fn();
    const shared = open(client, undefined, { beforeBatch });
    for await (const _ of shared.events) {
      // drain
    }
    // The batch waits for an executor the turn never hands it.
    // バッチは、ターンが結局渡さない実行器を待っている状態。
    await shared.close();
    const executor = okExecutor();
    await expect(shared.runBatch(executor)).resolves.toEqual({
      parts: [],
      stop: 'surface_ended',
    });
    expect(beforeBatch).not.toHaveBeenCalled();
    expect(executor.run).not.toHaveBeenCalled();
    expect(shared.answered).toEqual([]);
  });

  // 【補足】ストリームの途中で close() しても close が正常に解決し、LLM ストリームが閉じられること。
  it('settles the run when the turn closes the round mid-stream', async () => {
    const { client, progress } = fakeClient([
      { type: 'content', value: 'a' },
      call('c1'),
    ]);
    const shared = open(client);
    for await (const _ of shared.events) break;
    await expect(shared.close()).resolves.toBeUndefined();
    expect(progress.closed).toBe(true);
  });
});
