/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: subscription-content-generator.ts の createSubscriptionContentGenerator()
// （Qwen Subscription 認証用の ContentGenerator = LLM 呼び出し口）のテスト。
// 本物の OpenAI SDK と OpenAI 互換の変換パイプライン（Gemini 形式の要求 ⇔ Chat Completions 形式）をそのまま通し、
// ネットワークの fetch とトークン管理（QwenSubscriptionSession）だけをモックにする。検証の観点:
// - 送信先 URL・Authorization ヘッダー・リクエスト本文（モデル名、思考モード enable_thinking / thinking_budget）
// - ストリーミング（SSE）応答、画像・動画入力、ツール呼び出しの往復
// - 401 のときだけトークンを更新して 1 回再送する、それ以外のエラーは再送しない
// - エラーの形（ステータス・コード・メッセージ）を保ち、秘密情報を表示しない
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GenerateContentParameters } from '@google/genai';
import type { ReasoningEffort } from '../core/reasoning-effort.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { AuthType } from '../utils/auth-type.js';
import { preloadRuntimeFetchModule } from '../utils/runtimeFetchOptions.js';
import { createSubscriptionContentGenerator } from './subscription-content-generator.js';
import { SubscriptionOAuthError } from './subscription-oauth-client.js';
import { getErrorMessage } from '../utils/errors.js';
import { parseAndFormatApiError } from '../utils/errorParsing.js';
import { retryContext } from '../utils/retryContext.js';
import { resolveModelConfig } from '../models/modelConfigResolver.js';
import {
  QWEN_SUBSCRIPTION_BASE_URL,
  QWEN_SUBSCRIPTION_MODEL,
} from './oauth-config.js';

// 【補足】モックの意図:
// - runtimeFetchOptions: プロキシ設定などから独自の fetch を作る処理を無効化し、グローバルの fetch（fetchMock）が使われるようにする
// - debugLogger: 'QWEN_SUBSCRIPTION' タグのロガーの debug だけを gatewayLog に差し替え、ゲートウェイ応答のログ内容を検査する
// - subscription-session: アクセストークン取得を session.getAccessToken モックに置き換える（実際の OAuth 通信やファイル読み書きを避ける）
vi.mock('../utils/runtimeFetchOptions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/runtimeFetchOptions.js')>()),
  buildRuntimeFetchOptions: vi.fn(),
}));

const session = vi.hoisted(() => ({ getAccessToken: vi.fn() }));
const gatewayLog = vi.hoisted(() => vi.fn());
vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: (tag?: string) => {
      const logger = actual.createDebugLogger(tag);
      return tag === 'QWEN_SUBSCRIPTION'
        ? { ...logger, debug: gatewayLog }
        : logger;
    },
  };
});
vi.mock('./subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    getAccessToken = session.getAccessToken;
  },
}));

// 【補足】共通のテストデータとヘルパー:
// - request: 最小の生成要求（ユーザーの 1 メッセージ）
// - generator(overrides): ContentGenerator を作る。maxRetries: 0 で SDK 自身の自動リトライを止め、fetch 回数を正確に数えられるようにする
// - completion(text): Chat Completions 形式の正常応答（非ストリーミング）を返す Response を作る
const fetchMock = vi.fn<typeof fetch>();
const request: GenerateContentParameters = {
  model: QWEN_SUBSCRIPTION_MODEL,
  contents: [{ role: 'user', parts: [{ text: 'Reply OK' }] }],
};
function generator(overrides = {}) {
  const config = {
    authType: AuthType.QWEN_SUBSCRIPTION,
    model: QWEN_SUBSCRIPTION_MODEL,
    baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
    maxRetries: 0,
    ...overrides,
  };
  return createSubscriptionContentGenerator(config, makeFakeConfig());
}
function completion(text = 'OK') {
  return Response.json({
    id: 'test-completion',
    object: 'chat.completion',
    model: QWEN_SUBSCRIPTION_MODEL,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: text },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  });
}

