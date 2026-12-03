/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder ゲートウェイ API クライアント（createQoderClient() で作る QoderClient、qoderClientFactory.ts）のテスト。
// QoderClient は「パイプライン（pipeline）＋バルブ（valve）」構成で、送信前に認証ヘッダー（Authorization）、
// クライアント種別・バージョン（Cosy-ClientType / Cosy-Version）、リクエスト ID（X-Request-Id）、
// 帰属情報（X-Session-Id 等）を付け、401 時はトークンを強制リフレッシュして 1 回だけ再送する。
// テストでは最下層の Transport（実際の HTTP 送信）だけを RecordingTransport に差し替え、送られたリクエストを記録・検査する。
// 上位の provider/qoder/qoderProvider.ts（QoderProvider）がこのクライアントを使って推論やモデル一覧取得を行う。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { ResponseCreateParamsStreaming } from 'openai/resources/responses/responses';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CustomRequest } from '../../../client/request/customRequest.js';
import type { CustomResponse } from '../../../client/response/customResponse.js';
import type { Transport } from '../../../client/transport/transport.js';
import { QoderCredentialStore } from '../credential-store.js';
import { QoderOAuthError } from '../oauth-client.js';
import { QODER_ENV_GATEWAY_BASE_URL } from '../regions.js';
import { QoderInferenceError } from './api/inference/inference.js';
import type { QoderTokenProvider } from './pipeline/valve/authValve.js';
import { createQoderClient } from './qoderClientFactory.js';

// 【補足】ゲートウェイの URL をテスト用ダミーホストに向ける環境変数相当の設定。
const ENV = {
  [QODER_ENV_GATEWAY_BASE_URL]: 'https://gateway.test',
};

let tempDir: string;
let store: QoderCredentialStore;

// 【補足】テストごとに一時ディレクトリに資格情報ストアを作り、終了後に削除する（実ユーザーの資格情報に触れないため）。
beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qoder-client-'));
  store = new QoderCredentialStore({
    filePath: path.join(tempDir, 'qoder_oauth_creds.json'),
  });
});

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

// 【補足】送られたリクエストを記録し、コンストラクターで渡した応答（Response）またはエラーを順に返すモック Transport。
// `...responses` は可変長引数（Java の可変長引数 `Response... responses` に相当）。
// 応答が尽きたら例外を投げ、想定外の追加送信を検出する。
class RecordingTransport implements Transport {
  readonly requests: CustomRequest[] = [];
  private readonly responses: Array<Response | Error>;

  constructor(...responses: Array<Response | Error>) {
    this.responses = [...responses];
  }

  async invoke(input: CustomRequest, output: CustomResponse): Promise<void> {
    this.requests.push(input);
    const next = this.responses.shift();
    if (next === undefined) {
      throw new Error('RecordingTransport: no response queued');
    }
    if (next instanceof Error) throw next;
    output.raw = next;
  }
}

