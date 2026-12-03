/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: web-search-subscription.ts の SubscriptionWebSearchBackend
// （Qwen Subscription 利用者向けに MCP 経由で Web 検索するバックエンド）の単体テスト。
// - 実ネットワークには出ず、fetch をモックして「MCP サーバー」の応答を偽装する。
//   MCP SDK（@modelcontextprotocol/sdk）自体は本物を使うので、実際のハンドシェイク手順
//   （initialize → notifications/initialized → tools/list → tools/call）が流れる。
// - 検証の柱: (1) 正常系で回答本文と出典 URL を返す、(2) Bearer トークンの付与と 401 時の 1 回だけの再送、
//   (3) 402/403/429 などのエラーメッセージ変換、(4) トークン等の秘密情報が結果に漏れない、
//   (5) キャンセル・タイムアウトで通信を中断する。
// - 本体の呼び出し元は packages/core/src/tools/web-search.ts の createWebSearchBackend()。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { QWEN_SUBSCRIPTION_WEB_SEARCH_URL } from '../qwen/oauth-config.js';
import { SubscriptionWebSearchBackend } from './web-search-subscription.js';
import { SubscriptionOAuthError } from '../qwen/subscription-oauth-client.js';

// 【補足】vi.hoisted() は vi.mock() より先に評価される値を作る仕組み。vi.mock() のファクトリは
// import 解決時（テスト本体より前）に実行されるため、そこで参照するモック関数はこの形で用意する必要がある。
// - fetchMock: MCP SDK が送る HTTP リクエストを受けるモック fetch
// - getAccessToken: OAuth アクセストークン取得のモック
// - dispatcher: プロキシ設定（undici の dispatcher）が fetch に渡されることを確認するための目印オブジェクト
const { fetchMock, getAccessToken, dispatcher } = vi.hoisted(() => ({
  fetchMock: vi.fn<typeof fetch>(),
  getAccessToken: vi.fn(),
  dispatcher: {},
}));

// 【補足】保存済み OAuth 認証情報を読む QwenSubscriptionSession を差し替え、トークン取得をテスト側で制御する。
vi.mock('../qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    getAccessToken = getAccessToken;
  },
}));
// 【補足】プロキシ等を反映した fetch 実装の生成を差し替え、すべての HTTP 送信を fetchMock に集める。
vi.mock('../utils/runtimeFetchOptions.js', () => ({
  buildRuntimeFetchOptions: () => ({
    fetch: fetchMock,
    fetchOptions: { dispatcher },
  }),
}));

// 【補足】テスト用の検索クエリと、検索サービスが返す回答本文の固定値。本文には
// 重複 URL と不正な URL（https://%invalid）を含め、出典抽出で重複除去・不正 URL 除外が効くかを確かめる。
const query = 'Qwen Code official repository';
const text =
  '1. Qwen Code\n   https://github.com/QwenLM/qwen-code\n   Official repository.\n\n' +
  '2. Duplicate\n   https://github.com/QwenLM/qwen-code\n\nhttps://%invalid';
const config = {
  getCliVersion: () => 'test',
  getProxy: () => undefined,
} as Config;

// 【補足】MCP の通信は JSON-RPC 2.0 形式。テストで検査するのに必要なフィールドだけを型にしたもの。
interface RpcRequest {
  id?: number;
  method: string;
  params?: { protocolVersion?: string; name?: string; arguments?: unknown };
}