// 【補足】各テストの前に、モックをリセットし、DEV 環境変数を未設定にし、fetch をモックに差し替え、
// トークン取得が 'synthetic-access' を返すようにする。preloadRuntimeFetchModule() は fetch 関連モジュールの事前読み込み。
beforeEach(async () => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  session.getAccessToken.mockReset();
  vi.stubEnv('DEV', false);
  delete process.env['DEV'];
  vi.stubGlobal('fetch', fetchMock);
  session.getAccessToken.mockResolvedValue('synthetic-access');
  await preloadRuntimeFetchModule();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// 【補足】マルチモーダル入力: Gemini 形式の inlineData（画像 PNG・動画 MP4）が、Chat Completions 形式の
// image_url / video_url コンテンツとして送られること。resolveModelConfig() で本番と同じ手順でモデル設定を解決し、
// 「このモデルは画像・動画を受け付ける」という設定が反映されることを確認している。
it.each(['qwen3.8-max', 'qwen3.8-flash'])(
  'sends image and video inputs through the subscription pipeline for %s',
  async (model) => {
    fetchMock.mockResolvedValue(completion());
    const { config } = resolveModelConfig({
      authType: AuthType.QWEN_SUBSCRIPTION,
      cli: { model },
      settings: {},
      env: {},
    });
    await generator(config).generateContent(
      {
        model,
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'Describe these inputs' },
              { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } },
              { inlineData: { mimeType: 'video/mp4', data: 'dmlkZW8=' } },
            ],
          },
        ],
      },
      'media-prompt',
    );
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body.model).toBe(model);
    expect(body.messages).toContainEqual(
      expect.objectContaining({
        role: 'user',
        content: expect.arrayContaining([
          expect.objectContaining({ type: 'image_url' }),
          expect.objectContaining({ type: 'video_url' }),
        ]),
      }),
    );
  },
);

// 【補足】基本の送信内容:
// - 宛先は <サブスクリプションのベース URL>/chat/completions
// - Authorization は設定の apiKey（'stale-provider-key'）ではなく、セッションから動的に取得したトークン
// - redirect: 'error'（リダイレクト先にトークンを送らない）、DashScope 用の独自ヘッダーは付けない
// - 推論の強さ（reasoning）未指定なら medium 相当（enable_thinking: true、thinking_budget: 16384）
// - OpenAI 形式の reasoning / reasoning_effort や metadata は送らない（Qwen は独自のフィールドで思考を制御するため）
it.each(['qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-plus'])(
  'uses the Chat pipeline with dynamic credentials and a medium default for %s',
  async (model) => {
    fetchMock.mockResolvedValue(completion());
    const result = await generator({
      model,
      apiKey: 'stale-provider-key',
    }).generateContent({ ...request, model }, 'prompt');
    expect(result.candidates?.[0]?.content?.parts).toContainEqual({
      text: 'OK',
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(`${QWEN_SUBSCRIPTION_BASE_URL}/chat/completions`);
    expect(new Headers(init?.headers).get('Authorization')).toBe(
      'Bearer synthetic-access',
    );
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).has('X-DashScope-AuthType')).toBe(false);
    const body = JSON.parse(init?.body as string);
    expect(body).toMatchObject({
      model,
      stream: false,
      enable_thinking: true,
      thinking_budget: 16384,
    });
    expect(body).not.toHaveProperty('metadata');
    expect(body).not.toHaveProperty('reasoning');
    expect(body).not.toHaveProperty('reasoning_effort');
  },
);

