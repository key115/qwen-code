/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: llm-content-generator.ts の LlmContentGenerator（Gemini / Vertex AI 用の
// コンテンツ生成器。@google/genai SDK をラップする）の「HTTP 通信層（transport）」に関する単体テスト。
// 実際のネットワークには出ず、utils/runtimeFetchOptions.ts の buildRuntimeFetchOptions() をモックして
// SDK が使う fetch（runtimeFetch）を差し替え、SDK が組み立てた実際の URL・ヘッダー・ボディを検査する。
// 主な検証対象:
//   - singleAttempt（分離された 1 回きりの要求）時のリダイレクト禁止と思考（thinking）設定の扱い
//   - プロキシ / dispatcher の経路、X-Server-Timeout ヘッダーを勝手に付けないこと
//   - SDK の retryOptions 互換のリトライ、Retry-After ヘッダーの尊重
//   - AbortSignal のリスナーリーク防止と中断の伝播
//   - 接続タイムアウト / ボディ受信タイムアウト（既定 600 秒、embed は 300 秒、0 で無効）
//   - エラーメッセージ中のプロキシ認証情報の伏せ字化（redact）
//   - 環境変数由来の base URL の正規化と、分離ルートでの暗黙の上書き拒否
// フェイクタイマー（vi.useFakeTimers）で時間を進め、タイムアウトの境界を決定的に検証している。
import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Config } from '../../config/config.js';
import { retryContext } from '../../utils/retryContext.js';

// 【補足】vi.hoisted() は vi.mock() より先に評価される（vi.mock はファイル先頭へ巻き上げられる）ため、
// モックファクトリ内で参照する値はここで作る必要がある。
// - dispatcher: undici の Dispatcher の代用品。fetch の init にそのまま渡るかを同一性で確認する
// - runtimeFetch: SDK が実際に呼ぶ fetch のモック。各テストで応答を差し替える
// - buildRuntimeFetchOptionsMock: { fetch, fetchOptions } を返す関数のモック
const { dispatcher, runtimeFetch, buildRuntimeFetchOptionsMock } = vi.hoisted(
  () => ({
    dispatcher: { dispatch: vi.fn() },
    runtimeFetch: vi.fn<typeof globalThis.fetch>(),
    buildRuntimeFetchOptionsMock: vi.fn(),
  }),
);

// 【補足】runtimeFetchOptions モジュールを部分的にモックする。importOriginal で本物を読み込み、
// preloadRuntimeFetchModule（undici の事前読み込み）と buildRuntimeFetchOptions だけを差し替える。
// これにより LlmContentGenerator は本物の @google/genai SDK を使いつつ、通信だけがモックに流れる。
vi.mock('../../utils/runtimeFetchOptions.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/runtimeFetchOptions.js')>();
  return {
    ...actual,
    preloadRuntimeFetchModule: vi.fn().mockResolvedValue(undefined),
    buildRuntimeFetchOptions: buildRuntimeFetchOptionsMock,
  };
});

import {
  GeminiConnectTimeoutError,
  GeminiRequestTimeoutError,
  LlmContentGenerator,
} from './llm-content-generator.js';
import { DISABLED_REQUEST_TIMEOUT_MS } from '../openaiContentGenerator/constants.js';

// 【補足】Gemini の generateContent 成功応答（JSON）を模したレスポンスを作る。text は 'answer'。
function okResponse(): Response {
  return Response.json({
    candidates: [{ content: { parts: [{ text: 'answer' }], role: 'model' } }],
  });
}

