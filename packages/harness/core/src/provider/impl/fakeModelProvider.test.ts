/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FinishReason,
  type GenerateContentResponse,
  type Part,
} from '@google/genai';
import { ENV_FAKE_STREAM_DELAY_MS } from '../../config/brand.js';
import {
  FakeResponseStore,
  type FakeResponse,
} from '../../core/fakeResponseStore.js';
import type { ModelStreamRequest } from '../modelStreamRequest.js';
import type { ModelStreamResponse } from '../modelStreamResponse.js';
import { FakeModelProvider } from './fakeModelProvider.js';

// 【補足】このファイルの役割:
// FakeModelProvider（fakeModelProvider.ts）のテスト。--fake-responses オプション付きのセッションで、
// 実際の LLM API を呼ばずに、事前に録画した応答（FakeResponseStore のフィクスチャ）を通常のプロバイダーと
// 同じインターフェース（ModelProvider）で再生する偽プロバイダー。E2E テストやオフライン検証で使う。
// 録画データは Google Gemini SDK（@google/genai）の GenerateContentResponse 形式で保存されている。
// 再生モードは 2 種類:
//   - 従来モード（ENV_FAKE_STREAM_DELAY_MS 未設定）: 最後のフレームだけを一括で再生する
//   - ペース配分モード（同環境変数にミリ秒を設定）: 各フレームを順に、指定間隔で再生する

// 【補足】frame(): Gemini 形式の応答 1 フレームを作る。parts にテキスト・思考・関数呼び出しを並べる。
// setup(): 指定フレーム列を 'generateContentStream' メソッドの応答として登録した store を作り、
// provider と、main 用途のリクエストを組み立てる request() 関数を返す。
// prefix で他メソッド（countTokens 等）のフィクスチャを前に挟める。
function frame(
  parts: Part[],
  usageMetadata?: GenerateContentResponse['usageMetadata'],
): GenerateContentResponse {
  return {
    candidates: [
      { content: { role: 'model', parts }, finishReason: FinishReason.STOP },
    ],
    ...(usageMetadata ? { usageMetadata } : {}),
  } as GenerateContentResponse;
}

function setup(
  responses: GenerateContentResponse[],
  prefix: FakeResponse[] = [],
) {
  const store = new FakeResponseStore([
    ...prefix,
    { method: 'generateContentStream', response: responses },
  ]);
  const getResponseStore = vi.fn(async () => store);
  const provider = new FakeModelProvider({
    defaultModelKey: 'ultimate',
    getResponseStore,
  });
  const request = async (signal?: AbortSignal): Promise<ModelStreamRequest> => {
    const main = await provider.getModel('ultimate');
    return {
      resolution: await provider.select({ purpose: 'main', mainModel: main }),
      prompt: { messages: [{ role: 'user', content: 'test' }] },
      ...(signal ? { control: { signal } } : {}),
    };
  };
  return { provider, request, store, getResponseStore };
}

