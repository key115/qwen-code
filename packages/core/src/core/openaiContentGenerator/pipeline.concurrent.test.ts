/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Integration test — deliberately does NOT mock `./converter.js`. Unlike
 * `pipeline.test.ts` which stubs the converter, this suite drives the real
 * `ContentGenerationPipeline` + real `OpenAIContentConverter` through two
 * streams that interleave on the event loop, and asserts that tool-call
 * arguments from one stream never bleed into the other's output.
 *
 * This is the regression test for issue #3516: before the per-stream
 * parser scoping fix, the Converter singleton held a single
 * `StreamingToolCallParser` instance. Two concurrent streams would share
 * it; each stream's entry-time reset wiped the other's partial buffers,
 * and chunks routed by `index: 0` interleaved into corrupt JSON.
 *
 * With the fix, `processStreamWithLogging` creates a fresh
 * request context with its own `toolCallParser` at stream entry, so each
 * concurrent generator has its own parser. This test would fail
 * deterministically on pre-fix
 * code because stream B's entry would wipe stream A's accumulator
 * mid-flight, and A's finish chunk would emit zero function calls
 * (`wasOutputTruncated`-style behavior).
 *
 * 日本語
 * 結合テスト — 意図的に `./converter.js` をモックしない。コンバーターをスタブ化している
 * `pipeline.test.ts` と異なり、このスイートは本物の `ContentGenerationPipeline` と本物の
 * `OpenAIContentConverter` を、イベントループ上で交互に進む 2 本のストリームで動かし、
 * 一方のストリームのツール呼び出し引数が他方の出力に決して混入しないことを検証する。
 *
 * これは issue #3516 の回帰テストである: ストリームごとのパーサー分離の修正以前は、
 * Converter のシングルトンが `StreamingToolCallParser` のインスタンスを 1 つだけ持っていた。
 * 同時に流れる 2 本のストリームがそれを共有し、各ストリームが開始時に行うリセットが相手の途中の
 * バッファを消し、`index: 0` で振り分けられたチャンクが入り混じって壊れた JSON になっていた。
 *
 * 修正後は、`processStreamWithLogging` がストリーム開始時に専用の `toolCallParser` を持つ
 * 新しいリクエストコンテキストを作るので、並行するジェネレーターはそれぞれ自分のパーサーを持つ。
 * 修正前のコードでは、ストリーム B の開始がストリーム A の蓄積バッファを途中で消してしまい、
 * A の終了チャンクが関数呼び出しを 1 つも出力しない（`wasOutputTruncated` のような挙動になる）ため、
 * このテストは決定的に（毎回確実に）失敗する。
 *
 * 【補足】このファイルの役割: ./pipeline.ts の ContentGenerationPipeline.executeStream を 2 本同時に
 * 走らせたときの状態分離（並行安全性）を検証する。OpenAI のストリーミングではツール呼び出しの
 * 引数 JSON が複数チャンクに分割されて届き、`index` をキーにパーサー（./streamingToolCallParser.ts）が
 * 連結する。パーサーをリクエスト単位に持たないと、サブエージェントの並列実行などで
 * 同じパイプラインから複数ストリームが同時に流れたとき引数が混線する。
 */

import { describe, it, expect, vi } from 'vitest';
import type OpenAI from 'openai';
import type { GenerateContentParameters } from '@google/genai';
import type { Part } from '@google/genai';
import type { ErrorHandler, PipelineConfig } from './types.js';
import { ContentGenerationPipeline } from './pipeline.js';
import type { Config } from '../../config/config.js';
import type { ContentGeneratorConfig, AuthType } from '../contentGenerator.js';
import type { OpenAICompatibleProvider } from './provider/index.js';

// 【補足】チャンクを遅延生成する関数の型。ストリームが実際に読まれた時点でチャンクを作るために使う。
type ChunkFactory = () => OpenAI.Chat.ChatCompletionChunk;

/**
 * Build a slow stream that yields to the event loop between chunks.
 * Without the `setImmediate` await, a `for await` loop on one stream
 * drains synchronously and `Promise.all` degenerates to serial execution,
 * which hides the cross-stream bug.
 *
 * 日本語
 * チャンクとチャンクの間でイベントループに制御を返す「遅い」ストリームを作る。
 * `setImmediate` の await が無いと、一方のストリームの `for await` ループが同期的に最後まで
 * 読み切ってしまい、`Promise.all` が実質的に逐次実行に退化して、ストリーム間のバグが隠れてしまう。
 *
 * 【補足】`async function*` は非同期ジェネレーター（AsyncGenerator）。`yield` ごとに値を 1 つ返し、
 * 呼び出し側は `for await` で順に受け取る。Java の Iterator を非同期にしたものに近い。
 */