// 【補足】各テスト前にモックを初期化し、既定では常に成功応答を返すようにする。
// afterEach では実時間タイマー・環境変数・グローバルのスタブを元に戻す（テスト間の干渉防止）。
beforeEach(() => {
  runtimeFetch.mockReset().mockImplementation(async () => okResponse());
  buildRuntimeFetchOptionsMock
    .mockReset()
    .mockReturnValue({ fetch: runtimeFetch, fetchOptions: { dispatcher } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// 【補足】retryContext.run() で singleAttempt: true（baseLlmClient.ts の分離要求で設定される）を指定した
// 1 回目の呼び出しでは:
//   - fetch に redirect: 'error' が付き、リダイレクトを追わない
//   - 要求側の thinkingConfig { includeThoughts: false }（思考の無効化）がそのまま送られる
// 通常の 2 回目の呼び出しでは redirect は付かず、モデル設定の reasoning.effort 'high' から
// thinkingLevel: 'HIGH' が組み立てられる。どちらも同じ dispatcher 経由で送られることも確認する。
it('keeps the Mod reasoning opt-out and disables redirects on the real Google SDK', async () => {
  const generator = new LlmContentGenerator(
    {
      apiKey: 'test-key',
      vertexai: false,
      httpOptions: { baseUrl: 'https://example.test' },
    },
    { model: 'gemini-test', reasoning: { effort: 'high' } },
  );
  const request = {
    model: 'gemini-test',
    contents: 'hello',
    config: { thinkingConfig: { includeThoughts: false } },
  };

  const answer = await retryContext.run(
    {
      attempt: 1,
      retryTotalDelayMs: 0,
      requestSetupMs: 0,
      singleAttempt: true,
    },
    () => generator.generateContent(request, 'mod'),
  );
  await generator.generateContent(request, 'session');

  const url = 'https://example.test/v1beta/models/gemini-test:generateContent';
  expect(answer.text).toBe('answer');
  expect(runtimeFetch).toHaveBeenCalledTimes(2);
  expect(runtimeFetch).toHaveBeenNthCalledWith(
    1,
    url,
    expect.objectContaining({
      method: 'POST',
      redirect: 'error',
      dispatcher,
    }),
  );
  expect(runtimeFetch).toHaveBeenNthCalledWith(
    2,
    url,
    expect.objectContaining({
      method: 'POST',
      dispatcher,
    }),
  );
  expect(runtimeFetch.mock.calls[1]?.[1]).not.toHaveProperty('redirect');
  expect(
    JSON.parse(String(runtimeFetch.mock.calls[0]?.[1]?.body)).generationConfig
      .thinkingConfig,
  ).toEqual({ includeThoughts: false });
  expect(
    JSON.parse(String(runtimeFetch.mock.calls[1]?.[1]?.body)).generationConfig
      .thinkingConfig,
  ).toEqual({ includeThoughts: true, thinkingLevel: 'HIGH' });
});

// 【補足】既に中断済みの AbortSignal を渡した場合、通信を一切行わず AbortError で失敗すること
// （グローバル fetch も runtimeFetch も呼ばれない）。無駄な課金リクエストを防ぐための確認。
it('does not send a Google SDK request whose signal was already aborted', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  const generator = new LlmContentGenerator({
    apiKey: 'test-key',
    vertexai: false,
    httpOptions: { baseUrl: 'https://example.test' },
  });

  await expect(
    generator.generateContent(
      {
        model: 'gemini-test',
        contents: 'hello',
        config: { abortSignal: AbortSignal.abort() },
      },
      'mod',
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetch).not.toHaveBeenCalled();
  expect(runtimeFetch).not.toHaveBeenCalled();
});

const HELLO_REQ = { model: 'gemini-test', contents: 'hello' };
const SINGLE_ATTEMPT = {
  attempt: 1,
  retryTotalDelayMs: 0,
  requestSetupMs: 0,
  singleAttempt: true,
};

// 【補足】テスト用に LlmContentGenerator を作るヘルパー。
// cg: ContentGeneratorConfig に追加する値（timeout, proxy など）
// opts: SDK オプション（vertexai, baseUrl, retryOptions）
// cliConfig: 任意の Config（プロキシやセッション ID の取得元）
// SINGLE_ATTEMPT は retryContext に入れる「1 回きり要求」のコンテキスト値。
function makeGen(
  cg: Record<string, unknown> = {},
  opts: {
    vertexai?: boolean;
    baseUrl?: string;
    retryOptions?: { attempts?: number };
  } = {},
  cliConfig?: Config,
) {
  return new LlmContentGenerator(
    {
      apiKey: 'test-key',
      vertexai: opts.vertexai ?? false,
      httpOptions: {
        baseUrl: opts.baseUrl ?? 'https://generativelanguage.googleapis.com',
        ...(opts.retryOptions ? { retryOptions: opts.retryOptions } : {}),
      },
    },
    { model: 'gemini-test', ...cg },
    cliConfig,
  );
}

// 【補足】公式 Gemini / 独自 Gemini プロキシ / Vertex AI のいずれでも、buildRuntimeFetchOptions('gemini', プロキシ URL)
// で作った fetch と dispatcher を経由すること、X-Server-Timeout ヘッダーを合成しないこと
// （サーバー側では RPC 全体の予算と解釈され、長いストリームを途中で切ってしまうため）を検証する。
// 4 列目 expectBearer は Authorization ヘッダーの有無の期待値で、独自プロキシの場合だけ true。
it.each([
  [
    'official Gemini',
    false,
    'https://generativelanguage.googleapis.com',
    false,
  ],
  ['custom Gemini proxy', false, 'https://proxy.example.test', true],
  ['Vertex AI', true, 'https://vertex-proxy.example.test', false],
] as const)(
  'routes %s through buildRuntimeFetchOptions("gemini") with dispatcher and proxy without synthesizing X-Server-Timeout',
  async (_label, vertexai, baseUrl, expectBearer) => {
    const cliConfig = {
      getProxy: () => 'http://proxy.example:8080',
      getSessionId: () => 'session-1',
      getOutboundAllowDynamicHeaderValues: () => false,
    } as unknown as Config;

    const answer = await makeGen(
      { timeout: 600_000 },
      { vertexai, baseUrl },
      cliConfig,
    ).generateContent(HELLO_REQ, 'prompt-id');

    expect(answer.text).toBe('answer');
    expect(buildRuntimeFetchOptionsMock).toHaveBeenCalledWith(
      'gemini',
      'http://proxy.example:8080',
    );
    const init = runtimeFetch.mock.calls[0]?.[1] as RequestInit & {
      dispatcher?: unknown;
    };
    expect(init.dispatcher).toBe(dispatcher);
    const headers = new Headers(init.headers);
    expect(headers.has('x-server-timeout')).toBe(false);
    expect(headers.has('authorization')).toBe(expectBearer);
  },
);

// 【補足】@google/genai の httpOptions.retryOptions と同じ意味でリトライすることを検証する:
// 省略時は 1 回だけ、{} なら 5 回、attempts 明示ならその回数（ジッター付き待機）、
// ただし singleAttempt の文脈ではリトライしない。
it('preserves opt-in SDK httpOptions.retryOptions semantics (omitted=1, {}=5, explicit, singleAttempt)', async () => {
  vi.useFakeTimers();
  const busy503 = () =>
    new Response(JSON.stringify({ error: { message: 'busy' } }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });

  // Omitting retryOptions performs a single fetch (matching @google/genai).
  // retryOptions を省略すると fetch は 1 回だけ（@google/genai と同じ）。
  runtimeFetch.mockResolvedValueOnce(busy503());
  await expect(
    makeGen({ timeout: 0 }).generateContent(HELLO_REQ, 'prompt-id'),
  ).rejects.toThrow();
  expect(runtimeFetch).toHaveBeenCalledTimes(1);

  // Explicit empty retryOptions defaults attempts to 5 (matching @google/genai).
  // retryOptions に空オブジェクトを明示すると試行回数は既定の 5 回（@google/genai と同じ）。
  // 【補足】Promise.all で「失敗の待ち受け」と「フェイクタイマーを 30 秒進める」を並行させ、
  // バックオフ待機を実時間を使わずに消化している。
  runtimeFetch.mockReset().mockImplementation(async () => busy503());
  await Promise.all([
    expect(
      makeGen({ timeout: 0 }, { retryOptions: {} }).generateContent(
        HELLO_REQ,
        'prompt-id',
      ),
    ).rejects.toThrow(),
    vi.advanceTimersByTimeAsync(30_000),
  ]);
  expect(runtimeFetch).toHaveBeenCalledTimes(5);

  // Explicit attempts retries with jitter outside singleAttempt and skips inside singleAttempt.
  // attempts を明示すると、singleAttempt の外ではジッター（待ち時間の揺らぎ）付きでリトライし、
  // singleAttempt の中ではリトライしない。
  // 【補足】Math.random を 0 に固定してジッターを -30% にし、待機を 700ms に確定させる。
  // 650ms 時点ではまだ 1 回、750ms 時点で 2 回目が呼ばれていることで待機時間を検証する。
  const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0); // -30% jitter -> 700ms （ジッター -30% → 700ms）
  try {
    const generator = makeGen(
      { timeout: 0 },
      { retryOptions: { attempts: 3 } },
    );
    runtimeFetch
      .mockReset()
      .mockResolvedValueOnce(
        new Response('service unavailable', { status: 503 }),
      )
      .mockResolvedValueOnce(okResponse());
    const pending = generator.generateContent(HELLO_REQ, 'prompt-id');
    await vi.advanceTimersByTimeAsync(650);
    expect(runtimeFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect((await pending).text).toBe('answer');
    expect(runtimeFetch).toHaveBeenCalledTimes(2);

    runtimeFetch.mockReset().mockResolvedValueOnce(busy503());
    await expect(
      retryContext.run(SINGLE_ATTEMPT, () =>
        generator.generateContent(HELLO_REQ, 'prompt-id'),
      ),
    ).rejects.toThrow();
    expect(runtimeFetch).toHaveBeenCalledTimes(1);
  } finally {
    randomSpy.mockRestore();
  }
});

// 【補足】サーバーが返す Retry-After ヘッダー（何秒後に再試行してよいか）を尊重すること。
// 秒数形式（"5"）ならその秒数待ち、日時形式で遠い未来なら上限 60 秒に切り詰める（clamp）ことを確認する。
it('honors Retry-After delta-seconds and clamped HTTP-date headers on 429/503 retries', async () => {
  vi.useFakeTimers();
  const generator = makeGen({ timeout: 0 }, { retryOptions: { attempts: 2 } });

  // Delta-seconds Retry-After on 429.
  // 429 応答に秒数形式の Retry-After が付いたケース。
  runtimeFetch
    .mockResolvedValueOnce(
      new Response('rate limited', {
        status: 429,
        headers: { 'Retry-After': '5' },
      }),
    )
    .mockResolvedValueOnce(okResponse());
  const deltaPending = generator.generateContent(HELLO_REQ, 'prompt-id');
  await vi.advanceTimersByTimeAsync(4_900);
  expect(runtimeFetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(200);
  expect((await deltaPending).text).toBe('answer');
  expect(runtimeFetch).toHaveBeenCalledTimes(2);

  // HTTP-date Retry-After on 503 clamped to DEFAULT_SDK_RETRY_MAX_DELAY_MS (60s).
  // 503 応答に HTTP 日時形式の Retry-After が付いたケース。DEFAULT_SDK_RETRY_MAX_DELAY_MS（60 秒）に切り詰められる。
  const farFuture = new Date(Date.now() + 300_000).toUTCString();
  runtimeFetch
    .mockReset()
    .mockResolvedValueOnce(
      new Response('unavailable', {
        status: 503,
        headers: { 'Retry-After': farFuture },
      }),
    )
    .mockResolvedValueOnce(okResponse());
  const datePending = generator.generateContent(HELLO_REQ, 'prompt-id');
  await vi.advanceTimersByTimeAsync(59_000);
  expect(runtimeFetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1_500);
  expect((await datePending).text).toBe('answer');
  expect(runtimeFetch).toHaveBeenCalledTimes(2);
});

// 【補足】呼び出し元の AbortSignal に登録した 'abort' リスナーを、要求完了後に必ず外すこと
// （同じ signal を何ターンも使い回すと、外し忘れでリスナーが溜まりメモリリークや
// MaxListenersExceededWarning の原因になる）。getEventListeners で残数 0 を確認する。
// 併せて、処理中の非ストリーミング要求・ストリーミング要求に対して呼び出し元が中断すると、
// fetch に渡された内部 signal も中断状態になる（中断が伝播する）ことを確認する。
it('does not leak abort listeners on completed turns/streams and propagates in-flight unary and stream aborts', async () => {
  const shared = new AbortController();
  const generator = makeGen({ timeout: 5_000 });
  for (let i = 0; i < 25; i += 1) {
    await generator.generateContent(
      { ...HELLO_REQ, config: { abortSignal: shared.signal } },
      `prompt-${i}`,
    );
  }
  expect(getEventListeners(shared.signal, 'abort')).toHaveLength(0);

  // Completed streaming turn (without aborting) must remove its caller listener.
  // 中断せずに完了したストリーミングのターンも、呼び出し元の signal に付けたリスナーを外さなければならない。
  // 【補足】SSE（Server-Sent Events）形式の `data: {...}\n\n` を 1 チャンクだけ流す ReadableStream で応答を模している。
  const noAbortController = new AbortController();
  runtimeFetch.mockImplementationOnce(async () => {
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'done' }], role: 'model' } }] })}\n\n`,
            ),
          );
          controller.close();
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } },
    );
  });
  const completedStream = await generator.generateContentStream(
    { ...HELLO_REQ, config: { abortSignal: noAbortController.signal } },
    'prompt-stream-complete',
  );
  const completedChunks: string[] = [];
  for await (const chunk of completedStream) {
    if (chunk.text) completedChunks.push(chunk.text);
  }
  expect(completedChunks).toEqual(['done']);
  expect(getEventListeners(noAbortController.signal, 'abort')).toHaveLength(0);

  // In-flight non-streaming generateContent must propagate caller aborts.
  // 処理中の非ストリーミング generateContent は、呼び出し元の中断を伝播しなければならない。
  // 【補足】モックの fetch は応答を返さず、受け取った signal の abort で AbortError として reject する
  // （本物の fetch の挙動を再現）。vi.waitFor で fetch が呼ばれるまで待ってから中断する。
  const unaryController = new AbortController();
  let observedUnarySignal: AbortSignal | undefined;
  runtimeFetch.mockImplementationOnce(
    (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        observedUnarySignal = init?.signal ?? undefined;
        observedUnarySignal?.addEventListener(
          'abort',
          () => {
            const abortErr = new Error('Aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          },
          { once: true },
        );
      }),
  );
  const pendingUnary = generator.generateContent(
    { ...HELLO_REQ, config: { abortSignal: unaryController.signal } },
    'prompt-unary-abort',
  );
  await vi.waitFor(() => {
    expect(observedUnarySignal).toBeDefined();
  });
  expect(observedUnarySignal?.aborted).toBe(false);
  unaryController.abort(new Error('user cancelled unary'));
  expect(observedUnarySignal?.aborted).toBe(true);
  await expect(pendingUnary).rejects.toMatchObject({ name: 'AbortError' });
  expect(getEventListeners(unaryController.signal, 'abort')).toHaveLength(0);

  // 【補足】ここからはストリーミング要求の途中中断。1 チャンク受け取った後に shared を中断し、
  // fetch 側の signal が中断状態になること、stream.return() で後始末した後にリスナーが残らないことを確認する。
  // `let x!: T` の `!` は「明確な代入アサーション」で、後で必ず代入されることをコンパイラに伝える。
  let observedSignal: AbortSignal | undefined;
  let releaseStream!: () => void;
  runtimeFetch.mockImplementationOnce(async (_url, init) => {
    observedSignal = init?.signal ?? undefined;
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'a' }], role: 'model' } }] })}\n\n`,
            ),
          );
          releaseStream = () => controller.close();
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } },
    );
  });
  const stream = await generator.generateContentStream(
    { ...HELLO_REQ, config: { abortSignal: shared.signal } },
    'prompt-stream-abort',
  );
  const first = await stream.next();
  expect(first.done).toBe(false);
  expect(observedSignal?.aborted).toBe(false);
  shared.abort(new Error('user cancelled'));
  expect(observedSignal?.aborted).toBe(true);
  releaseStream();
  await stream.return?.(undefined);
  expect(getEventListeners(shared.signal, 'abort')).toHaveLength(0);
});