// 【補足】ストリーミング応答: SSE（Server-Sent Events、"data: <JSON>\n\n" の繰り返しで最後に [DONE]）で
// 'O' と 'K' に分かれて届いた断片をつなげると 'OK' になること。あわせて:
// - 応答ヘッダーのリクエスト ID がデバッグログに出る
// - 要求本文が stream: true とトークン使用量を最後に含める指定（include_usage）を持つ
// - 思考モードのフィールドがストリーミングでも付く
it('consumes a multi-chunk SSE stream through the real Chat pipeline', async () => {
  const chunks: Array<Record<string, unknown>> = ['O', 'K'].map((content) => ({
    id: 'stream',
    object: 'chat.completion.chunk',
    model: QWEN_SUBSCRIPTION_MODEL,
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  }));
  chunks.push({
    id: 'stream',
    object: 'chat.completion.chunk',
    model: QWEN_SUBSCRIPTION_MODEL,
    choices: [{ index: 0, delta: { content: '' }, finish_reason: 'stop' }],
  });
  fetchMock.mockResolvedValue(
    new Response(
      chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') +
        'data: [DONE]\n\n',
      {
        headers: {
          'content-type': 'text/event-stream',
          'x-request-id': 'stream-request',
          'x-gateway-request-id': 'stream-gateway',
        },
      },
    ),
  );
  const stream = await generator({
    reasoning: { effort: 'medium' },
  }).generateContentStream(request, 'prompt');
  let text = '';
  for await (const chunk of stream) {
    for (const part of chunk.candidates?.[0]?.content?.parts ?? [])
      text += part.text ?? '';
  }
  expect(text).toBe('OK');
  expect(gatewayLog).toHaveBeenCalledWith('Gateway response', {
    status: 200,
    requestId: 'stream-request',
    gatewayRequestId: 'stream-gateway',
  });
  expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string)).toMatchObject({
    stream: true,
    stream_options: { include_usage: true },
    enable_thinking: true,
    thinking_budget: 16384,
  });
  expect(
    JSON.parse(fetchMock.mock.calls[0][1]?.body as string),
  ).not.toHaveProperty('reasoning');
});

it.each(['qwen3.8-max', 'qwen3.8-flash'])(
  // 【補足】推論の強さ（effort）と Qwen 独自の thinking_budget（思考に使えるトークン数）の対応表:
  // low → 4096、medium → 16384、high / xhigh / max → 32768（上限）。
  // OpenAI 形式など他方式のフィールド（reasoning、reasoning_effort、chat_template_kwargs、extra_body）は混ざらないこと。
  'sends native thinking budgets for %s',
  async (model) => {
    const budgets: Array<[ReasoningEffort, number]> = [
      ['low', 4096],
      ['medium', 16384],
      ['high', 32768],
      ['xhigh', 32768],
      ['max', 32768],
    ];
    for (const [effort, thinkingBudget] of budgets) {
      fetchMock.mockResolvedValue(completion());
      await generator({ model, reasoning: { effort } }).generateContent(
        { ...request, model },
        'prompt',
      );
      const body = JSON.parse(fetchMock.mock.lastCall![1]?.body as string);
      expect(body).toMatchObject({
        model,
        enable_thinking: true,
        thinking_budget: thinkingBudget,
      });
      for (const field of [
        'reasoning',
        'reasoning_effort',
        'chat_template_kwargs',
        'extra_body',
      ])
        expect(body).not.toHaveProperty(field);
    }
  },
);

it.each(['qwen3.8-max', 'qwen3.8-flash'])(
  // 【補足】reasoning: false（思考オフ）のとき:
  // - enable_thinking: false を送り、thinking_budget・reasoning・reasoning_effort は送らない
  // - ユーザー設定の extra_body に思考を有効にする値があっても上書きされて消える
  //   （chat_template_kwargs 内の enable_thinking だけ消し、無関係な other_option は残す）
  // - 設定オブジェクト（extraBody）自体は書き換えない（structuredClone で取ったコピーと比較）。
  //   共有の設定を破壊的に変更すると、後続の要求に影響が出るため。
  'turns thinking off without a budget for %s',
  async (model) => {
    fetchMock.mockResolvedValue(completion());
    const extraBody = {
      enable_thinking: true,
      thinking_budget: 50,
      reasoning_effort: 'high',
      chat_template_kwargs: { enable_thinking: true, other_option: 'keep' },
    };
    const before = structuredClone(extraBody);
    await generator({
      model,
      reasoning: false,
      extra_body: extraBody,
    }).generateContent({ ...request, model }, 'prompt');
    const body = JSON.parse(fetchMock.mock.lastCall![1]?.body as string);
    expect(body).toMatchObject({
      enable_thinking: false,
      chat_template_kwargs: { other_option: 'keep' },
    });
    for (const field of ['thinking_budget', 'reasoning', 'reasoning_effort'])
      expect(body).not.toHaveProperty(field);
    expect(body.chat_template_kwargs).not.toHaveProperty('enable_thinking');
    expect(extraBody).toEqual(before);
  },
);

