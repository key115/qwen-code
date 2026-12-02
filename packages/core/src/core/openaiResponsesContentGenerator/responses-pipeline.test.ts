/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  beforeEach,
  afterEach,
} from 'vitest';
import type {
  Content,
  GenerateContentParameters,
  GenerateContentResponse,
} from '@google/genai';
import { FunctionCallingConfigMode, FinishReason } from '@google/genai';
import { inspect } from 'node:util';
import {
  ResponsesPipeline,
  mergeStreamResponses,
  normalizeOpenAiWireBaseUrl,
  StreamInactivityTimeoutError,
  StreamLifetimeExceededError,
  StreamConnectTimeoutError,
  ErrorBodyTimeoutError,
} from './responses-pipeline.js';
import type { Config } from '../../config/config.js';
import type { ContentGeneratorConfig } from '../contentGenerator.js';
import type { ResponsesApiRequest } from './types.js';
import { preloadRuntimeFetchModule } from '../../utils/runtimeFetchOptions.js';
import { classifyRetryError } from '../../utils/retryErrorClassification.js';
import { retryContext } from '../../utils/retryContext.js';
import { observeRequestDispatch } from '../loggingContentGenerator/request-dispatch.js';
import { appendAutoMemoryContext } from '../../memory/request-context.js';
import {
  collect,
  content,
  drain,
  fnCall,
  fnResponse,
  userText,
} from '../../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: ./responses-pipeline.ts の ResponsesPipeline（OpenAI Responses API の
// 送受信パイプライン）の単体テスト。fetch をモックし、次の観点を検証する。
// - リクエスト構築: Gemini 形式（@google/genai の Content）→ Responses API の JSON ボディ変換、
//   ヘッダー、prompt_cache_key、reasoning/include、extra_body のマージなど。
// - SSE ストリーム解析: チャンク分割・data-only 行・エラーイベントの扱い。
// - タイムアウト: 接続・無通信（idle）・ストリーム寿命・エラーボディ読み取りの各ウォッチドッグ。
// - reasoning 再送拒否からの 1 回限りのリトライ（./responses-reasoning-rejection.ts と連携）。
// ResponsesPipeline は ./index.ts の OpenAIResponsesContentGenerator から使われ、
// さらに ../contentGenerator.ts の createContentGenerator() 経由で CLI 全体に組み込まれる。

// The pipeline calls the `fetch` buildRuntimeFetchOptions returns (pinned
// alongside its dispatcher) rather than the global `fetch`, so the mock must
// intercept it there -- stubbing global `fetch` alone is bypassed and the
// real undici fetch attempts a live network call (see #8169 review).
//
// 日本語
// パイプラインはグローバルの `fetch` ではなく、buildRuntimeFetchOptions が返す `fetch`
// （そのディスパッチャーと組で固定されたもの）を呼ぶ。したがってモックはそこで横取りしなければならない。
// グローバル `fetch` だけをスタブしても迂回され、本物の undici の fetch が実際のネットワーク呼び出しを
// 試みてしまう（#8169 のレビュー参照）。
// 【補足】vi.hoisted() は vi.mock() のファクトリ（モジュール読み込み時に巻き上げ実行される）から
// 参照できるよう、モック関数を先に生成しておくための仕組み。debugMock はデバッグログの内容を検査する。
const { buildRuntimeFetchOptionsMock, debugMock } = vi.hoisted(() => ({
  buildRuntimeFetchOptionsMock: vi.fn(),
  debugMock: vi.fn(),
}));
vi.mock('../../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: (tag: string) => ({
      ...actual.createDebugLogger(tag),
      debug: debugMock,
    }),
  };
});
vi.mock('../../utils/runtimeFetchOptions.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/runtimeFetchOptions.js')>();
  return {
    ...actual,
    buildRuntimeFetchOptions: buildRuntimeFetchOptionsMock,
  };
});

// Delivers `body` in `chunkSize`-byte reads (default: one read). Small chunks
// split an event/data line -- or the JSON payload, or a multi-byte character --
// across reader.read() calls, exercising the pipeline's buffer/line-carry
// logic instead of handing it one complete frame per read.
//
// 日本語
// `body` を `chunkSize` バイトずつの read で届ける（既定は 1 回の read で全部）。小さなチャンクにすると
// event/data 行 — あるいは JSON ペイロードやマルチバイト文字 — が複数の reader.read() 呼び出しに
// またがって分割され、1 回の read に完全なフレームを 1 つずつ渡す場合ではなく、パイプラインの
// バッファ／行の繰り越し処理を検証できる。
function byteStream(body: string, chunkSize = Infinity) {
  const bytes = new TextEncoder().encode(body);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) {
        controller.enqueue(bytes.slice(i, i + chunkSize));
      }
      controller.close();
    },
  });
}

// 【補足】SSE（Server-Sent Events）の行配列を改行で連結してバイトストリームにするヘルパー。
// sseEvent() は `event:` 行・`data:` 行・空行（イベント区切り）の 3 行を作る。
function sseStream(lines: string[], chunkSize?: number) {
  return byteStream(lines.join('\n') + '\n', chunkSize);
}

function sseEvent(event: string, data: unknown): string[] {
  return [`event: ${event}`, `data: ${JSON.stringify(data)}`, ''];
}

// 【補足】よく使う SSE イベントの定型。deltaEvent はテキスト差分、DONE/DONE_R1 は完了イベント
// （DONE_R1 はレスポンス id 'r1' 付き）。
const deltaEvent = (delta: string) =>
  sseEvent('response.output_text.delta', { delta });
const DONE = sseEvent('response.completed', {
  response: { status: 'completed' },
});
const DONE_R1 = sseEvent('response.completed', {
  response: { id: 'r1', status: 'completed' },
});

// A data-only SSE line (no `event:` line): the shape the API actually emits.
// （`event:` 行を伴わない data のみの SSE 行。API が実際に送ってくる形で、イベント種別は JSON の type に入る）
function dataLine(type: string, fields: object): string {
  return `data: ${JSON.stringify({ type, ...fields })}`;
}

// A byte stream whose reads block until the test pushes a data-only frame (or
// completes the stream), so a test can drip-feed frames on fake-timer
// boundaries and exercise the idle watchdog / lifetime cap without ever
// hanging: an unpushed read stays pending, and enqueue/close resolve it.
//
// 日本語
// テストが data のみのフレームを push する（またはストリームを完了させる）まで read がブロックする
// バイトストリーム。これによりテストはフェイクタイマー（fake timer）の境界ごとにフレームを少しずつ
// 流し込み、無通信ウォッチドッグ（idle watchdog）や寿命上限（lifetime cap）を、テスト自体が
// ハングすることなく検証できる。push されていない read は pending（未解決）のまま残り、
// enqueue/close がそれを解決する。
// 【補足】`let controller!: ...` の `!` は「確定代入アサーション」。start() 内で代入されることを
// コンパイラに伝え、未初期化エラーを抑止する（Java には無い TypeScript 固有の構文）。
function gatedByteStream() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const push = (type: string, fields: object) =>
    controller.enqueue(encoder.encode(dataLine(type, fields) + '\n'));
  return {
    stream,
    delta: (delta: string) => push('response.output_text.delta', { delta }),
    complete() {
      push('response.completed', { response: { status: 'completed' } });
      controller.close();
    },
  };
}

function makeCliConfig(
  proxy?: string,
  sessionId: string | (() => string) = '',
  allowDynamicHeaderValues = false,
  freeform = false,
): Config {
  // getSessionId() is typed `string` and never returns undefined, so neither
  // may the mock: the reachable "no usable session" state is ''. connect()
  // stamps its own User-Agent and resolves customHeaders placeholders per
  // request from Config; the consent gate defaults off, as in production.
  //
  // 日本語
  // getSessionId() の型は `string` で undefined を返すことはないので、モックも同様にする。到達しうる
  // 「使えるセッションが無い」状態は ''（空文字）である。connect() はリクエストごとに独自の User-Agent を
  // 付与し、customHeaders のプレースホルダーを Config から解決する。同意ゲート（consent gate、
  // getOutboundAllowDynamicHeaderValues）は本番と同じく既定で off。
  // 【補足】パイプラインが実際に参照する Config のメソッドだけを持つ最小モック。
  // `as unknown as Config` は型を強制変換する二段キャスト（Java の無検査キャストに近い）。
  return {
    getProxy: () => proxy,
    getSessionId: typeof sessionId === 'function' ? sessionId : () => sessionId,
    getCliVersion: () => '9.9.9-test',
    getOutboundAllowDynamicHeaderValues: () => allowDynamicHeaderValues,
    getFreeform: () => freeform,
  } as unknown as Config;
}

// 【補足】ContentGeneratorConfig（モデル名・API キー・baseUrl など接続設定）の既定値を作り、
// overrides で一部を上書きする。Partial<T> は T の全プロパティを省略可能にしたユーティリティ型。
function makeGeneratorConfig(
  overrides: Partial<ContentGeneratorConfig> = {},
): ContentGeneratorConfig {
  return {
    model: 'gpt-5',
    apiKey: 'test-key',
    baseUrl: 'https://api.openai.com',
    ...overrides,
  } as ContentGeneratorConfig;
}

function textRequest(text: string): GenerateContentParameters {
  return { model: 'gpt-5', contents: [userText(text)] };
}

/** The OpenAI Responses API's own rejection of an over-long input string. （OpenAI Responses API 自身が返す「input 内の文字列が長すぎる」拒否ボディ） */
function directBody(param: string, message: string): string {
  return JSON.stringify({
    error: {
      message,
      type: 'invalid_request_error',
      param,
      code: 'string_above_max_length',
    },
  });
}

// 【補足】input[1] の reasoning id が 64 文字上限を超えた、という典型的な 400 拒否ボディ。
// reasoning 再送拒否リトライのテストで使う。
const MAX_64_MESSAGE =
  "Invalid 'input[1].id': string too long. Expected a string with " +
  'maximum length 64, but got a string with length 83 instead.';
const MAX_64_BODY = directBody('input[1].id', MAX_64_MESSAGE);

// 【補足】baseUrl の正規化（空・末尾 /v1・末尾スラッシュの違いを同一オリジンにまとめる）の検証。
describe('normalizeOpenAiWireBaseUrl', () => {
  it('maps the empty default and a /v1-suffixed URL onto the same origin', () => {
    // The Responses wire strips a trailing /v1 before appending /v1/responses,
    // so these spellings are one endpoint — the credential-reuse comparison in
    // ModelsConfig depends on this exact rule.
    // （Responses の送信処理は /v1/responses を付け足す前に末尾の /v1 を取り除くので、これらの書き方は
    // すべて同じエンドポイントになる。ModelsConfig の認証情報再利用の比較は、まさにこの規則に依存している）
    for (const [baseUrl, origin] of [
      ['', 'https://api.openai.com'],
      [undefined, 'https://api.openai.com'],
      ['https://api.openai.com/v1', 'https://api.openai.com'],
      ['https://api.openai.com/v1/', 'https://api.openai.com'],
      ['https://api.openai.com/', 'https://api.openai.com'],
      ['https://proxy.example/v1/', 'https://proxy.example'],
    ] as const) {
      expect(normalizeOpenAiWireBaseUrl(baseUrl)).toBe(origin);
    }
  });
});

