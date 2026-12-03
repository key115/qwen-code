/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsService } from '@qwen-code/resource';
import type { CustomClient } from '../../client/customClient.js';
import {
  ClientError,
  INCOMPLETE_STREAM_CODE,
} from '../../client/clientError.js';
import { PREDICTION_FORK_REQUEST } from '../../model-request/request-scope.js';
import { CustomApiImpl } from '../../client/impl/custom.js';
import { CustomOutboundPipeline } from '../../client/pipeline/customOutboundPipeline.js';
import { CustomResponse } from '../../client/response/customResponse.js';
import type { Model } from '../model/model.js';
import type { ModelStreamEvent } from '../event/modelStreamEvent.js';
import type { ModelStreamRequest } from '../modelStreamRequest.js';
import type { ModelStreamResponse } from '../modelStreamResponse.js';
import {
  classifyClientError,
  ModelInferenceError,
} from '../modelInferenceError.js';
import { ModelTransportManager } from '../transport/modelTransportManager.js';
import type { ModelTransport } from '../transport/modelTransport.js';
import { OPENAI_CHAT_COMPLETIONS } from '../transport/modelProtocol.js';
import { ChatCompletionsTransport } from '../transport/impl/chatCompletionsTransport.js';
import { ResponsesTransport } from '../transport/impl/responsesTransport.js';
import { MessagesTransport } from '../transport/impl/messagesTransport.js';
import { CustomModelProvider } from './customModelProvider.js';
import { createRetryingCustomInference } from './customModelInference.js';
import { CustomProviderConfig } from './customProviderConfig.js';

// 【補足】このファイルの役割:
// CustomModelProvider.inference()（ユーザー定義のカスタムプロバイダーで LLM 推論を行う入口）の
// 再試行（retry）とエラー分類のルールを検証するユニットテスト。再試行ロジック本体は
// customModelInference.ts の createRetryingCustomInference() にあり、主な上限は次のとおり:
//   - MAX_INFERENCE_ATTEMPTS = 5（通信エラー等の総試行回数）
//   - MAX_REASONING_ONLY_RETRIES = 2（思考だけで本文が無い応答の再試行回数 → 合計 3 回）
//   - MAX_EMPTY_COMPLETION_REPLAYS = 2（空応答の再試行回数 → 合計 3 回）
// 重要な原則: 「ユーザーに見える出力（テキスト・ツール呼び出し）を一度でも流したら再試行しない」
// （再送すると同じ文章が二重に表示されたり、ツールが二重実行されたりするため）。
// HTTP 層は使わず、ModelTransport.stream をテストごとの非同期ジェネレーターで差し替えて応答を作る。

// 【補足】以下はテスト用の部品:
// - model: テスト対象のモデル定義
// - start/text/think/terminal: 内部共通形式のストリームイベント（ModelStreamEvent）を作るヘルパー。
//   それぞれ「メッセージ開始」「テキストブロック」「思考（thinking）ブロック」「終了（stop_reason + usage）」
// - socketError: 接続が途中で切れたときの undici（Node.js の HTTP クライアント）のエラーを模したもの
const model: Model = {
  source: 'local',
  key: 'local/m',
  displayName: 'M',
  capabilities: {
    tools: true,
    vision: false,
    reasoning: { supported: true, supportedEfforts: ['low'] },
    contextWindows: [],
  },
  limits: { maxContextTokens: 200000 },
};
const start = (id = 'message'): ModelStreamEvent => ({
  type: 'message_start',
  message: { id, model: 'm', role: 'assistant' },
});
function text(value = 'answer'): ModelStreamEvent[] {
  return [
    {
      type: 'content_block_start',
      index: 0,
      contentBlock: { type: 'text', text: '' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: value },
    },
    { type: 'content_block_stop', index: 0 },
  ];
}
function think(index = 0): ModelStreamEvent[] {
  return [
    {
      type: 'content_block_start',
      index,
      contentBlock: { type: 'thinking', thinking: '' },
    },
    {
      type: 'content_block_delta',
      index,
      delta: { type: 'thinking_delta', thinking: `thought-${index}` },
    },
    { type: 'content_block_stop', index },
  ];
}
const terminal: ModelStreamEvent[] = [
  {
    type: 'message_delta',
    delta: { stopReason: 'end_turn' },
    usage: { inputTokens: 10, outputTokens: 2 },
  },
  { type: 'message_stop' },
];
const socketError = () =>
  Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