// 【補足】セッション全体では思考オン（xhigh）でも、個別の要求で includeThoughts: false を指定したら、
// その要求だけ思考オフで送ること（例: 補助的な問い合わせ = side-query で応答を速くしたい場合）。
// 次の通常の要求では元の設定（thinking_budget: 32768）に戻ることも確認する。
it('honors per-request thinking opt-out over an enabled session', async () => {
  fetchMock.mockImplementation(async () => completion());
  const active = generator({ reasoning: { effort: 'xhigh' } });
  await active.generateContent(
    { ...request, config: { thinkingConfig: { includeThoughts: false } } },
    'side-query',
  );
  const body = JSON.parse(fetchMock.mock.lastCall![1]?.body as string);
  expect(body.enable_thinking).toBe(false);
  for (const field of [
    'thinking_budget',
    'reasoning',
    'reasoning_effort',
    'chat_template_kwargs',
  ])
    expect(body).not.toHaveProperty(field);
  await active.generateContent(request, 'next-prompt');
  expect(JSON.parse(fetchMock.mock.lastCall![1]?.body as string)).toMatchObject(
    {
      enable_thinking: true,
      thinking_budget: 32768,
    },
  );
});

// 【補足】ユーザーが extra_body で enable_thinking / thinking_budget を明示した場合はそれを優先する。
// enable_thinking: false なら budget は送らない（思考しないのに予算だけ送っても意味がないため）。
it.each([
  [{ enable_thinking: true, thinking_budget: 50 }, true, 50],
  [{ enable_thinking: false, thinking_budget: 50 }, false, undefined],
] as const)(
  'preserves native thinking overrides %j',
  async (extraBody, enabled, budget) => {
    fetchMock.mockResolvedValue(completion());
    await generator({
      reasoning: { effort: 'medium' },
      extra_body: extraBody,
    }).generateContent(request, 'prompt');
    const body = JSON.parse(fetchMock.mock.lastCall![1]?.body as string);
    expect(body.enable_thinking).toBe(enabled);
    expect(body.thinking_budget).toBe(budget);
    expect(body).not.toHaveProperty('reasoning');
  },
);

// 【補足】思考が必須のモデル（thinkingMandatory: true）では、reasoning: false が指定されても思考はオンのまま送る
// （オフにできないモデルに enable_thinking: false を送るとエラーになるため）。予算は指定しない。
it('keeps mandatory thinking enabled without an unsupported off switch', async () => {
  fetchMock.mockResolvedValue(completion());
  await generator({
    reasoning: false,
    thinkingMandatory: true,
  }).generateContent(request, 'prompt');
  const body = JSON.parse(fetchMock.mock.lastCall![1]?.body as string);
  expect(body.enable_thinking).toBe(true);
  expect(body).not.toHaveProperty('thinking_budget');
});

// 【補足】設定上のモデルと異なるモデル名で要求した場合でも、明示された effort（low → 4096）を反映して送る。
it('honors an explicit effort when a request uses a different subscription model', async () => {
  fetchMock.mockResolvedValue(completion());
  await generator({ reasoning: { effort: 'low' } }).generateContent(
    { ...request, model: 'future-served-model' },
    'prompt',
  );
  const body = JSON.parse(fetchMock.mock.lastCall![1]?.body as string);
  expect(body).toMatchObject({
    model: 'future-served-model',
    enable_thinking: true,
    thinking_budget: 4096,
  });
  expect(body).not.toHaveProperty('reasoning');
  expect(body).not.toHaveProperty('reasoning_effort');
});

// 【補足】401（トークンが拒否された）の場合の再送:
// 1. 1 回目は 'synthetic-old' で送って 401
// 2. 拒否されたトークン（'synthetic-old'）を渡して getAccessToken を呼び、強制更新した 'synthetic-new' を受け取る
//    （拒否されたトークンを伝えるのは、別プロセスが既に更新済みなら更新を省略するといった判断に使うため）
// 3. 新しいトークンで、本文はまったく同じまま 1 回だけ再送する
// アクセストークンはサーバー側で失効することがあり、期限前でも 401 になり得るので、この自動回復が必要。
it('refreshes the rejected token once on 401, preserving the request body', async () => {
  session.getAccessToken
    .mockResolvedValueOnce('synthetic-old')
    .mockResolvedValueOnce('synthetic-new');
  fetchMock
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: 'PROXY_TOKEN_INVALID' } },
        { status: 401 },
      ),
    )
    .mockResolvedValueOnce(completion());
  await generator({ reasoning: { effort: 'low' } }).generateContent(
    request,
    'prompt',
  );
  expect(session.getAccessToken).toHaveBeenLastCalledWith(
    expect.any(AbortSignal),
    'synthetic-old',
  );
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(
    new Headers(fetchMock.mock.calls[1][1]?.headers).get('Authorization'),
  ).toBe('Bearer synthetic-new');
  expect(fetchMock.mock.calls[1][1]?.body).toBe(
    fetchMock.mock.calls[0][1]?.body,
  );
  expect(JSON.parse(fetchMock.mock.calls[1][1]?.body as string)).toMatchObject({
    enable_thinking: true,
    thinking_budget: 4096,
  });
});

