/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SettingsService } from '@qwen-code/resource';
import { HttpTransport } from '../../client/transport/httpTransport.js';
import type { ModelProvider } from '../modelProvider.js';
import { ModelTransportManager } from '../transport/modelTransportManager.js';
import { ChatCompletionsTransport } from '../transport/impl/chatCompletionsTransport.js';
import { MessagesTransport } from '../transport/impl/messagesTransport.js';
import { ResponsesTransport } from '../transport/impl/responsesTransport.js';
import { createCustomModelProviders } from './customModelProviderFactory.js';

// 【補足】このファイルの役割:
// カスタムプロバイダーの「最初の有効なペイロード（first effective payload）までのタイムアウト予算」を検証する。
// LLM API はリクエスト後、実際のテキスト等を返し始めるまで時間がかかることがある。応答が全く来ない
// （ハングした）接続をいつまでも待たないよう、最初の「意味のある出力」までに制限時間を設け、超えたら
// 中断（abort）して再試行する。一方、出力が始まった後の長い生成は打ち切らない。
// 設定 → customModelProviderFactory.ts → Provider → 実際のプロトコル変換/クライアント/パイプラインを通し、
// HTTP 送信（HttpTransport.invoke）だけを差し替えて検証する。

// 【補足】プロトコルごとの SSE フレームを 3 種類に分けて定義:
// - metadata: 応答の開始を示すだけで中身の無いフレーム（タイムアウト予算をリセットしてはいけない）
// - payload: 実際の出力テキストを含むフレーム（これが届いたら「有効な出力あり」とみなす）
// - terminal: ストリームの終了を示すフレーム
const protocols = [
  {
    name: 'openai',
    metadata: [
      {
        id: 'a',
        model: 'm',
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: '' },
            finish_reason: null,
          },
        ],
      },
    ],
    payload: [
      {
        id: 'a',
        model: 'm',
        choices: [
          { index: 0, delta: { content: 'answer' }, finish_reason: null },
        ],
      },
    ],
    terminal: [
      {
        id: 'a',
        model: 'm',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      },
    ],
  },
  {
    name: 'openai-responses',
    metadata: [{ type: 'response.created', response: { id: 'a', model: 'm' } }],
    payload: [
      { type: 'response.output_text.delta', output_index: 0, delta: 'answer' },
    ],
    terminal: [{ type: 'response.completed', response: {} }],
  },
  {
    name: 'anthropic',
    metadata: [{ type: 'message_start', message: { id: 'a', model: 'm' } }],
    payload: [
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: 'answer' },
      },
    ],
    terminal: [
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      { type: 'message_stop' },
    ],
  },
];
// 【補足】`(typeof protocols)[number]` は「配列 protocols の要素の型」を取り出す TypeScript の型演算。
// active はテスト中に作った provider と完了 Promise を保持し、afterEach で確実に停止させるためのリスト。
type Protocol = (typeof protocols)[number];
const active: Array<{ provider: ModelProvider; completed: Promise<unknown> }> =
  [];