async function* interleavingStream(
  chunks: ChunkFactory[],
): AsyncGenerator<OpenAI.Chat.ChatCompletionChunk> {
  for (const make of chunks) {
    // Yield control so the sibling stream can advance one step before we do.
    // 自分が進む前に、兄弟ストリームが 1 ステップ進めるよう制御を譲る。
    await new Promise((r) => setImmediate(r));
    yield make();
  }
}

// 【補足】ツール呼び出しの最初のチャンク: id・関数名と、引数 JSON の前半（firstArgs）を含む。
// OpenAI のストリーミング形式では、最初のデルタだけが id と name を持つ。
function openerChunk(
  id: string,
  name: string,
  firstArgs: string,
): OpenAI.Chat.ChatCompletionChunk {
  return {
    id: `${id}-opener`,
    object: 'chat.completion.chunk',
    created: 1,
    model: 'test',
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index: 0,
              id,
              type: 'function',
              function: { name, arguments: firstArgs },
            },
          ],
        },
        finish_reason: null,
        logprobs: null,
      },
    ],
  } as unknown as OpenAI.Chat.ChatCompletionChunk;
}

// 【補足】続きのチャンク: id も name も持たず、`index: 0` と引数 JSON の断片だけを持つ。
// どのツール呼び出しの続きかは index でしか判別できないため、パーサーを共有すると混線する。
function continuationChunk(
  argsFragment: string,
): OpenAI.Chat.ChatCompletionChunk {
  return {
    id: 'cont',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'test',
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [{ index: 0, function: { arguments: argsFragment } }],
        },
        finish_reason: null,
        logprobs: null,
      },
    ],
  } as unknown as OpenAI.Chat.ChatCompletionChunk;
}