// 【補足】SSE 形式の応答を作るヘルパー。末尾に OpenAI 互換ストリームの終端マーカー `data: [DONE]` を付ける。
function sseResponse(events: unknown[]): Response {
  const payload = events
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join('');
  return new Response(`${payload}data: [DONE]\n\n`, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

// 【補足】JSON 応答（Content-Type: application/json）を作るヘルパー。
function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// 【補足】Responses API のストリーミング用リクエストボディの最小形を作るヘルパー（overrides で一部上書き可能）。
function responsesBody(
  overrides: Partial<ResponseCreateParamsStreaming> = {},
): ResponseCreateParamsStreaming {
  return {
    model: 'auto',
    input: 'hello',
    stream: true,
    ...overrides,
  } as ResponseCreateParamsStreaming;
}

// 【補足】非同期ストリームを最後まで読み、要素を配列に集めるジェネリックなヘルパー（<T> は Java のジェネリクスと同様）。
async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const events: T[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

// 【補足】id-1, id-2, ... と連番の ID を返す関数を作る（クロージャで next を保持）。X-Request-Id を予測可能にするため。
function sequenceIds(): () => string {
  let next = 0;
  return () => `id-${++next}`;
}

// 【補足】テスト用のクライアント生成。トークン取得（tokenProvider）は既定で常に 'token' を返す。
function createClient(
  transport: RecordingTransport,
  tokenProvider: QoderTokenProvider = {
    getAccessToken: async () => 'token',
  },
) {
  return createQoderClient({
    region: 'global',
    env: ENV,
    credentialStore: store,
    tokenProvider,
    clientVersion: '1.0.0',
    generateId: sequenceIds(),
    transport,
  });
}

describe('QoderClient', () => {
  // 【補足】モデル一覧（qcode カテゴリーのカタログ）の取得が、パイプラインを通って正しい URL・ヘッダーで送られることを確認。
  it('lists the qcode catalog through the outbound pipeline', async () => {
    const transport = new RecordingTransport(
      jsonResponse({ qcode: [{ key: 'auto', display_name: 'Auto' }] }),
    );
    const client = createClient(transport);

    const models = await client.api.models.list();

    expect(models.map((model) => model.key)).toEqual(['auto']);
    const [request] = transport.requests;
    expect(request.url).toBe(
      'https://gateway.test/api/v3/model/list?categories=qcode',
    );
    expect(request.headers).toMatchObject({
      Authorization: 'Bearer token',
      'Cosy-ClientType': '13',
      'Cosy-Version': '1.0.0',
      'X-Request-Id': 'id-1',
    });
  });

  // 【補足】カタログ取得が失敗したとき、エラーメッセージに requestId が含まれることを確認（サーバー側ログとの突き合わせ・障害調査用）。
  it('includes the request id when the catalog request fails', async () => {
    const transport = new RecordingTransport(
      new Response('', { status: 404 }),
    );
    const client = createClient(transport);

    await expect(client.api.models.list()).rejects.toThrow(
      /requestId=id-1/,
    );
  });

  // 【補足】推論のストリーミング送信を確認する。
  // 1. SSE のイベントがそのまま順に取り出せる（[DONE] は除外される）。
  // 2. URL に AgentId=agent_common、ヘッダーに認証・SSE 受信（Accept: text/event-stream）・帰属情報が付く。
  // 3. ボディには store: false と parallel_tool_calls: false が付き、帰属情報は metadata にまとめられる。
  // 4. ゲートウェイが受け付けない／無視するパラメーター（temperature, top_p, prompt_cache_key, truncation）は送信前に取り除かれる（pruned body）。
  //    task_id や source_session_id もボディ直下ではなく metadata にのみ入る。
  it('streams inference with attribution headers and a pruned body', async () => {
    const transport = new RecordingTransport(
      sseResponse([
        { type: 'response.created' },
        { type: 'response.output_text.delta', delta: 'hi' },
      ]),
    );
    const client = createClient(transport);

    const events = await collect(
      client.api.inference.stream(
        {
          body: responsesBody({
            temperature: 0.5,
            top_p: 0.9,
            prompt_cache_key: 'cache',
            truncation: 'auto',
            tools: [
              {
                type: 'function',
                name: 'read_file',
                parameters: { type: 'object', properties: {} },
                strict: false,
              },
            ],
          }),
          business: {
            id: 'business-1',
            type: 'code_review',
            sub_task: 'agent_sub_search',
            model_key: 'qmodel_38max',
          },
          sessionId: 'session-1',
          sourceSessionId: 'parent-session',
          requestSetId: 'turn-1',
          taskId: 'agent_summary',
        },
        { sessionId: 'session-1', requestSetId: 'turn-1' },
      ),
    );

    expect(events).toEqual([
      { type: 'response.created' },
      { type: 'response.output_text.delta', delta: 'hi' },
    ]);

    const [request] = transport.requests;
    expect(request.url).toBe(
      'https://gateway.test/api/v1/responses?AgentId=agent_common',
    );
    expect(request.headers).toMatchObject({
      Authorization: 'Bearer token',
      Accept: 'text/event-stream',
      'Cosy-ClientType': '13',
      'Cosy-Version': '1.0.0',
      'X-Request-Id': 'id-1',
      'X-Session-Id': 'session-1',
      'X-Request-Set-Id': 'turn-1',
    });

    const sent = JSON.parse(String(request.body));
    expect(sent).toMatchObject({
      model: 'auto',
      stream: true,
      store: false,
      parallel_tool_calls: false,
      metadata: {
        session_type: 'qcode',
        task_id: 'agent_summary',
        source_session_id: 'parent-session',
        business_id: 'business-1',
        business_type: 'code_review',
        sub_task: 'agent_sub_search',
        model_key: 'qmodel_38max',
      },
    });
    expect(sent).not.toHaveProperty('temperature');
    expect(sent).not.toHaveProperty('task_id');
    expect(sent).not.toHaveProperty('source_session_id');
    expect(sent).not.toHaveProperty('top_p');
    expect(sent).not.toHaveProperty('prompt_cache_key');
    expect(sent).not.toHaveProperty('truncation');
  });

  // 【補足】HTTP 401（トークン期限切れ）を受けたら、getAccessToken({ forceRefresh: true }) で新しいトークンを取得して 1 回だけ再送することを確認。
  // 再送は新しい X-Request-Id（id-2）を使う。
  it('refreshes the token and retries once on HTTP 401', async () => {
    const transport = new RecordingTransport(
      new Response('token expired', { status: 401 }),
      sseResponse([{ type: 'response.completed' }]),
    );
    const getAccessToken = vi
      .fn()
      .mockResolvedValueOnce('stale-token')
      .mockResolvedValueOnce('fresh-token');
    const client = createClient(transport, { getAccessToken });

    const events = await collect(
      client.api.inference.stream({
        body: responsesBody(),
        sessionId: 'session-1',
        requestSetId: 'turn-1',
      }),
    );

    expect(events).toEqual([{ type: 'response.completed' }]);
    expect(getAccessToken).toHaveBeenNthCalledWith(1);
    expect(getAccessToken).toHaveBeenNthCalledWith(2, {
      forceRefresh: true,
    });
    expect(transport.requests).toHaveLength(2);
    expect(transport.requests[1].headers).toMatchObject({
      Authorization: 'Bearer fresh-token',
      'X-Request-Id': 'id-2',
    });
  });

  // 【補足】再送しても再び 401 なら、それ以上リトライせず QoderInferenceError（status 401、2 回目のレスポンス本文付き）として呼び出し元へ返すことを確認。
  // 無限にリフレッシュ・再送を繰り返さないため。
  it('surfaces a repeated 401 after the refresh retry', async () => {
    const transport = new RecordingTransport(
      new Response('token expired', { status: 401 }),
      new Response('still expired', { status: 401 }),
    );
    const client = createClient(transport);

    await expect(
      collect(client.api.inference.stream({ body: responsesBody() })),
    ).rejects.toMatchObject({
      name: 'QoderInferenceError',
      status: 401,
      responseBody: 'still expired',
    });
  });

  // 【補足】推論失敗時のエラーに requestId とレスポンス本文が含まれることを確認（利用者からの問い合わせ時に原因を追えるように）。
  it('includes the request id and response body in inference failures', async () => {
    const transport = new RecordingTransport(
      new Response('bad request body', { status: 400 }),
    );
    const client = createClient(transport);

    let error: unknown;
    try {
      await collect(client.api.inference.stream({ body: responsesBody() }));
    } catch (caught) {
      error = caught;
    }

    expect(error).toMatchObject({
      name: 'QoderInferenceError',
      status: 400,
    });
    expect((error as QoderInferenceError).requestId).toMatch(/^id-\d+$/);
    expect(String((error as Error).message)).toMatch(
      /requestId=id-\d+.*bad request body/,
    );
  });

  // 【補足】共通のトランスポート層（provider/transport/impl/responsesTransport.ts 等）が使う、Responses API 互換インターフェースも提供されていることを確認。
  it('exposes the Responses API for the shared transport', async () => {
    const transport = new RecordingTransport(
      sseResponse([{ type: 'response.completed' }]),
    );
    const client = createClient(transport);

    const events = await collect(
      client.api.inference.responses.stream({
        model: 'auto',
        input: 'hello',
        stream: true,
      }),
    );

    expect(events).toEqual([{ type: 'response.completed' }]);
    expect(transport.requests[0].url).toBe(
      'https://gateway.test/api/v1/responses?AgentId=agent_common',
    );
  });

  // 【補足】ゲートウェイ側で付与されるべき内部用 ID ヘッダー（x-gw-user-id 等）をクライアントから送らないことを確認（なりすまし防止の観点）【推測】。
  // また gatewayBaseUrl にパス（/qsvr）が含まれる場合も、そのパスを保ったまま API パスを連結することを確認。
  it('does not send x-gw identity headers', async () => {
    const transport = new RecordingTransport(
      jsonResponse({ qcode: [] }),
      sseResponse([{ type: 'response.completed' }]),
    );
    const client = createQoderClient({
      region: 'global',
      env: ENV,
      credentialStore: store,
      tokenProvider: { getAccessToken: async () => 'token' },
      gatewayBaseUrl: 'https://gateway.test/qsvr',
      clientVersion: '1.0.0',
      generateId: sequenceIds(),
      transport,
    });

    await client.api.models.list();
    await collect(
      client.api.inference.stream({
        body: responsesBody(),
        sessionId: 'session-1',
        requestSetId: 'turn-1',
      }),
    );

    for (const request of transport.requests) {
      expect(request.headers).not.toHaveProperty('x-gw-user-id');
      expect(request.headers).not.toHaveProperty('x-gw-org-id');
      expect(request.headers).not.toHaveProperty('x-gw-user-type');
      expect(request.headers).not.toHaveProperty('x-data-policy-agreed');
    }
    expect(transport.requests[0].url).toBe(
      'https://gateway.test/qsvr/api/v3/model/list?categories=qcode',
    );
    expect(transport.requests[1].url).toBe(
      'https://gateway.test/qsvr/api/v1/responses?AgentId=agent_common',
    );
  });

  // 【補足】Qoder ゲートウェイは Responses API 形式のみ提供するため、Chat Completions / Messages 形式の呼び出しは即座に例外になることを確認。
  // `{} as never` は型チェックを通すためだけのダミー引数（呼ばれる前に例外になるので中身は使われない）。
  it('rejects protocols the Qoder gateway does not serve', () => {
    const client = createClient(new RecordingTransport());

    expect(() =>
      client.api.inference.chatCompletions.stream({} as never),
    ).toThrow(QoderInferenceError);
    expect(() => client.api.inference.messages.stream({} as never)).toThrow(
      QoderInferenceError,
    );
  });

  // 【補足】サインインしていない（トークン取得が invalid_grant で失敗する）場合、HTTP 送信を一切行わずに auth_required で失敗することを確認。
  it('rejects a login-gated request before sending without an account', async () => {
    const transport = new RecordingTransport(jsonResponse({ qcode: [] }));
    const client = createClient(transport, {
      getAccessToken: async () => {
        throw new QoderOAuthError('invalid_grant', 'sign-in required');
      },
    });

    await expect(client.api.models.list()).rejects.toMatchObject({
      code: 'auth_required',
    });
    expect(transport.requests).toHaveLength(0);
  });
});
