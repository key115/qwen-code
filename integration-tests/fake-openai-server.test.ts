/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from './fake-openai-server.js';

// 【補足】このファイルの役割: 統合テスト全体で使うフェイク OpenAI サーバー（fake-openai-server.ts）
// 自体の単体テスト。実際に 127.0.0.1 で起動し、グローバル fetch で HTTP リクエストを送って、
// 非ストリーミング / ストリーミング（SSE）応答の形、推論・ツール呼び出しの差分の順序、
// 一時停止（hold）・close・keep-alive の挙動、エラー時のステータスコードを検証する。
// フェイクの挙動が崩れると、それに依存する多数の統合テストが誤った前提で動くため、ここで固定している。

// 【補足】SSE の各 chunk を JSON.parse した結果を読むための、テスト用の最小限の型。
type StreamToolCallDelta = {
  index: number;
  id?: string;
  type?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
};

type StreamChunk = {
  choices: Array<{
    delta: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: StreamToolCallDelta[];
    };
  }>;
};

let server: FakeOpenAIServer | undefined;

// 【補足】各テスト後にサーバーを閉じる。テスト内で既に閉じた場合は server を undefined にしておけば
// `?.`（オプショナルチェーン）により何もしない。
afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe('fake OpenAI server', () => {
  // 【補足】requestIndex で応答を切り替え、1 回目（非ストリーミング）は本文と finish_reason 'stop'、
  // 2 回目（stream: true）はツール呼び出しと [DONE] を含む SSE が返ること、requests に 2 件記録されることを検証。
  it('serves non-streaming and streaming chat completions', async () => {
    server = await startFakeOpenAIServer(({ requestIndex }) =>
      requestIndex === 0
        ? { content: 'hello from fake model' }
        : {
            toolCalls: [
              fakeToolCall('write_file', {
                file_path: '/tmp/fake.txt',
                content: 'fake',
              }),
            ],
          },
    );

    const nonStreaming = await fetch(`${server.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'fake-model',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(nonStreaming.status).toBe(200);
    await expect(nonStreaming.json()).resolves.toMatchObject({
      choices: [
        {
          message: {
            role: 'assistant',
            content: 'hello from fake model',
          },
          finish_reason: 'stop',
        },
      ],
    });

    const streaming = await fetch(`${server.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'fake-model',
        stream: true,
        messages: [{ role: 'user', content: 'write' }],
      }),
    });
    expect(streaming.status).toBe(200);
    const streamText = await streaming.text();
    expect(streamText).toContain('"tool_calls"');
    expect(streamText).toContain('"write_file"');
    expect(streamText).toContain('data: [DONE]');
    expect(server.requests).toHaveLength(2);
  });

  // 【補足】errorContent 指定時に、エラー本文と finish_reason 'error_finish' が同じ chunk に載ること
  // （CLI 側のパイプラインがその前提で読むため）を検証。
  it('streams errorContent as a single error_finish chunk', async () => {
    server = await startFakeOpenAIServer(() => ({
      errorContent: '{"error":{"message":"overloaded"}}',
    }));

    const response = await fetch(`${server.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'fake-model',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    expect(response.status).toBe(200);
    const streamText = await response.text();
    expect(streamText).toContain('"finish_reason":"error_finish"');
    expect(streamText).toContain('overloaded');
    expect(streamText).toContain('data: [DONE]');
    // The error body and finish reason must ride the SAME chunk: the CLI
    // pipeline reads delta.content off the chunk that carries
    // finish_reason === 'error_finish'.
    // エラー本文と終了理由は同じ chunk に載っていなければならない。CLI のパイプラインは
    // finish_reason === 'error_finish' を持つ chunk から delta.content を読むためである。
    const errorFrame = streamText
      .split('\n\n')
      .find((frame) => frame.includes('error_finish'));
    expect(errorFrame).toBeDefined();
    const payload = JSON.parse(
      errorFrame!.replace(/^data: /, ''),
    ) as unknown as {
      choices: Array<{ delta: { content?: string } }>;
    };
    expect(payload.choices[0]?.delta.content).toBe(
      '{"error":{"message":"overloaded"}}',
    );
  });

  // 【補足】reasoningChunks が chunk ごとに reasoning_content として送られ、本文より前に来ること、
  // および推論を指定しない応答には reasoning_content が含まれないことを検証。
  it('streams reasoning as reasoning_content deltas ahead of the content', async () => {
    server = await startFakeOpenAIServer(({ requestIndex }) =>
      requestIndex === 0
        ? { reasoningChunks: ['Thinking ', 'about it'], content: 'the answer' }
        : { content: 'no reasoning here' },
    );

    const streamed = await fetch(`${server.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'fake-model',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    const frames = (await streamed.text())
      .split('\n\n')
      .filter((frame) => frame.startsWith('data: {'))
      .map((frame) => JSON.parse(frame.replace(/^data: /, '')) as StreamChunk);
    const deltas = frames.flatMap((frame) => frame.choices ?? []);
    const reasoning = deltas
      .map((choice) => choice.delta.reasoning_content)
      .filter((text): text is string => typeof text === 'string');
    expect(reasoning).toEqual(['Thinking ', 'about it']);
    // The thought has to precede the text it explains: the converter builds
    // the thought part from the delta that carries it.
    // 思考は、それが説明するテキストより前に来なければならない。コンバーターは思考を載せた差分から
    // 思考パートを組み立てるためである。
    const reasoningAt = deltas.findIndex(
      (choice) => choice.delta.reasoning_content !== undefined,
    );
    const contentAt = deltas.findIndex(
      (choice) => typeof choice.delta.content === 'string',
    );
    expect(reasoningAt).toBeLessThan(contentAt);

    const plain = await fetch(`${server.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'fake-model',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(await plain.text()).not.toContain('reasoning_content');
  });

  // 【補足】非ストリーミングでは reasoningChunks が連結されて 1 つの reasoning_content になることを検証。
  it('serves joined reasoning on the non-streaming path', async () => {
    server = await startFakeOpenAIServer(() => ({
      reasoningChunks: ['a', 'b'],
      content: 'answer',
    }));

    const response = await fetch(`${server.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'fake-model',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    const payload = (await response.json()) as {
      choices: Array<{ message: { reasoning_content?: string } }>;
    };
    expect(payload.choices[0]?.message.reasoning_content).toBe('ab');
  });

  // 【補足】holdAfterChunks: 1 で 1 つ目の差分の後にストリームが止まり、holdUntil の Promise を
  // 解決（release()）するまで次のデータが届かないこと、解決後に残りと [DONE] が届くことを検証。
  // `let release!:` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
  it('holds a streamed response until the caller releases it', async () => {
    let release!: () => void;
    server = await startFakeOpenAIServer(() => ({
      contentChunks: ['HELD_FIRST_DELTA', 'HELD_SECOND_DELTA'],
      holdAfterChunks: 1,
      holdUntil: new Promise<void>((resolve) => {
        release = resolve;
      }),
    }));

    const response = await fetch(`${server.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'fake-model',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();

    const first = decoder.decode((await reader.read()).value);
    expect(first).toContain('HELD_FIRST_DELTA');
    // The unresolved read is the assertion — and it has to survive the timeout,
    // since a read the race abandons still consumes the chunk when it lands.
    // 未解決の read であること自体がアサーションである。そしてこの read はタイムアウト後も使い続ける
    // 必要がある。race で見捨てた read でも、データが届いたときには chunk を消費してしまうためである。
    // 【補足】そのため pending を変数に保持し、release() 後に `await pending` で同じ read の結果を受け取っている。
    const pending = reader.read();
    const arrived = await Promise.race([
      pending.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 250)),
    ]);
    expect(
      arrived,
      'Nothing may reach the client while the stream is held',
    ).toBe(false);

    release();
    let rest = '';
    let result = await pending;
    while (!result.done) {
      rest += decoder.decode(result.value, { stream: true });
      result = await reader.read();
    }
    expect(rest).toContain('HELD_SECOND_DELTA');
    expect(rest).toContain('data: [DONE]');
  });

  // 【補足】解決されない holdUntil で止まった応答があっても、server.close() が接続を強制的に切って
  // 完了すること（テストが release を忘れても実行全体が終わらなくならないこと）を検証。
  it('closes while a held response stays unreleased', async () => {
    server = await startFakeOpenAIServer(() => ({
      contentChunks: ['UNRELEASED_DELTA'],
      holdAfterChunks: 1,
      holdUntil: new Promise<void>(() => {}),
    }));

    const response = await fetch(`${server.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'fake-model',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    expect(decoder.decode((await reader.read()).value)).toContain(
      'UNRELEASED_DELTA',
    );

    // A case that forgets to release must not be able to keep the server (and
    // so the run) open: close() tears the held connection down under it.
    // release し忘れたケースがサーバー（ひいてはテスト実行全体）を開いたままにできてはならない。
    // close() は保留中の接続をその下から切断する。
    await expect(server.close()).resolves.toBeUndefined();
    server = undefined;
    const torn = await reader.read().catch(() => ({ done: true as const }));
    expect(torn.done).toBe(true);
  });

  // 【補足】keepAlive: false のとき、ストリーミング応答に `connection: close` が付くことを検証
  // （接続を再利用させず、リクエストごとの遅延を独立に測るため）。
  it('can close response connections for isolated latency measurements', async () => {
    server = await startFakeOpenAIServer(
      () => ({ content: 'no connection reuse' }),
      { keepAlive: false },
    );

    const response = await fetch(`${server.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'fake-model',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('connection')).toBe('close');
    await response.text();
  });

  // 【補足】同じく keepAlive: false で、非ストリーミング応答にも `connection: close` が付くことを検証。
  it('closes non-streaming response connections when keepAlive is disabled', async () => {
    server = await startFakeOpenAIServer(() => ({ content: 'no reuse' }), {
      keepAlive: false,
    });

    const response = await fetch(`${server.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'fake-model',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('connection')).toBe('close');
    await response.text();
  });

  // 【補足】既定（keepAlive 有効）でも、クライアントが `connection: close` を要求すれば応答も close になる
  // （フェイクが keep-alive を強制して上書きしない）ことを検証。
  it('preserves a caller-requested close for default non-streaming responses', async () => {
    server = await startFakeOpenAIServer(() => ({ content: 'closed' }));

    const response = await fetch(`${server.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        connection: 'close',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'fake-model',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('connection')).toBe('close');
    await response.text();
  });

  // 【補足】close() を 2 回呼んでも同じ Promise が返る（冪等）ことを検証。
  it('closes idempotently', async () => {
    server = await startFakeOpenAIServer(() => ({ content: 'unused' }));

    const firstClose = server.close();
    const secondClose = server.close();

    expect(secondClose).toBe(firstClose);
    await Promise.all([firstClose, secondClose]);
  });

  // 【補足】本文無しでツール呼び出しだけを返す非ストリーミング応答で、content が null、
  // finish_reason が 'tool_calls' になること（OpenAI の実際の形）を検証。
  it('serves non-streaming tool calls with null content', async () => {
    server = await startFakeOpenAIServer(() => ({
      toolCalls: [
        fakeToolCall('write_file', {
          file_path: '/tmp/fake.txt',
          content: 'fake',
        }),
      ],
    }));

    const response = await fetch(`${server.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'fake-model',
        messages: [{ role: 'user', content: 'use a tool' }],
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      choices: [
        {
          message: {
            content: null,
            tool_calls: [{ function: { name: 'write_file' } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
    });
  });

  // 【補足】ストリーミングのツール呼び出しが「id・名前・空の arguments」の差分と「arguments 本体」の差分の
  // 2 段階で送られること（実際の OpenAI のストリーミング形式）を検証。
  it('streams tool call arguments as deltas', async () => {
    server = await startFakeOpenAIServer(() => ({
      toolCalls: [
        fakeToolCall(
          'write_file',
          {
            file_path: '/tmp/fake.txt',
            content: 'fake',
          },
          'call_fixed',
        ),
      ],
    }));

    const response = await fetch(`${server.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'fake-model',
        stream: true,
        messages: [{ role: 'user', content: 'write' }],
      }),
    });

    expect(response.status).toBe(200);
    const toolCallDeltas = (await response.text())
      .split('\n\n')
      .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
      .map((line) => JSON.parse(line.slice('data: '.length)) as StreamChunk)
      .flatMap((chunk) => chunk.choices[0]?.delta.tool_calls ?? []);
    expect(toolCallDeltas).toEqual([
      {
        index: 0,
        id: 'call_fixed',
        type: 'function',
        function: { name: 'write_file', arguments: '' },
      },
      {
        index: 0,
        function: {
          arguments: '{"file_path":"/tmp/fake.txt","content":"fake"}',
        },
      },
    ]);
  });

  // 【補足】以下 3 件は入力検査: 不正なメソッドは 404、壊れた JSON は 400、10 MiB 超の本文は 413
  // （handler は呼ばれない）になることを検証。
  it('returns 404 for wrong methods or paths', async () => {
    server = await startFakeOpenAIServer(() => ({ content: 'unused' }));

    const response = await fetch(`${server.baseUrl}/chat/completions`, {
      method: 'GET',
    });

    expect(response.status).toBe(404);
  });

  it('returns 400 for malformed JSON bodies', async () => {
    server = await startFakeOpenAIServer(() => ({ content: 'unused' }));

    const response = await fetch(`${server.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not json',
    });

    expect(response.status).toBe(400);
  });

  it('rejects oversized request bodies', async () => {
    let handled = false;
    server = await startFakeOpenAIServer(() => {
      handled = true;
      return { content: 'unused' };
    });

    const response = await fetch(`${server.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'x'.repeat(10 * 1024 * 1024 + 1),
    });

    expect(response.status).toBe(413);
    expect(handled).toBe(false);
  });

  // 【補足】handler が例外を投げたとき 500 を返し、例外メッセージ（内部の詳細）を応答に含めないことを検証。
  it('returns 500 without exposing handler error details', async () => {
    server = await startFakeOpenAIServer(() => {
      throw new Error('secret stack detail');
    });

    const response = await fetch(`${server.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'fake-model',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        message: 'fake OpenAI server handler failed',
        type: 'server_error',
      },
    });
  });

  // 【補足】content に BigInt（1n）を入れて JSON.stringify を失敗させ、ヘッダー送信後にストリーミングが
  // 失敗した場合は 500 を書けないので接続を破棄し、クライアントの fetch が reject されることを検証。
  // `as unknown as string` は型チェックをすり抜けて不正な値を渡すための二段キャスト。
  it('closes the response when streaming fails after headers are sent', async () => {
    server = await startFakeOpenAIServer(() => ({
      content: 1n as unknown as string,
    }));

    await expect(
      fetch(`${server.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'fake-model',
          stream: true,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      }),
    ).rejects.toThrow();
  });
});