// 【補足】setup(): テスト対象の CustomModelProvider を組み立てる。
// step(attempt, request) は「何回目の試行か」を受け取り、その試行で返すイベント列を生成する関数。
// これにより「1 回目は失敗、2 回目は成功」といった再試行シナリオを簡単に書ける。
// transport を渡すと実際のプロトコル変換（ChatCompletionsTransport 等）を使い、client でその下の
// API 呼び出しを差し替えられる。requests には各試行に渡されたリクエストが記録される。
function setup(
  step: (
    attempt: number,
    request: ModelStreamRequest,
  ) => AsyncGenerator<ModelStreamEvent>,
  transport?: ModelTransport,
  client = {} as CustomClient,
) {
  const requests: ModelStreamRequest[] = [];
  const stream = vi.fn<ModelTransport['stream']>((_client, request) => {
    requests.push(request);
    return step(requests.length, request);
  });
  const provider = new CustomModelProvider({
    transportManager: new ModelTransportManager([
      transport ?? { protocol: OPENAI_CHAT_COMPLETIONS, stream },
    ]),
    config: new CustomProviderConfig({
      providerId: 'local',
      baseUrl: 'https://unused.invalid',
      apiKey: 'secret-key',
      protocol: transport?.protocol ?? OPENAI_CHAT_COMPLETIONS,
      models: [model],
    }),
    client,
    settingsService: new SettingsService(),
    scope: 'user',
  });
  const input: ModelStreamRequest = {
    resolution: { model, config: { sampling: { temperature: 0.2 } } },
    prompt: { messages: [{ role: 'user', content: 'hello' }] },
  };
  return {
    provider,
    input,
    stream,
    requests,
    execute: () => provider.inference(input),
  };
}
// 【補足】events(): ストリーム（response.events）を最後まで読み、イベントを配列で返す。
// failures(): completed（最終結果の Promise）と events（ストリーム）の両方の失敗を、reject させずに
// エラー値として取り出す。「両方のチャネルで同じエラーオブジェクトが届くか」を検証するのに使う。
// flush(): マイクロタスク（Promise の後続処理）を 100 回分進め、非同期処理を落ち着かせる。
// 再試行の待ち時間（バックオフ）は fake timers で進めるため beforeEach で useFakeTimers する。
async function events(response: ModelStreamResponse) {
  const collected = [];
  for await (const event of response.events) collected.push(event);
  return collected;
}
function failures(response: ModelStreamResponse) {
  return Promise.all([
    response.completed.catch((error: unknown) => error),
    events(response).catch((error: unknown) => error),
  ]);
}
async function flush() {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('CustomModelProvider inference retries', () => {
  // 【補足】PREDICTION_FORK_REQUEST（予測用の単発フォーク要求）が付いたリクエストは、
  // どんな一時的失敗でも再試行しない（stream は 1 回だけ）。予測は投機的な処理なので失敗しても
  // 再送するコストに見合わない【推測】。思考が届いていれば partial にはそれが残る。
  it.each([
    'HTTP 500',
    'HTTP 429',
    'connection failure',
    'interrupted reasoning',
    'empty completion',
    'reasoning-only completion',
    'premature EOF',
  ])('attempts a prediction fork only once after %s', async (failure) => {
    const h = setup(async function* () {
      if (failure.startsWith('HTTP')) {
        throw new ClientError('transient', {
          statusCode: failure === 'HTTP 500' ? 500 : 429,
        });
      }
      yield start();
      if (
        failure === 'interrupted reasoning' ||
        failure === 'reasoning-only completion'
      ) {
        yield* think();
      }
      if (
        failure === 'connection failure' ||
        failure === 'interrupted reasoning'
      ) {
        throw socketError();
      }
      if (failure !== 'premature EOF') yield* terminal;
    });
    Object.assign(h.input, { [PREDICTION_FORK_REQUEST]: true });
    const response = await h.execute();
    const failed = failures(response);
    await vi.runAllTimersAsync();
    const [completed, streamed] = await failed;
    expect(completed).toBeInstanceOf(ModelInferenceError);
    expect(streamed).toBe(completed);
    expect(h.stream).toHaveBeenCalledOnce();
    expect((await response.partial).blocks).toEqual(
      failure.includes('reasoning')
        ? [{ type: 'thinking', thinking: 'thought-0' }]
        : [],
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】出力前に接続が切れたら再試行する。events を読まず completed だけ待っていても再試行が
  // 動くこと、再試行で同じ resolution/prompt オブジェクトが使われること、message_start は
  // 利用者に 1 回しか見えないこと（試行の重複を隠す）を確認する。
  it('retries before payload even when only completed is consumed and preserves model/prompt', async () => {
    const h = setup(async function* (attempt) {
      yield start();
      if (attempt === 1) throw socketError();
      yield* text();
      yield* terminal;
    });
    const response = await h.execute();
    await vi.runAllTimersAsync();
    expect((await response.completed).blocks).toEqual([
      { type: 'text', text: 'answer' },
    ]);
    expect(h.stream).toHaveBeenCalledTimes(2);
    for (const request of h.requests) {
      expect(request.resolution).toBe(h.input.resolution);
      expect(request.prompt).toBe(h.input.prompt);
    }
    expect(
      (await events(response)).filter(
        (event) => event.type === 'message_start',
      ),
    ).toHaveLength(1);
  });

  // 【補足】思考（reasoning）はリアルタイムに流すが、思考だけは「再試行してもよい出力」扱い。
  // 最終結果（completed / partial）には成功した 2 回目の試行の内容だけが入り、1 回目の思考は混ざらない。
  it('delivers reasoning live but aggregates only the successful attempt', async () => {
    const h = setup(async function* (attempt) {
      yield start(`a${attempt}`);
      if (attempt === 1) {
        yield* think();
        yield* think(1);
        throw socketError();
      }
      yield* text();
      yield* terminal;
    });
    const response = await h.execute();
    const iterator = response.events[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({
      type: 'message_start',
      message: { id: 'a1' },
    });
    expect(h.stream).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();
    expect(await response.completed).toMatchObject({
      messageId: 'a2',
      blocks: [{ type: 'text', text: 'answer' }],
      usage: { inputTokens: 10, outputTokens: 2 },
    });
    expect((await response.partial).blocks).toEqual([
      { type: 'text', text: 'answer' },
    ]);
  });

  // 【補足】思考の後に切断が続く場合、思考のみの再試行予算（2 回）を使い切ると合計 3 回で諦める。
  // completed と events の両方に同じエラーが届き、phase は 'after_output'（出力後の失敗）。
  it('exhausts the reasoning budget with the same terminal error on both channels', async () => {
    const h = setup(async function* (attempt) {
      yield start(`a${attempt}`);
      yield* think();
      throw socketError();
    });
    const response = await h.execute();
    const failed = failures(response);
    await vi.runAllTimersAsync();
    const [completed, streamed] = await failed;
    expect(completed).toBe(streamed);
    expect(completed).toMatchObject({ kind: 'network', phase: 'after_output' });
    expect(h.stream).toHaveBeenCalledTimes(3);
    expect((await response.partial).messageId).toBe('a3');
  });

  // 【補足】テキストやツール呼び出しを既に流した後の失敗は再試行しない（二重表示・二重実行の防止）。
  it.each(['text', 'tool'] as const)(
    'protects emitted %s from replay',
    async (kind) => {
      const h = setup(async function* () {
        yield start();
        if (kind === 'text') yield* text('partial');
        else
          yield {
            type: 'content_block_start',
            index: 0,
            contentBlock: {
              type: 'tool_use',
              id: 'call',
              name: 'read',
              input: {},
            },
          };
        throw socketError();
      });
      const failed = failures(await h.execute());
      await vi.runAllTimersAsync();
      expect((await failed)[0]).toMatchObject({ phase: 'after_output' });
      expect(h.stream).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】ツール呼び出しブロックが完結（content_block_stop）した後の失敗も同様に再試行しない。
  it('never replays a delivered complete tool', async () => {
    const tool = setup(async function* () {
      yield start();
      yield {
        type: 'content_block_start',
        index: 0,
        contentBlock: { type: 'tool_use', id: 'call', name: 'read', input: {} },
      };
      yield { type: 'content_block_stop', index: 0 };
      throw socketError();
    });
    const failed = failures(await tool.execute());
    await vi.runAllTimersAsync();
    await failed;
    expect(tool.stream).toHaveBeenCalledTimes(1);
  });

  // 【補足】直前の会話が非同期質問ツール（AskUserQuestionAsync）の結果で終わっている場合の扱い:
  // - empty: 質問を出した直後はモデルが何も言わずに終わるのが正常なので、空応答を受け入れる（再試行なし）
  // - thinking: 思考だけで終わるのは異常 → 通常どおり再試行（合計 3 回）して empty_assistant_completion
  // - truncated: ストリームが途中で切れた → 最大 5 回試行して INCOMPLETE_STREAM_CODE
  // - fork: 予測フォークなので 1 回で終わる
  // 失敗時は message_complete が一度も流れないこと（不完全な応答を完了扱いしない）も確認する。
  it.each(['empty', 'thinking', 'truncated', 'fork'])(
    'handles %s completion after an async question without weakening recovery',
    async (kind) => {
      const h = setup(async function* () {
        yield start();
        if (kind === 'thinking') yield* think();
        if (kind !== 'truncated') yield* terminal;
      });
      Object.assign(h.input, {
        prompt: {
          messages: [
            {
              role: 'assistant',
              content: '',
              toolCalls: [
                { id: 'ask', name: 'AskUserQuestionAsync', arguments: '{}' },
              ],
            },
            { role: 'tool', toolCallId: 'ask', content: 'published' },
          ],
        },
      });
      if (kind === 'fork')
        Object.assign(h.input, { [PREDICTION_FORK_REQUEST]: true });
      const response = await h.execute();
      const completed = response.completed.catch((error: unknown) => error);
      const emitted = (async () => {
        const items = [];
        try {
          for await (const event of response.events) items.push(event);
        } catch {
          /* asserted through completed */
          // （エラーは completed 側で検証する）
        }
        return items;
      })();
      await vi.runAllTimersAsync();
      const result = await completed;
      if (kind === 'empty') {
        expect(result).toMatchObject({ stopReason: 'end_turn', blocks: [] });
        expect(h.requests).toHaveLength(1);
        expect(
          (await emitted).filter((e) => e.type === 'message_complete'),
        ).toHaveLength(1);
      } else {
        expect(result).toMatchObject({
          code:
            kind === 'truncated'
              ? INCOMPLETE_STREAM_CODE
              : 'empty_assistant_completion',
        });
        expect(h.requests).toHaveLength(
          kind === 'fork' ? 1 : kind === 'truncated' ? 5 : 3,
        );
        expect(
          (await emitted).filter((e) => e.type === 'message_complete'),
        ).toHaveLength(0);
      }
    },
  );

  // 【補足】意味的に空の応答（本文なし。思考のみも含む）の再試行は 2 回までで、合計 3 回で打ち切る。
  it.each([false, true])(
    'bounds semantic-empty replays independently (reasoning=%s)',
    async (reasoning) => {
      const h = setup(async function* () {
        yield start();
        if (reasoning) yield* think();
        yield* terminal;
      });
      const response = await h.execute();
      const failed = failures(response);
      await vi.runAllTimersAsync();
      expect((await failed)[0]).toMatchObject({
        code: 'empty_assistant_completion',
      });
      expect(h.stream).toHaveBeenCalledTimes(3);
    },
  );

  // 【補足】1 回目（思考だけ）の終端イベントは流さず、検証を通った 2 回目の message_complete /
  // message_stop だけが 1 回ずつ流れる。利用側が「完了」を二重に受け取らないようにするため。
  it('only publishes terminal events from a validated completion', async () => {
    const h = setup(async function* (attempt) {
      yield start();
      if (attempt === 1) yield* think();
      else yield* text();
      yield* terminal;
    });
    const response = await h.execute();
    const collected = events(response);
    await vi.runAllTimersAsync();
    await response.completed;
    expect(
      (await collected).filter((event) => event.type === 'message_complete'),
    ).toHaveLength(1);
    expect(
      (await collected).filter((event) => event.type === 'message_stop'),
    ).toHaveLength(1);
  });

  // 【補足】通信失敗が続いても試行は最大 5 回（MAX_INFERENCE_ATTEMPTS）で止まる。
  it('bounds repeated transport failures to five attempts', async () => {
    const h = setup(async function* () {
      yield start();
      throw socketError();
    });
    const failed = failures(await h.execute());
    await vi.runAllTimersAsync();
    await failed;
    expect(h.stream).toHaveBeenCalledTimes(5);
  });

  // 【補足】モデルが拒否（refusal）した、または出力上限（max_tokens）に達したと分かった後は、
  // その後に切断が起きても再試行しない（同じ結果になる可能性が高く、無駄な再送になるため【推測】）。
  it.each(['refusal', 'max_tokens'] as const)(
    'never retries after %s',
    async (stopReason) => {
      const h = setup(async function* () {
        yield start();
        yield { type: 'message_delta', delta: { stopReason } };
        throw socketError();
      });
      const failed = failures(await h.execute());
      await vi.runAllTimersAsync();
      await failed;
      expect(h.stream).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】再試行しない（恒久的な）HTTP エラーには、ステータスに応じたエラーコード（200001 等）を付け、
  // エラーメッセージに含まれる API キーを [REDACTED] に置き換える（ログや画面への秘密情報漏えい防止）。
  it.each([
    { statusCode: 400, code: '200001' },
    { statusCode: 401, code: undefined },
    { statusCode: 403, code: '200002' },
    { statusCode: 404, code: '200003' },
    { statusCode: 405, code: '200004' },
    { statusCode: 413, code: undefined },
  ])(
    'assigns $code to terminal HTTP $statusCode and redacts the API key',
    async ({ statusCode, code }) => {
      const h = setup(async function* () {
        yield start();
        throw new ClientError('upstream rejected secret-key', { statusCode });
      });
      const failed = failures(await h.execute());
      await vi.runAllTimersAsync();
      const [error, streamed] = await failed;
      expect(error).toBe(streamed);
      expect(error).toMatchObject({
        status: statusCode,
        phase: 'before_output',
        message: 'upstream rejected [REDACTED]',
      });
      expect((error as ModelInferenceError).code).toBe(code);
      expect(h.stream).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】出力後の失敗でもエラーコード付与は行うが、元のエラーは cause に保持し、requestId や
  // 途中まで出た出力（partial）も失わないことを確認する（障害調査に必要な情報を残すため）。
  it('preserves partial output and failure identity when assigning a code after output', async () => {
    const cause = new ClientError('Bad Request', {
      statusCode: 400,
      requestId: 'upstream-request',
    });
    const h = setup(async function* () {
      yield start();
      yield* text('partial answer');
      throw cause;
    });
    const response = await h.execute();
    const failed = failures(response);
    await vi.runAllTimersAsync();
    const [completed, streamed] = await failed;
    expect(completed).toBe(streamed);
    expect(completed).toMatchObject({
      code: '200001',
      kind: 'invalid_request',
      status: 400,
      phase: 'after_output',
      requestId: 'upstream-request',
    });
    expect((completed as Error).cause).toBe(cause);
    expect((await response.partial).blocks).toEqual([
      { type: 'text', text: 'partial answer' },
    ]);
    expect(h.stream).toHaveBeenCalledTimes(1);
  });

  // 【補足】一時的な HTTP エラー（タイムアウト・レート制限・サーバーエラー）は再試行する。
  it.each([408, 429, 500, 502, 503])(
    'retries transient HTTP %s',
    async (statusCode) => {
      const h = setup(async function* (attempt) {
        if (attempt === 1) throw new ClientError('transient', { statusCode });
        yield start();
        yield* text();
        yield* terminal;
      });
      const response = await h.execute();
      await vi.runAllTimersAsync();
      await response.completed;
      expect(h.stream).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】502 が続いて再試行予算（5 回）を使い切ったら、コード 200005（server）で失敗させる。
  // `yield* []` は何も出さないが、関数を async ジェネレーターとして成立させるための書き方。
  it('reports 200005 after exhausting the existing HTTP 502 retry budget', async () => {
    const h = setup(async function* () {
      yield* [];
      throw new ClientError('Bad Gateway', { statusCode: 502 });
    });
    const failed = failures(await h.execute());
    await vi.runAllTimersAsync();
    const [error, streamed] = await failed;
    expect(error).toBe(streamed);
    expect(error).toMatchObject({
      code: '200005',
      status: 502,
      kind: 'server',
    });
    expect(h.stream).toHaveBeenCalledTimes(5);
  });

  // 【補足】上流（API 提供元）のエラー本文に code があればそれをそのまま採用する。
  // 数値 112 も文字列 '112' に、ネストした error.code も拾う。空白だけの code は無視して
  // ステータス由来の既定コード（403 → 200002）を使う。
  it.each([
    { code: '112', responseBody: '{"code":112,"message":"quota"}' },
    {
      code: 'permission_error',
      responseBody: '{"error":{"code":"permission_error","message":"denied"}}',
    },
    {
      code: '200002',
      responseBody: '{"error":{"code":"  ","message":"denied"}}',
    },
  ])(
    'reports $code for the upstream error envelope',
    async ({ code, responseBody }) => {
      const h = setup(async function* () {
        yield* [];
        throw new ClientError('Forbidden', { statusCode: 403, responseBody });
      });
      const failed = failures(await h.execute());
      await vi.runAllTimersAsync();
      const [error, streamed] = await failed;
      expect(error).toBe(streamed);
      expect(error).toMatchObject({ code, status: 403 });
      expect(h.stream).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】原因（cause）に通信エラーが入れ子になっていても、プロトコル違反や証明書エラーは
  // 再試行しない（再送しても直らない種類のエラーだから）。
  it.each(['protocol', 'certificate'] as const)(
    'does not retry %s errors with nested network causes',
    async (kind) => {
      const cause = socketError();
      const error =
        kind === 'protocol'
          ? new ModelInferenceError('invalid sequence', {
              kind: 'protocol',
              phase: 'before_output',
              cause,
            })
          : Object.assign(new Error('certificate rejected', { cause }), {
              code: 'CERT_HAS_EXPIRED',
            });
      const h = setup(async function* () {
        yield* [];
        throw error;
      });
      const failed = failures(await h.execute());
      await vi.runAllTimersAsync();
      const [failure] = await failed;
      if (kind === 'protocol') {
        expect(failure).toMatchObject({ code: '200006', kind: 'protocol' });
      }
      expect(h.stream).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】サーバーが Retry-After（再試行までの待ち時間）を指定したら、その 2000ms を待つ。
  // 待っている間に呼び出し元が中断したら、中断理由のエラーで即座に終わり、再送もしない。
  it('honors Retry-After and cancels a backoff without sending again', async () => {
    const h = setup(async function* () {
      yield* [];
      throw new ModelInferenceError('busy', {
        kind: 'server',
        phase: 'before_output',
        retryAfterMs: 2000,
      });
    });
    const controller = new AbortController();
    const response = await h.provider.inference({
      ...h.input,
      control: { signal: controller.signal },
    });
    const failed = failures(response);
    await flush();
    await vi.advanceTimersByTimeAsync(1999);
    expect(h.stream).toHaveBeenCalledTimes(1);
    const reason = new Error('cancel retry');
    controller.abort(reason);
    expect((await failed)[0]).toBe(reason);
    expect(h.requests[0].control?.signal?.aborted).toBe(true);
    await vi.runAllTimersAsync();
    expect(h.stream).toHaveBeenCalledTimes(1);
  });

  // 【補足】response.cancel() で明示的にキャンセルすると、呼び出し元の AbortSignal が無くても
  // 実行中の通信に中断が伝わる。中断後に遅れて届いたイベント（'late'）は結果に反映しない。
  it('cancel aborts an active transport even without a caller signal and ignores late events', async () => {
    const h = setup(async function* (_attempt, request) {
      yield start();
      yield* think();
      await new Promise<void>((resolve) =>
        request.control?.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        }),
      );
      yield* text('late');
      yield* terminal;
    });
    const response = await h.execute();
    const failed = failures(response);
    await flush();
    const reason = new Error('explicit cancellation');
    await response.cancel?.(reason);
    const [error, streamed] = await failed;
    expect(error).toBe(reason);
    expect(streamed).toBe(reason);
    expect(h.requests[0].control?.signal?.aborted).toBe(true);
    expect((await response.partial).blocks).toEqual([
      { type: 'thinking', thinking: 'thought-0' },
    ]);
    await vi.runAllTimersAsync();
    expect(h.stream).toHaveBeenCalledTimes(1);
  });

  // 【補足】message_stop が来ないままストリームが終わった（EOF）場合は不完全な応答とみなして再試行する。
  // stop_reason を含む message_delta が届いていても同様。
  it.each([false, true])(
    'detects EOF without message_stop (stop reason received=%s)',
    async (hasReason) => {
      const h = setup(async function* (attempt) {
        yield start();
        if (attempt === 1) {
          if (hasReason) yield terminal[0];
          return;
        }
        yield* text();
        yield* terminal;
      });
      const response = await h.execute();
      await vi.runAllTimersAsync();
      expect((await response.completed).blocks).toEqual([
        { type: 'text', text: 'answer' },
      ]);
      expect(h.stream).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】ただしテキストが既に見えている場合は EOF でも再試行せず、INCOMPLETE_STREAM_CODE で失敗させ、
  // 途中のテキストは partial に残す。
  it('preserves visible output on EOF without replaying', async () => {
    const h = setup(async function* () {
      yield start();
      yield* text('partial');
    });
    const response = await h.execute();
    const failed = failures(response);
    await vi.runAllTimersAsync();
    const [completed, streamed] = await failed;
    expect(completed).toBe(streamed);
    expect(completed).toMatchObject({
      kind: 'network',
      code: INCOMPLETE_STREAM_CODE,
      phase: 'after_output',
    });
    expect(h.stream).toHaveBeenCalledOnce();
    expect((await response.partial).blocks).toEqual([
      { type: 'text', text: 'partial' },
    ]);
  });

  // 【補足】refusal / max_tokens で正常に終わった応答は本文が空でも成功として受け入れ、再サンプリングしない。
  it.each(['refusal', 'max_tokens'] as const)(
    'accepts a normal %s completion without resampling',
    async (stopReason) => {
      const h = setup(async function* () {
        yield start();
        yield { type: 'message_delta', delta: { stopReason } };
        yield { type: 'message_stop' };
      });
      const response = await h.execute();
      await vi.runAllTimersAsync();
      expect((await response.completed).stopReason).toBe(stopReason);
      expect(h.stream).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】SSE が壊れている（malformed_response）エラーは、原因にソケットエラーがあっても
  // protocol 種別（200006）として扱い再試行しない。
  it('keeps malformed responses terminal even with a nested socket error', async () => {
    const h = setup(async function* () {
      yield start();
      throw new ClientError('invalid SSE event', {
        code: 'malformed_response',
        cause: socketError(),
      });
    });
    const failed = failures(await h.execute());
    await vi.runAllTimersAsync();
    expect((await failed)[0]).toMatchObject({
      kind: 'protocol',
      code: '200006',
    });
    expect(h.stream).toHaveBeenCalledTimes(1);
  });

  // 【補足】provider.stop() は待機中の再試行を AbortError で打ち切るが、別インスタンスの
  // provider には影響しない（停止の影響範囲がインスタンス単位であること）。
  it('stop cancels pending retries without stopping another provider', async () => {
    const h = setup(async function* () {
      yield start();
      throw socketError();
    });
    const other = setup(async function* () {
      yield start();
      yield* text();
      yield* terminal;
    });
    const response = await h.execute();
    const failed = failures(response);
    await flush();
    await h.provider.stop();
    const [error, streamed] = await failed;
    expect(error).toBe(streamed);
    expect(error).toMatchObject({ name: 'AbortError' });
    await vi.runAllTimersAsync();
    expect(h.stream).toHaveBeenCalledTimes(1);
    expect((await (await other.execute()).completed).blocks).toEqual([
      { type: 'text', text: 'answer' },
    ]);
  });

  // 【補足】同じ provider で並行に 2 つの推論を走らせても、再試行回数などの状態が混ざらない
  // （それぞれ 1 回失敗 → 2 回目成功で、counts が [2, 2] になる）。
  it('isolates concurrent inference retry state', async () => {
    const counts = new Map<string, number>();
    const h = setup(async function* (_attempt, request) {
      const key = String(request.prompt.messages[0].content);
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      if (count === 1) throw socketError();
      yield start(key);
      yield* text(key);
      yield* terminal;
    });
    const first = await h.execute();
    const second = await h.provider.inference({
      ...h.input,
      prompt: { messages: [{ role: 'user', content: 'other' }] },
    });
    await vi.runAllTimersAsync();
    expect((await first.completed).blocks).toEqual([
      { type: 'text', text: 'hello' },
    ]);
    expect((await second.completed).blocks).toEqual([
      { type: 'text', text: 'other' },
    ]);
    expect([...counts.values()]).toEqual([2, 2]);
  });
});

// 【補足】createRetryingCustomInference()（共通の再試行関数）を直接呼び、元のエラーコード
// （無し / malformed_response）が書き換えられずに保たれることを確認する。
describe('shared retry error isolation', () => {
  it.each([
    {
      failure: new ClientError('Forbidden', { statusCode: 403 }),
      code: undefined,
    },
    {
      failure: new ClientError('invalid SSE event', {
        code: 'malformed_response',
      }),
      code: 'malformed_response',
    },
  ])(
    'preserves the original shared retry code $code',
    async ({ failure, code }) => {
      const response = createRetryingCustomInference(
        {
          protocol: OPENAI_CHAT_COMPLETIONS,
          async *stream() {
            yield* [];
            throw failure;
          },
        },
        {} as CustomClient,
        {
          resolution: { model, config: {} },
          prompt: { messages: [{ role: 'user', content: 'hello' }] },
        },
        classifyClientError,
      );
      const failed = failures(response);
      await vi.runAllTimersAsync();
      const [completed, streamed] = await failed;
      expect(completed).toBe(streamed);
      expect((completed as ModelInferenceError).code).toBe(code);
    },
  );
});

// 【補足】実際のトランスポート（Chat Completions / Responses / Messages の 3 プロトコル）を通した場合も、
// 1 回目が思考だけで途中切断（EOF）→ 2 回目で成功、という再試行が正しく動き、1 回目と 2 回目の
// 内容が混ざらず message_complete が 1 回だけ流れることを確認する。wire は SDK 呼び出し部分のモック。
describe('CustomModelProvider premature EOF through real transports', () => {
  it.each([
    {
      transport: new ChatCompletionsTransport(),
      api: 'chatCompletions',
      partial: [
        {
          id: 'first',
          model: 'm',
          choices: [
            {
              index: 0,
              delta: { reasoning_content: 'thinking' },
              finish_reason: null,
            },
          ],
        },
      ],
      success: [
        {
          id: 'second',
          model: 'm',
          choices: [
            { index: 0, delta: { content: 'answer' }, finish_reason: 'stop' },
          ],
        },
      ],
    },
    {
      transport: new ResponsesTransport(),
      api: 'responses',
      partial: [
        { type: 'response.created', response: { id: 'first', model: 'm' } },
        {
          type: 'response.reasoning_summary_text.delta',
          output_index: 0,
          item_id: 'rs',
          delta: 'thinking',
        },
      ],
      success: [
        { type: 'response.created', response: { id: 'second', model: 'm' } },
        {
          type: 'response.output_text.delta',
          output_index: 0,
          delta: 'answer',
        },
        { type: 'response.completed', response: {} },
      ],
    },
    {
      transport: new MessagesTransport(),
      api: 'messages',
      partial: [
        { type: 'message_start', message: { id: 'first', model: 'm' } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking', thinking: 'thinking' },
        },
      ],
      success: [
        { type: 'message_start', message: { id: 'second', model: 'm' } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: 'answer' },
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
        { type: 'message_stop' },
      ],
    },
  ])(
    'recovers truncated $api without mixing attempts',
    async ({ transport, api, partial, success }) => {
      const wire = vi
        .fn()
        .mockImplementationOnce(async function* () {
          yield* partial;
        })
        .mockImplementationOnce(async function* () {
          yield* success;
        });
      const client = {
        api: { inference: { [api]: { stream: wire } } },
      } as unknown as CustomClient;
      const h = setup(
        async function* () {
          yield* [];
        },
        transport,
        client,
      );
      const response = await h.execute();
      const collected = events(response);
      await vi.runAllTimersAsync();
      expect((await response.completed).blocks).toEqual([
        { type: 'text', text: 'answer' },
      ]);
      expect(wire).toHaveBeenCalledTimes(2);
      expect(
        (await collected).filter((event) => event.type === 'message_complete'),
      ).toHaveLength(1);
    },
  );
});

// 【補足】実際の送信パイプライン（CustomOutboundPipeline）の execute だけをモックし、
// HTTP 403 + 本文 code '122' が「認証エラー（kind: 'auth'）」として分類され、コード 122 が保たれ、
// 再試行されないことを確認する。
it('preserves HTTP 403/code 122 as a third-party auth failure', async () => {
  const pipeline = new CustomOutboundPipeline();
  const reply = CustomResponse.initial();
  reply.raw = new Response(
    JSON.stringify({ error: { code: '122', message: 'Forbidden' } }),
    { status: 403 },
  );
  const wire = vi.spyOn(pipeline, 'execute').mockResolvedValue(reply);
  const h = setup(
    async function* () {
      yield* [];
    },
    new ResponsesTransport(),
    { api: new CustomApiImpl(pipeline) },
  );
  const response = await h.execute();

  await expect(response.completed).rejects.toMatchObject({
    code: '122',
    status: 403,
    kind: 'auth',
  });
  expect(wire).toHaveBeenCalledTimes(1);
});