// 【補足】終了チャンク: finish_reason 'tool_calls' と usage を持つ。これを受けてコンバーターが
// 蓄積した引数を JSON として確定させ、Gemini 形式の functionCall パートを出力する。
function finisherChunk(): OpenAI.Chat.ChatCompletionChunk {
  return {
    id: 'finish',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'test',
    choices: [
      {
        index: 0,
        delta: {},
        finish_reason: 'tool_calls',
        logprobs: null,
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
  } as unknown as OpenAI.Chat.ChatCompletionChunk;
}

describe('ContentGenerationPipeline — concurrent streams (issue #3516)', () => {
  // 【補足】本物のパイプラインを組み立てる。モックするのは外部境界（OpenAI クライアント・プロバイダー・
  // エラーハンドラー）だけで、コンバーターは本物のまま。errorHandler.handle は受け取ったエラーを
  // そのまま投げ直すので、ストリームのエラーはテスト側の catch まで届く。
  function buildPipeline(
    createStreamImpl: () => AsyncIterable<OpenAI.Chat.ChatCompletionChunk>,
  ) {
    const mockClient = {
      chat: {
        completions: {
          // Each call returns a fresh stream. The real Pipeline will
          // invoke this twice — once per concurrent executeStream call.
          // 呼び出しごとに新しいストリームを返す。本物のパイプラインはこれを 2 回呼ぶ
          // — 並行する executeStream 呼び出し 1 回につき 1 回。
          create: vi.fn().mockImplementation(() => createStreamImpl()),
        },
      },
    } as unknown as OpenAI;

    const mockProvider: OpenAICompatibleProvider = {
      buildClient: vi.fn().mockReturnValue(mockClient),
      buildRequest: vi.fn().mockImplementation((req) => req),
      buildHeaders: vi.fn().mockReturnValue({}),
      getDefaultGenerationConfig: vi.fn().mockReturnValue({}),
    } as unknown as OpenAICompatibleProvider;

    const mockErrorHandler: ErrorHandler = {
      handle: vi.fn().mockImplementation((error: unknown) => {
        throw error;
      }),
      shouldSuppressErrorLogging: vi.fn().mockReturnValue(false),
    } as unknown as ErrorHandler;

    const contentGeneratorConfig: ContentGeneratorConfig = {
      model: 'test-model',
      authType: 'openai' as AuthType,
    } as ContentGeneratorConfig;

    const config: PipelineConfig = {
      cliConfig: {} as Config,
      provider: mockProvider,
      contentGeneratorConfig,
      errorHandler: mockErrorHandler,
    };

    return { pipeline: new ContentGenerationPipeline(config), mockClient };
  }

  // 【補足】2 本のストリーム（A: /a/one.ts、B: /b/two.ts を読む read_file 呼び出し）を交互に消費しても、
  // それぞれが自分の id と完全な引数を持つ functionCall を出力することを検証する。
  it('two concurrent streams keep their tool-call buffers isolated', async () => {
    // Queue of pending stream factories — each call to the mocked
    // chat.completions.create consumes one.
    // 未使用のストリームファクトリのキュー — モックした chat.completions.create を呼ぶたびに 1 つ消費する。
    const streamQueue: Array<
      () => AsyncIterable<OpenAI.Chat.ChatCompletionChunk>
    > = [];

    streamQueue.push(() =>
      interleavingStream([
        () => openerChunk('call_A', 'read_file', '{"file_path":"/a'),
        () => continuationChunk('/one.ts"}'),
        () => finisherChunk(),
      ]),
    );
    streamQueue.push(() =>
      interleavingStream([
        () => openerChunk('call_B', 'read_file', '{"file_path":"/b'),
        () => continuationChunk('/two.ts"}'),
        () => finisherChunk(),
      ]),
    );

    const { pipeline } = buildPipeline(() => {
      const next = streamQueue.shift();
      if (!next) throw new Error('unexpected extra stream request');
      return next();
    });

    const request: GenerateContentParameters = {
      model: 'test-model',
      contents: [{ role: 'user', parts: [{ text: 'read the files' }] }],
    };

    // Kick off both streams *before* consuming either, so the two generators
    // are actually alive on the event loop at the same time.
    // どちらかを消費する「前に」両方のストリームを開始し、2 つのジェネレーターが実際に
    // 同時にイベントループ上で生きている状態にする。
    const [streamA, streamB] = await Promise.all([
      pipeline.executeStream(request, 'prompt-a'),
      pipeline.executeStream(request, 'prompt-b'),
    ]);

    // Interleaved consumption: alternate one chunk from each to maximize
    // parser state overlap.
    // 交互の消費: 双方から 1 チャンクずつ交互に取り出し、パーサー状態の重なりを最大にする。
    // 【補足】`[Symbol.asyncIterator]()` で非同期イテレーターを直接取り出し、next() を手動で呼んでいる。
    // `for await` だと 1 本ずつしか回せないため。両方が done になるまでループする。
    const collectedA: unknown[] = [];
    const collectedB: unknown[] = [];

    const aIter = streamA[Symbol.asyncIterator]();
    const bIter = streamB[Symbol.asyncIterator]();

    while (true) {
      const [aNext, bNext] = await Promise.all([aIter.next(), bIter.next()]);
      if (!aNext.done) collectedA.push(aNext.value);
      if (!bNext.done) collectedB.push(bNext.value);
      if (aNext.done && bNext.done) break;
    }

    // 【補足】受け取った Gemini 形式レスポンス列から、最初に現れた functionCall パートを取り出す。
    const extractFunctionCall = (responses: unknown[]) => {
      for (const resp of responses) {
        const candidates = (
          resp as { candidates?: Array<{ content?: { parts?: Part[] } }> }
        ).candidates;
        const parts = candidates?.[0]?.content?.parts ?? [];
        const fc = parts.find((p) => p.functionCall)?.functionCall;
        if (fc) return fc;
      }
      return undefined;
    };

    const fnA = extractFunctionCall(collectedA);
    const fnB = extractFunctionCall(collectedB);

    // Pre-fix behaviour: at least one of these would either be undefined
    // (buffer wiped by the other stream's reset) or carry the wrong args
    // (other stream's chunks merged into this bucket).
    // 修正前の挙動: 少なくとも一方が undefined になる（相手ストリームのリセットでバッファが消された）か、
    // 誤った引数を持つ（相手ストリームのチャンクがこのバケットに混ざった）かのどちらかになる。
    expect(fnA?.name).toBe('read_file');
    expect(fnA?.id).toBe('call_A');
    expect(fnA?.args).toEqual({ file_path: '/a/one.ts' });

    expect(fnB?.name).toBe('read_file');
    expect(fnB?.id).toBe('call_B');
    expect(fnB?.args).toEqual({ file_path: '/b/two.ts' });
  });

  // 【補足】一方のストリームがエラーで終わっても、そのエラー処理（後片付け）がもう一方のストリームの
  // 状態を壊さないことを検証する。
  it('an error in one stream does not poison a concurrent stream (no shared reset on error)', async () => {
    // Stream A: normal tool call.
    // Stream B: yields an `error_finish` chunk mid-flight, which the
    // Pipeline wraps as StreamContentError.
    // Pre-fix: the error path ran `resetStreamingToolCalls()` on the shared
    // converter, wiping A's partial buffers. Post-fix: streamCtx is local
    // to each generator, so A is untouched.
    //
    // 日本語
    // ストリーム A: 通常のツール呼び出し。
    // ストリーム B: 途中で `error_finish` チャンクを yield し、パイプラインがそれを StreamContentError に包む。
    // 修正前: エラー経路が共有コンバーター上で `resetStreamingToolCalls()` を実行し、A の途中のバッファを
    // 消していた。修正後: streamCtx は各ジェネレーターのローカルなので、A には影響しない。
    // 【補足】`error_finish` は DashScope などが返す非標準の finish_reason で、delta.content に
    // エラーメッセージ（ここでは 'rate limit'）が入る。
    const streamQueue: Array<
      () => AsyncIterable<OpenAI.Chat.ChatCompletionChunk>
    > = [];

    streamQueue.push(() =>
      interleavingStream([
        () => openerChunk('call_A', 'read_file', '{"file_path":"/x'),
        () => continuationChunk('.ts"}'),
        () => finisherChunk(),
      ]),
    );

    streamQueue.push(() =>
      interleavingStream([
        () => openerChunk('call_B', 'read_file', '{"file_path":"/y'),
        // Inject an error_finish chunk — this triggers StreamContentError
        // inside processStreamWithLogging's catch block.
        // error_finish チャンクを注入する — これが processStreamWithLogging の catch ブロック内で
        // StreamContentError を引き起こす。
        () =>
          ({
            id: 'err',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'test',
            choices: [
              {
                index: 0,
                delta: { content: 'rate limit' },
                finish_reason: 'error_finish',
                logprobs: null,
              },
            ],
          }) as unknown as OpenAI.Chat.ChatCompletionChunk,
      ]),
    );

    const { pipeline } = buildPipeline(() => {
      const next = streamQueue.shift();
      if (!next) throw new Error('unexpected extra stream request');
      return next();
    });

    const request: GenerateContentParameters = {
      model: 'test-model',
      contents: [{ role: 'user', parts: [{ text: 'read the files' }] }],
    };

    const [streamA, streamB] = await Promise.all([
      pipeline.executeStream(request, 'prompt-a'),
      pipeline.executeStream(request, 'prompt-b'),
    ]);

    // 【補足】A と B をそれぞれ即時実行の async 関数（IIFE）で同時に読み切る。B は例外を catch して
    // メッセージ文字列を返すので、Promise.all が B の失敗で途中終了（reject）しない。
    // B のループ本体の `/* drain */` は「（値は使わずに）読み捨てる」の意味。
    const consumeA = (async () => {
      const out: unknown[] = [];
      for await (const r of streamA) out.push(r);
      return out;
    })();
    const consumeB = (async () => {
      try {
        for await (const _ of streamB) {
          /* drain */
        }
        return 'completed';
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    })();

    const [aResults, bOutcome] = await Promise.all([consumeA, consumeB]);

    // Stream B blew up as expected.
    // ストリーム B は期待どおり失敗した。
    expect(typeof bOutcome).toBe('string');
    expect(bOutcome).toContain('rate limit');

    // Stream A still emitted its function call cleanly, despite B's error
    // path running concurrently. On pre-fix code the error path would have
    // called converter.resetStreamingToolCalls(), wiping A's in-flight
    // buffer and causing A to emit zero function calls.
    // B のエラー経路が並行して走っていても、ストリーム A は関数呼び出しを正しく出力した。
    // 修正前のコードでは、エラー経路が converter.resetStreamingToolCalls() を呼んで A の処理中の
    // バッファを消し、A は関数呼び出しを 1 つも出力しなかったはずである。
    const fnA = (() => {
      for (const resp of aResults) {
        const parts =
          (resp as { candidates?: Array<{ content?: { parts?: Part[] } }> })
            .candidates?.[0]?.content?.parts ?? [];
        const fc = parts.find((p) => p.functionCall)?.functionCall;
        if (fc) return fc;
      }
      return undefined;
    })();

    expect(fnA?.name).toBe('read_file');
    expect(fnA?.id).toBe('call_A');
    expect(fnA?.args).toEqual({ file_path: '/x.ts' });
  });
});