// 【補足】テストごとに書き換える共有状態。
// - requests: fetchMock が受け取った JSON-RPC リクエストと RequestInit の記録（送信順の検証用）
// - tools: tools/list に返すツール一覧（空にすると「web_search がない」状況を作れる）
// - result: tools/call に返すツール実行結果
const requests: Array<{ rpc: RpcRequest; init: RequestInit }> = [];
let tools: Array<{ name: string; inputSchema: { type: 'object' } }>;
let result: {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

// 【補足】偽の MCP サーバー。JSON-RPC のメソッド名に応じて応答を返す。
// - notifications/initialized は通知（応答不要）なので 204 No Content
// - initialize はクライアントが要求したプロトコルバージョンをそのまま返してハンドシェイクを成立させる
// - tools/list は tools、それ以外（tools/call）は result を返す
function rpcResponse(rpc: RpcRequest): Response {
  if (rpc.method === 'notifications/initialized') {
    return new Response(null, { status: 204 });
  }
  return Response.json({
    jsonrpc: '2.0',
    id: rpc.id,
    result:
      rpc.method === 'initialize'
        ? {
            protocolVersion: rpc.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'search-fixture', version: '1' },
          }
        : rpc.method === 'tools/list'
          ? { tools }
          : result,
  });
}

// 【補足】各テストの前に状態を初期化する。fetchMock の既定実装は、毎回のリクエストで
// 「宛先が固定の検索 URL」「redirect: 'error'（認証ヘッダー付きで他ホストへ転送させない）」
// 「中断シグナル付き」「プロキシ用 dispatcher 付き」であることを検査したうえで偽サーバーに応答させる。
// つまり全テストでこれらの安全条件が暗黙に検証される。
beforeEach(() => {
  requests.length = 0;
  tools = [{ name: 'web_search', inputSchema: { type: 'object' } }];
  result = { content: [{ type: 'text', text }] };
  getAccessToken.mockReset().mockResolvedValue('private-test-token');
  fetchMock.mockReset().mockImplementation(async (input, init = {}) => {
    expect(String(input)).toBe(QWEN_SUBSCRIPTION_WEB_SEARCH_URL);
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init).toHaveProperty('dispatcher', dispatcher);
    const rpc = JSON.parse(String(init.body)) as RpcRequest;
    requests.push({ rpc, init });
    return rpcResponse(rpc);
  });
});

afterEach(() => vi.restoreAllMocks());

// 【補足】テスト用ヘルパー。中断シグナルとタイムアウト（ミリ秒）を差し替えて検索を実行する。
const search = (signal = new AbortController().signal, timeout = 5000) =>
  new SubscriptionWebSearchBackend(config, timeout).search({ query, signal });