// 【補足】ResponsesPipeline 本体のテスト群。各テストは fetchMock に応答を仕込み、
// executeStream()/execute()/connectStream() を呼んで、送信ボディ・ヘッダー・返却チャンク・例外を検証する。
describe('ResponsesPipeline', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    // buildRuntimeFetchOptions lazy-loads undici; production always calls
    // this via createContentGenerator before constructing any generator.
    // （buildRuntimeFetchOptions は undici を遅延ロードする。本番では、どのジェネレーターを
    // 生成するよりも前に必ず createContentGenerator 経由でこれが呼ばれる）
    await preloadRuntimeFetchModule();
  });

  // 【補足】テストごとに新しい fetch モックを作り、パイプラインが使う fetch として差し込む。
  beforeEach(() => {
    fetchMock = vi.fn();
    buildRuntimeFetchOptionsMock.mockReturnValue({ fetch: fetchMock });
  });

  afterEach(() => {
    vi.clearAllMocks();
    // Restores what fake-timer and env-stubbing cases change, even on failure.
    // （フェイクタイマーや環境変数スタブを使うケースが変更したものを、テスト失敗時でも元に戻す）
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  // A 200 response; a null contentType models an absent header.
  // （200 応答の偽物。contentType に null を渡すと Content-Type ヘッダーが無い状態を表す）
  function okResponse(
    body: ReadableStream<Uint8Array> | undefined,
    contentType: string | null = 'text/event-stream',
  ) {
    return {
      ok: true,
      status: 200,
      headers: { get: () => contentType },
      body,
      text: async () => '',
    };
  }

  // A non-2xx response without a body stream: its text comes from text().
  // （ボディストリームを持たない非 2xx 応答。本文は text() から得る）
  function errorResponse(status: number, body: string) {
    return {
      ok: false,
      status,
      headers: { get: () => 'application/json' },
      text: async () => body,
    };
  }

  // 【補足】以下はテスト用の短縮ヘルパー群:
  // - mockResponse: SSE 行を返す 200 応答を fetchMock に仕込む
  // - pipe: 設定を上書きした ResponsesPipeline を生成する
  // - streamed: executeStream() の全チャンクを配列に集める
  // - partsOf: 各チャンクの先頭候補の parts だけを取り出す
  function mockResponse(lines: string[], chunkSize?: number) {
    fetchMock.mockResolvedValue(okResponse(sseStream(lines, chunkSize)));
  }

  const pipe = (
    overrides?: Partial<ContentGeneratorConfig>,
    cliConfig = makeCliConfig(),
  ) => new ResponsesPipeline(makeGeneratorConfig(overrides), cliConfig);

  const streamed = (
    pipeline = pipe(),
    request = textRequest('hi'),
    promptId = 'p1',
  ) => collect(pipeline.executeStream(request, promptId));

  const partsOf = (chunks: GenerateContentResponse[]) =>
    chunks.map((c) => c.candidates?.[0]?.content?.parts);

  // Drains one stream: resolves to what it threw, or undefined on success.
  // （ストリームを 1 本読み切る。投げられた例外、成功時は undefined で解決する Promise を返す）
  const streamError = (pipeline = pipe(), request = textRequest('hi')) =>
    drain(pipeline.executeStream(request, 'p1')).then(
      () => undefined,
      (e: unknown) => e,
    );

  // The connect phase's rejection, or undefined when it connected.
  // （接続フェーズでの reject 理由。接続できた場合は undefined）
  const connectError = (pipeline = pipe(), signal?: AbortSignal) =>
    pipeline.connectStream(textRequest('hi'), 'p1', signal).then(
      () => undefined as unknown,
      (e: unknown) => e,
    );

  // The connect-phase rejection for a real `Response` carrying this body.
  // （このボディを持つ本物の `Response` を返したときの、接続フェーズでの reject 理由）
  function rejectWith(body: string, status: number) {
    fetchMock.mockResolvedValue(new Response(body, { status }));
    return connectError();
  }

  // 【補足】fetchMock の call 回目の呼び出しで実際に送られた JSON ボディ／ヘッダーを取り出す。
  const sentBody = (call = 0) =>
    JSON.parse(fetchMock.mock.calls[call]![1].body) as ResponsesApiRequest &
      Record<string, unknown>;
  const sentHeaders = (call = 0) =>
    new Headers(fetchMock.mock.calls[call]![1].headers);

  // Answers with a bare completed stream, drains one request and returns the
  // body it sent.
  // （完了イベントだけのストリームで応答し、リクエストを 1 本読み切って、送信したボディを返す）
  async function sendBody(
    pipeline = pipe(),
    request = textRequest('hi'),
    promptId = 'p1',
  ) {
    mockResponse(DONE);
    await drain(pipeline.executeStream(request, promptId));
    return sentBody();
  }

  // Answers with a bare completed stream and runs one execute().
  // （完了イベントだけのストリームで応答し、非ストリーミングの execute() を 1 回実行する）
  function executeDone(pipeline = pipe()) {
    mockResponse(DONE);
    return pipeline.execute(textRequest('hi'), 'p1');
  }

  // Table row runner: sends one request and asserts each expected top-level
  // body key, one assertion per key.
  // （表形式テストの行ランナー: リクエストを 1 本送り、期待するトップレベルのボディキーごとに 1 つずつ
  // アサーションする）
  // 【補足】BodyCase はラベル付きタプル型（[title: string, ...]）。`...[, overrides, ...]` は
  // 残余引数を配列分割代入し、先頭（title）を読み飛ばしている。
  type BodyCase = [
    title: string,
    overrides: Partial<ContentGeneratorConfig>,
    expected: Record<string, unknown>,
    request?: GenerateContentParameters,
  ];
  async function expectBody(...[, overrides, expected, request]: BodyCase) {
    const body = await sendBody(pipe(overrides), request);
    for (const [key, value] of Object.entries(expected)) {
      expect(body[key]).toEqual(value);
    }
  }

  // 【補足】Freeform 設定に応じて、ツール定義（function / custom）と履歴中の呼び出しアイテム種別
  // （function_call / custom_tool_call）が一貫して切り替わることを検証する。
  it.each([
    { freeform: false, tool: 'function', call: 'function_call' },
    { freeform: true, tool: 'custom', call: 'custom_tool_call' },
  ])(
    'uses $tool tools and matching history when Freeform=$freeform',
    async ({ freeform, tool, call }) => {
      const body = await sendBody(
        pipe(undefined, makeCliConfig(undefined, '', false, freeform)),
        {
          model: 'gpt-6-astra',
          contents: [
            content('model', fnCall('exec', { source: 'text(1);' }, 'c1')),
            content('user', fnResponse('exec', { output: '1' }, 'c1')),
          ],
          config: { tools: [{ functionDeclarations: [{ name: 'exec' }] }] },
        },
      );
      expect(body.tools?.[0]?.type).toBe(tool);
      expect(body.input.map((item) => item.type)).toEqual([
        call,
        `${call}_output`,
      ]);
    },
  );

  // 【補足】基本形: 送信先 URL・認証ヘッダー・Content-Type・ボディの主要フィールドと、
  // SSE のテキスト差分が Gemini 形式のチャンクに変換されることを確認する。
  it('POSTs to <baseUrl>/v1/responses with the converted request body', async () => {
    mockResponse([...deltaEvent('hi'), ...DONE_R1]);
    const chunks = await streamed(pipe(), textRequest('hello'), 'prompt-1');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe(
      'https://api.openai.com/v1/responses',
    );
    const headers = sentHeaders();
    expect(headers.get('Authorization')).toBe('Bearer test-key');
    expect(headers.get('Accept')).toBe('text/event-stream');
    // Pin the explicit Content-Type: undici defaults a string body to
    // text/plain;charset=UTF-8 when it is absent, which strict
    // OpenAI-compatible gateways reject with 415/400.
    // （明示的な Content-Type を固定する: これが無いと undici は文字列ボディを
    // text/plain;charset=UTF-8 とみなし、厳格な OpenAI 互換ゲートウェイは 415/400 で拒否する）
    expect(headers.get('Content-Type')).toBe('application/json');
    const body = sentBody();
    expect(body.model).toBe('gpt-5');
    expect(body.stream).toBe(true);
    // We never reference previous_response_id, so nothing benefits from
    // server-side storage; the spec pairs this with reasoning.encrypted_content
    // as the intended stateless-replay recipe.
    // （previous_response_id は一切参照しないので、サーバー側保存（store）の恩恵は無い。仕様上も
    // これを reasoning.encrypted_content と組み合わせるのが、想定されたステートレス再送の方法である）
    expect(body.store).toBe(false);
    // A toolless request must NOT carry tool_choice or parallel_tool_calls --
    // strict endpoints 400 a tool_choice with no `tools` key (compaction and
    // text-mode side queries take this path).
    // （ツールの無いリクエストは tool_choice や parallel_tool_calls を持ってはならない。厳格な
    // エンドポイントは `tools` キーの無い tool_choice を 400 にする（圧縮やテキストモードの補助クエリが
    // この経路を通る））
    expect(body.tool_choice).toBeUndefined();
    expect(body.parallel_tool_calls).toBeUndefined();
    expect(body.input).toEqual([
      { type: 'message', role: 'user', content: 'hello' },
    ]);

    expect(partsOf(chunks)).toEqual([[{ text: 'hi' }], []]);
  });

  // 【補足】observeRequestDispatch（../loggingContentGenerator/request-dispatch.ts）のコールバックが
  // fetch より前に 1 回呼ばれること。invocationCallOrder は vitest が付けるグローバルな呼び出し順序番号。
  it('reports the request dispatch before fetch', async () => {
    mockResponse([...deltaEvent('hi'), ...DONE_R1]);
    const onDispatch = vi.fn();

    await observeRequestDispatch(onDispatch, async () => {
      await collect(
        await pipe().connectStream(textRequest('hello'), 'prompt-1'),
      );
    });

    expect(onDispatch).toHaveBeenCalledTimes(1);
    expect(onDispatch.mock.invocationCallOrder[0]).toBeLessThan(
      fetchMock.mock.invocationCallOrder[0],
    );
  });

  it('logs only request metadata, never raw request-body bytes (issue #11667)', async () => {
    // Synthetic markers that must never reach the debug log: a user prompt, a
    // tool name, a replayed reasoning id, and its encrypted content. The
    // pre-fix code logged `body.substring(0, 500)` -- `model` first, then
    // `input` -- so all four leaked into the per-session debug file.
    //
    // 日本語
    // デバッグログに決して出てはならない合成マーカー: ユーザープロンプト、ツール名、再送された
    // reasoning の id、その暗号化内容。修正前のコードは `body.substring(0, 500)` をログ出力しており
    // — 先頭が `model`、次が `input` — 4 つとも全部セッションごとのデバッグファイルに漏れていた。
    // 【補足】プライバシー/セキュリティ上の回帰テスト（issue #11667）。
    const promptMarker = 'PROMPT_SECRET_MARKER_7f3a';
    const toolMarker = 'TOOL_SECRET_MARKER_9c1b';
    const reasoningIdMarker = 'REASONING_ID_SECRET_2d4e';
    const encryptedMarker = 'ENCRYPTED_CONTENT_SECRET_5b6f';
    const thoughtSignature = JSON.stringify({
      id: reasoningIdMarker,
      encrypted_content: encryptedMarker,
    });
    await sendBody(
      pipe(),
      {
        model: 'gpt-5',
        contents: [
          userText(`${promptMarker} hello`),
          content('model', { thought: true, thoughtSignature }),
        ],
        config: { tools: [{ functionDeclarations: [{ name: toolMarker }] }] },
      },
      'prompt-1',
    );

    const logged = debugMock.mock.calls.flat().map(String).join(' ');
    // No raw content may leak into the debug log.
    // （生の内容はデバッグログに一切漏れてはならない）
    expect(logged).not.toContain(promptMarker);
    expect(logged).not.toContain(toolMarker);
    expect(logged).not.toContain(reasoningIdMarker);
    expect(logged).not.toContain(encryptedMarker);
    // …but the transport diagnostic must stay: method + redacted URL, byte
    // length, and per-input-item-type counts.
    // （…ただし通信の診断情報は残す必要がある: メソッド＋秘匿化済み URL、バイト長、input アイテム種別ごとの件数）
    expect(logged).toContain('POST https://api.openai.com/v1/responses');
    expect(logged).toContain('bodyBytes=');
    expect(logged).toContain('inputItems=');
    expect(logged).toContain('message=1');
    expect(logged).toContain('reasoning=1');
  });

  it('keys prompt_cache_key on the session so it stays stable across turns', async () => {
    // userPromptId is `${sessionId}########${counter}` and changes on every
    // send, so keying on it gives each turn its own cache namespace and no
    // request can hit the prefix the previous one wrote. Nothing errors when
    // that happens -- the loss is pure cost and latency, which is why it needs
    // a test. Matches the Chat wire's `qwen-code:${sessionId}` key
    // (prefix-caching.ts).
    //
    // 日本語
    // userPromptId は `${sessionId}########${counter}` で送信のたびに変わる。これをキーにすると
    // ターンごとに別のキャッシュ名前空間になり、どのリクエストも直前のリクエストが書き込んだ
    // プレフィックスにヒットできない。その場合もエラーは何も出ず、損失は純粋にコストとレイテンシ
    // だけ — だからこそテストが必要。Chat 側の送信処理の `qwen-code:${sessionId}` キー
    // （prefix-caching.ts）と一致させている。
    const keys: Array<string | undefined> = [];
    for (const turn of ['sess-abc########1', 'sess-abc########2']) {
      fetchMock.mockClear();
      const cliConfig = makeCliConfig(undefined, 'sess-abc');
      const body = await sendBody(pipe(undefined, cliConfig), undefined, turn);
      keys.push(body.prompt_cache_key);
    }

    expect(keys[0]).toBe('qwen-code:sess-abc');
    expect(keys[1]).toBe(keys[0]);
  });

  // 【補足】自動メモリのカタログ（毎回変わりうるリクエスト専用テキスト）を付けたとき、その手前の
  // 安定したユーザーテキストに prompt_cache_breakpoint（キャッシュ境界）が付くこと、
  // および元の contents 配列を書き換えないことを検証する（./prompt-caching.ts の挙動）。
  it('caches the stable user text before the request-only memory catalog', async () => {
    const contents = [userText('Keep all permission checks.')];
    const body = await sendBody(pipe({ model: 'gpt-6.1-sol' }), {
      model: 'gpt-6.1-sol',
      contents: appendAutoMemoryContext(contents, 'Current memory catalog'),
    });

    expect(body.input).toEqual([
      {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: 'Keep all permission checks.',
            prompt_cache_breakpoint: { mode: 'explicit' },
          },
          { type: 'input_text', text: 'Current memory catalog' },
        ],
      },
    ]);
    expect(body.prompt_cache_options).toEqual({ mode: 'implicit' });
    expect(contents).toEqual([userText('Keep all permission checks.')]);
  });

  // 【補足】呼び出し側のキャッシュ方針（enableCacheControl や extra_body.prompt_cache_options）が
  // extra_body マージ後も尊重されること。implicit モードのときだけ prompt_cache_breakpoint が付き、
  // 内部用の cacheBoundary マーカーは送信ボディに漏れないことも確認する。
  // `satisfies` は値の型を変えずに型チェックだけを行う TypeScript の演算子。
  it.each([
    [{ baseUrl: 'https://proxy.example/v1' }, undefined],
    [
      { baseUrl: 'https://proxy.example/v1', enableCacheControl: true },
      { mode: 'implicit' },
    ],
    [
      {
        baseUrl: 'https://proxy.example/v1',
        extra_body: { prompt_cache_options: { mode: 'implicit', ttl: '12h' } },
      },
      { mode: 'implicit', ttl: '12h' },
    ],
    [
      { extra_body: { prompt_cache_options: { mode: 'explicit' } } },
      { mode: 'explicit' },
    ],
    [{ enableCacheControl: false }, undefined],
  ] satisfies Array<
    [
      Partial<ContentGeneratorConfig>,
      ResponsesApiRequest['prompt_cache_options'],
    ]
  >)(
    'honors caller cache policy after extra_body merges: %j',
    async (overrides, expected) => {
      const body = await sendBody(
        pipe({ model: 'gpt-6.1-sol', ...overrides }),
        {
          model: 'gpt-6.1-sol',
          contents: appendAutoMemoryContext(
            [userText('stable question')],
            'catalog',
          ),
        },
      );
      expect(body.prompt_cache_options).toEqual(expected);
      const serialized = JSON.stringify(body);
      expect(serialized.includes('prompt_cache_breakpoint')).toBe(
        expected?.mode === 'implicit',
      );
      expect(serialized).not.toContain('cacheBoundary');
      expect(serialized).toContain('catalog');
    },
  );

  // 【補足】セッション id が空なら userPromptId を prompt_cache_key に使うフォールバック。
  it('falls back to userPromptId as prompt_cache_key when the session id is empty', async () => {
    const body = await sendBody(pipe(), undefined, 'short-id');
    expect(body.prompt_cache_key).toBe('short-id');
  });

  it('hashes userPromptId into a fixed-length prompt_cache_key when it exceeds 64 characters', async () => {
    // A mutation removing the truncation branch would silently disable
    // prompt caching (the Responses API rejects/ignores an over-length
    // prompt_cache_key) with no visible error -- pin the hashed shape.
    // （切り詰め分岐を取り除く変更があると、目に見えるエラーなしにプロンプトキャッシュが無効化される
    // （Responses API は長すぎる prompt_cache_key を拒否または無視する）。ハッシュ化後の形を固定する）
    // 【補足】実装の sanitizePromptCacheKey() は SHA-256 の 16 進ダイジェスト（64 文字）にする。
    const longId = 'x'.repeat(100);
    const { prompt_cache_key } = await sendBody(pipe(), undefined, longId);
    expect(prompt_cache_key).not.toBe(longId);
    expect(prompt_cache_key).toHaveLength(64);
    expect(prompt_cache_key).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    [
      'strips a trailing /v1 from baseUrl before appending /v1/responses',
      'https://api.openai.com/v1',
    ],
    [
      'defaults to https://api.openai.com when no baseUrl is configured',
      undefined,
    ],
    // The round-1 empty-string baseUrl shape: `'' || default` must resolve to
    // api.openai.com rather than producing `/v1/responses` against no origin.
    // （ラウンド 1 のレビューで出た空文字 baseUrl の形: `'' || default` は、オリジン無しの
    // `/v1/responses` を作るのではなく api.openai.com に解決されなければならない）
    [
      'treats an empty-string baseUrl as unset and falls back to the default origin',
      '',
    ],
  ])('%s', async (_title, baseUrl) => {
    await sendBody(pipe({ baseUrl }));
    expect(fetchMock.mock.calls[0]![0]).toBe(
      'https://api.openai.com/v1/responses',
    );
  });

  // 【補足】reasoning（推論）関連のリクエスト形状。モデル能力（capabilities.reasoning）の既定 effort、
  // 設定の reasoning、旧来の extra_body.enable_thinking の扱いを検証する。
  describe('reasoning request shape', () => {
    // 【補足】モデル設定の defaultEffort（medium）は、extra_body.reasoning の生指定が無いときだけ適用され、
    // 生指定があればそちらが優先されること。
    it.each([undefined, { effort: 'high' }])(
      'applies default below an existing raw override %j',
      async (raw) => {
        const config = makeCliConfig();
        config.getResolvedModelConfig = vi.fn().mockReturnValue({
          capabilities: {
            reasoning: {
              profile: 'openai-reasoning',
              efforts: ['low', 'medium', 'high'],
              defaultEffort: 'medium',
            },
          },
        });
        const pipeline = pipe(
          {
            model: 'company-alias',
            authType: 'openai-responses' as ContentGeneratorConfig['authType'],
            ...(raw ? { extra_body: { reasoning: raw } } : {}),
          },
          config,
        );
        const body = await sendBody(pipeline, {
          ...textRequest('hi'),
          model: 'company-alias',
        });
        expect(body.reasoning).toEqual(
          raw ?? { effort: 'medium', summary: 'auto' },
        );
      },
    );

    it.each<BodyCase>([
      [
        'passes the effort straight through with no clamping, plus include + summary auto',
        { reasoning: { effort: 'max' } },
        {
          reasoning: { effort: 'max', summary: 'auto' },
          include: ['reasoning.encrypted_content'],
        },
      ],
      [
        'omits reasoning and include entirely when reasoning is false',
        { reasoning: false },
        { reasoning: undefined, include: undefined },
      ],
      // `enable_thinking` has no meaning on this wire; it must never appear
      // top-level on the request, translated or not.
      // （`enable_thinking` はこの送信形式では意味を持たない。変換されたかどうかに関わらず、
      // リクエストのトップレベルに現れてはならない）
      [
        'translates a legacy extra_body.enable_thinking into reasoning.effort=medium and strips it from the wire body',
        { extra_body: { enable_thinking: true } },
        {
          reasoning: { effort: 'medium', summary: 'auto' },
          include: ['reasoning.encrypted_content'],
          enable_thinking: undefined,
        },
      ],
      [
        'prefers an explicit reasoning.effort over a legacy extra_body.enable_thinking',
        {
          reasoning: { effort: 'high' },
          extra_body: { enable_thinking: true },
        },
        { reasoning: { effort: 'high', summary: 'auto' } },
      ],
      [
        'omits reasoning when reasoning is false even with a legacy extra_body.enable_thinking set',
        { reasoning: false, extra_body: { enable_thinking: true } },
        {
          reasoning: undefined,
          include: undefined,
          enable_thinking: undefined,
        },
      ],
    ])('%s', expectBody);
  });

  // 【補足】サンプリングパラメータ・extra_body のマージ規則・出力トークン上限の決定規則を表形式で検証する。
  it.each<BodyCase>([
    [
      'maps samplingParams onto temperature/top_p/max_output_tokens',
      { samplingParams: { temperature: 0.4, top_p: 0.9, max_tokens: 2048 } },
      { temperature: 0.4, top_p: 0.9, max_output_tokens: 2048 },
    ],
    // 'model' already exists on the request, so extra_body must not clobber it.
    // （'model' はリクエストに既に存在するので、extra_body で上書きしてはならない）
    [
      'merges extra_body keys that do not already exist on the request',
      { extra_body: { service_tier: 'priority', model: 'ignored' } },
      { service_tier: 'priority', model: 'gpt-5' },
    ],
    // textRequest() has no config.tools, so apiRequest.tools is present as a
    // key with value undefined — extra_body must still be able to set it.
    // （textRequest() には config.tools が無いので、apiRequest.tools は「キーはあるが値は undefined」になる。
    // それでも extra_body はその値を設定できなければならない）
    [
      'lets extra_body fill in a field left undefined by the request itself',
      { extra_body: { instructions: 'from extra_body' } },
      { instructions: 'from extra_body' },
    ],
    // The production guard checks `requestRecord[key] === undefined`, so an
    // explicit 0 is preserved; a truthiness guard would let extra_body win.
    // （本番のガードは `requestRecord[key] === undefined` で判定するので、明示的な 0 は保持される。
    // 真偽値（truthiness）によるガードだと 0 が偽とみなされ extra_body が勝ってしまう）
    [
      'does not let extra_body overwrite an explicit samplingParams.temperature of 0',
      { samplingParams: { temperature: 0 }, extra_body: { temperature: 1 } },
      { temperature: 0 },
    ],
    [
      'drops function_call items with no matching function_call_output before sending',
      {},
      { input: [] },
      {
        model: 'gpt-5',
        contents: [content('model', fnCall('f', {}, 'call_1'))],
      },
    ],
    // --- Critical (a): per-send window-clamped output budget (#5950) ---
    // （--- 重要 (a): 送信ごとにコンテキストウィンドウで制限された出力トークン予算（#5950） ---）
    [
      'sends request.config.maxOutputTokens as max_output_tokens when no samplingParams cap is set',
      {},
      { max_output_tokens: 512 },
      { ...textRequest('hi'), config: { maxOutputTokens: 512 } },
    ],
    [
      'lets request.config.maxOutputTokens override the static samplingParams.max_tokens',
      { samplingParams: { max_tokens: 2048 } },
      { max_output_tokens: 512 },
      { ...textRequest('hi'), config: { maxOutputTokens: 512 } },
    ],
    // C5 regression: the per-send window-clamped value must NOT reopen a
    // smaller user-configured max_tokens ceiling. reconcileMaxTokens (the
    // shared "smaller wins" invariant both sibling wires call) picks the
    // minimum, so config 1000 caps a per-send 8000; a plain `??` precedence
    // (request first) would leak 8000.
    //
    // 日本語
    // C5 の回帰テスト: 送信ごとのウィンドウ制限値が、ユーザーが設定したより小さい max_tokens の上限を
    // 再び開放してはならない。reconcileMaxTokens（兄弟の 2 つの送信形式が共通で呼ぶ「小さい方が勝つ」
    // 不変条件）は最小値を選ぶので、設定の 1000 が送信ごとの 8000 を制限する。単純な `??` の優先順位
    // （リクエスト優先）だと 8000 が漏れてしまう。
    [
      'keeps the configured samplingParams.max_tokens ceiling when the per-send maxOutputTokens is larger (smaller wins)',
      { samplingParams: { max_tokens: 1000 } },
      { max_output_tokens: 1000 },
      { ...textRequest('hi'), config: { maxOutputTokens: 8000 } },
    ],
  ])('%s', expectBody);

  // 【補足】retryContext の singleAttempt: true（隔離された単発リクエスト）で実行したとき、
  // extra_body に設定された instructions・prompt・previous_response_id・conversation・tools 等の
  // 「設定由来のツールやサーバー側履歴」を送信ボディから除外し、service_tier などは残すことを検証する。
  // retryContext（../../utils/retryContext.ts）は AsyncLocalStorage で、run() のコールバック実行中だけ
  // 文脈が有効になる。除外処理は本体の filterIsolatedModelOverrides()（../openaiContentGenerator/provider/utils.ts）が担う。
  it('keeps isolated Mod requests free of configured tools and server-side history', async () => {
    const body = await retryContext.run(
      {
        attempt: 1,
        retryTotalDelayMs: 0,
        requestSetupMs: 0,
        singleAttempt: true,
      },
      () =>
        sendBody(
          pipe({
            extra_body: {
              instructions: 'configured prompt',
              prompt: { id: 'pmpt_fixture', variables: { note: 'configured' } },
              previous_response_id: 'old-response',
              conversation: 'old-conversation',
              tools: [{ type: 'web_search' }],
              tool_choice: 'required',
              max_tokens: 111,
              max_output_tokens: 222,
              service_tier: 'priority',
            },
          }),
          { ...textRequest('hi'), config: { maxOutputTokens: 32 } },
        ),
    );
    expect(body).toMatchObject({
      max_output_tokens: 32,
      service_tier: 'priority',
    });
    for (const key of [
      'instructions',
      'prompt',
      'previous_response_id',
      'conversation',
      'tools',
      'tool_choice',
      'max_tokens',
    ]) {
      expect(body).not.toHaveProperty(key);
    }
  });

  // 【補足】Gemini 形式の functionCallingConfig.mode（AUTO/ANY/NONE）を Responses API の
  // tool_choice（auto/required/none）へ対応付ける規則の検証。
  describe('tool_choice from toolConfig.functionCallingConfig.mode', () => {
    function requestWithTool(
      mode?: FunctionCallingConfigMode,
    ): GenerateContentParameters {
      return {
        model: 'gpt-5',
        contents: [userText('hi')],
        config: {
          tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
          ...(mode ? { toolConfig: { functionCallingConfig: { mode } } } : {}),
        },
      };
    }

    it.each<BodyCase>([
      // parallel_tool_calls is stamped only alongside tools; pin it here so a
      // regression dropping it (degrading fan-out to sequential calls) fails.
      // （parallel_tool_calls は tools と一緒のときだけ付与される。これを落とす回帰（並列呼び出しが
      // 逐次呼び出しに劣化する）が失敗するよう、ここで固定する）
      [
        'defaults to auto when no functionCallingConfig is set',
        {},
        { tool_choice: 'auto', parallel_tool_calls: true },
        requestWithTool(),
      ],
      [
        'maps ANY to required, forcing a tool call',
        {},
        { tool_choice: 'required' },
        requestWithTool(FunctionCallingConfigMode.ANY),
      ],
      [
        'maps NONE to none',
        {},
        { tool_choice: 'none' },
        requestWithTool(FunctionCallingConfigMode.NONE),
      ],
      // No tools -> neither field is sent (a mode with no tools must not
      // resurrect them); strict endpoints reject tool_choice without `tools`.
      // （ツールが無ければどちらのフィールドも送らない（mode が指定されていてもツールを復活させない）。
      // 厳格なエンドポイントは `tools` の無い tool_choice を拒否する）
      [
        'omits tool_choice and parallel_tool_calls entirely when there are no tools, even with functionCallingConfig.mode set',
        {},
        { tool_choice: undefined, parallel_tool_calls: undefined },
        {
          ...textRequest('hi'),
          config: {
            toolConfig: {
              functionCallingConfig: { mode: FunctionCallingConfigMode.ANY },
            },
          },
        },
      ],
    ])('%s', expectBody);
  });

  // 【補足】非 2xx 応答時、ボディ抜粋を含むメッセージと .status を持つエラーを投げることを検証する。
  it('throws a descriptive error carrying the body excerpt and stamps .status on a non-ok HTTP response', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => '{"error":"bad request"}',
    });
    const caught = await streamError();
    // The body excerpt is the only carrier of the API's reason (invalid schema,
    // quota, model-not-found); a refactor dropping it must fail here.
    // （ボディの抜粋は API 側の理由（スキーマ不正・クォータ・モデル未検出）を伝える唯一の手段。
    // これを落とすリファクタリングはここで失敗しなければならない）
    expect((caught as Error).message).toMatch(
      /Responses API error 400: .*bad request/,
    );
    // The .status stamp is what geminiChat's shouldRetryOnError -> getErrorStatus
    // reads to fail-fast/retry connection-time errors; a plain Error carries none.
    // （.status の付与は、geminiChat の shouldRetryOnError -> getErrorStatus が接続時エラーを
    // 即失敗にするかリトライするかを判断するために読むもの。素の Error には付いていない）
    expect((caught as { status?: number }).status).toBe(400);
  });

  // 【補足】非ストリーミングの execute() が、内部でストリームを読み切って 1 つの応答に統合
  // （mergeStreamResponses）し、usage も引き継ぐことを検証する。
  it('execute() merges all streamed chunks into a single response', async () => {
    mockResponse([
      ...deltaEvent('foo'),
      ...deltaEvent('bar'),
      ...sseEvent('response.completed', {
        response: {
          status: 'completed',
          usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
        },
      }),
    ]);
    const result = await pipe().execute(textRequest('hi'), 'p1');
    expect(result.candidates?.[0]?.content?.parts).toEqual([
      { text: 'foo' },
      { text: 'bar' },
    ]);
    expect(result.usageMetadata?.totalTokenCount).toBe(5);
  });

  // 【補足】SSE のフィールド区切り（`data:` の後の空白有無）× event 行の有無 × 末尾改行の有無の
  // 全組み合わせで、5 バイトずつに分割されたフレームを正しく解析できることを検証する。
  describe.each(['', ' '])('SSE field separator %j', (separator) => {
    it.each([
      { eventLines: true, trailingNewline: true },
      { eventLines: false, trailingNewline: true },
      { eventLines: true, trailingNewline: false },
      { eventLines: false, trailingNewline: false },
    ])(
      'parses chunked frames with %j',
      async ({ eventLines, trailingNewline }) => {
        const events = [
          { type: 'response.output_text.delta', delta: 'hello' },
          {
            type: 'response.completed',
            response: { id: 'response-framing', status: 'completed' },
          },
        ];
        const body =
          events
            .map(({ type, ...data }) =>
              [
                ...(eventLines ? [`event:${separator}${type}`] : []),
                `data:${separator}${JSON.stringify(eventLines ? data : { type, ...data })}`,
              ].join('\n'),
            )
            .join('\n\n') + (trailingNewline ? '\n\n' : '');
        fetchMock.mockResolvedValue(okResponse(byteStream(body, 5)));
        const chunks = await streamed(
          pipe(),
          textRequest('hello'),
          'prompt-framing',
        );
        expect(partsOf(chunks)).toEqual([[{ text: 'hello' }], []]);
        expect(chunks.at(-1)?.candidates?.[0]?.finishReason).toBe(
          FinishReason.STOP,
        );
        expect(chunks.at(-1)?.responseId).toBe('response-framing');
      },
    );
  });

  const DATA_ONLY = [
    dataLine('response.output_text.delta', { delta: 'hi' }),
    dataLine('response.completed', {
      response: { id: 'r1', status: 'completed' },
    }),
  ];

  it('parses data-only SSE frames (no event: line) -- the shape the Responses API actually emits', async () => {
    // sseEvent() always prepends an `event: ` line, so tests built on it never
    // exercise the data-only branch that parses `data['type']` directly and
    // handles `[DONE]`; a regression there would leave them green while
    // breaking every real OpenAI call.
    // （sseEvent() は常に `event: ` 行を前置するので、それで作ったテストは `data['type']` を直接解析し
    // `[DONE]` を処理する data-only の分岐を一度も通らない。そこに回帰があっても、それらのテストは
    // 緑のまま本物の OpenAI 呼び出しをすべて壊してしまう）
    mockResponse([...DATA_ONLY, 'data: [DONE]']);
    const chunks = await streamed(pipe(), textRequest('hello'), 'prompt-1');
    expect(partsOf(chunks)).toEqual([[{ text: 'hi' }], []]);
  });

  // 【補足】data-only 形式でも、5 バイトずつ分割された read を跨いで正しく組み立てられること。
  it('parses data-only SSE frames split across multiple reader.read() chunks', async () => {
    mockResponse(DATA_ONLY, 5);
    const chunks = await streamed(pipe(), textRequest('hello'), 'prompt-1');
    expect(partsOf(chunks)).toEqual([[{ text: 'hi' }], []]);
  });

  it('recovers the final frame when the stream ends mid-line with no trailing newline', async () => {
    // Unlike a stream missing only its trailing blank line, here the
    // connection drops before any newline follows the last `data: ` line, so
    // `buffer.split('\n')` never splits it out for the per-line loop:
    // `currentEventType` is set but `dataAccumulator` stays empty, and the
    // post-loop flush (gated on both) would silently drop the frame.
    //
    // 日本語
    // 末尾の空行だけが欠けたストリームと違い、ここでは最後の `data: ` 行の後に改行が来る前に接続が
    // 切れる。そのため `buffer.split('\n')` が行ごとのループ用にそれを切り出すことはない。
    // `currentEventType` は設定されるが `dataAccumulator` は空のままで、ループ後のフラッシュ
    // （両方が揃うことが条件）は黙ってそのフレームを捨ててしまう。
    // 【補足】つまり、バッファに残った最終行も取りこぼさず解析することの検証。
    const body = DONE_R1.slice(0, 2).join('\n'); // event + data, no newline （event 行 + data 行、末尾改行なし）
    fetchMock.mockResolvedValue(okResponse(byteStream(body)));
    const chunks = await streamed(pipe(), textRequest('hello'), 'prompt-1');
    expect(partsOf(chunks)).toEqual([[]]);
  });

  it('parses correctly when frames are split across multiple reader.read() chunks', async () => {
    // 5-byte chunks guarantee every "event: "/"data: " line and the JSON
    // payload itself get split mid-token across reads.
    // （5 バイトのチャンクにすれば、"event: "/"data: " のすべての行と JSON ペイロード自体が
    // トークンの途中で read を跨いで分割されることが保証される）
    // 【補足】テキスト・推論要約（thought: true）・関数呼び出しの 3 種が正しく復元されることを確認する。
    mockResponse(
      [
        ...deltaEvent('foo'),
        ...sseEvent('response.reasoning_summary_text.delta', { delta: 'why' }),
        ...sseEvent('response.output_item.done', {
          output_index: 0,
          item: {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_1',
            name: 'read_file',
            arguments: '{"path":"a.ts"}',
          },
        }),
        ...sseEvent('response.completed', {
          response: {
            status: 'completed',
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        }),
      ],
      5,
    );
    const result = await pipe().execute(textRequest('hi'), 'p1');
    expect(result.candidates?.[0]?.content?.parts).toEqual([
      { text: 'foo' },
      { text: 'why', thought: true },
      fnCall('read_file', { path: 'a.ts' }, 'call_1'),
    ]);
    expect(result.usageMetadata?.totalTokenCount).toBe(2);
  });

  // --- Critical (b): mid-stream idle-timeout watchdog ---
  // （--- 重要 (b): ストリーム途中の無通信タイムアウト監視（idle-timeout watchdog） ---）
  // 【補足】以下のテストは vi.useFakeTimers() で時間を仮想化し、vi.advanceTimersByTimeAsync() で
  // 時計を進めてタイムアウトを発火させる（実時間を待たずに済む）。

  it('fails a silent mid-stream stall with a retryable ETIMEDOUT after the idle timeout', async () => {
    vi.useFakeTimers();
    // Emit one delta frame, then go silent forever: the never-resolving pull()
    // keeps the second reader.read() pending so only the idle watchdog can
    // end the stream.
    // （delta フレームを 1 つ送った後は永遠に沈黙する: 決して解決しない pull() により 2 回目の
    // reader.read() が pending のままとなり、ストリームを終わらせられるのは無通信ウォッチドッグだけになる）
    const line = dataLine('response.output_text.delta', { delta: 'hi' });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`${line}\n`));
      },
      pull: () => new Promise<void>(() => {}),
    });
    fetchMock.mockResolvedValue(okResponse(body));
    const gen = pipe({ streamIdleTimeoutMs: 1000 }).executeStream(
      textRequest('hi'),
      'p1',
    );
    const first = await gen.next();
    expect(first.value?.candidates?.[0]?.content?.parts).toEqual([
      { text: 'hi' },
    ]);
    const pending = gen.next();
    // 【補足】下の eslint-disable の理由の訳: `assertion` は後でフェイクタイマーを進めた後に await する
    // （タイムアウトによる reject が未処理（unhandled rejection）にならないよう、先にハンドラーを付けておく）。
    // eslint-disable-next-line vitest/valid-expect -- awaited via `assertion` below, after the fake timers advance (handler attached early so the timeout rejection is not unhandled)
    const assertion = expect(pending).rejects.toBeInstanceOf(
      StreamInactivityTimeoutError,
    );
    // Pin the code field too: getTransportCode reads `.code` off the error
    // chain to classify the stall as a retryable transport error; a mutant
    // dropping/renaming it passes the instanceof check but silently makes
    // the stall non-retryable for every downstream consumer.
    // （code フィールドも固定する: getTransportCode はエラーチェーンから `.code` を読んで、この停止を
    // リトライ可能な通信エラーと分類する。それを落としたり改名したりする変異体（mutant）は instanceof
    // チェックを通過するが、下流のすべての利用者にとって停止をリトライ不能にしてしまう）
    // eslint-disable-next-line vitest/valid-expect -- same deferred-await pattern as above
    const codeAssertion = expect(pending).rejects.toMatchObject({
      code: 'ETIMEDOUT',
    });
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
    await codeAssertion;
  });

  it('does not fire the idle watchdog while chunks keep arriving', async () => {
    // A fully delivered, promptly-closing stream must complete cleanly even
    // with a tiny idle timeout configured -- the timer resets per chunk and
    // the terminal `done` resolves before it can fire.
    // （すべて届いてすぐ閉じるストリームは、小さな idle タイムアウトを設定していても正常に完了しなければ
    // ならない。タイマーはチャンクごとにリセットされ、終端の `done` はタイマーが発火する前に解決する）
    mockResponse([...deltaEvent('foo'), ...DONE]);
    const chunks = await streamed(pipe({ streamIdleTimeoutMs: 1000 }));
    expect(partsOf(chunks)).toEqual([[{ text: 'foo' }], []]);
  });

  it('resets the idle timer on each chunk and completes a slow-but-active stream', async () => {
    // The watchdog arms a fresh timer inside every readChunk(), so a stream
    // that keeps delivering deltas is never interrupted even when its total
    // duration far exceeds the idle window. A mutant arming a single timer
    // once at stream start would fail this (it fires at t=1000 mid-stream).
    // （ウォッチドッグは readChunk() のたびに新しいタイマーを張るので、delta を送り続けるストリームは、
    // 合計時間が idle 時間枠を大きく超えても中断されない。ストリーム開始時に一度だけタイマーを張る
    // 変異体はこのテストで失敗する（t=1000 のストリーム途中で発火するため））
    vi.useFakeTimers();
    const gated = gatedByteStream();
    fetchMock.mockResolvedValue(okResponse(gated.stream));
    let chunks: unknown[] = [];
    let error: unknown;
    const consume = streamed(pipe({ streamIdleTimeoutMs: 1000 })).then(
      (c) => (chunks = c),
      (e: unknown) => (error = e),
    );
    // A chunk every 800ms (< 1000ms idle) across 2400ms total: each drip
    // resets the idle timer, so it must never fire.
    // （合計 2400ms にわたり 800ms ごと（< idle 1000ms）にチャンクを送る: 送るたびに idle タイマーが
    // リセットされるので、決して発火してはならない）
    await vi.advanceTimersByTimeAsync(800);
    gated.delta('a');
    await vi.advanceTimersByTimeAsync(800);
    gated.delta('b');
    await vi.advanceTimersByTimeAsync(800);
    gated.complete();
    await consume;
    expect(error).toBeUndefined();
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    // A late advance after completion must not produce a delayed throw.
    // （完了後に時計を進めても、遅れて例外が投げられてはならない＝タイマーが確実に解除されていること）
    await vi.advanceTimersByTimeAsync(5000);
  });

  // --- Critical: total-lifetime cap (issue #8597) ---
  // （--- 重要: ストリーム全体の寿命上限（issue #8597） ---）
  // 【補足】idle ウォッチドッグはチャンクが来るたびにリセットされるため、少しずつ永遠に送り続ける
  // ストリームは止められない。それを止めるのが、リセットされない寿命上限（streamMaxLifetimeMs）。

  it('caps the total stream lifetime even when chunks keep resetting the idle watchdog (issue #8597)', async () => {
    vi.useFakeTimers();
    const gated = gatedByteStream(); // drip-fed, never ends （少しずつ供給され、終わらない）
    fetchMock.mockResolvedValue(okResponse(gated.stream));
    const consume = streamError(
      pipe({ streamIdleTimeoutMs: 1000, streamMaxLifetimeMs: 3000 }),
    );
    // A chunk every 500ms: every drip resets the 1s idle watchdog, so it can
    // never fire (the CI-hang shape). The 3s lifetime cap does NOT reset.
    // （500ms ごとにチャンクが来る: そのたびに 1 秒の idle ウォッチドッグがリセットされるので決して
    // 発火しない（CI がハングしたときの形）。3 秒の寿命上限はリセットされない）
    for (let i = 0; i < 5; i++) {
      gated.delta('x');
      await vi.advanceTimersByTimeAsync(500);
    }
    await vi.advanceTimersByTimeAsync(1000); // push past the cap （上限を超えるまで進める）
    const error = await consume;
    expect(error).toBeInstanceOf(StreamLifetimeExceededError);
    expect(error).toMatchObject({ code: 'ETIMEDOUT' });
    expect((error as StreamLifetimeExceededError).maxLifetimeMs).toBe(3000);
    expect((error as Error).message).toContain('QWEN_STREAM_MAX_LIFETIME_MS');
  }, 15000);

  // 【補足】上の対照ケース: 寿命上限内に完了するストリームは中断されないこと。
  it('does not interrupt a drip-fed stream that completes within the lifetime cap', async () => {
    vi.useFakeTimers();
    const gated = gatedByteStream();
    fetchMock.mockResolvedValue(okResponse(gated.stream));
    const pipeline = pipe({
      streamIdleTimeoutMs: 1000,
      streamMaxLifetimeMs: 3000,
    });
    let done = false;
    let error: unknown;
    const consume = drain(pipeline.executeStream(textRequest('hi'), 'p1')).then(
      () => (done = true),
      (e: unknown) => (error = e),
    );
    gated.delta('a');
    await vi.advanceTimersByTimeAsync(500);
    gated.complete(); // completes at t=500, well under the 3s cap （t=500 で完了。3 秒の上限より十分短い）
    await consume;
    expect(error).toBeUndefined();
    expect(done).toBe(true);
  }, 15000);

  // --- Critical (c): eager connect so retryWithBackoff sees connect errors ---
  // （--- 重要 (c): retryWithBackoff が接続エラーを捕捉できるよう、接続は即時（eager）に行う ---）
  // 【補足】async generator（`async *`）は最初の next() まで本体が実行されない（遅延評価）。
  // そのため connectStream() は fetch を先に await してから generator を返す設計になっている。
  // こうしないと接続エラーがリトライ（utils/retry.ts の retryWithBackoff）の外で発生してしまう。

  it('connectStream performs the fetch eagerly, before the body is iterated', async () => {
    mockResponse([...deltaEvent('hi'), ...DONE]);
    const gen = await pipe().connectStream(textRequest('hi'), 'p1');
    // Network I/O already happened while awaiting the returned promise -- a
    // lazy `async *` generator would leave this at 0 until the first next().
    // （ネットワーク I/O は返された Promise を await している間に既に行われている。遅延評価の
    // `async *` generator だと、最初の next() まで呼び出し回数は 0 のままになる）
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await drain(gen);
  });

  // 【補足】ゲートウェイ形式（routify_response.error_detail）のエラーから status/requestId/code/type/param
  // を構造化して保持し、500 文字より後ろにある trace_id なども失わないこと。同時に、API キー・
  // 上流キー・Cookie・Authorization などの秘密情報は inspect()/JSON.stringify() の出力にも
  // ヘッダーにも残さない（安全なヘッダーだけ残す）ことを検証する。
  it('preserves structured gateway diagnostics past 500 characters and safe response headers', async () => {
    const message = `${'x'.repeat(700)} resource missing; test-key`;
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          routify_response: {
            padding: 'x'.repeat(700),
            trace_id: 'trace-after-500',
            request_id: 'body-request',
            model_name: 'test-model',
            ak_quota: { api_key: 'never-log-this-upstream-key' },
            error_detail: {
              error: {
                message,
                code: 'not_found',
                type: 'upstream_error',
                param: 'model',
              },
            },
          },
        }),
        {
          status: 404,
          headers: {
            'x-request-id': 'header-request',
            'retry-after': '3',
            'x-should-retry': 'true',
            'set-cookie': 'secret-cookie',
            authorization: 'Bearer response-secret',
          },
        },
      ),
    );
    const error = await connectError();
    expect(error).toMatchObject({
      status: 404,
      requestId: 'header-request',
      code: 'not_found',
      type: 'upstream_error',
      param: 'model',
    });
    const rendered = `${inspect(error)} ${JSON.stringify(error)}`;
    expect(rendered).toContain('trace-after-500');
    expect(rendered).toContain('resource missing');
    for (const secret of [
      'test-key',
      'never-log-this-upstream-key',
      'secret-cookie',
      'response-secret',
    ]) {
      expect(rendered).not.toContain(secret);
    }
    const headers = (error as { headers: Headers }).headers;
    expect(headers.get('retry-after')).toBe('3');
    expect(headers.get('x-should-retry')).toBe('true');
    expect(headers.has('authorization')).toBe(false);
  });

  it('connectStream rejects on a connection-time HTTP error so retry sees it', async () => {
    // A 5xx at request time must reject the awaited promise (which
    // generateContentStream returns into retryWithBackoff) rather than
    // escaping later during lazy iteration outside the retry wrapper.
    // （リクエスト時の 5xx は、await される Promise（generateContentStream が retryWithBackoff に返すもの）を
    // reject しなければならない。後の遅延イテレーション中にリトライラッパーの外で発生してはならない）
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => '{"error":"server"}',
    });
    const err = await connectError();
    expect((err as Error).message).toMatch(/Responses API error 500: .*server/);
    // .status must be stamped so a connection-time 5xx is retryable on this
    // wire (getErrorStatus reads it); without it retry never triggers.
    // （.status を付与しなければならない。そうすればこの送信形式でも接続時の 5xx がリトライ可能になる
    // （getErrorStatus がそれを読む）。無ければリトライは決して発動しない）
    expect((err as { status?: number }).status).toBe(500);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects the connect phase with a retryable ETIMEDOUT when headers never arrive within the timeout', async () => {
    // C3 regression: fetch resolves only when response headers arrive, so a
    // hung LB / tarpitting proxy that completes TCP/TLS but never sends headers
    // would block the turn forever (the idle watchdog only wraps reader.read(),
    // which runs after connect resolves). The connect-phase timeout (driven by
    // ContentGeneratorConfig.timeout) must reject instead.
    //
    // 日本語
    // C3 の回帰テスト: fetch はレスポンスヘッダーが届いたときにだけ解決する。そのため TCP/TLS は確立するが
    // ヘッダーを送ってこない、ハングしたロードバランサーや tarpit（意図的に応答を遅らせる）プロキシは、
    // そのターンを永遠にブロックしてしまう（idle ウォッチドッグが包むのは reader.read() だけで、それは
    // 接続が解決した後に動く）。代わりに接続フェーズのタイムアウト（ContentGeneratorConfig.timeout で
    // 決まる）が reject しなければならない。
    vi.useFakeTimers();
    let fetchSignal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      fetchSignal = init.signal ?? undefined;
      // Never resolves on its own: only the connect timeout can end this.
      // （自力では決して解決しない: これを終わらせられるのは接続タイムアウトだけ）
      return new Promise<never>(() => {});
    });
    const pending = connectError(pipe({ timeout: 1000 }));
    await vi.advanceTimersByTimeAsync(1000);
    const err = await pending;
    expect(err).toBeInstanceOf(StreamConnectTimeoutError);
    expect(err).toMatchObject({ code: 'ETIMEDOUT' });
    expect((err as StreamConnectTimeoutError).connectTimeoutMs).toBe(1000);
    // The timeout also aborts the in-flight fetch so the socket is freed.
    // （タイムアウトは実行中の fetch も中断（abort）し、ソケットを解放する）
    expect(fetchSignal?.aborted).toBe(true);
  }, 15000);

  // --- Suggestions: previously untested added behavior ---
  // （--- 提案事項: これまでテストされていなかった追加挙動 ---）

  it('accumulates a multi-line data: block (joined with \\n) into a single frame', async () => {
    // Every other test emits one data: line per event, so the `event: ` +
    // multi-`data:` accumulation path never runs; a last-line-wins mutant
    // would silently drop a split frame.
    // （他のテストはすべて 1 イベントにつき data: 行を 1 つしか出さないので、`event: ` ＋複数 `data:` の
    // 蓄積経路は一度も実行されない。「最後の行が勝つ」変異体は、分割されたフレームを黙って捨ててしまう）
    // 【補足】SSE 仕様では同一イベント内の複数 data 行は改行（\n）で連結して 1 つのデータになる。
    mockResponse([
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta",',
      'data: "delta":"multi"}',
      '',
    ]);
    expect(partsOf(await streamed())).toEqual([[{ text: 'multi' }]]);
  });

  it('decodes multi-byte UTF-8 split across reader.read() chunks', async () => {
    // JSON.stringify emits raw (unescaped) non-ASCII, so byte-chunking splits
    // real multi-byte characters across reads -- exercising the decoder's
    // { stream: true } flag. Dropping it corrupts split code points to U+FFFD.
    // （JSON.stringify は非 ASCII 文字をエスケープせず生のまま出力するので、バイト単位で分割すると
    // 本物のマルチバイト文字が read を跨いで分割され、TextDecoder の { stream: true } フラグを
    // 検証できる。これを外すと、分割されたコードポイントが U+FFFD（置換文字）に壊れる）
    const text = '你好😀世界';
    mockResponse(
      [dataLine('response.output_text.delta', { delta: text }), DATA_ONLY[1]!],
      3,
    );
    const chunks = await streamed();
    expect(chunks[0]?.candidates?.[0]?.content?.parts).toEqual([{ text }]);
  });

  // 【補足】execute() で統合した応答にも responseId と finishReason（STOP）が引き継がれること。
  it('propagates responseId and finishReason through execute()/mergeStreamResponses', async () => {
    mockResponse([
      ...deltaEvent('foo'),
      ...sseEvent('response.completed', {
        response: {
          id: 'r1',
          status: 'completed',
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      }),
    ]);
    const result = await pipe().execute(textRequest('hi'), 'p1');
    expect(result.responseId).toBe('r1');
    expect(result.candidates?.[0]?.finishReason).toBe(FinishReason.STOP);
  });

  // 【補足】設定の customHeaders が送信ヘッダーに反映されること。
  it('applies customHeaders to the fetch request', async () => {
    await sendBody(pipe({ customHeaders: { 'X-Proxy-Auth': 'token' } }));
    expect(sentHeaders().get('X-Proxy-Auth')).toBe('token');
  });

  // 【補足】HTTP ヘッダー名は大文字小文字を区別しないため、customHeaders の Authorization/Accept/
  // Content-Type はどの表記でも既定値を「置き換える」（重複送信しない）こと。
  it.each(['Authorization', 'authorization', 'AuThOrIzAtIoN'])(
    'replaces default headers case-insensitively with custom %s',
    async (authorization) => {
      await executeDone(
        pipe({
          customHeaders: {
            [authorization]: 'Bearer gateway-token',
            accept: 'text/event-stream; charset=utf-8',
            'content-type': 'application/json; charset=utf-8',
            'X-Gateway': 'custom',
          },
        }),
      );

      const headers = sentHeaders();
      expect(headers.get('authorization')).toBe('Bearer gateway-token');
      expect(headers.get('accept')).toBe('text/event-stream; charset=utf-8');
      expect(headers.get('content-type')).toBe(
        'application/json; charset=utf-8',
      );
      expect(headers.get('x-gateway')).toBe('custom');
    },
  );

  // Issue #11936: this wire builds its request headers by hand in connect(),
  // so it never entered the placeholder machinery the Chat / Anthropic /
  // Gemini wires go through -- a customHeaders value of `${session_id}`
  // reached the gateway verbatim (consent gate on AND off), no first-party
  // session_id header was added for the allowlisted gateways, and no QwenCode
  // User-Agent was stamped.
  //
  // 日本語
  // Issue #11936: この送信形式は connect() 内で手作業でリクエストヘッダーを組み立てるので、Chat /
  // Anthropic / Gemini の各送信形式が通るプレースホルダー処理の仕組みを通っていなかった。その結果、
  // customHeaders の値 `${session_id}` がそのままゲートウェイに届き（同意ゲートが on でも off でも）、
  // 許可リストにあるゲートウェイ向けのファーストパーティ session_id ヘッダーも付かず、QwenCode の
  // User-Agent も付与されていなかった。
  // 【補足】以下は外部送信ヘッダー（相関用ヘッダー）の回帰テスト群。
  describe('outbound correlation headers', () => {
    const SESSION_HEADER = 'x-opencode-session';

    // 【補足】User-Agent が `QwenCode/<CLI バージョン> (<platform>; <arch>)` 形式で付与されること。
    it('stamps a QwenCode User-Agent', async () => {
      await executeDone();

      expect(sentHeaders().get('user-agent')).toBe(
        `QwenCode/9.9.9-test (${process.platform}; ${process.arch})`,
      );
    });

    // 【補足】Token Plan（DashScope 系）エンドポイントでは X-DashScope-Source-Config ヘッダーに
    // 利用チャネル（CLI/desktop）を JSON で記録し、他のエンドポイントには送らないこと。
    it.each([
      [undefined, 'qwen-code-cli'],
      ['CLI', 'qwen-code-cli'],
      ['desktop', 'qwen-code-desktop'],
    ])('attributes channel %s on the Token Plan wire', async (channel, t1) => {
      await executeDone(
        pipe(
          {
            baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode',
            customHeaders: { 'X-DashScope-Source-Config': 'user' },
          },
          { ...makeCliConfig(), getChannel: () => channel } as Config,
        ),
      );

      expect(sentHeaders().get('x-dashscope-source-config')).toBe(
        JSON.stringify({
          channel: 'qianwenai-inner-agents',
          source: 'model',
          tags: { t1 },
        }),
      );
    });

    it('sends no source attribution to other endpoints', async () => {
      await executeDone();

      expect(sentHeaders().get('x-dashscope-source-config')).toBeNull();
    });

    // 【補足】同意ゲート（getOutboundAllowDynamicHeaderValues）が on のときだけ、customHeaders 内の
    // `${session_id}` を実際のセッション id に展開する。off のときはリテラルを送らずヘッダーごと落とす。
    it('expands ${session_id} per request when the consent gate is on', async () => {
      await executeDone(
        pipe(
          { customHeaders: { [SESSION_HEADER]: 'sess=${session_id}' } },
          makeCliConfig(undefined, 'session-abc', true),
        ),
      );

      expect(sentHeaders().get(SESSION_HEADER)).toBe('sess=session-abc');
    });

    it('drops a placeholder-bearing header instead of sending the literal when the gate is off', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await executeDone(
        pipe(
          { customHeaders: { [SESSION_HEADER]: '${session_id}' } },
          makeCliConfig(undefined, 'session-abc', false),
        ),
      );

      expect(sentHeaders().get(SESSION_HEADER)).toBeNull();
      warn.mockRestore();
    });

    it('re-expands ${session_id} when the session id rotates between requests', async () => {
      // A Config whose session id changes under a live pipeline -- what /new
      // and /resume do. Expansion has to happen per request, not be baked in
      // once, or the documented rotation silently stops.
      // （動作中のパイプラインの下でセッション id が変わる Config — /new や /resume がこれを行う。
      // 展開は一度きりで焼き込むのではなくリクエストごとに行わなければならない。さもないと
      // ドキュメント化された id の切り替わりが黙って止まってしまう）
      fetchMock.mockImplementation(async () => okResponse(sseStream(DONE)));
      let sessionId = 'first-session';
      const pipeline = pipe(
        { customHeaders: { [SESSION_HEADER]: '${session_id}' } },
        makeCliConfig(undefined, () => sessionId, true),
      );

      await pipeline.execute(textRequest('hi'), 'p1');
      sessionId = 'second-session';
      await pipeline.execute(textRequest('hi'), 'p2');

      expect(sentHeaders(0).get(SESSION_HEADER)).toBe('first-session');
      expect(sentHeaders(1).get(SESSION_HEADER)).toBe('second-session');
    });

    // 【補足】許可リストにあるゲートウェイホストには、ファーストパーティの session_id ヘッダーを自動付与する。
    it('adds the first-party session_id header for an allowlisted gateway host', async () => {
      await executeDone(
        pipe(
          { baseUrl: 'https://routify.alibaba-inc.com' },
          makeCliConfig(undefined, 'session-abc'),
        ),
      );

      expect(sentHeaders().get('session_id')).toBe('session-abc');
    });
  });

  // 【補足】以下はセキュリティ系のテスト群: URL のユーザー情報（user:pass@）やエラーボディ中の認証情報を、
  // デバッグログ・エラーメッセージ・inspect()/JSON.stringify() の出力すべてから秘匿（<redacted>）する。
  // なお実際の fetch には秘匿前の URL を渡す（認証自体は機能させる）ことも確認している。
  it('redacts credentials from the logged request URL', async () => {
    await executeDone(
      pipe({ baseUrl: 'https://review-user:review-secret@gateway.example' }),
    );

    expect(debugMock).toHaveBeenCalledWith(
      'POST https://<redacted>@gateway.example/v1/responses',
      expect.stringContaining('bodyBytes='),
      expect.stringContaining('inputItems='),
    );
    expect(inspect(debugMock.mock.calls)).not.toContain('review-secret');
    expect(inspect(debugMock.mock.calls)).not.toContain('review-user');
    expect(fetchMock.mock.calls[0]![0]).toBe(
      'https://review-user:review-secret@gateway.example/v1/responses',
    );
  });

  // 【補足】本物の fetch（globalThis.fetch）が改行入りの不正ヘッダー値を拒否したときのエラーにも、
  // ヘッダー値に含まれていた認証情報が残らないこと。
  it('redacts credentials when fetch rejects an invalid custom header value', async () => {
    buildRuntimeFetchOptionsMock.mockReturnValue({ fetch: globalThis.fetch });
    const error = await connectError(
      pipe({
        baseUrl: 'http://127.0.0.1:1',
        customHeaders: {
          'X-Gateway':
            'https://review-user:review-secret@gateway.example\ninvalid',
        },
      }),
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/invalid header value/i);
    expect(inspect(error)).not.toContain('review-user');
    expect(inspect(error)).not.toContain('review-secret');
  });

  // 【補足】エラーメッセージはボディ先頭 500 文字の抜粋。認証情報がその境界の手前・跨ぎ（480）・
  // 後ろ（650）のどこにあっても、秘匿してから切り詰めるので漏れないこと。
  it.each([0, 480, 650])(
    'does not expose error-body credentials at offset %i on the propagated error',
    async (offset) => {
      const prefix = 'x'.repeat(offset);
      const error = await rejectWith(
        `${prefix}https://review-user:review-error-secret@gateway.example/denied`,
        502,
      );

      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ status: 502 });
      expect((error as Error).message).toBe(
        `Responses API error 502: ${`${prefix}https://<redacted>@gateway.example/denied`.slice(0, 500)}`,
      );
      for (const rendered of [inspect(error), JSON.stringify(error)]) {
        expect(rendered).not.toContain('review-user');
        expect(rendered).not.toContain('review-error-secret');
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】エラーボディの読み取り上限で URL の途中（@ より前）が切れても、部分的な認証情報を漏らさないこと。
  it.each(['', 'early@'])(
    'does not expose credentials cut off by the error-body read limit (password prefix: %s)',
    async (passwordPrefix) => {
      const error = await rejectWith(
        `https://review-user:${passwordPrefix}${'long-secret'.repeat(7_000)}@gateway.example`,
        502,
      );

      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ status: 502 });
      for (const rendered of [inspect(error), JSON.stringify(error)]) {
        expect(rendered).not.toContain('review-user');
        expect(rendered).not.toContain('long-secret');
      }
    },
  );

  // 【補足】JSON 内で `\/` とエスケープされた URL や、さらに上流エラーとして引用された形でも秘匿できること。
  it.each([false, true])(
    'redacts escaped URL credentials in JSON errors (quoted upstream: %s)',
    async (quoted) => {
      const upstream = JSON.stringify({
        error: {
          message: 'https://review-user:review-secret@gateway.example/denied',
        },
      }).replaceAll('/', '\\/');
      const body = quoted
        ? JSON.stringify({ error: { message: upstream } })
        : upstream;
      const error = await rejectWith(body, 502);

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('gateway.example/denied');
      for (const rendered of [inspect(error), JSON.stringify(error)]) {
        expect(rendered).not.toContain('review-user');
        expect(rendered).not.toContain('review-secret');
      }
    },
  );

  // 【補足】64,000 文字を超える巨大なエラーボディでも、クォータ超過（Throttling.AllocationQuota）が
  // classifyRetryError で「即失敗（fail-fast）」と分類され、無駄なリトライをしないこと。
  it('preserves fail-fast quota classification for oversized error bodies', async () => {
    const body = JSON.stringify({
      error: {
        code: 'Throttling.AllocationQuota',
        message: 'Allocated quota exceeded',
      },
    }).padEnd(64_001, ' ');
    const error = await rejectWith(body, 429);

    expect(error).toMatchObject({ status: 429 });
    expect(classifyRetryError(error)).toMatchObject({ diagnosis: 'fail-fast' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // 【補足】バックスラッシュが大量に続くボディでもエラー診断処理が詰まらず、1 秒未満で終わることを
  // 検証する性能テスト（【推測】エスケープ解釈や秘匿用の正規表現の破滅的バックトラック（ReDoS）対策）。
  it('handles long backslash runs without blocking error diagnostics', async () => {
    const start = performance.now();
    const error = await rejectWith('\\'.repeat(64_001), 502);
    const elapsed = performance.now() - start;

    expect(error).toMatchObject({ status: 502 });
    expect((error as Error).message).toBe(
      `Responses API error 502: ${'\\'.repeat(500)}`,
    );
    expect(elapsed).toBeLessThan(1_000);
  });

  it('forwards user aborts to fetch via a composed connect signal', async () => {
    // The connect phase composes the caller's signal with a connect-timeout
    // controller (so a timeout can also abort the fetch), so fetch receives
    // not the user's signal object but one that aborts when it does. Pin the
    // propagation, not the identity.
    // （接続フェーズは呼び出し側のシグナルを接続タイムアウト用のコントローラーと合成する（タイムアウトでも
    // fetch を中断できるように）。そのため fetch が受け取るのはユーザーのシグナルそのものではなく、
    // それが中断されたときに連動して中断されるシグナルになる。同一性ではなく伝播を固定する）
    const controller = new AbortController();
    mockResponse(DONE);
    await drain(
      pipe().executeStream(textRequest('hi'), 'p1', controller.signal),
    );
    const passed = fetchMock.mock.calls[0]![1].signal as AbortSignal;
    expect(passed).toBeInstanceOf(AbortSignal);
    expect(passed.aborted).toBe(false);
    controller.abort();
    expect(passed.aborted).toBe(true);
  });

  // 【補足】ストリーム読み取り中に中断シグナル（AbortSignal）が発火したら、読み取りループが
  // AbortError で終了すること（ユーザーの Esc キャンセルなどに相当）。
  it('aborts the read loop when the AbortSignal fires mid-stream', async () => {
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller.signal.addEventListener('abort', () =>
          c.error(new DOMException('Aborted', 'AbortError')),
        );
      },
    });
    fetchMock.mockResolvedValue(okResponse(body));
    // Idle watchdog off so the abort, not the timer, is what ends the stream.
    // （idle ウォッチドッグを無効にし、ストリームを終わらせるのがタイマーではなく中断であるようにする）
    const gen = pipe({ streamIdleTimeoutMs: 0 }).executeStream(
      textRequest('hi'),
      'p1',
      controller.signal,
    );
    const pending = gen.next();
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toThrow(/Abort/);
  });

  // 【補足】buildRuntimeFetchOptions が返す undici の dispatcher（プロキシや接続プールの設定）が
  // fetch のオプションに渡されること。
  it('forwards the runtime dispatcher to fetch', async () => {
    const dispatcher = { marker: 'dispatcher' };
    buildRuntimeFetchOptionsMock.mockReturnValue({
      fetch: fetchMock,
      fetchOptions: { dispatcher },
    });
    await sendBody();
    expect(fetchMock.mock.calls[0]![1].dispatcher).toBe(dispatcher);
  });

  // 【補足】fetch 自体が失敗したときのエラーメッセージからも、プロキシ URL の認証情報を秘匿すること。
  it('redacts proxy credentials from a fetch rejection', async () => {
    fetchMock.mockRejectedValue(
      new Error('fetch failed http://user:secret@proxy.example:8080'),
    );
    const message = ((await streamError()) as Error).message;
    expect(message).toMatch(/<redacted>@proxy\.example/);
    expect(message).not.toContain('secret');
  });

  // 【補足】200 でも Content-Type が text/event-stream でなければエラーにすること。
  it('rejects a 200 response whose content-type is not SSE', async () => {
    fetchMock.mockResolvedValue(
      okResponse(sseStream(DONE), 'application/json'),
    );
    await expect(streamed()).rejects.toThrow(/non-SSE content-type/);
  });

  // 【補足】JSON として解析できない data フレームは読み飛ばし、前後の正常なイベントは出力し続けること。
  it('skips an unparseable data: frame and still yields the surrounding valid events', async () => {
    mockResponse([
      dataLine('response.output_text.delta', { delta: 'a' }),
      'data: {not valid json',
      dataLine('response.output_text.delta', { delta: 'b' }),
      'data: [DONE]',
    ]);
    expect(partsOf(await streamed())).toEqual([
      [{ text: 'a' }],
      [{ text: 'b' }],
    ]);
  });

  it('rejects a 200 SSE response that carries no body', async () => {
    // The no-body guard is the one connect-phase validation with no test; a
    // gateway returning 200 + empty body would otherwise crash the turn with a
    // bare TypeError (reading getReader) instead of this classifiable error.
    // （ボディ無しのガードは、接続フェーズの検証の中で唯一テストが無いものだった。200 ＋空ボディを返す
    // ゲートウェイがあると、この分類可能なエラーではなく素の TypeError（getReader の読み取り）で
    // ターンがクラッシュしてしまう）
    fetchMock.mockResolvedValue(okResponse(undefined));
    await expect(streamed()).rejects.toThrow(/returned no body/);
  });

  it('passes the configured proxy through to buildRuntimeFetchOptions', async () => {
    // The explicit-proxy hand-off is ungated by any assertion; a refactor
    // dropping the getProxy() argument would silently send Responses requests
    // direct in proxy-required environments. Pin the exact call.
    // （明示的なプロキシの受け渡しはどのアサーションでも守られていなかった。getProxy() の引数を落とす
    // リファクタリングをすると、プロキシ必須の環境で Responses のリクエストが黙って直接送信されてしまう。
    // 呼び出しの引数を正確に固定する）
    await sendBody(pipe(undefined, makeCliConfig('http://proxy.example:8080')));
    expect(buildRuntimeFetchOptionsMock).toHaveBeenCalledWith(
      'openai',
      'http://proxy.example:8080',
    );
  });

  it('builds the Authorization header from apiKeyEnvKey when apiKey is unset', async () => {
    // The request-time env fallback is exercised by zero fixtures (all hardcode
    // apiKey). Unlike the embed client, this pipeline builds the header by raw
    // fetch, so there is no SDK self-heal: a config with only apiKeyEnvKey must
    // still authenticate.
    // （リクエスト時の環境変数フォールバックは、どのフィクスチャでも実行されていなかった（すべて apiKey を
    // 直書きしている）。embed クライアントと違い、このパイプラインは生の fetch でヘッダーを組み立てるので、
    // SDK による自己修復は無い: apiKeyEnvKey だけを持つ設定でも認証できなければならない）
    // 【補足】vi.stubEnv は process.env を一時的に書き換え、afterEach の vi.unstubAllEnvs() で戻す。
    vi.stubEnv('RESP_TEST_KEY', 'env-secret');
    await sendBody(pipe({ apiKey: undefined, apiKeyEnvKey: 'RESP_TEST_KEY' }));
    expect(sentHeaders().get('Authorization')).toBe('Bearer env-secret');
  });

  // 【補足】キーが解決できないときは「Bearer undefined」などを送らず、Authorization ヘッダー自体を付けないこと。
  it('sends no Authorization header when neither apiKey nor apiKeyEnvKey resolves', async () => {
    vi.stubEnv('RESP_TEST_KEY_MISSING', undefined);
    await sendBody(
      pipe({ apiKey: undefined, apiKeyEnvKey: 'RESP_TEST_KEY_MISSING' }),
    );
    expect(sentHeaders().get('Authorization')).toBeNull();
  });

  // 【補足】チャンクが 1 つも無いときでも candidates は undefined ではなく空配列になること（呼び出し側の
  // `candidates[0]` 参照などで落ちないため）。
  it('mergeStreamResponses([]) returns an empty candidates array, not undefined', () => {
    const merged = mergeStreamResponses([]);
    expect(merged.candidates).toEqual([]);
  });

  // Issue #9452: an already-persisted session replays prior-turn reasoning
  // items by id. When the ACTIVE endpoint refuses those ids as too long, every
  // send in that session fails forever -- the history is on disk and every
  // rebuild produces the same rejected ids. These exercise recovery entirely
  // through the public pipeline/fetch seam. All ids and encrypted payloads are
  // synthetic.
  //
  // 日本語
  // Issue #9452: 既に保存済みのセッションは、過去ターンの reasoning アイテムを id 付きで再送する。
  // 「現在の」エンドポイントがそれらの id を長すぎるとして拒否すると、そのセッションでの送信はすべて
  // 永遠に失敗する — 履歴はディスク上にあり、再構築するたびに同じ拒否される id が生成されるため。
  // ここではリカバリを、公開されたパイプライン/fetch の継ぎ目だけを通して検証する。id や暗号化
  // ペイロードはすべて合成のもの。
  // 【補足】リカバリの流れ: 1 回目の送信が 400 → connect() がエラーボディを分類
  // （parseReasoningIdRejection / isEncryptedReasoningRejection）→ buildReasoningReplayRetry() が
  // input の reasoning をダウングレード → 1 回だけ再送。2 回目も失敗したらそのエラーを表面化する。
  describe('reasoning id rejection recovery', () => {
    const LONG_ID_A = `rs_${'a'.repeat(80)}`;
    const LONG_ID_B = `rs_${'b'.repeat(80)}`;
    const SHORT_ID = 'rs_short';

    // 【補足】Gemini 形式の Part に載せる thoughtSignature（reasoning の id と暗号化内容を JSON 化したもの）。
    // コンバーターはこれを Responses API の reasoning アイテムに復元して再送する。
    function sig(id: string): string {
      return JSON.stringify({ id, encrypted_content: `enc-${id}` });
    }

    // Input items this produces, in order:
    //   0 message(user)     1 reasoning(LONG_ID_A, summary)
    //   2 reasoning(SHORT_ID, summary)  3 reasoning(LONG_ID_B, no summary)
    //   4 message(user)
    // （これが生成する input アイテムを順に並べると:
    //   0 message(user)     1 reasoning(LONG_ID_A, 要約あり)
    //   2 reasoning(SHORT_ID, 要約あり)  3 reasoning(LONG_ID_B, 要約なし)
    //   4 message(user)）
    function replayRequest(): GenerateContentParameters {
      return {
        model: 'gpt-5',
        contents: [
          userText('hello'),
          content(
            'model',
            {
              thought: true,
              text: 'first thought',
              thoughtSignature: sig(LONG_ID_A),
            },
            {
              thought: true,
              text: 'second thought',
              thoughtSignature: sig(SHORT_ID),
            },
            { thought: true, thoughtSignature: sig(LONG_ID_B) },
          ),
          userText('continue'),
        ],
      };
    }

    // 【補足】期待値を組み立てる小さなヘルパーと、元の input（ORIGINAL_INPUT）の期待値。
    const message = (role: string, text: string) => ({
      type: 'message',
      role,
      content: text,
    });
    const reasoning = (id: string, ...summary: string[]) => ({
      type: 'reasoning',
      id,
      encrypted_content: `enc-${id}`,
      summary: summary.map((text) => ({ type: 'summary_text', text })),
    });

    const ORIGINAL_INPUT = [
      message('user', 'hello'),
      reasoning(LONG_ID_A, 'first thought'),
      reasoning(SHORT_ID, 'second thought'),
      reasoning(LONG_ID_B),
      message('user', 'continue'),
    ];

    // Only the two over-long ids are downgraded; the short reasoning item is
    // replayed untouched. The signature-only item has no summary to preserve
    // and is dropped rather than becoming an empty assistant message.
    // （ダウングレードされるのは長すぎる 2 つの id だけで、短い reasoning アイテムは手を加えずに再送する。
    // 署名だけのアイテムは残すべき要約が無いので、空の assistant メッセージにはせず削除する）
    const OVER_LONG_ONLY_INPUT = [
      message('user', 'hello'),
      message('assistant', 'first thought'),
      reasoning(SHORT_ID, 'second thought'),
      message('user', 'continue'),
    ];

    // 【補足】上限が不明（または暗号化拒否）のとき: すべての reasoning を要約メッセージに置換した期待値。
    const ALL_REASONING_INPUT = [
      message('user', 'hello'),
      message('assistant', 'first thought'),
      message('assistant', 'second thought'),
      message('user', 'continue'),
    ];

    /**
     * The shape a gateway returns: the upstream error JSON is embedded, quoted
     * and escaped, inside the proxy's own error message -- with a raw control
     * character spliced in, so `JSON.parse` on the whole body throws.
     *
     * 日本語
     * ゲートウェイが返す形: 上流のエラー JSON が、クォートとエスケープを施されてプロキシ自身のエラー
     * メッセージ内に埋め込まれている。さらに生の制御文字が差し込まれているので、ボディ全体に
     * `JSON.parse` を掛けると例外になる。
     * 【補足】例として LiteLLM プロキシの "litellm.BadRequestError: OpenAIException -" 形式を模している。
     */
    function proxiedBody(
      param: string,
      message: string,
      rawControlChar: string,
    ): string {
      const escaped = directBody(param, message).replace(/"/g, '\\"');
      return `{"error":{"message":"litellm.BadRequestError: OpenAIException -${rawControlChar}${escaped}","type":null,"param":null,"code":"400"}}`;
    }

    const NO_MAX_MESSAGE = "Invalid 'input[1].id': string too long.";

    // Queues a 400 per rejection body, then a success, and replays `request`:
    // resolves to the surfaced error, or undefined on success.
    // （拒否ボディごとに 400 応答を 1 つずつキューに積み、最後に成功応答を積んでから `request` を再送する。
    // 表面化したエラー、成功時は undefined で解決する）
    // 【補足】mockResolvedValueOnce は呼び出し 1 回分だけの戻り値を順番に積む（FIFO）。
    function replayAfter(rejections: string[], request = replayRequest()) {
      for (const body of rejections) {
        fetchMock.mockResolvedValueOnce(errorResponse(400, body));
      }
      fetchMock.mockResolvedValueOnce(okResponse(sseStream(DONE_R1)));
      return streamError(pipe(), request);
    }

    /**
     * The first request must go out exactly as it does today, and the retry
     * must differ from it in `input` and nothing else.
     *
     * 日本語
     * 最初のリクエストは現状とまったく同じ形で送られなければならず、リトライはそれと `input` だけが
     * 異なり、他は何も違ってはならない。
     */
    function expectRetryDiffersOnlyByInput(retryInput: unknown) {
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const first = sentBody(0);
      const second = sentBody(1);
      expect(first.input).toEqual(ORIGINAL_INPUT);
      expect(second.input).toEqual(retryInput);
      expect({ ...second, input: null }).toEqual({ ...first, input: null });
    }

    // 【補足】暗号化 reasoning の拒否（invalid_encrypted_content）。直接形式と、ゲートウェイが
    // SSE の data フレームで包んだ形式の 2 種類を用意する。
    const encryptedError = {
      error: {
        type: 'invalid_request_error',
        code: 'invalid_encrypted_content',
        message: 'The encrypted content could not be decrypted or parsed.',
      },
    };
    const encryptedBodies = [
      JSON.stringify(encryptedError),
      'data: ' +
        JSON.stringify({
          routify_response: {
            success: false,
            status: 400,
            error_detail: encryptedError,
          },
        }) +
        '\n\n',
    ];

    // 【補足】暗号化拒否から 1 回だけ回復し、全 reasoning を要約メッセージ化して再送すること。
    // structuredClone で取った元リクエストと比較し、呼び出し側のリクエストを書き換えないことも確認する。
    it.each(encryptedBodies)(
      'recovers once from rejected encrypted replay: %s',
      async (body) => {
        const request = replayRequest();
        const original = structuredClone(request);
        expect(await replayAfter([body], request)).toBeUndefined();
        expectRetryDiffersOnlyByInput(ALL_REASONING_INPUT);
        expect(request).toEqual(original);
      },
    );

    // 【補足】reasoning と隣接していない（別ターンの）tool call/result のペアは、暗号化拒否のリカバリでも
    // そのまま残ること。
    it('preserves tool call/result pairs when recovering encrypted replay', async () => {
      const request = replayRequest();
      request.contents = [
        ...(request.contents as Content[]),
        content('model', fnCall('lookup', { value: 1 }, 'call_1')),
        content('user', fnResponse('lookup', { output: 'found' }, 'call_1')),
      ];
      expect(await replayAfter([encryptedBodies[0]!], request)).toBeUndefined();
      const first = sentBody(0);
      const second = sentBody(1);
      expect(first.input.filter((i) => i.type === 'reasoning')).toHaveLength(3);
      expect(second.input.filter((i) => i.type === 'reasoning')).toHaveLength(
        0,
      );
      expect(second.input.slice(-2)).toEqual(first.input.slice(-2));
      expect(second.input.slice(-2).map((i) => i.type)).toEqual([
        'function_call',
        'function_call_output',
      ]);
    });

    // 【補足】リトライも拒否されたら、無限ループせず 2 回目のエラーをそのまま返すこと（fetch は 2 回だけ）。
    it('surfaces the second encrypted rejection without looping', async () => {
      fetchMock.mockResolvedValue(errorResponse(400, encryptedBodies[0]!));
      expect(await streamError(pipe(), replayRequest())).toMatchObject({
        status: 400,
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    // 【補足】リクエストに reasoning が無ければダウングレードしても何も変わらないので、リトライしないこと。
    it('does not retry encrypted rejection without reasoning in the request', async () => {
      fetchMock.mockResolvedValue(errorResponse(400, encryptedBodies[0]!));
      expect(await streamError(pipe(), textRequest('hello'))).toMatchObject({
        status: 400,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // ── RED behaviors ────────────────────────────────────────────────────
    // （── RED の挙動 ──）
    // 【推測】TDD の Red（修正前は失敗していたテスト）として書かれた、修正対象の振る舞い群。
    // 【補足】次の it.each は、拒否ボディの各バリエーション（上限あり/なし、プロキシ経由の生改行・タブ、
    // 別 param を名指しする上限、曖昧な上限、認証情報入り）ごとに、1 回だけリトライし、
    // そのリトライが input 以外まったく同じであることを検証する。

    it.each([
      [
        'downgrades every over-long reasoning id and retries when the endpoint reports a maximum',
        MAX_64_BODY,
        OVER_LONG_ONLY_INPUT,
      ],
      [
        'preserves replay recovery when the error body also contains credentials',
        directBody(
          'input[1].id',
          `${MAX_64_MESSAGE} https://review-user:review-secret@gateway.example`,
        ),
        OVER_LONG_ONLY_INPUT,
      ],
      [
        'downgrades every replayed reasoning item and retries when no maximum is reported',
        directBody('input[1].id', NO_MAX_MESSAGE),
        ALL_REASONING_INPUT,
      ],
      [
        'recovers when the rejection is nested in a proxied message carrying a raw newline',
        proxiedBody('input[1].id', MAX_64_MESSAGE, '\n'),
        OVER_LONG_ONLY_INPUT,
      ],
      [
        'recovers when the rejection is nested in a proxied message carrying a raw tab',
        proxiedBody('input[1].id', MAX_64_MESSAGE, '\t'),
        OVER_LONG_ONLY_INPUT,
      ],
      // The message names input[7].id but the rejected param is input[1].id --
      // trusting 64 here would keep replaying whichever ids happen to be
      // shorter than a limit that was never stated for this parameter.
      // （メッセージは input[7].id を名指ししているが、拒否された param は input[1].id。ここで 64 を
      // 信じると、この param については一度も述べられていない上限より、たまたま短い id を
      // 再送し続けることになる）
      [
        'treats a maximum reported against a different parameter as absent',
        directBody('input[1].id', MAX_64_MESSAGE.replace('[1]', '[7]')),
        ALL_REASONING_INPUT,
      ],
      [
        'treats a maximum reported against ambiguous parameters as absent',
        directBody(
          'input[1].id',
          "Invalid 'input[1].id' and 'input[3].id': strings too long. " +
            'Expected a string with maximum length 64.',
        ),
        ALL_REASONING_INPUT,
      ],
    ])('%s', async (_title, rejection, retryInput) => {
      expect(await replayAfter([rejection])).toBeUndefined();
      expectRetryDiffersOnlyByInput(retryInput);
    });

    // 【補足】サイズ上限（64,000 文字）は秘匿処理の「前」の生ボディで判定する。秘匿で縮めば上限内に
    // 収まる場合でも、分類・リトライはしないこと。
    it('does not retry an oversized rejection even when redaction would shrink it below the limit', async () => {
      const rejection = directBody(
        'input[1].id',
        `${MAX_64_MESSAGE} https://review-user:${'s'.repeat(1_000)}@gateway.example`,
      );

      const error = await replayAfter([rejection.padEnd(64_001, ' ')]);

      expect(error).toMatchObject({ status: 400 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sentBody(0).input).toEqual(ORIGINAL_INPUT);
    });

    // 【補足】リトライはちょうど 1 回。2 回目の拒否はそのまま（メッセージ・status を変えずに）表面化する。
    it('retries exactly once and surfaces the second rejection unchanged', async () => {
      const err = await replayAfter([
        MAX_64_BODY,
        directBody('input[1].id', `${MAX_64_MESSAGE} SECOND-ATTEMPT`),
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect((err as Error | undefined)?.message).toContain('SECOND-ATTEMPT');
      expect((err as { status?: number }).status).toBe(400);
    });

    it('does not recover a second time when the retry is itself rejected', async () => {
      // The bound has to be structural, not incidental: after the first
      // recovery the surviving short reasoning item sits at input[2], so a
      // rejection naming IT with a smaller maximum is one this classifier
      // would happily act on. An implementation that recovered from inside
      // its own retry would send a third request here.
      //
      // 日本語
      // この上限は偶然ではなく構造的でなければならない: 1 回目のリカバリ後、残った短い reasoning アイテムは
      // input[2] に位置するので、それを名指しして、より小さい上限を伝える拒否は、この分類器が喜んで
      // 対応してしまうものだ。自分のリトライの内側からさらにリカバリする実装だと、ここで 3 回目の
      // リクエストを送ってしまう。
      const err = await replayAfter([
        MAX_64_BODY,
        directBody(
          'input[2].id',
          "Invalid 'input[2].id': string too long. Expected a string with " +
            'maximum length 4, but got a string with length 8 instead.',
        ),
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect((err as { status?: number }).status).toBe(400);
      expect((err as Error).message).toContain('input[2].id');
      expect(sentBody(1).input).toEqual(OVER_LONG_ONLY_INPUT);
    });

    // ── Controls: every one of these must NOT retry ──────────────────────
    // （── 対照群: 以下はどれもリトライしてはならない ──）
    // 【補足】次の it.each は、responses-reasoning-rejection.test.ts の分類器の否定ケースを
    // パイプライン経由でも確認するもの。リトライせず（fetch 1 回）、元のエラーと status を返すこと。

    // 【補足】エンドポイントが長い id を受理するなら、送信は 1 回だけで input も元のまま。
    it('control: sends one request when the endpoint accepts the long ids', async () => {
      expect(await replayAfter([])).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sentBody(0).input).toEqual(ORIGINAL_INPUT);
    });

    it.each([
      [
        'an unrelated 400',
        400,
        JSON.stringify({
          error: {
            message: 'Unsupported model',
            param: 'model',
            code: 'model_not_found',
          },
        }),
      ],
      ['a matching body under 500', 500, MAX_64_BODY],
      ['a matching body under 429', 429, MAX_64_BODY],
      ['a malformed body', 400, '<html><body>Bad Gateway</body></html>'],
      [
        'a primitive JSON body',
        400,
        JSON.stringify('string_above_max_length on input[1].id'),
      ],
      [
        'an array JSON body',
        400,
        JSON.stringify([
          {
            message: MAX_64_MESSAGE,
            param: 'input[1].id',
            code: 'string_above_max_length',
          },
        ]),
      ],
      [
        'split code and param across objects',
        400,
        JSON.stringify({
          error: { code: 'string_above_max_length', message: MAX_64_MESSAGE },
          detail: { param: 'input[1].id' },
        }),
      ],
      [
        'duplicate relevant keys',
        400,
        '{"error":{"code":"string_above_max_length","code":"other","param":"input[1].id","message":"' +
          MAX_64_MESSAGE +
          '"}}',
      ],
      [
        'prose-only mention of the rejection',
        400,
        JSON.stringify({
          error: {
            message: `upstream reported string_above_max_length for input[1].id`,
            code: '400',
          },
        }),
      ],
      [
        'a negative item index',
        400,
        directBody('input[-1].id', "Invalid 'input[-1].id': string too long."),
      ],
      [
        'an unsafe item index',
        400,
        directBody(
          'input[99999999999999999999].id',
          "Invalid 'input[99999999999999999999].id': string too long.",
        ),
      ],
      [
        'a named item that is not a reasoning item',
        400,
        directBody('input[0].id', MAX_64_MESSAGE.replace('[1]', '[0]')),
      ],
      [
        'a named reasoning id within the reported maximum',
        400,
        directBody(
          'input[2].id',
          "Invalid 'input[2].id': string too long. Expected a string with " +
            'maximum length 64, but got a string with length 8 instead.',
        ),
      ],
      [
        'a matching object quoted inside an unrelated debug field',
        400,
        JSON.stringify({
          error: {
            message: 'Unsupported model',
            param: 'model',
            code: 'model_not_found',
          },
          debug: `example: ${MAX_64_BODY}`,
        }),
      ],
      [
        'trailing non-whitespace after the top-level object',
        400,
        `${MAX_64_BODY} trailing`,
      ],
      [
        'an unterminated string tail after a matching object',
        400,
        `{"error":{"message":"${MAX_64_MESSAGE}","param":"input[1].id",` +
          '"code":"string_above_max_length"},"tail":"oops',
      ],
      [
        'an unknown backslash escape in the rejection fields',
        400,
        '{"error":{"message":"Invalid \'input[1]\\.id\': string too long. ' +
          'Expected a string with maximum length 64, but got a string with ' +
          'length 83 instead.","param":"input[1]\\.id",' +
          '"code":"string_above_max_length"}}',
      ],
      [
        'a raw newline inside an unrelated top-level field',
        400,
        `{"error":{"message":"${MAX_64_MESSAGE}","param":"input[1].id",` +
          '"code":"string_above_max_length"},"debug":"first\nsecond"}',
      ],
      [
        'a raw NUL inside the recognized error message',
        400,
        `{"error":{"message":"${MAX_64_MESSAGE}\u0000","param":"input[1].id",` +
          '"code":"string_above_max_length"}}',
      ],
      [
        'a vertical tab after the top-level object',
        400,
        `${MAX_64_BODY}\u000b`,
      ],
      ['a form feed after the top-level object', 400, `${MAX_64_BODY}\u000c`],
      [
        'a no-break space after the top-level object',
        400,
        `${MAX_64_BODY}\u00a0`,
      ],
    ])('control: does not retry on %s', async (_label, status, body) => {
      fetchMock.mockResolvedValueOnce(errorResponse(status as number, body));
      const err = await replayAfter([]);
      expect(err).toBeInstanceOf(Error);
      expect((err as { status?: number }).status).toBe(status);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sentBody(0).input).toEqual(ORIGINAL_INPUT);
    });
  });

  // 【補足】非 2xx 応答のエラーボディ読み取りに時間・サイズの上限を設ける挙動の検証。
  // ここはフェイクタイマーではなく実時間で動かし、withRealDeadline() で「終わらない」ことを検出する。
  describe('non-2xx error body bounds', () => {
    // Resolves with the sentinel when `pending` has not settled inside
    // `ms` of REAL time, so an unbounded wait fails as an assertion instead
    // of hanging the file until the runner's own timeout.
    // （`pending` が「実時間」で `ms` 以内に確定しなければ番兵値で解決する。これにより、上限の無い待機は
    // テストランナー自身のタイムアウトまでファイルをハングさせるのではなく、アサーション失敗になる）
    // 【補足】Promise.race で先に確定した方を採用する。t.unref() はこのタイマーだけが残っていても
    // Node.js プロセスの終了を妨げないようにする（`?.` はメソッドが無い環境では呼ばない、の意）。
    const UNBOUNDED = 'UNBOUNDED';
    function withRealDeadline<T>(
      pending: Promise<T>,
      ms = 2000,
    ): Promise<T | typeof UNBOUNDED> {
      return Promise.race([
        pending,
        new Promise<typeof UNBOUNDED>((resolve) => {
          const t = setTimeout(() => resolve(UNBOUNDED), ms);
          t.unref?.();
        }),
      ]);
    }

    // 【補足】undici が中断時に投げるのと同じ name='AbortError' の Error を作る。
    function abortError() {
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      return abortErr;
    }

    /**
     * A 503 whose body flushes one chunk and then never produces another -- a
     * proxy that has committed its status line and stalled. Pending reads
     * reject with AbortError once the request's signal fires, matching what
     * undici does to an in-flight body when the request is aborted. `text`
     * stands in for the response's text().
     *
     * 日本語
     * ボディを 1 チャンクだけ送ってから二度と次を送らない 503 — ステータス行を確定させた後に停止した
     * プロキシを表す。保留中の read は、リクエストのシグナルが発火すると AbortError で reject する。
     * これは、リクエストが中断されたときに undici が送信途中のボディに対して行う動作と同じ。
     * `text` は応答の text() の代役。
     */
    function stalled503(init: RequestInit, text: () => Promise<string>) {
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"error":{"message":"'));
          init.signal?.addEventListener(
            'abort',
            () => {
              try {
                controller.error(abortError());
              } catch {
                // Already closed or errored.
                // （既に閉じているかエラー状態）
              }
            },
            { once: true },
          );
        },
        cancel() {
          cancelled = true;
        },
      });
      const response = { ...errorResponse(503, ''), body: stream, text };
      return { response, wasCancelled: () => cancelled };
    }

    it('bounds a stalled non-2xx error body with a retryable ETIMEDOUT', async () => {
      // The connect timer is cleared once headers arrive, so a proxy that
      // flushes `503` and then stalls its body left the old
      // `await response.text()` waiting with no bound at all.
      // （接続タイマーはヘッダー到着時に解除されるので、`503` を送ってからボディを停止させるプロキシに
      // 対しては、旧実装の `await response.text()` が何の上限もなく待ち続けていた）
      let fetchSignal: AbortSignal | undefined;
      let stalled!: ReturnType<typeof stalled503>;
      fetchMock.mockImplementation((_url: string, init: RequestInit) => {
        fetchSignal = init.signal ?? undefined;
        // A real stalled body stalls `text()` too.
        // （本物の停止したボディは `text()` も停止させる）
        stalled = stalled503(init, () => new Promise<string>(() => {}));
        return Promise.resolve(stalled.response);
      });

      const outcome = await withRealDeadline(
        connectError(pipe({ timeout: 100 })),
      );

      expect(outcome).not.toBe(UNBOUNDED);
      expect(outcome).toBeInstanceOf(ErrorBodyTimeoutError);
      // Retry-classifiable, like every other transport bound on this wire.
      // （この送信形式の他の通信上限と同じく、リトライ可能と分類できる）
      expect(outcome).toMatchObject({ code: 'ETIMEDOUT' });
      expect((outcome as Error).message).toMatch(/error response body/i);
      expect((outcome as Error).message).toContain('503');
      // The abandoned body and the underlying request are both released.
      // （放棄したボディ（cancel）と、その元のリクエスト（abort）の両方が解放される）
      expect(stalled.wasCancelled()).toBe(true);
      expect(fetchSignal?.aborted).toBe(true);
    }, 15000);

    it('preserves caller AbortError semantics while a non-2xx body is read', async () => {
      // `.catch(() => "")` around the body read swallowed the caller's
      // cancellation and reported an ordinary status-503 failure instead.
      // （ボディ読み取りを `.catch(() => "")` で包んでいたため、呼び出し側のキャンセルが握りつぶされ、
      // 代わりに通常の status 503 の失敗として報告されていた）
      const caller = new AbortController();
      fetchMock.mockImplementation((_url: string, init: RequestInit) =>
        Promise.resolve(
          stalled503(
            init,
            () =>
              new Promise<string>((_resolve, reject) => {
                init.signal?.addEventListener(
                  'abort',
                  () => reject(abortError()),
                  { once: true },
                );
              }),
          ).response,
        ),
      );

      const pending = connectError(
        // Long enough that only the caller's abort can end this.
        // （十分長いので、これを終わらせられるのは呼び出し側の中断だけ）
        pipe({ timeout: 30_000 }),
        caller.signal,
      );
      const abortTimer = setTimeout(() => caller.abort(), 20);
      abortTimer.unref?.();

      const outcome = await withRealDeadline(pending);

      expect(outcome).not.toBe(UNBOUNDED);
      expect((outcome as Error).name).toBe('AbortError');
      // Not transformed into an HTTP status failure.
      // （HTTP ステータスの失敗に変換されていないこと）
      expect((outcome as { status?: number }).status).toBeUndefined();
      expect((outcome as Error).message).not.toContain('503');
    }, 15000);

    it('control: a complete streamed error body still classifies for replay recovery', async () => {
      // Bounding the read must not cost the classifier the bytes it needs:
      // the whole body, delivered in chunks, has to arrive intact.
      // （読み取りに上限を設けても、分類器が必要とするバイトを失ってはならない: チャンクで届いた
      // ボディ全体が欠けることなく揃う必要がある）
      fetchMock.mockResolvedValueOnce({
        ...errorResponse(400, MAX_64_BODY),
        body: byteStream(MAX_64_BODY, 7),
      });
      fetchMock.mockResolvedValueOnce(okResponse(sseStream(DONE_R1)));

      const thoughtSignature = JSON.stringify({
        id: `rs_${'a'.repeat(80)}`,
        encrypted_content: 'enc',
      });
      await streamed(pipe(), {
        model: 'gpt-5',
        contents: [
          userText('hello'),
          content('model', {
            thought: true,
            text: 'a thought',
            thoughtSignature,
          }),
          userText('continue'),
        ],
      });

      // The rejection was read in full and acted on: one retry went out.
      // （拒否ボディは完全に読まれて対応された: リトライが 1 回送られた）
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('control: an oversized error body fails closed instead of being classified from a prefix', async () => {
      // A body whose first 64,000 characters happen to be a complete,
      // classifiable object must NOT license a replay recovery -- acting on a
      // truncated body is acting on evidence we do not have.
      // （先頭 64,000 文字がたまたま完全で分類可能なオブジェクトになっているボディでも、再送リカバリを
      // 許してはならない — 切り詰めたボディに基づいて動くのは、持っていない証拠に基づいて動くことだ）
      const oversized = `${MAX_64_BODY}${' '.repeat(70_000)}`;
      fetchMock.mockResolvedValueOnce({
        ...errorResponse(400, oversized),
        body: byteStream(oversized),
      });
      fetchMock.mockResolvedValueOnce(okResponse(sseStream([])));

      const err = await connectError();

      expect((err as { status?: number }).status).toBe(400);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      // The surfaced excerpt stays short whatever the body's size.
      // （表面化する抜粋は、ボディのサイズに関わらず短いまま）
      expect((err as Error).message.length).toBeLessThan(700);
    });
  });

  // 【補足】200 応答の Content-Type が SSE（text/event-stream）であることを確認するガードの検証。
  describe('SSE content-type guard', () => {
    // Valid NDJSON: bare JSON objects, one per line, with no SSE framing --
    // exactly what these media types promise and what the reader, which only
    // understands `event:`/`data:` lines, silently turns into zero candidates.
    // （正しい NDJSON: SSE の枠組みを持たない素の JSON オブジェクトを 1 行に 1 つ。これらのメディアタイプが
    // 約束するのはまさにこの形で、`event:`/`data:` 行しか理解しないリーダーはこれを黙って候補 0 件にしてしまう）
    const NDJSON_LINES = [
      JSON.stringify({ type: 'response.output_text.delta', delta: 'hi' }),
      JSON.stringify({
        type: 'response.completed',
        response: { id: 'r1', status: 'completed' },
      }),
    ];

    it.each(['application/x-ndjson', 'application/stream+json'])(
      'rejects %s, which the SSE reader cannot parse',
      async (contentType) => {
        fetchMock.mockResolvedValue(
          okResponse(sseStream(NDJSON_LINES), contentType),
        );
        await expect(streamed()).rejects.toThrow(/non-SSE content-type/);
      },
    );

    // A response that declares nothing is not a response that declares SSE:
    // the same NDJSON body the labelled cases reject was accepted whenever
    // the header was simply absent, and framed into zero candidates.
    // （何も宣言しない応答は SSE を宣言した応答ではない: ラベル付きのケースで拒否される同じ NDJSON
    // ボディが、ヘッダーが単に無いだけで受け入れられ、候補 0 件に組み立てられていた）
    it('rejects a 200 response that declares no content-type at all', async () => {
      fetchMock.mockResolvedValue(okResponse(sseStream(NDJSON_LINES), null));
      await expect(streamed()).rejects.toThrow(/non-SSE content-type/);
    });

    // 【補足】対照: MIME タイプは大文字小文字を区別せず、`; charset=...` などのパラメータ付きでも受け入れる。
    it('control: accepts text/event-stream case-insensitively and with parameters', async () => {
      fetchMock.mockResolvedValue(
        okResponse(
          sseStream([...deltaEvent('hi'), ...DONE_R1]),
          'Text/Event-Stream; charset=utf-8',
        ),
      );
      const chunks = await streamed();
      expect(chunks[0]?.candidates?.[0]?.content?.parts).toEqual([
        { text: 'hi' },
      ]);
    });
  });

  // A per-send `request.config` carries the caller's own sampling and thinking
  // decisions. The sibling Chat wire honors both (pipeline.ts:
  // addParameterIfDefined's request fallback, and buildReasoningConfig's
  // includeThoughts:false opt-out); this wire dropped them on the floor, so
  // the same call produced a different body depending only on which wire it
  // took.
  //
  // 日本語
  // 送信ごとの `request.config` は、呼び出し側自身のサンプリングと思考（thinking）に関する判断を運ぶ。
  // 兄弟の Chat 送信形式は両方を尊重している（pipeline.ts の addParameterIfDefined のリクエスト側
  // フォールバックと、buildReasoningConfig の includeThoughts:false によるオプトアウト）が、この送信形式は
  // それらを捨てていた。そのため同じ呼び出しでも、どちらの送信形式を通るかだけで異なるボディになっていた。
  describe('request-scoped controls', () => {
    // 【補足】requestWith は config 付きリクエストを作る。optOut は思考を明示的に無効化する
    // （includeThoughts:false）、budget は includeThoughts を指定しない thinkingConfig の例。
    // NonNullable<T> は T から null/undefined を除いた型。
    const requestWith = (
      config: NonNullable<GenerateContentParameters['config']>,
    ) => ({ ...textRequest('hi'), config });
    const optOut = () =>
      requestWith({ thinkingConfig: { includeThoughts: false } });
    const budget = () =>
      requestWith({ thinkingConfig: { thinkingBudget: 1024 } });
    const OFF = { reasoning: undefined, include: undefined };
    const ENCRYPTED = ['reasoning.encrypted_content'];

    it.each<BodyCase>([
      // 0 is a meaningful temperature, not an absent one; max-token
      // reconciliation is untouched by this.
      // （0 は「無い」ではなく意味のある temperature の値。最大トークンの調整はこれの影響を受けない）
      [
        'honors request temperature and topP when samplingParams omits those keys',
        { samplingParams: { max_tokens: 321 } },
        { temperature: 0, top_p: 0.25, max_output_tokens: 321 },
        requestWith({ temperature: 0, topP: 0.25 }),
      ],
      [
        'control: honors request temperature and topP when there are no samplingParams at all',
        {},
        { temperature: 0.7, top_p: 0.9 },
        requestWith({ temperature: 0.7, topP: 0.9 }),
      ],
      [
        'control: an explicit samplingParams value still wins over the request value',
        { samplingParams: { temperature: 0.9, top_p: 0.1 } },
        { temperature: 0.9, top_p: 0.1 },
        requestWith({ temperature: 0, topP: 0.25 }),
      ],
      // The encrypted-reasoning include exists only to round-trip reasoning;
      // it must go with it.
      // （暗号化推論の include は推論の往復のためだけに存在するので、推論と一緒に外さなければならない）
      [
        'suppresses reasoning and include when the request opts out with includeThoughts:false',
        { reasoning: { effort: 'high' } },
        OFF,
        optOut(),
      ],
      [
        'suppresses a legacy extra_body.enable_thinking when the request opts out',
        { extra_body: { enable_thinking: true } },
        { ...OFF, enable_thinking: undefined },
        optOut(),
      ],
      // The opt-out has to survive the whole build, not just buildReasoning():
      // leaving `reasoning`/`include` off the request literal is exactly what
      // makes the fill-only extra_body merge eligible to put them back, so a
      // configured extra_body silently re-enabled thinking on the wire.
      // （オプトアウトは buildReasoning() だけでなく組み立て全体で生き残らなければならない: `reasoning`/
      // `include` をリクエストのリテラルから外すことこそが、空きを埋めるだけの extra_body マージに
      // それらを戻す余地を与えてしまうので、設定された extra_body が送信上で黙って思考を再有効化していた）
      [
        'does not let extra_body reintroduce reasoning or include when the request opts out',
        {
          reasoning: { effort: 'high' },
          extra_body: {
            reasoning: { effort: 'low' },
            include: ['reasoning.encrypted_content'],
          },
        },
        OFF,
        optOut(),
      ],
      [
        'control: extra_body still fills reasoning and include when the request does not opt out',
        {
          extra_body: {
            reasoning: { effort: 'low' },
            include: ['reasoning.encrypted_content'],
          },
        },
        { reasoning: { effort: 'low' }, include: ENCRYPTED },
        budget(),
      ],
      [
        'control: a generated reasoning still outranks extra_body when the request does not opt out',
        {
          reasoning: { effort: 'high' },
          extra_body: { reasoning: { effort: 'low' }, include: ['ignored'] },
        },
        { reasoning: { effort: 'high', summary: 'auto' }, include: ENCRYPTED },
        budget(),
      ],
      [
        'control: a request opt-out leaves unrelated extra_body keys alone',
        {
          reasoning: { effort: 'high' },
          extra_body: { service_tier: 'priority' },
        },
        { ...OFF, service_tier: 'priority' },
        optOut(),
      ],
      [
        'control: a thinkingConfig without includeThoughts leaves configured reasoning intact',
        { reasoning: { effort: 'high' } },
        { reasoning: { effort: 'high', summary: 'auto' }, include: ENCRYPTED },
        budget(),
      ],
    ])('%s', expectBody);
  });

  // 【補足】URL のパスプレフィックス保持、モデル能力（capabilities）に基づく effort の丸め込み、
  // DashScope（Qwen）向けの互換調整（thinking_budget 除去・tool_choice の格下げ）、OSS ヘッダー、
  // SSE コメント行の扱いを検証するテスト群。
  describe('Responses API path-prefix routing, capability-driven effort clamping, OSS header, and SSE comments', () => {
    // 【補足】captureNext は、本物の Response を返す fetch モックを差し込み、各呼び出しの URL・ボディ・
    // ヘッダーを calls 配列に記録する。requiredToolReq はツール呼び出しを強制（mode: ANY）するリクエスト。
    const captureNext = (events = DONE) => {
      const calls: Array<{
        url: string;
        body: Record<string, unknown>;
        headers: Record<string, string>;
      }> = [];
      const mockFetch = vi.fn().mockImplementation((url, init) => {
        calls.push({
          url: String(url),
          body: JSON.parse(String(init.body)) as Record<string, unknown>,
          headers: init.headers as Record<string, string>,
        });
        return Promise.resolve(
          new Response(sseStream(events), {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
        );
      });
      buildRuntimeFetchOptionsMock.mockReturnValue({ fetch: mockFetch });
      return calls;
    };

    const requiredToolReq = (model: string) => ({
      model,
      contents: [userText('use a tool')],
      config: {
        tools: [
          {
            functionDeclarations: [{ name: 'read_file', description: 'read' }],
          },
        ],
        toolConfig: {
          functionCallingConfig: { mode: FunctionCallingConfigMode.ANY },
        },
      },
    });

    // 【補足】baseUrl の途中にあるパス（/gateway/compatible-mode）は残し、末尾の /v1 だけを外して
    // /v1/responses を付けること。
    it('preserves /compatible-mode prefix when constructing /v1/responses URL', async () => {
      expect(
        normalizeOpenAiWireBaseUrl(
          'https://proxy.example.com/gateway/compatible-mode/v1',
        ),
      ).toBe('https://proxy.example.com/gateway/compatible-mode');

      const calls = captureNext([...deltaEvent('ok'), ...DONE]);
      const pipeline = new ResponsesPipeline(
        makeGeneratorConfig({
          model: 'company-alias',
          baseUrl: 'https://proxy.example.com/gateway/compatible-mode/v1',
        }),
        makeCliConfig(),
      );
      await drain(pipeline.executeStream(textRequest('hi'), 'p1'));
      expect(calls[0]?.url).toBe(
        'https://proxy.example.com/gateway/compatible-mode/v1/responses',
      );
    });

    // 【補足】モデルが宣言した efforts（low/medium/xhigh）に無い値は、宣言済みの段階に丸め込む
    // （high/max → xhigh）。あわせて DashScope 上の Qwen では thinking_budget を送らず、
    // tool_choice: required を auto に格下げすることを検証する。
    it.each([
      ['high', 'xhigh'],
      ['max', 'xhigh'],
      ['medium', 'medium'],
      ['low', 'low'],
    ] as const)(
      'clamps reasoning.effort %s -> %s via declared capabilities, strips thinking_budget, and downgrades tool_choice for Qwen on DashScope',
      async (requested, expected) => {
        const calls = captureNext();
        const cliConfig = makeCliConfig();
        cliConfig.getResolvedModelConfig = vi.fn().mockReturnValue({
          capabilities: {
            reasoning: {
              profile: 'openai-reasoning',
              efforts: ['low', 'medium', 'xhigh'],
              defaultEffort: 'medium',
            },
          },
        });
        const pipeline = new ResponsesPipeline(
          makeGeneratorConfig({
            model: 'qwen3.8-omni-flash',
            authType: 'openai-responses' as ContentGeneratorConfig['authType'],
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            reasoning: { effort: requested },
            extra_body: { thinking_budget: 4096 },
          }),
          cliConfig,
        );
        await drain(
          pipeline.executeStream(requiredToolReq('qwen3.8-omni-flash'), 'p1'),
        );
        expect(calls[0]?.body).toMatchObject({
          reasoning: { effort: expected, summary: 'auto' },
          tool_choice: 'auto',
          store: false,
        });
        expect(calls[0]?.body['thinking_budget']).toBeUndefined();
      },
    );

    // 【補足】capabilities に profile が無い宣言では、effort の段階付け直し（丸め込み）を行わないこと。
    it('does not re-tier reasoning.effort for profile-less declared capabilities', async () => {
      const calls = captureNext();
      const cliConfig = makeCliConfig();
      cliConfig.getResolvedModelConfig = vi.fn().mockReturnValue({
        capabilities: {
          reasoning: {
            thinking: true,
            disableField: 'reasoning_effort',
            efforts: ['low', 'medium', 'xhigh'],
            defaultEffort: 'medium',
          },
        },
      });
      const pipeline = new ResponsesPipeline(
        makeGeneratorConfig({
          model: 'custom-declared-model',
          authType: 'openai-responses' as ContentGeneratorConfig['authType'],
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          reasoning: { effort: 'high' },
        }),
        cliConfig,
      );
      await drain(pipeline.executeStream(textRequest('hi'), 'p1'));
      expect(calls[0]?.body['reasoning']).toEqual({
        effort: 'high',
        summary: 'auto',
      });
    });

    // 【補足】DashScope 上でも Qwen 以外のモデルなら tool_choice: required を維持すること。また
    // thinking_budget は reasoning の有無に関わらず常に送信ボディから除去されること。
    it('keeps tool_choice required for non-Qwen models on DashScope gateways and strips thinking_budget even with reasoning off', async () => {
      const calls = captureNext();
      const nonQwen = new ResponsesPipeline(
        makeGeneratorConfig({
          model: 'gpt-5',
          authType: 'openai-responses' as ContentGeneratorConfig['authType'],
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          reasoning: { effort: 'high' },
          extra_body: { thinking_budget: 2048 },
        }),
        makeCliConfig(),
      );
      await drain(nonQwen.executeStream(requiredToolReq('gpt-5'), 'p1'));
      expect(calls[0]?.body['tool_choice']).toBe('required');
      expect(calls[0]?.body['thinking_budget']).toBeUndefined();

      const noReasoning = new ResponsesPipeline(
        makeGeneratorConfig({
          model: 'qwen3.8-omni-flash',
          reasoning: false,
          extra_body: { thinking_budget: 2048 },
        }),
        makeCliConfig(),
      );
      await drain(noReasoning.executeStream(textRequest('hi'), 'p2'));
      expect(calls[1]?.body['reasoning']).toBeUndefined();
      expect(calls[1]?.body['thinking_budget']).toBeUndefined();
    });

    // 【補足】toggleOnly（on/off だけで effort 指定の無い）推論モデルについて、tool_choice=required を
    // auto に格下げするのは「思考が有効なとき」か「思考が必須（canDisable: false）のとき」だけであることを、
    // 5 つの設定パターン（未指定/明示 on/旧 enable_thinking/明示 off/必須）で順に検証する。
    // 【推測】思考モードと強制ツール呼び出しを同時に受け付けないエンドポイントへの互換対応。
    it('downgrades tool_choice=required only when toggle-only reasoning is enabled or thinking is mandatory', async () => {
      const calls = captureNext();
      const toggleCli = makeCliConfig();
      toggleCli.getResolvedModelConfig = vi.fn().mockReturnValue({
        capabilities: {
          reasoning: {
            thinking: true,
            toggleOnly: true,
            disableField: 'enable_thinking',
          },
        },
      });
      const baseToggleCfg = {
        model: 'qwen3-vl-plus',
        authType: 'openai-responses' as ContentGeneratorConfig['authType'],
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      };

      // No reasoning signal on the wire -> keep tool_choice='required'.
      // （送信上に推論のシグナルが無い -> tool_choice='required' を維持）
      const toggleUnsetPipeline = new ResponsesPipeline(
        makeGeneratorConfig(baseToggleCfg),
        toggleCli,
      );
      await drain(
        toggleUnsetPipeline.executeStream(
          requiredToolReq('qwen3-vl-plus'),
          'p1',
        ),
      );
      expect(calls[0]?.body['reasoning']).toBeUndefined();
      expect(calls[0]?.body['tool_choice']).toBe('required');

      // Explicit toggle-on (`reasoning: {}`) -> downgrade even though reasoning
      // has no effort field on the wire.
      // （明示的な on（`reasoning: {}`）-> 送信上の reasoning に effort フィールドが無くても格下げする）
      const toggleOnPipeline = new ResponsesPipeline(
        makeGeneratorConfig({ ...baseToggleCfg, reasoning: {} }),
        toggleCli,
      );
      await drain(
        toggleOnPipeline.executeStream(requiredToolReq('qwen3-vl-plus'), 'p2'),
      );
      expect(calls[1]?.body['reasoning']).toBeUndefined();
      expect(calls[1]?.body['tool_choice']).toBe('auto');

      // Legacy extra_body.enable_thinking=true -> translates to reasoning.effort
      // and downgrades tool_choice.
      // （旧来の extra_body.enable_thinking=true -> reasoning.effort に変換され、tool_choice も格下げする）
      const toggleLegacyPipeline = new ResponsesPipeline(
        makeGeneratorConfig({
          ...baseToggleCfg,
          extra_body: { enable_thinking: true },
        }),
        toggleCli,
      );
      await drain(
        toggleLegacyPipeline.executeStream(
          requiredToolReq('qwen3-vl-plus'),
          'p3',
        ),
      );
      expect(calls[2]?.body['reasoning']).toEqual({
        effort: 'medium',
        summary: 'auto',
      });
      expect(calls[2]?.body['tool_choice']).toBe('auto');

      // Explicit opt-out (`reasoning: false`) -> keep tool_choice='required'.
      // （明示的なオプトアウト（`reasoning: false`）-> tool_choice='required' を維持）
      const toggleOffPipeline = new ResponsesPipeline(
        makeGeneratorConfig({ ...baseToggleCfg, reasoning: false }),
        toggleCli,
      );
      await drain(
        toggleOffPipeline.executeStream(requiredToolReq('qwen3-vl-plus'), 'p4'),
      );
      expect(calls[3]?.body['tool_choice']).toBe('required');

      // Mandatory-thinking model (`canDisable: false`) -> always downgrades
      // even when reasoning=false and reasoning field is omitted.
      // （思考が必須のモデル（`canDisable: false`）-> reasoning=false で reasoning フィールドが省略されても、
      // 常に格下げする）
      const mandatoryCli = makeCliConfig();
      mandatoryCli.getResolvedModelConfig = vi.fn().mockReturnValue({
        capabilities: {
          reasoning: {
            thinking: true,
            toggleOnly: true,
            canDisable: false,
            disableField: 'enable_thinking',
          },
        },
      });
      const mandatoryPipeline = new ResponsesPipeline(
        makeGeneratorConfig({
          model: 'qwq-plus',
          authType: 'openai-responses' as ContentGeneratorConfig['authType'],
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          reasoning: false,
        }),
        mandatoryCli,
      );
      await drain(
        mandatoryPipeline.executeStream(requiredToolReq('qwq-plus'), 'p5'),
      );
      expect(calls[4]?.body['reasoning']).toBeUndefined();
      expect(calls[4]?.body['tool_choice']).toBe('auto');
    });

    // 【補足】DashScope 独自ヘッダー x-dashscope-ossresourceresolve（oss:// URI のリソース解決を有効化）を
    // 付けるのは DashScope 宛てで、omni が有効か、入力に oss:// URI が含まれるときだけ。OpenAI 宛てには
    // oss:// があっても付けない。ヘッダー名は小文字で送られることも確認する。
    it.each([
      [
        'DashScope + omni',
        'https://dashscope.aliyuncs.com/compatible-mode/v1',
        true,
        undefined,
        'enable',
      ],
      [
        'DashScope + oss://',
        'https://dashscope.aliyuncs.com/compatible-mode/v1',
        false,
        'oss://bucket/clip.mp4',
        'enable',
      ],
      [
        'OpenAI + oss://',
        'https://api.openai.com/v1',
        false,
        'oss://bucket/frame.jpg',
        undefined,
      ],
    ] as const)(
      'gates lowercase x-dashscope-ossresourceresolve for %s',
      async (_label, baseUrl, omniEnabled, ossUri, expectedHeader) => {
        const calls = captureNext();
        const cliConfig = omniEnabled
          ? ({
              ...makeCliConfig(),
              isOmniEnabled: () => true,
            } as unknown as Config)
          : makeCliConfig();
        const model = baseUrl.includes('openai')
          ? 'gpt-5'
          : 'qwen3.8-omni-flash';
        const req = ossUri
          ? {
              model,
              contents: [
                content('user', {
                  fileData: {
                    mimeType: ossUri.endsWith('.mp4')
                      ? 'video/mp4'
                      : 'image/jpeg',
                    fileUri: ossUri,
                  },
                }),
              ],
            }
          : textRequest('hi');
        const pipeline = new ResponsesPipeline(
          makeGeneratorConfig({
            model,
            baseUrl,
            modalities: { image: true, audio: true, video: true },
          }),
          cliConfig,
        );
        await drain(pipeline.executeStream(req, 'p1'));
        expect(calls[0]?.headers['x-dashscope-ossresourceresolve']).toBe(
          expectedHeader,
        );
      },
    );

    // 【補足】ツール結果（functionResponse の parts）内の oss:// URI も検出してヘッダーを付けること、
    // および customHeaders で明示した値（disable）が自動付与より優先されることを検証する。
    it('detects oss:// URIs inside function_call_output and preserves explicit customHeaders OSS override', async () => {
      const calls = captureNext();
      const toolOssReq = {
        model: 'qwen3.8-omni-flash',
        contents: [
          content('model', fnCall('read_file', { path: 'a.jpg' }, 'call_oss')),
          content('user', {
            functionResponse: {
              id: 'call_oss',
              name: 'read_file',
              response: { output: 'Loaded' },
              parts: [
                {
                  fileData: {
                    mimeType: 'image/jpeg',
                    fileUri: 'oss://bucket/tool-frame.jpg',
                  },
                },
              ],
            },
          }),
        ],
      };

      const defaultOssPipeline = new ResponsesPipeline(
        makeGeneratorConfig({
          model: 'qwen3.8-omni-flash',
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          modalities: { image: true },
        }),
        makeCliConfig(),
      );
      await drain(defaultOssPipeline.executeStream(toolOssReq, 'p1'));
      expect(calls[0]?.headers['x-dashscope-ossresourceresolve']).toBe(
        'enable',
      );

      const customOverridePipeline = new ResponsesPipeline(
        makeGeneratorConfig({
          model: 'qwen3.8-omni-flash',
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          modalities: { image: true },
          customHeaders: { 'X-DashScope-OssResourceResolve': 'disable' },
        }),
        makeCliConfig(),
      );
      await drain(customOverridePipeline.executeStream(toolOssReq, 'p2'));
      expect(calls[1]?.headers['x-dashscope-ossresourceresolve']).toBe(
        'disable',
      );
    });

    // 【補足】SSE では `:` で始まる行はコメント（無視すべき行）。一部ゲートウェイが挟む
    // `:HTTP_STATUS/200` を無視し、改行が CRLF（\r\n）でも正しくフレームを区切れること。
    // reasoning_text.delta は thought: true のパートに変換される。
    it('ignores SSE :HTTP_STATUS/200 comment lines and handles CRLF framing', async () => {
      const rawSse = [
        ':HTTP_STATUS/200',
        'event: response.reasoning_text.delta',
        'data: {"type":"response.reasoning_text.delta","output_index":0,"delta":"plan"}',
        '',
        ':HTTP_STATUS/200',
        'event: response.output_text.delta',
        'data: {"type":"response.output_text.delta","output_index":1,"delta":"answer"}',
        '',
        'event: response.completed',
        'data: {"type":"response.completed","response":{"id":"r_plain","status":"completed"}}',
        '',
      ].join('\r\n');
      buildRuntimeFetchOptionsMock.mockReturnValue({
        fetch: vi.fn().mockResolvedValue(
          new Response(byteStream(rawSse), {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          }),
        ),
      });
      const pipeline = new ResponsesPipeline(
        makeGeneratorConfig({ model: 'qwen3.8-omni-flash' }),
        makeCliConfig(),
      );
      const chunks = await collect(
        pipeline.executeStream(textRequest('hi'), 'p1'),
      );
      expect(
        chunks.flatMap((c) => c.candidates?.[0]?.content?.parts ?? []),
      ).toEqual([{ text: 'plan', thought: true }, { text: 'answer' }]);
    });
  });
});