// 【補足】最初のテキスト差分イベントが届くまでストリームを読み進める（キャンセル時機の制御に使う）。
async function firstTextDelta(response: ModelStreamResponse) {
  for await (const event of response.events) {
    if (
      event.type === 'content_block_delta' &&
      event.delta.type === 'text_delta'
    )
      return event;
  }
  throw new Error('No text delta');
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('FakeModelProvider', () => {
  // 【補足】オフラインのモデル一覧を返し、モデル選択（select）が通常のプロバイダーと同じ規則
  // （main ならユーザー設定、compact なら親を継承、task なら親 + 上書きをマージ）に従うことを確認。
  // モデル一覧や選択だけなら録画データ（store）は読まない。
  it('provides an offline model catalog and follows the main, parent and override selections', async () => {
    const { provider, request, getResponseStore } = setup([]);
    const main = (await request()).resolution.model;
    expect(await provider.listModels()).toEqual([main]);
    const helper = await provider.getModel('helper');
    provider.setModelConfig(main, { sampling: { temperature: 0.1 } });
    expect(
      (await provider.select({ purpose: 'main', mainModel: main })).config
        .sampling?.temperature,
    ).toBe(0.1);
    const parent = {
      model: helper,
      config: { reasoning: { effort: 'high' as const } },
    };
    expect(
      await provider.select({ purpose: 'compact', parentSelection: parent }),
    ).toEqual(parent);
    expect(
      await provider.select({
        purpose: 'task',
        parentSelection: parent,
        overrideSelection: {
          model: helper,
          config: { sampling: { topP: 0.8 } },
        },
      }),
    ).toEqual({
      model: helper,
      config: { reasoning: { effort: 'high' }, sampling: { topP: 0.8 } },
    });
    expect(getResponseStore).not.toHaveBeenCalled();
  });

  // 【補足】ユーザー設定はファイルではなくメモリに保持し、値 undefined のパッチでフィールドを消去できる。
  it('keeps replay preferences in memory and supports clearing a field', async () => {
    const { provider } = setup([]);
    const model = await provider.getModel('ultimate');
    provider.setModelConfig(model, {
      context: { maxOutputTokens: 128 },
      sampling: { temperature: 0.1 },
    });
    provider.setModelConfig(model, { context: { maxOutputTokens: undefined } });
    expect(provider.getModelConfig(model)).toEqual({
      context: { maxOutputTokens: undefined },
      sampling: { temperature: 0.1 },
    });
  });

  // 【補足】従来モードでは最後のフレームだけが再生され（1 フレーム目の 'discarded' は捨てられる）、
  // 思考（thought）も従来どおり通常テキストとして出す。関数呼び出しは tool_use ブロックになり、
  // ID は 'toolu_' で始まる形式で自動生成される。トークン使用量も usage に変換される。
  it('preserves legacy last-frame replay including thought text and tool arguments', async () => {
    vi.stubEnv(ENV_FAKE_STREAM_DELAY_MS, undefined);
    const { provider, request } = setup([
      frame([{ text: 'discarded' }]),
      frame(
        [
          { text: 'thought', thought: true },
          { text: 'answer' },
          { functionCall: { name: 'Read', args: { file_path: '文件.txt' } } },
        ],
        { promptTokenCount: 7, candidatesTokenCount: 11 },
      ),
    ]);
    const response = await provider.inference(await request());
    const completed = await response.completed;
    expect(completed).toMatchObject({
      model: 'ultimate',
      stopReason: 'tool_use',
      usage: { inputTokens: 7, outputTokens: 11 },
      blocks: [
        { type: 'text', text: 'thought' },
        { type: 'text', text: 'answer' },
        { type: 'tool_use', name: 'Read', input: { file_path: '文件.txt' } },
      ],
    });
    expect(completed.blocks[2]).toHaveProperty(
      'id',
      expect.stringMatching(/^toolu_/),
    );
    const events = [];
    for await (const event of response.events) events.push(event);
    expect(
      events.filter((event) => event.type === 'content_block_complete'),
    ).toHaveLength(3);
    expect(events.at(-1)?.type).toBe('message_stop');
  });

  // 【補足】ペース配分モードではフレームごとに可視テキストを差分として流し（思考は隠す）、
  // 全フレームのツール呼び出しを集め、最後のフレームの使用量を採用する。
  // 先頭の countTokens 用フィクスチャは関係ないので読み飛ばす。
  it('replays each visible chunk, collects all tools and skips unrelated method fixtures in paced mode', async () => {
    vi.stubEnv(ENV_FAKE_STREAM_DELAY_MS, '0');
    const { provider, request } = setup(
      [
        frame([
          { text: 'hidden', thought: true },
          { text: 'one' },
          { text: ' two' },
          { functionCall: { name: 'Read', args: { file_path: 'a' } } },
        ]),
        frame([
          { text: ' three' },
          { functionCall: { name: 'Write', args: { file_path: 'b' } } },
        ]),
        frame([], { promptTokenCount: 13, candidatesTokenCount: 17 }),
      ],
      [{ method: 'countTokens', response: { totalTokens: 1 } }],
    );
    const response = await provider.inference(await request());
    const deltas = [];
    for await (const event of response.events) {
      if (
        event.type === 'content_block_delta' &&
        event.delta.type === 'text_delta'
      )
        deltas.push(event.delta.text);
    }
    expect(deltas).toEqual(['one two', ' three']);
    expect(await response.completed).toMatchObject({
      blocks: [
        { type: 'text', text: 'one two three' },
        { type: 'tool_use', name: 'Read' },
        { type: 'tool_use', name: 'Write' },
      ],
      usage: { inputTokens: 13, outputTokens: 17 },
      stopReason: 'tool_use',
    });
  });

  // 【補足】100ms 間隔での再生が時刻どおりに進み（99ms では未完了）、events を誰も読まなくても
  // completed が完了する（ストリームの読み手がいなくても詰まらない）ことを確認。
  it('paces chunks against deadlines and completes without an events consumer', async () => {
    vi.useFakeTimers();
    vi.stubEnv(ENV_FAKE_STREAM_DELAY_MS, '100');
    const { provider, request } = setup([
      frame([{ text: 'one' }]),
      frame([{ text: 'two' }]),
      frame([{ text: 'three' }]),
    ]);
    const response = await provider.inference(await request());
    const completed = vi.fn();
    void response.completed.then(completed);
    await vi.advanceTimersByTimeAsync(99);
    expect(completed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(101);
    expect(await response.completed).toMatchObject({
      blocks: [{ type: 'text', text: 'onetwothree' }],
      stopReason: 'end_turn',
    });
  });

  // 【補足】再生中のキャンセルが 3 つの経路（リクエストの AbortSignal / response.cancel() /
  // provider.stop()）のどれでも効き、AbortError で終わること、途中のテキストは未完了ブロック
  // （openBlocks）として partial に残ること、タイマーが残らないことを確認。
  it.each(['request', 'response', 'provider'] as const)(
    'cancels a paced replay through the %s boundary',
    async (boundary) => {
      vi.useFakeTimers();
      vi.stubEnv(ENV_FAKE_STREAM_DELAY_MS, '1000');
      const controller = new AbortController();
      const { provider, request } = setup([
        frame([{ text: 'first' }]),
        frame([{ text: 'late' }]),
      ]);
      const response = await provider.inference(
        await request(controller.signal),
      );
      const rejected = response.completed.catch((error: unknown) => error);
      await firstTextDelta(response);
      if (boundary === 'request') controller.abort();
      else if (boundary === 'response') {
        expect(response.cancel).toBeTypeOf('function');
        await response.cancel!();
      } else await provider.stop();
      await expect(rejected).resolves.toMatchObject({ name: 'AbortError' });
      const partial = await response.partial;
      expect(partial.blocks).toEqual([]);
      expect(partial.openBlocks.get(0)).toEqual({
        type: 'text',
        text: 'first',
      });
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  // 【補足】既にキャンセル済みのリクエストではフィクスチャを消費しない（store すら読まない）。
  // 消費してしまうと、後続のリクエストが本来受け取るべき応答がずれてしまう。
  it('does not consume a fixture for an already cancelled request', async () => {
    const controller = new AbortController();
    const { provider, request, getResponseStore } = setup([
      frame([{ text: 'available' }]),
    ]);
    const input = await request(controller.signal);
    controller.abort();
    await expect(provider.inference(input)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(getResponseStore).not.toHaveBeenCalled();
    expect(
      await (
        await provider.inference(await request())
      ).completed,
    ).toMatchObject({ blocks: [{ text: 'available' }] });
  });

  // 【補足】フィクスチャを使い切った場合や、フレームが空の場合は明示的なエラーにする（黙って空応答にしない）。
  it('fails explicitly when the replay fixture is exhausted or empty', async () => {
    const exhausted = setup([frame([{ text: 'once' }])]);
    await (
      await exhausted.provider.inference(await exhausted.request())
    ).completed;
    await expect(
      exhausted.provider.inference(await exhausted.request()),
    ).rejects.toThrow('No more mock responses');
    const empty = setup([]);
    await expect(
      empty.provider.inference(await empty.request()),
    ).rejects.toThrow('must not be empty');
  });

  // 【補足】再生間隔の環境変数が空文字・負数・NaN・無限大なら設定ミスとしてエラーにする。
  it.each(['', '-1', 'NaN', 'Infinity'])(
    'rejects invalid replay pacing %j',
    async (value) => {
      vi.stubEnv(ENV_FAKE_STREAM_DELAY_MS, value);
      const { provider, request } = setup([frame([{ text: 'text' }])]);
      await expect(provider.inference(await request())).rejects.toThrow(
        `Invalid ${ENV_FAKE_STREAM_DELAY_MS}`,
      );
    },
  );

  // 【補足】既存フィクスチャの finishReason 'sensitive'（安全性による拒否）は stopReason 'refusal' に変換される。
  it('preserves refusal completion markers from existing replay fixtures', async () => {
    const refusal = frame([{ text: 'refused' }]);
    refusal.candidates![0].finishReason = 'sensitive' as FinishReason;
    const { provider, request } = setup([refusal]);
    expect(
      await (
        await provider.inference(await request())
      ).completed,
    ).toMatchObject({ stopReason: 'refusal' });
  });
});