// 【補足】タイマーを偽物（fake timers）にして、120 秒などの待ち時間を実時間を使わず進められるようにする。
// afterEach では provider を停止し、残ったタイマーが 0 であること（タイマーのリーク無し）を確認する。
beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  for (const h of active.splice(0)) {
    await h.provider.stop();
    await h.completed;
  }
  if (vi.isFakeTimers()) {
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Exercise settings → factory → Provider → real protocol/client/pipeline; replace only HTTP. （設定 → ファクトリー → Provider → 実際のプロトコル/クライアント/パイプラインを通して動かし、HTTP だけを差し替える） */
async function setup(
  protocol: Protocol,
  options: {
    firstPayloadTimeoutMs?: number;
    type?: string;
    stalledHeaders?: boolean;
    skipMetadata?: boolean;
  } = {},
) {
  // 【補足】options の意味:
  // - firstPayloadTimeoutMs: プロバイダー設定に書くタイムアウト予算（未指定なら既定値）
  // - type: プロバイダー種別（'alibaba' など。種別によって既定予算が変わるかを見る）
  // - stalledHeaders: HTTP レスポンスヘッダーすら返ってこない状況を再現する
  // - skipMetadata: 送信直後の metadata フレームを書かない
  // sends には HTTP 送信 1 回ごとの中断シグナル・ボディへの書き込み口・cancel のスパイを記録する
  // （再試行されると要素が増えるので、送信回数の検証にも使う）。
  const sends: Array<{
    signal: AbortSignal;
    body: ReadableStreamDefaultController<Uint8Array>;
    cancel: ReturnType<typeof vi.fn>;
  }> = [];
  const write = (frames: unknown[]) =>
    sends
      .at(-1)!
      .body.enqueue(
        new TextEncoder().encode(
          frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''),
        ),
      );
  // 【補足】HttpTransport.prototype.invoke（全インスタンス共通のメソッド）をスパイで差し替え、
  // 実ネットワークの代わりに ReadableStream を応答ボディとして返す。テストから write() で任意の
  // SSE フレームを流し込める。stalledHeaders の場合は abort されるまで resolve しない Promise で待つ。
  vi.spyOn(HttpTransport.prototype, 'invoke').mockImplementation(
    async (request, response) => {
      const cancel = vi.fn();
      const raw = new Response(
        new ReadableStream<Uint8Array>({
          start(body) {
            sends.push({ signal: request.signal!, body, cancel });
          },
          cancel,
        }),
      );
      if (options.stalledHeaders) {
        await new Promise<never>((_resolve, reject) =>
          request.signal!.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          ),
        );
      }
      response.raw = raw;
      if (!options.skipMetadata) write(protocol.metadata);
    },
  );
  const provider = createCustomModelProviders(
    {
      gateway: {
        baseUrl: 'https://gateway.invalid/v1',
        apiKey: 'test-only-key',
        protocol: protocol.name,
        models: [{ model: 'm' }],
        ...(options.type ? { type: options.type } : {}),
        ...(options.firstPayloadTimeoutMs === undefined
          ? {}
          : { firstPayloadTimeoutMs: options.firstPayloadTimeoutMs }),
      },
    },
    new ModelTransportManager([
      new ChatCompletionsTransport(),
      new ResponsesTransport(),
      new MessagesTransport(),
    ]),
    new SettingsService(),
    'user',
  )[0]!;
  const model = (await provider.getModel('gateway/m'))!;
  // 【補足】caller は呼び出し元（ユーザー操作など）による中断を表す AbortController。
  // completed は失敗時も reject させずエラー値を返す Promise にしておき、後で中身を検証する。
  const caller = new AbortController();
  const response = await provider.inference({
    resolution: { model, config: {} },
    prompt: { messages: [{ role: 'user', content: 'hello' }] },
    control: { signal: caller.signal },
  });
  const completed = response.completed.catch((error) => error);
  active.push({ provider, completed });
  await vi.advanceTimersByTimeAsync(0);
  const finish = () => {
    write(protocol.terminal);
    sends.at(-1)!.body.close();
  };
  return { response, completed, caller, sends, write, finish };
}