// 【補足】接続タイムアウトが Promise.race で先に勝った（GeminiConnectTimeoutError で失敗した）後に、
// 遅れて fetch の応答が届いた場合、その Response.body を cancel() して接続資源を解放すること。
// 放置するとソケットがぶら下がったままになる。
it('cancels a late Response.body when connect timeout wins Promise.race', async () => {
  vi.useFakeTimers();
  let resolveFetch!: (res: Response) => void;
  runtimeFetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }),
  );

  await Promise.all([
    expect(
      makeGen({ timeout: 50 }).generateContent(HELLO_REQ, 'late-body'),
    ).rejects.toBeInstanceOf(GeminiConnectTimeoutError),
    vi.advanceTimersByTimeAsync(60),
  ]);

  const cancelSpy = vi.fn().mockResolvedValue(undefined);
  const lateResponse = new Response('late', { status: 200 });
  Object.defineProperty(lateResponse.body, 'cancel', { value: cancelSpy });
  resolveFetch(lateResponse);
  await Promise.resolve();
  await Promise.resolve();
  expect(cancelSpy).toHaveBeenCalledTimes(1);
});

// 【補足】タイムアウト制御をまとめて検証する大きなテスト。各段落のコメント（R1-1 などはレビュー指摘の番号）ごとに:
//   - 既定（timeout 未設定）は 600 秒の有限上限。300 秒（Node.js 22 の undici 既定）を超えても切れない
//   - ヘッダー受信後にボディが止まった場合も GeminiRequestTimeoutError で失敗する
//   - ボディ段階の期限は「全体の timeout − 接続にかかった時間」の残り
//   - 要求ごとの httpOptions.timeout がコンストラクター側の設定より優先される
//   - timeout=0 や DISABLED_REQUEST_TIMEOUT_MS 超はタイムアウト無効
//   - embedContent も同様に上限（既定 300 秒）を持つ
// 各段落の最後で vi.getTimerCount() が 0（タイマーの消し忘れが無い）ことも確認している。
it('bounds non-streaming response body stalls (including elapsed-time remainder), honors default/0/sentinel+1 and request httpOptions.timeout, and bounds embedContent', async () => {
  vi.useFakeTimers();

  // R3-1 + R1-1: Default (unconfigured timeout) uses a 600s finite bound on
  // Gemini/Vertex generation — staying alive past 300s for long reasoning/
  // multimodal turns while still failing closed on stalled unary bodies and
  // hung pre-header streams.
  //
  // 日本語
  // R3-1 + R1-1: 既定（timeout 未設定）では Gemini/Vertex の生成に 600 秒の有限な上限を使う。
  // 長い推論やマルチモーダルのターンのために 300 秒を超えても生き続けつつ、ボディが止まった
  // 非ストリーミング応答や、ヘッダー前でハングしたストリームは安全側（fail closed）で失敗させる。
  let defaultSettled = false;
  let resolveDefaultSlow!: (res: Response) => void;
  runtimeFetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        resolveDefaultSlow = resolve;
      }),
  );
  const defaultPending = makeGen()
    .generateContent(HELLO_REQ, 'default-no-timeout')
    .then((res) => {
      defaultSettled = true;
      return res;
    });
  await vi.advanceTimersByTimeAsync(300_001);
  expect(defaultSettled).toBe(false);
  resolveDefaultSlow(okResponse());
  expect((await defaultPending).text).toBe('answer');
  expect(vi.getTimerCount()).toBe(0);

  // R1-1 (non-streaming default): 200 headers followed by a stalled JSON body
  // stays alive past 300s and fails closed at 600s with GeminiRequestTimeoutError.
  // R1-1（非ストリーミングの既定）: 200 のヘッダーの後に JSON ボディが止まった場合、300 秒を超えても
  // 生き続け、600 秒で GeminiRequestTimeoutError として失敗する。
  runtimeFetch.mockImplementationOnce(
    async () =>
      new Response(new ReadableStream<Uint8Array>({ start() {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
  let defaultBodySettled = false;
  const defaultBodyCaught = makeGen()
    .generateContent(HELLO_REQ, 'default-stalled-body')
    .catch((err: unknown) => {
      defaultBodySettled = true;
      return err;
    });
  await vi.advanceTimersByTimeAsync(300_001);
  expect(defaultBodySettled).toBe(false);
  await vi.advanceTimersByTimeAsync(300_000);
  const defaultBodyErr = await defaultBodyCaught;
  expect(defaultBodyErr).toBeInstanceOf(GeminiRequestTimeoutError);
  expect((defaultBodyErr as GeminiRequestTimeoutError).code).toBe('ETIMEDOUT');
  expect((defaultBodyErr as GeminiRequestTimeoutError).timeoutMs).toBe(600_000);
  expect(vi.getTimerCount()).toBe(0);

  // R1-1 (streaming default): a fetch that never writes headers stays alive
  // past 300s and fails closed at 600s with GeminiConnectTimeoutError.
  // R1-1（ストリーミングの既定）: ヘッダーを一切返さない fetch は 300 秒を超えても生き続け、
  // 600 秒で GeminiConnectTimeoutError として失敗する。
  runtimeFetch.mockImplementationOnce(() => new Promise<Response>(() => {}));
  let defaultStreamSettled = false;
  const defaultStreamCaught = makeGen()
    .generateContentStream(HELLO_REQ, 'default-stalled-stream-headers')
    .catch((err: unknown) => {
      defaultStreamSettled = true;
      return err;
    });
  await vi.advanceTimersByTimeAsync(300_001);
  expect(defaultStreamSettled).toBe(false);
  await vi.advanceTimersByTimeAsync(300_000);
  const defaultStreamErr = await defaultStreamCaught;
  expect(defaultStreamErr).toBeInstanceOf(GeminiConnectTimeoutError);
  expect((defaultStreamErr as GeminiConnectTimeoutError).code).toBe(
    'ETIMEDOUT',
  );
  expect((defaultStreamErr as GeminiConnectTimeoutError).connectTimeoutMs).toBe(
    600_000,
  );
  expect(vi.getTimerCount()).toBe(0);

  // R2-2: Body-phase deadline subtracts connect elapsed time from total timeout
  // (timeout=100ms, headers arrive at 60ms -> still pending at 90ms, times out by 105ms).
  // R2-2: ボディ段階の期限は、全体の timeout から接続に要した時間を差し引いたもの
  // （timeout=100ms、60ms でヘッダー到着 → 90ms 時点ではまだ保留中、105ms までにタイムアウト）。
  let observedSignal: AbortSignal | undefined;
  runtimeFetch.mockImplementationOnce(
    (_url, init) =>
      new Promise<Response>((resolve) => {
        observedSignal = init?.signal ?? undefined;
        setTimeout(() => {
          resolve(
            new Response(new ReadableStream<Uint8Array>({ start() {} }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }, 60);
      }),
  );
  let remainderSettled = false;
  const remainderPending = makeGen({ timeout: 100 }).generateContent(
    HELLO_REQ,
    'stalled-body-remainder',
  );
  const remainderCaughtPromise = remainderPending.catch((err: unknown) => {
    remainderSettled = true;
    return err;
  });
  await vi.advanceTimersByTimeAsync(90);
  expect(remainderSettled).toBe(false);
  await vi.advanceTimersByTimeAsync(15);
  const remainderCaught = await remainderCaughtPromise;
  expect(remainderCaught).toBeInstanceOf(GeminiRequestTimeoutError);
  expect((remainderCaught as GeminiRequestTimeoutError).code).toBe('ETIMEDOUT');
  expect((remainderCaught as GeminiRequestTimeoutError).timeoutMs).toBe(100);
  expect(observedSignal?.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);

  // R2-1: Request-level config.httpOptions.timeout suppresses constructor
  // connectTimeoutMs (both longer positive timeout and explicit timeout=0).
  // R2-1: 要求単位の config.httpOptions.timeout は、コンストラクター側の connectTimeoutMs を抑止する
  // （より長い正の timeout の場合も、timeout=0 を明示した場合も）。
  runtimeFetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        setTimeout(() => resolve(okResponse()), 80);
      }),
  );
  const overridePending = makeGen({ timeout: 50 }).generateContent(
    { ...HELLO_REQ, config: { httpOptions: { timeout: 200 } } },
    'per-request-timeout-override',
  );
  await vi.advanceTimersByTimeAsync(85);
  expect((await overridePending).text).toBe('answer');
  await vi.advanceTimersByTimeAsync(200);

  runtimeFetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        setTimeout(() => resolve(okResponse()), 80);
      }),
  );
  const overrideZeroPending = makeGen({ timeout: 50 }).generateContent(
    { ...HELLO_REQ, config: { httpOptions: { timeout: 0 } } },
    'per-request-timeout-zero',
  );
  await vi.advanceTimersByTimeAsync(85);
  expect((await overrideZeroPending).text).toBe('answer');

  // timeout=0 disables the body-phase bound as well.
  // timeout=0 はボディ段階の上限も無効にする。
  let finishZeroBody!: () => void;
  runtimeFetch.mockImplementationOnce(async () => {
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          finishZeroBody = () => {
            controller.enqueue(
              encoder.encode(
                JSON.stringify({
                  candidates: [
                    { content: { parts: [{ text: 'answer' }], role: 'model' } },
                  ],
                }),
              ),
            );
            controller.close();
          };
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });
  let zeroSettled = false;
  const zeroPending = makeGen({ timeout: 0 })
    .generateContent(HELLO_REQ, 'zero-timeout-body')
    .then((res) => {
      zeroSettled = true;
      return res;
    });
  await vi.advanceTimersByTimeAsync(300_001);
  expect(zeroSettled).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  finishZeroBody();
  expect((await zeroPending).text).toBe('answer');

  // R1-5: timeout > DISABLED_REQUEST_TIMEOUT_MS clamps to disabled instead of
  // firing a short timer or falling back to a default timeout.
  // R1-5: timeout が DISABLED_REQUEST_TIMEOUT_MS を超える場合は、短いタイマーを発火させたり既定の
  // タイムアウトに戻したりせず、「無効」として扱う。
  // 【補足】DISABLED_REQUEST_TIMEOUT_MS は setTimeout の最大遅延（2^31 − 1 ms ≈ 24.8 日）。これを超える値は
  // setTimeout が 1ms に縮めてしまうため、番兵値を超えたら無効として扱う（openaiContentGenerator/constants.ts 参照）。
  let settled = false;
  let resolveSlow!: (res: Response) => void;
  runtimeFetch.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        resolveSlow = resolve;
      }),
  );
  const disabledPending = makeGen({
    timeout: DISABLED_REQUEST_TIMEOUT_MS + 1,
  })
    .generateContent(HELLO_REQ, 'above-sentinel')
    .then((res) => {
      settled = true;
      return res;
    });
  await vi.advanceTimersByTimeAsync(300_001);
  expect(settled).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  resolveSlow(okResponse());
  expect((await disabledPending).text).toBe('answer');

  // R3-2: embedContent bounds stalled response bodies with explicit timeout,
  // enforces a 300s default when timeout is omitted, and honors timeout=0.
  // R3-2: embedContent（埋め込みベクトル生成）は、明示 timeout で止まったボディを打ち切り、
  // timeout 省略時は既定 300 秒を適用し、timeout=0 なら無効として尊重する。
  const embedReq = { model: 'gemini-embedding-001', contents: 'hello' };
  runtimeFetch.mockImplementationOnce(
    async () =>
      new Response(new ReadableStream<Uint8Array>({ start() {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
  const embedExplicitCaught = makeGen({ timeout: 50 })
    .embedContent(embedReq)
    .catch((err: unknown) => err);
  await vi.advanceTimersByTimeAsync(60);
  const embedExplicitErr = await embedExplicitCaught;
  expect(embedExplicitErr).toBeInstanceOf(GeminiRequestTimeoutError);
  expect((embedExplicitErr as GeminiRequestTimeoutError).code).toBe(
    'ETIMEDOUT',
  );
  expect((embedExplicitErr as GeminiRequestTimeoutError).timeoutMs).toBe(50);
  expect(vi.getTimerCount()).toBe(0);

  runtimeFetch.mockImplementationOnce(
    async () =>
      new Response(new ReadableStream<Uint8Array>({ start() {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
  let defaultEmbedSettled = false;
  const embedDefaultCaught = makeGen()
    .embedContent(embedReq)
    .catch((err: unknown) => {
      defaultEmbedSettled = true;
      return err;
    });
  await vi.advanceTimersByTimeAsync(299_000);
  expect(defaultEmbedSettled).toBe(false);
  await vi.advanceTimersByTimeAsync(1_500);
  const embedDefaultErr = await embedDefaultCaught;
  expect(embedDefaultErr).toBeInstanceOf(GeminiRequestTimeoutError);
  expect((embedDefaultErr as GeminiRequestTimeoutError).code).toBe('ETIMEDOUT');
  expect((embedDefaultErr as GeminiRequestTimeoutError).timeoutMs).toBe(
    300_000,
  );
  expect(vi.getTimerCount()).toBe(0);

  let finishZeroEmbedBody!: () => void;
  runtimeFetch.mockImplementationOnce(async () => {
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          finishZeroEmbedBody = () => {
            controller.enqueue(
              encoder.encode(
                JSON.stringify({ embeddings: [{ values: [0.1, 0.2] }] }),
              ),
            );
            controller.close();
          };
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });
  let zeroEmbedSettled = false;
  const zeroEmbedPending = makeGen({ timeout: 0 })
    .embedContent(embedReq)
    .then((res) => {
      zeroEmbedSettled = true;
      return res;
    });
  await vi.advanceTimersByTimeAsync(300_001);
  expect(zeroEmbedSettled).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  finishZeroEmbedBody();
  expect((await zeroEmbedPending).embeddings).toEqual([{ values: [0.1, 0.2] }]);
});

// 【補足】fetch が同期的に throw した場合も非同期に reject した場合も、エラーメッセージ中の
// プロキシ URL の認証情報（user:secret）を `<redacted>` に伏せ字化すること。
// さらに接続タイマーが残らないこと、未処理の Promise 拒否（unhandledRejection）が発生しないことを
// process.on('unhandledRejection') で監視して確認する。
it('redacts sync and async fetch errors without leaking connect timers or unhandled rejections', async () => {
  vi.useFakeTimers();
  const unhandled: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandledRejection);
  try {
    runtimeFetch.mockImplementationOnce(() => {
      throw new Error(
        'sync connect error http://user:secret@proxy.example:8080',
      );
    });

    await expect(
      makeGen({ timeout: 50 }).generateContent(HELLO_REQ, 'sync-throw'),
    ).rejects.toThrow(
      'sync connect error http://<redacted>@proxy.example:8080',
    );
    expect(vi.getTimerCount()).toBe(0);

    // Async rejection runs after the connect timer is armed and must clear it in finally.
    // 非同期の reject は接続タイマーをセットした後に起きるので、finally でタイマーを解除しなければならない。
    runtimeFetch.mockRejectedValueOnce(
      new Error('async connect error http://user:secret@proxy.example:8080'),
    );
    await expect(
      makeGen({ timeout: 50 }).generateContent(HELLO_REQ, 'async-reject'),
    ).rejects.toThrow(
      'async connect error http://<redacted>@proxy.example:8080',
    );
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(100);
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandledRejection);
  }
});

// 【補足】環境変数 GOOGLE_GEMINI_BASE_URL / GOOGLE_VERTEX_BASE_URL で与えた base URL の末尾に
// API バージョン（/v1beta, /V1BETA1/// など。大文字や余分なスラッシュを含む）が付いていても、
// SDK がバージョンを二重に付けないよう正規化されることを、実際に組み立てられた URL で検証する。
it.each([
  [
    false,
    'GOOGLE_GEMINI_BASE_URL',
    'https://proxy.example.test/gateway/v1beta/',
    'https://proxy.example.test/gateway/v1beta/models/gemini-test:generateContent',
  ],
  [
    true,
    'GOOGLE_VERTEX_BASE_URL',
    'https://vertex.example.test/gateway/V1BETA1///',
    'https://vertex.example.test/gateway/v1beta1/publishers/google/models/gemini-test:generateContent',
  ],
] as const)(
  'normalizes trailing API version on env-populated %s (%s)',
  async (vertexai, env, rawUrl, expectedUrl) => {
    vi.stubEnv(env, rawUrl);
    const generator = new LlmContentGenerator(
      { apiKey: 'test-key', vertexai },
      { model: 'gemini-test' },
    );
    await generator.generateContent(HELLO_REQ, 'env-base-url');
    expect(runtimeFetch.mock.calls[0]?.[0]).toBe(expectedUrl);
  },
);

// 【補足】cliConfig（CLI 側の Config）が無い場合は contentGeneratorConfig.proxy をプロキシとして使うこと、
// その際のエラーメッセージでも認証情報が伏せ字化されることを確認する。
it('falls back to contentGeneratorConfig.proxy when cliConfig is omitted and redacts proxy errors', async () => {
  runtimeFetch.mockRejectedValueOnce(
    new Error('connect ECONNREFUSED http://user:secret@proxy.example:8080'),
  );
  await expect(
    makeGen({ proxy: 'http://user:secret@proxy.example:8080' }).generateContent(
      HELLO_REQ,
      'prompt-id',
    ),
  ).rejects.toThrow('http://<redacted>@proxy.example:8080');
  expect(buildRuntimeFetchOptionsMock).toHaveBeenCalledWith(
    'gemini',
    'http://user:secret@proxy.example:8080',
  );
});

// 【補足】isolatedRoute（分離ルート）のモデル設定では、baseUrl を明示せずに環境変数から暗黙に
// エンドポイントが上書きされると 'Configure baseUrl explicitly' で拒否すること（意図しない送信先の防止）。
// 分離ルートでない場合、baseUrl を明示した場合、環境変数が無い場合は例外にならないことも確認する。
it.each([
  [false, 'GOOGLE_GEMINI_BASE_URL'],
  [true, 'GOOGLE_VERTEX_BASE_URL'],
])('rejects an implicit Google endpoint override (%s, %s)', (vertexai, env) => {
  vi.stubEnv(env, 'https://ambient.example.test');
  const options = { apiKey: 'test-key', vertexai };
  const config = { model: 'gemini-test', isolatedRoute: true };

  expect(() => new LlmContentGenerator({ ...options }, config)).toThrow(
    'Configure baseUrl explicitly',
  );
  expect(() => new LlmContentGenerator({ ...options })).not.toThrow();
  expect(
    () =>
      new LlmContentGenerator(
        {
          ...options,
          httpOptions: { baseUrl: 'https://explicit.example.test' },
        },
        config,
      ),
  ).not.toThrow();

  vi.stubEnv(env, undefined);
  expect(() => new LlmContentGenerator({ ...options }, config)).not.toThrow();
});