describe('subscription MCP search', () => {
  // 【補足】402（クォータ不足）: 共通のクォータ案内文（リセットまでの残り時間付き）を返し、
  // 再送もトークン更新もしないこと。課金系エラーで無駄に再試行しないための検証。
  it('shows the shared quota guidance for a 402 without retrying or refreshing', async () => {
    fetchMock.mockResolvedValue(
      Response.json(
        {
          error: {
            code: 'insufficient_quota',
            quota: {
              member_type: 'pro',
              reset_at: Math.floor(Date.now() / 1000) + 3 * 3600,
            },
          },
        },
        { status: 402 },
      ),
    );
    expect(await search()).toMatchObject({
      ok: false,
      quota: { type: 'subscription_quota', memberType: 'pro' },
      message:
        "You've used up your weekly credits. Your credits are expected to reset in 3 hours. Please try again after the reset.",
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(getAccessToken).toHaveBeenCalledOnce();
  });
  // 【補足】正常系: 実際の MCP SDK の手順どおりに 4 種類のリクエストが送られ、回答本文はそのまま、
  // 出典は重複・不正 URL を除いた 1 件だけになること。
  it('uses the actual SDK handshake and tool schema, preserving text and returned sources', async () => {
    expect(await search()).toEqual({
      ok: true,
      outcome: {
        answerText: text,
        sources: [
          { url: 'https://github.com/QwenLM/qwen-code', opened: false },
        ],
        executedQueries: [query],
        searchCount: 1,
      },
    });
    expect(requests.map(({ rpc }) => rpc.method)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
      'tools/call',
    ]);
    expect(requests.at(-1)?.rpc.params).toMatchObject({
      name: 'web_search',
      arguments: { query },
    });
  });

  // 【補足】HTTP リクエストごとに getAccessToken を呼び、その時点の最新トークンを付けること
  // （途中でトークンが更新されても古いトークンを使い回さない）。
  it('obtains a current token separately for every HTTP request', async () => {
    getAccessToken.mockImplementation(
      async () => `token-${getAccessToken.mock.calls.length}`,
    );
    expect((await search()).ok).toBe(true);
    expect(getAccessToken).toHaveBeenCalledTimes(requests.length);
    requests.forEach(({ init }, index) => {
      expect(new Headers(init.headers).get('authorization')).toBe(
        `Bearer token-${index + 1}`,
      );
    });
  });

  // 【補足】401 を受けたら、拒否されたトークン（'original'）を第 2 引数に渡して更新を依頼し、
  // 同じ本文のリクエストを新トークン（'rotated'）で 1 回だけ再送すること。
  it('refreshes and replays the same request once after 401', async () => {
    let token = 'original';
    getAccessToken.mockImplementation(async (_signal, rejected?: string) => {
      if (rejected) token = 'rotated';
      return token;
    });
    fetchMock.mockImplementationOnce(async (_input, init = {}) => {
      requests.push({ rpc: JSON.parse(String(init.body)) as RpcRequest, init });
      return new Response('unauthorized', { status: 401 });
    });
    expect((await search()).ok).toBe(true);
    expect(requests[0].init.body).toBe(requests[1].init.body);
    expect(new Headers(requests[0].init.headers).get('authorization')).toBe(
      'Bearer original',
    );
    expect(new Headers(requests[1].init.headers).get('authorization')).toBe(
      'Bearer rotated',
    );
    expect(
      getAccessToken.mock.calls.filter((call) => call[1] !== undefined),
    ).toEqual([[expect.any(AbortSignal), 'original']]);
  });

  // 【補足】常にエラーを返すサーバーに対して、無限リトライせず失敗すること。401 だけは 1 回再送するので
  // 呼び出し回数は 2、それ以外は 1。307 はリダイレクトだが追従しないこと、本文に含まれるトークン文字列が
  // 結果に漏れないことも確認する（location ヘッダーは外部ホストへ誘導する罠として設定）。
  it.each([401, 403, 500, 307])(
    'fails safely without an unbounded retry for HTTP %s',
    async (status) => {
      fetchMock.mockResolvedValue(
        new Response('private-test-token', {
          status,
          headers: { location: 'https://outside.invalid/search' },
        }),
      );
      const response = await search();
      expect(response.ok).toBe(false);
      expect(JSON.stringify(response)).not.toContain('private-test-token');
      expect(fetchMock).toHaveBeenCalledTimes(status === 401 ? 2 : 1);
      for (const [input, init] of fetchMock.mock.calls) {
        expect(String(input)).toBe(QWEN_SUBSCRIPTION_WEB_SEARCH_URL);
        expect(init?.redirect).toBe('error');
      }
    },
  );

  // 【補足】トークン取得に失敗（ログアウト済みなど）したら HTTP を一切送らず、例外メッセージも漏らさないこと。
  it('does not send requests when credentials have been cleared', async () => {
    getAccessToken.mockRejectedValue(new Error('private-test-token'));
    const response = await search();
    expect(response.ok).toBe(false);
    expect(JSON.stringify(response)).not.toContain('private-test-token');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // 【補足】サーバーが web_search ツールを公開していなければ tools/call を送らずに失敗すること。
  it('does not call an absent remote tool', async () => {
    tools = [];
    expect((await search()).ok).toBe(false);
    expect(requests.some(({ rpc }) => rpc.method === 'tools/call')).toBe(false);
  });

  // 【補足】403 の権限エラーではサーバーの説明文をそのまま利用者に見せ、再ログインを促したり再送したりしないこと。
  it('preserves the backend permission error without suggesting reauthorization', async () => {
    fetchMock.mockResolvedValue(
      Response.json(
        {
          error: 'access_denied',
          error_description: 'Web search is not available for this account.',
        },
        { status: 403 },
      ),
    );
    expect(await search()).toMatchObject({
      ok: false,
      message: 'Web search is not available for this account.',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  // 【補足】トークン更新時の OAuth エラー（無効な grant / レート制限 / ネットワーク障害）が
  // MCP トランスポートを通過しても、種類ごとの分かりやすいメッセージとして残ること。
  // 各行は [エラーコード, HTTP ステータス, サーバーのメッセージ, 結果に含まれるべき文言]。
  // `as const` で配列をタプルとして固定し、テスト関数の引数型を正確に推論させている。
  it.each([
    ['invalid_grant', 400, undefined, 'credentials are no longer valid'],
    [
      'rate_limited',
      429,
      'Wait before refreshing your session.',
      'Wait before refreshing your session.',
    ],
    ['network_error', undefined, undefined, 'network request failed'],
  ] as const)(
    'preserves a %s credential failure through the MCP transport',
    async (code, status, message, expected) => {
      getAccessToken.mockRejectedValue(
        new SubscriptionOAuthError(code, status, message, undefined, 'refresh'),
      );
      const response = await search();
      expect(response).toMatchObject({ ok: false });
      if (response.ok) throw new Error('Expected search failure');
      expect(response.message).toContain(expected);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  // 【補足】検索自体の 429（レート制限）では再送せず、サーバーのメッセージをそのまま返すこと。
  it('does not replay a rate-limited search or suggest signing in again', async () => {
    fetchMock.mockResolvedValue(
      Response.json(
        {
          error: 'slow_down',
          error_description: 'Search quota exceeded. Retry later.',
        },
        { status: 429, headers: { 'Retry-After': '30' } },
      ),
    );
    expect(await search()).toMatchObject({
      ok: false,
      message: 'Search quota exceeded. Retry later.',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  // 【補足】ツール結果が isError=true の場合と、テキストが空の場合をどちらも失敗扱いにすること。
  // エラー本文（ここではトークン文字列）を結果に含めないことも確認する。
  it.each([true, false])(
    'rejects tool errors and empty text (isError=%s)',
    async (isError) => {
      result = {
        isError,
        content: isError ? [{ type: 'text', text: 'private-test-token' }] : [],
      };
      const response = await search();
      expect(response.ok).toBe(false);
      expect(JSON.stringify(response)).not.toContain('private-test-token');
    },
  );

  // 【補足】501 文字のクエリは、トークン取得や通信を行う前に弾くこと（サービス側上限は 500 文字）。
  it('rejects overlong queries before requesting credentials', async () => {
    const response = await new SubscriptionWebSearchBackend(
      config,
      5000,
    ).search({
      query: 'a'.repeat(501),
      signal: new AbortController().signal,
    });
    expect(response.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getAccessToken).not.toHaveBeenCalled();
  });

  // 【補足】呼び出し元の AbortController で中断したとき、送信中の fetch にも中断が伝わり、
  // 「キャンセルされた」メッセージで終わること。fetchMock は abort イベントまで応答しない Promise を返す。
  it('cancels an in-flight HTTP request', async () => {
    fetchMock.mockImplementation(
      async (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason),
            { once: true },
          );
        }),
    );
    const controller = new AbortController();
    const pending = search(controller.signal);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    controller.abort();
    expect(await pending).toMatchObject({
      ok: false,
      message: 'Web search was cancelled.',
    });
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  // 【補足】サーバーが応答しなくても、タイムアウト（ここでは 40ms）で検索全体が打ち切られること。
  it('bounds the entire search with a deadline', async () => {
    fetchMock.mockImplementation(
      async (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason),
            { once: true },
          );
        }),
    );
    const response = await search(undefined, 40);
    expect(response.ok).toBe(false);
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });
});