describe('Custom Provider first effective payload budget', () => {
  // 【補足】予算の決まり方: 設定値があればそれ（120 秒）、無ければ既定の 180 秒（type='alibaba' でも同じ）。
  // 予算の 1ms 前までは中断されず、ちょうど予算に達した時点で中断されることを確認する。
  it.each([
    { firstPayloadTimeoutMs: 120_000, type: undefined, budget: 120_000 },
    { firstPayloadTimeoutMs: undefined, type: 'alibaba', budget: 180_000 },
    { firstPayloadTimeoutMs: undefined, type: undefined, budget: 180_000 },
  ])(
    'honors parsed Provider budget $budget',
    async ({ firstPayloadTimeoutMs, type, budget }) => {
      const h = await setup(protocols[0], {
        firstPayloadTimeoutMs,
        type,
        skipMetadata: true,
      });
      await vi.advanceTimersByTimeAsync(budget - 1);
      expect(h.sends).toHaveLength(1);
      expect(h.sends[0].signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.sends[0].signal.aborted).toBe(true);
    },
  );

  // 【補足】metadata フレームや SSE のコメント行（':keepalive'）は「有効な出力」ではないので、
  // 届いても予算はリセットされない。40 秒 + 20 秒で 60 秒の予算を使い切ると中断される。
  // その後は再試行され、最終的に送信 5 回（【推測】初回 + 再試行 4 回）で network_failure
  // （phase='before_output'＝出力前の失敗）になる。events ストリームを読んでも同じエラーが投げられる。
  it.each(protocols)(
    'does not reset the budget for $name metadata or keepalives',
    async (protocol) => {
      const h = await setup(protocol, { firstPayloadTimeoutMs: 60_000 });
      await vi.advanceTimersByTimeAsync(40_000);
      h.write(protocol.metadata);
      h.sends[0].body.enqueue(new TextEncoder().encode(':keepalive\n\n'));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(h.sends[0].signal.aborted).toBe(true);
      expect(h.sends[0].cancel).toHaveBeenCalledOnce();
      await vi.runAllTimersAsync();
      const error = await h.completed;
      expect(error).toMatchObject({
        kind: 'network',
        code: 'network_failure',
        phase: 'before_output',
      });
      expect(h.sends).toHaveLength(5);
      const streamed = (async () => {
        try {
          for await (const _event of h.response.events) {
            // Drain buffered events before observing the terminal failure.
            // バッファ済みのイベントを読み捨ててから、最終的な失敗を観測する。
          }
        } catch (failure) {
          return failure;
        }
        return undefined;
      })();
      expect(await streamed).toBe(error);
    },
  );

  // 【補足】予算内（40ms）に payload が届けば、その後 100 秒かかっても中断されない
  // （予算は「出力開始まで」にだけ適用される）。
  it.each(protocols)(
    'allows $name generation beyond the startup budget after output',
    async (protocol) => {
      const h = await setup(protocol, { firstPayloadTimeoutMs: 50 });
      await vi.advanceTimersByTimeAsync(40);
      h.write(protocol.payload);
      await vi.advanceTimersByTimeAsync(100_000);
      expect(h.sends).toHaveLength(1);
      expect(h.sends[0].signal.aborted).toBe(false);
      h.finish();
      expect((await h.response.completed).blocks).toEqual([
        { type: 'text', text: 'answer' },
      ]);
    },
  );

  it.each([
    { reasoning_content: 'thinking' },
    {
      tool_calls: [
        {
          index: 0,
          id: 'tool',
          type: 'function',
          function: { name: 'read', arguments: '{}' },
        },
      ],
    },
  ])('accepts reasoning and tool payloads', async (delta) => {
    // 【補足】テキスト以外の思考（reasoning_content）やツール呼び出し（tool_calls）も
    // 「有効な出力」として扱われ、予算を満たしたとみなされることを確認する。
    const h = await setup(protocols[0], { firstPayloadTimeoutMs: 50 });
    h.write([
      {
        id: 'a',
        model: 'm',
        choices: [{ index: 0, delta, finish_reason: null }],
      },
    ]);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(h.sends[0].signal.aborted).toBe(false);
    h.write(protocols[0].payload);
    h.finish();
    expect((await h.response.completed).blocks).toContainEqual({
      type: 'text',
      text: 'answer',
    });
  });

  // 【補足】レスポンスヘッダーが返ってこない段階でも予算が効くこと、また内部的には AbortError で
  // 中断されても「ユーザーの中断」ではなくタイムアウト（network_failure）として分類されることを確認。
  it('bounds response-header waits and preserves timeout classification through AbortError', async () => {
    const h = await setup(protocols[0], {
      firstPayloadTimeoutMs: 50,
      stalledHeaders: true,
    });
    await vi.runAllTimersAsync();
    expect(await h.completed).toMatchObject({
      kind: 'network',
      code: 'network_failure',
    });
    expect(h.sends).toHaveLength(5);
  });

  // 【補足】呼び出し元が中断した場合は、そのエラーがそのまま返り、再試行もされない（送信 1 回のみ）。
  // ユーザーがキャンセルしたのに勝手に再送されると困るため。
  it('keeps caller cancellation ahead of the timeout and prevents retries', async () => {
    const h = await setup(protocols[0], { firstPayloadTimeoutMs: 50 });
    const error = new DOMException('User cancelled', 'AbortError');
    h.caller.abort(error);
    expect(await h.completed).toBe(error);
    await vi.runAllTimersAsync();
    expect(h.sends).toHaveLength(1);
  });

  // 【補足】実際の HTTP サーバーを使い、予算切れの中断で本当に TCP 接続が閉じられることを確認する。
  // headers=false はヘッダー未送信、true はヘッダーと metadata だけ送って止まる状況。
  // サーバー側でレスポンスの 'close' を検知したら disconnected が resolve する。
  it.each([false, true])(
    'cancels real HTTP before effective output (headers=%s)',
    async (headers) => {
      vi.useRealTimers();
      let disconnect!: () => void;
      const disconnected = new Promise<void>((resolve) => {
        disconnect = resolve;
      });
      let requests = 0;
      const server = createServer((req, res) => {
        requests++;
        req.resume();
        req.on('end', () => {
          res.once('close', disconnect);
          if (headers) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(`data: ${JSON.stringify(protocols[0].metadata[0])}\n\n`);
          }
        });
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const provider = createCustomModelProviders(
        {
          gateway: {
            baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
            apiKey: 'test-only',
            protocol: 'openai',
            models: [{ model: 'm' }],
            firstPayloadTimeoutMs: 200,
          },
        },
        new ModelTransportManager([new ChatCompletionsTransport()]),
        new SettingsService(),
        'user',
      )[0]!;
      try {
        const model = (await provider.getModel('gateway/m'))!;
        const response = await provider.inference({
          resolution: { model, config: {} },
          prompt: { messages: [] },
        });
        active.push({
          provider,
          completed: response.completed.catch((error) => error),
        });
        await disconnected;
        expect(requests).toBe(1);
      } finally {
        await provider.stop();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
    5000,
  );
});