// 【補足】retryContext で singleAttempt（1 回だけ試す）が指定されているときは、401 でも再送せずにそのまま返す。
// retryContext.run() は AsyncLocalStorage を使って、この非同期処理の中だけで有効な文脈情報を渡す仕組み。
it('returns the first 401 for a single attempt', async () => {
  fetchMock
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: 'PROXY_TOKEN_INVALID' } },
        { status: 401 },
      ),
    )
    .mockResolvedValueOnce(completion());
  await expect(
    retryContext.run(
      {
        attempt: 1,
        retryTotalDelayMs: 0,
        requestSetupMs: 0,
        singleAttempt: true,
      },
      () => generator().generateContent(request, 'prompt'),
    ),
  ).rejects.toMatchObject({ status: 401 });
  expect(session.getAccessToken).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

// 【補足】401 以外のエラー（権限なし・見つからない・レート制限）では、トークンを更新しても解決しないので再送しない。
it.each([403, 404, 429])(
  'does not refresh or retry HTTP %s',
  async (status) => {
    fetchMock.mockResolvedValue(
      Response.json({ error: { message: 'denied' } }, { status }),
    );
    await expect(
      generator().generateContent(request, 'prompt'),
    ).rejects.toThrow();
    expect(session.getAccessToken).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  },
);

// 【補足】ゲートウェイのエラー応答は、OpenAI SDK のエラーとしてステータス・コード・公開メッセージを保ったまま
// 呼び出し元へ届くこと。応答ヘッダーの 2 種類のリクエスト ID はデバッグログに記録される（障害調査用）。
it.each([402, 403, 429, 503])(
  'preserves the SDK error and logs distinct gateway IDs for HTTP %s',
  async (status) => {
    fetchMock.mockResolvedValue(
      Response.json(
        {
          error: {
            code: 'PROXY_TEST_ERROR',
            message: 'Public gateway message',
            request_id: 'body-request',
          },
        },
        {
          status,
          headers: {
            'x-request-id': 'caller-request',
            'x-gateway-request-id': 'gateway-request',
          },
        },
      ),
    );
    await expect(
      generator().generateContent(request, 'prompt'),
    ).rejects.toMatchObject({
      status,
      code: 'PROXY_TEST_ERROR',
      message: 'Public gateway message',
    });
    expect(gatewayLog).toHaveBeenCalledWith('Gateway response', {
      status,
      requestId: 'caller-request',
      gatewayRequestId: 'gateway-request',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(session.getAccessToken).toHaveBeenCalledOnce();
  },
);

// 【補足】利用枠（クレジット）切れ（402 + insufficient_quota）の場合、サーバーの文言（変わる可能性がある）ではなく、
// 会員種別とリセット時刻（26 時間後）から組み立てた定型メッセージ（「1 日と 2 時間後にリセット、/upgrade で追加可能」）に
// なること。非ストリーミング・ストリーミングの両方で同じ結果になることを確認する。
// requestID は OpenAI SDK のエラーが x-request-id ヘッダーから設定するプロパティ。
it.each([false, true])(
  'formats quota exhaustion in the real SDK pipeline (stream=%s)',
  async (streaming) => {
    fetchMock.mockResolvedValue(
      Response.json(
        {
          error: {
            type: 'billing_error',
            code: 'insufficient_quota',
            message: 'Backend wording may change',
            quota: {
              member_type: 'plus',
              reset_at: Math.floor(Date.now() / 1000) + 26 * 3600,
            },
          },
        },
        { status: 402, headers: { 'x-request-id': 'quota-request' } },
      ),
    );
    const send = async () => {
      if (!streaming) return generator().generateContent(request, 'quota');
      const stream = await generator().generateContentStream(request, 'quota');
      for await (const chunk of stream) {
        void chunk;
      }
      return undefined;
    };
    await expect(send()).rejects.toMatchObject({
      status: 402,
      code: 'insufficient_quota',
      requestID: 'quota-request',
      message:
        "You've used up your weekly credits. Your credits are expected to reset in 1 day and 2 hours. You can wait or run /upgrade to get more credits.",
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(session.getAccessToken).toHaveBeenCalledOnce();
  },
);

// 【補足】トークン更新後の再送でも 401 なら、それ以上は再送せず失敗する（無限ループ防止）。fetch は合計 2 回。
it('does not replay a second 401', async () => {
  fetchMock.mockResolvedValue(
    Response.json({ error: { code: 'PROXY_TOKEN_INVALID' } }, { status: 401 }),
  );
  await expect(
    generator().generateContent(request, 'prompt'),
  ).rejects.toThrow();
  expect(session.getAccessToken).toHaveBeenCalledTimes(2);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

// 【補足】公式以外のベース URL が設定されていたら、生成器の作成時点で拒否し、トークン取得も通信もしない。
// 任意のサーバーにサブスクリプションのトークンを送ってしまうのを防ぐため。
it('rejects gateway overrides before reading credentials', () => {
  expect(() => generator({ baseUrl: 'https://other.example/v1' })).toThrow(
    'Unsupported',
  );
  expect(session.getAccessToken).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});

// 【補足】開発モード（DEV 環境変数）の値にかかわらず、認証付きの推論要求が送られること
// （開発モードで認証が省略されたり、別の経路に切り替わったりしないことの確認）。
it.each([undefined, 'false', 'true'])(
  'sends authenticated inference when DEV=%s',
  async (dev) => {
    vi.stubEnv('DEV', false);
    if (dev === undefined) delete process.env['DEV'];
    else process.env['DEV'] = dev;
    fetchMock.mockResolvedValue(completion());
    const result = await generator().generateContent(request, 'prompt');
    expect(result.candidates?.[0]?.content?.parts).toContainEqual({
      text: 'OK',
    });
    expect(session.getAccessToken).toHaveBeenCalledOnce();
    expect(
      new Headers(fetchMock.mock.calls[0][1]?.headers).get('Authorization'),
    ).toBe('Bearer synthetic-access');
  },
);

// 【補足】クライアント側に許可モデルの一覧を持たず、要求で指定されたモデル名をそのまま送ること。
// 新しいモデルがサーバー側に追加されても、CLI の更新なしで使えるようにするため（可否はサーバーが判断する）。
it('allows a served per-request model without a client allowlist', async () => {
  fetchMock.mockResolvedValue(completion());
  await generator().generateContent(
    { ...request, model: 'new-server-model' },
    'prompt',
  );
  expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string).model).toBe(
    'new-server-model',
  );
});

// 【補足】トークン取得の段階でセッション失効（別の場所でログインし直した、リフレッシュトークンが無効など）が
// 起きた場合、SDK のエラーに包まれた分かりにくい文言ではなく「/auth で再ログインしてください」という
// メッセージがそのまま表示されること（getErrorMessage と、CLI の表示用整形 parseAndFormatApiError の両方で確認）。
// サーバーの説明文があっても、失効時は再ログイン案内を優先する。推論要求（fetch）は送らない。
it.each([
  ['session_changed', undefined, undefined, undefined],
  ['invalid_grant', 400, 'refresh', undefined],
  ['invalid_grant', 400, 'refresh', 'The refresh token was revoked.'],
] as const)(
  'formats expired credentials (%s) without SDK wrapping',
  async (code, status, stage, description) => {
    session.getAccessToken.mockRejectedValue(
      new SubscriptionOAuthError(code, status, description, undefined, stage),
    );
    const error = await generator()
      .generateContent(request, 'prompt')
      .catch((error: unknown) => error);
    expect(getErrorMessage(error)).toBe(
      'Your login credentials are no longer valid. Run /auth to sign in again.',
    );
    expect(parseAndFormatApiError(error, AuthType.QWEN_SUBSCRIPTION)).toBe(
      'Your login credentials are no longer valid. Run /auth to sign in again.',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

// 【補足】トークン更新がレート制限された場合、メッセージが表示に含まれ、元のエラー情報（コード・ステータス・段階・
// 再試行までの待ち時間）が cause として保持されること。上位のリトライ処理が retryAfterMs を参照できるようにするため。
it.each([
  ['rate_limited', 429, 'refresh', 'Refresh limit reached. Try again later.'],
] as const)(
  'preserves %s token errors through the inference SDK',
  async (code, status, stage, message) => {
    session.getAccessToken.mockRejectedValue(
      new SubscriptionOAuthError(code, status, message, 30_000, stage),
    );
    const error = await generator()
      .generateContent(request, 'prompt')
      .catch((error) => error);
    expect(getErrorMessage(error)).toContain(message);
    expect(error).toMatchObject({
      cause: { code, status, stage, retryAfterMs: 30_000 },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

// 【補足】ツール呼び出し（Function Calling）の往復:
// 1. 1 回目の応答の tool_calls（arguments は JSON 文字列）が、Gemini 形式の functionCall（args はオブジェクト）に変換される
// 2. 2 回目の要求で、モデルの functionCall と、ユーザー側の functionResponse（ツールの実行結果）を履歴として送ると、
//    Chat Completions 形式の role: 'tool'（tool_call_id 付き）のメッセージに変換されて結果 '42' が含まれる
// エージェントがツールを使って作業を進めるための基本経路なので、形式変換が壊れていないことを確認する。
it('roundtrips a tool call and its result using Chat message roles', async () => {
  const toolCompletion = {
    id: 'tool-completion',
    object: 'chat.completion',
    model: QWEN_SUBSCRIPTION_MODEL,
    choices: [
      {
        index: 0,
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call-lookup',
              type: 'function',
              function: { name: 'lookup', arguments: '{"key":"answer"}' },
            },
          ],
        },
      },
    ],
  };
  fetchMock
    .mockResolvedValueOnce(Response.json(toolCompletion))
    .mockResolvedValueOnce(completion('42'));
  const active = generator();
  const first = await active.generateContent(request, 'tool-prompt');
  expect(first.candidates?.[0]?.content?.parts).toContainEqual({
    functionCall: {
      id: 'call-lookup',
      name: 'lookup',
      args: { key: 'answer' },
    },
  });
  const next: GenerateContentParameters = {
    ...request,
    contents: [
      { role: 'user', parts: [{ text: 'Look up the answer' }] },
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'call-lookup',
              name: 'lookup',
              args: { key: 'answer' },
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call-lookup',
              name: 'lookup',
              response: { output: '42' },
            },
          },
        ],
      },
    ],
  };
  const second = await active.generateContent(next, 'tool-prompt');
  expect(second.candidates?.[0]?.content?.parts).toContainEqual({ text: '42' });
  const body = JSON.parse(fetchMock.mock.calls[1][1]?.body as string);
  expect(body.messages).toContainEqual(
    expect.objectContaining({ role: 'tool', tool_call_id: 'call-lookup' }),
  );
  expect(JSON.stringify(body.messages)).toContain('42');
});

// 【補足】トークン取得で想定外の例外が起きても、その例外メッセージ（サーバー応答の中身が混ざっている可能性がある）を
// エラー表示や cause に含めないこと。秘密値（synthetic-secret-token）が画面やログに漏れるのを防ぐ。
it('does not expose token refresh response bodies through SDK errors', async () => {
  session.getAccessToken.mockRejectedValue(
    new Error('backend echoed synthetic-secret-token'),
  );
  let failure: unknown;
  try {
    await generator().generateContent(request, 'prompt');
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(Error);
  const error = failure as Error & { cause?: Error };
  expect(error.message + error.cause?.message).not.toContain(
    'synthetic-secret-token',
  );
  expect(fetchMock).not.toHaveBeenCalled();
});

// 【補足】設定で選択されたモデル ID も、クライアント側の許可一覧なしでそのまま送られること。
it('sends any selected model ID without a client allowlist', async () => {
  fetchMock.mockResolvedValue(completion());
  await generator({ model: 'future-served-model' }).generateContent(
    { ...request, model: 'future-served-model' },
    'prompt',
  );
  expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string).model).toBe(
    'future-served-model',
  );
});
