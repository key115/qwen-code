/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { AcpHttpTransport } from '../../src/daemon/AcpHttpTransport.js';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonSessionClient } from '../../src/daemon/DaemonSessionClient.js';
import { DaemonTransportClosedError } from '../../src/daemon/DaemonTransport.js';
// 【補足】このファイルの役割: src/daemon/AcpHttpTransport.ts（HTTP + SSE で ACP を話す
// DaemonTransport 実装）のユニットテスト。本物のデーモンは起動せず、fetch を差し替えた
// モック（initAwareFetch など）で HTTP のやり取りを再現する。主な検証観点:
//   1. 初回 fetch 時の initialize ハンドシェイクと接続 ID（Acp-Connection-Id）の取得
//   2. DaemonClient の REST 風 URL（POST /session 等）→ JSON-RPC メソッドへの変換
//   3. JSON-RPC エラー → HTTP ステータスへの変換、中断シグナルの転送、dispose 後の挙動
//   4. セッション単位 SSE ストリーム（GET /acp + Acp-Session-Id）からのイベント受信・再開
//   5. pending（応答待ちリクエスト）の解決/拒否が、接続単位とセッション単位で混線しないこと
// 括弧内の M3w6g や M4W9e などは、元になったレビュー指摘の識別子と思われる【推測】。

// ---------------------------------------------------------------------------
// Test helpers
// テスト用ヘルパー
// ---------------------------------------------------------------------------

// 【補足】モック fetch が受け取ったリクエストを記録する型。テスト側で URL・ヘッダー・本文を検査する。

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  signal?: AbortSignal | null;
}

// 【補足】JSON 本文を持つ Response（fetch API の標準レスポンス型）を作る小さなヘルパー。
function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  });
}

/**
 * Build a mock fetch that handles the initialize handshake and
 * subsequent requests. Returns calls for inspection.
 *
 * 日本語
 * initialize ハンドシェイクとその後のリクエストを処理するモック fetch を作る。
 * 検査用に、受け取った呼び出しの一覧（calls）も返す。
 *
 * 【補足】振る舞い:
 *   1. 最初の `POST /acp`（method=initialize）には JSON-RPC 成功応答を返す。
 *      connectionIdHeader 指定時は `acp-connection-id` レスポンスヘッダーも付ける。
 *   2. 最初の `GET /capabilities` には capabilitiesResult（既定は REST のみの能力情報）を返す。
 *   3. それ以降は subsequentReply があればそれに任せ、無ければ JSON-RPC の成功応答 `{ ok: true }`。
 * `vi.fn(...)` で包んでいるのは、必要なら呼び出し回数などを vitest で検査できるようにするため。
 */
function initAwareFetch(opts?: {
  initResult?: unknown;
  connectionIdHeader?: string;
  capabilitiesResult?: unknown;
  subsequentReply?: (req: CapturedRequest) => Response;
}): { fetch: typeof globalThis.fetch; calls: CapturedRequest[] } {
  const calls: CapturedRequest[] = [];
  let initDone = false;
  let capsDone = false;

  const fetchImpl = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = init?.method ?? 'GET';
      const headers: Record<string, string> = {};
      if (init?.headers) {
        if (init.headers instanceof Headers) {
          init.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
        } else if (
          typeof init.headers === 'object' &&
          !Array.isArray(init.headers)
        ) {
          for (const [k, v] of Object.entries(init.headers)) {
            headers[k.toLowerCase()] = v;
          }
        }
      }
      const body = typeof init?.body === 'string' ? init.body : null;
      const captured: CapturedRequest = {
        url,
        method,
        headers,
        body,
        signal: init?.signal ?? null,
      };
      calls.push(captured);

      // Handle ACP initialize
      // ACP の initialize 要求を処理する
      if (url.endsWith('/acp') && method === 'POST' && !initDone) {
        const parsed = body ? JSON.parse(body) : {};
        if (parsed.method === 'initialize') {
          initDone = true;
          const extraHeaders: Record<string, string> = {};
          if (opts?.connectionIdHeader) {
            extraHeaders['acp-connection-id'] = opts.connectionIdHeader;
          }
          return jsonResponse(
            200,
            {
              jsonrpc: '2.0',
              id: parsed.id,
              result: opts?.initResult ?? { v: 1 },
            },
            extraHeaders,
          );
        }
      }

      // Handle GET /capabilities (called after init)
      // GET /capabilities を処理する（初期化の後に呼ばれる）
      if (url.endsWith('/capabilities') && method === 'GET' && !capsDone) {
        capsDone = true;
        if (opts?.capabilitiesResult) {
          return jsonResponse(200, opts.capabilitiesResult);
        }
        return jsonResponse(200, { v: 1, transports: ['rest'] });
      }

      // Subsequent requests
      // 2 回目以降のリクエスト
      if (opts?.subsequentReply) {
        return opts.subsequentReply(captured);
      }

      // Default: parse body as JSON-RPC and return a success
      // 既定: 本文を JSON-RPC として解析し、成功応答を返す
      if (body) {
        const parsed = JSON.parse(body);
        return jsonResponse(200, {
          jsonrpc: '2.0',
          id: parsed.id,
          result: { ok: true },
        });
      }

      return jsonResponse(200, { ok: true });
    },
  ) as unknown as typeof globalThis.fetch;

  return { fetch: fetchImpl, calls };
}

// ---------------------------------------------------------------------------
// Tests
// テスト本体
// ---------------------------------------------------------------------------

describe('AcpHttpTransport', () => {
  // 【補足】DaemonClient.setSessionConfigOption() が ACP 経由では session/set_config_option の
  // JSON-RPC として送られ、認証・接続 ID・クライアント ID のヘッダーが付くこと、そして
  // 応答が `{ configOptions, persisted: true }`（永続化済みの確認応答）に正規化されることを確認する。
  it('routes public Workflow mode changes through ACP and normalizes the durable acknowledgement', async () => {
    const configOptions = [
      {
        id: 'workflow_mode',
        currentValue: 'off',
        _meta: {
          'qwen.workflowMode': {
            available: true,
            effective: false,
          },
        },
      },
    ];
    const { fetch, calls } = initAwareFetch({
      connectionIdHeader: 'connection-2',
      subsequentReply: ({ body }) => {
        const request = JSON.parse(body!);
        return jsonResponse(200, {
          jsonrpc: '2.0',
          id: request.id,
          result: { configOptions },
        });
      },
    });
    const transport = new AcpHttpTransport('http://d', 'secret', fetch);
    const client = new DaemonClient({
      baseUrl: 'http://d',
      token: 'secret',
      transport,
    });
    try {
      await expect(
        client.setSessionConfigOption('owner/B', 'workflow_mode', 'off', {
          clientId: 'client-2',
        }),
      ).resolves.toEqual({ configOptions, persisted: true });
      const call = calls.at(-1)!;
      expect(call.url).toBe('http://d/acp');
      expect(call.headers).toMatchObject({
        authorization: 'Bearer secret',
        'acp-connection-id': 'connection-2',
        'x-qwen-client-id': 'client-2',
      });
      expect(JSON.parse(call.body!)).toMatchObject({
        method: 'session/set_config_option',
        params: {
          sessionId: 'owner/B',
          configId: 'workflow_mode',
          value: 'off',
        },
      });
    } finally {
      transport.dispose();
    }
  });

  // 【補足】デーモンが JSON-RPC エラー（-32602: 不正なパラメータ）で拒否した場合、
  // それが HTTP 400 相当のエラーとして元のメッセージ付きで呼び出し元に伝わることを確認する。
  // persist: false もパラメータとしてそのまま送られる。
  it('preserves the HTTP ACP rejection for unsupported reasoning options', async () => {
    const message =
      'ConfigId not supported by this transport: reasoning_effort';
    const { fetch, calls } = initAwareFetch({
      subsequentReply: ({ body }) => {
        const request = JSON.parse(body!);
        return jsonResponse(200, {
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32602, message },
        });
      },
    });
    const transport = new AcpHttpTransport('http://d', undefined, fetch);
    const client = new DaemonClient({ baseUrl: 'http://d', transport });
    try {
      await expect(
        client.setSessionConfigOption('owner-B', 'reasoning_effort', 'high', {
          persist: false,
        }),
      ).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining(message),
      });
      expect(JSON.parse(calls.at(-1)!.body!)).toMatchObject({
        method: 'session/set_config_option',
        params: {
          sessionId: 'owner-B',
          configId: 'reasoning_effort',
          value: 'high',
          persist: false,
        },
      });
    } finally {
      transport.dispose();
    }
  });

  // ---- Static properties ------------------------------------------------
  // ---- 固定プロパティ（type / supportsReplay / connected）の確認 ----

  describe('static properties', () => {
    it('type is "acp-http"', () => {
      const { fetch } = initAwareFetch();
      const transport = new AcpHttpTransport('http://d', undefined, fetch);
      expect(transport.type).toBe('acp-http');
      transport.dispose();
    });

    it('supportsReplay is true', () => {
      const { fetch } = initAwareFetch();
      const transport = new AcpHttpTransport('http://d', undefined, fetch);
      expect(transport.supportsReplay).toBe(true);
      transport.dispose();
    });

    it('connected is false before initialization', () => {
      const { fetch } = initAwareFetch();
      const transport = new AcpHttpTransport('http://d', undefined, fetch);
      expect(transport.connected).toBe(false);
      transport.dispose();
    });
  });

  // ---- Initialize handshake ---------------------------------------------
  // ---- initialize ハンドシェイク ----
  // 【補足】ACP では最初に initialize を送り、接続を確立する必要がある。トランスポートは
  // 最初の fetch() 呼び出し時に自動でこれを行う（遅延初期化）。

  describe('initialize handshake', () => {
    it('sends initialize JSON-RPC request to /acp on first fetch', async () => {
      const { fetch, calls } = initAwareFetch();
      const transport = new AcpHttpTransport('http://d', undefined, fetch);

      // Trigger init by calling fetch for capabilities
      // capabilities を fetch して初期化を起動する
      await transport.fetch('http://d/capabilities', { method: 'GET' });

      // First call should be POST /acp with initialize
      // 最初の呼び出しは initialize を載せた POST /acp のはず
      const initCall = calls.find(
        (c) => c.url.endsWith('/acp') && c.method === 'POST',
      );
      expect(initCall).toBeDefined();
      const initBody = JSON.parse(initCall!.body!);
      expect(initBody.method).toBe('initialize');
      expect(initBody.jsonrpc).toBe('2.0');
      expect(initBody.params.clientInfo).toBeDefined();

      transport.dispose();
    });

    it('connected is true after initialization', async () => {
      const { fetch } = initAwareFetch();
      const transport = new AcpHttpTransport('http://d', undefined, fetch);

      await transport.fetch('http://d/capabilities', { method: 'GET' });
      expect(transport.connected).toBe(true);

      transport.dispose();
    });

    it('sets Authorization header when token provided', async () => {
      const { fetch, calls } = initAwareFetch();
      const transport = new AcpHttpTransport('http://d', 'my-token', fetch);

      await transport.fetch('http://d/capabilities', { method: 'GET' });

      const initCall = calls.find(
        (c) => c.url.endsWith('/acp') && c.method === 'POST',
      );
      expect(initCall!.headers['authorization']).toBe('Bearer my-token');

      transport.dispose();
    });
  });

  // ---- ConnectionId extraction ------------------------------------------
  // ---- 接続 ID（connectionId）の取り出し ----
  // 【補足】デーモンは initialize 応答で接続 ID を返し、以後のリクエストには
  // `Acp-Connection-Id` ヘッダーでそれを付ける必要がある（どの接続の要求かを識別するため）。
  // 取り出し元は優先順に: レスポンスヘッダー → result._meta.qwen.connectionId →
  // result.agentCapabilities._meta.qwen.connectionId。

  describe('connectionId extraction', () => {
    it('extracts connectionId from response header', async () => {
      const { fetch, calls } = initAwareFetch({
        connectionIdHeader: 'conn-hdr-123',
      });
      const transport = new AcpHttpTransport('http://d', undefined, fetch);

      // Trigger init
      // 初期化を起動する
      await transport.fetch('http://d/capabilities', { method: 'GET' });

      // Make a subsequent request that should include the connection id
      // 接続 ID が付くはずの後続リクエストを送る
      await transport.fetch('http://d/session', {
        method: 'POST',
        body: JSON.stringify({ model: 'test' }),
      });

      // Find the POST /acp call after init
      // 初期化後の POST /acp 呼び出しを探す
      const postCalls = calls.filter(
        (c) => c.url.endsWith('/acp') && c.method === 'POST',
      );
      // The second POST /acp call (after init) should have the header
      // 2 回目（初期化後）の POST /acp にはヘッダーが付いているはず
      const lastPost = postCalls[postCalls.length - 1];
      expect(lastPost.headers['acp-connection-id']).toBe('conn-hdr-123');

      transport.dispose();
    });

    it('extracts connectionId from JSON body fallback', async () => {
      const { fetch, calls } = initAwareFetch({
        initResult: {
          v: 1,
          _meta: { qwen: { connectionId: 'conn-body-456' } },
        },
      });
      const transport = new AcpHttpTransport('http://d', undefined, fetch);

      await transport.fetch('http://d/capabilities', { method: 'GET' });

      // Make a subsequent request
      // 後続リクエストを送る
      await transport.fetch('http://d/session', {
        method: 'POST',
        body: JSON.stringify({}),
      });

      const postCalls = calls.filter(
        (c) => c.url.endsWith('/acp') && c.method === 'POST',
      );
      const lastPost = postCalls[postCalls.length - 1];
      expect(lastPost.headers['acp-connection-id']).toBe('conn-body-456');

      transport.dispose();
    });

    it('extracts connectionId from agentCapabilities path', async () => {
      const { fetch, calls } = initAwareFetch({
        initResult: {
          agentCapabilities: {
            _meta: { qwen: { connectionId: 'conn-agent-789' } },
          },
        },
      });
      const transport = new AcpHttpTransport('http://d', undefined, fetch);

      await transport.fetch('http://d/capabilities', { method: 'GET' });

      await transport.fetch('http://d/session', {
        method: 'POST',
        body: JSON.stringify({}),
      });

      const postCalls = calls.filter(
        (c) => c.url.endsWith('/acp') && c.method === 'POST',
      );
      const lastPost = postCalls[postCalls.length - 1];
      expect(lastPost.headers['acp-connection-id']).toBe('conn-agent-789');

      transport.dispose();
    });

    it('header takes precedence over body connectionId', async () => {
      const { fetch, calls } = initAwareFetch({
        connectionIdHeader: 'from-header',
        initResult: {
          _meta: { qwen: { connectionId: 'from-body' } },
        },
      });
      const transport = new AcpHttpTransport('http://d', undefined, fetch);

      await transport.fetch('http://d/capabilities', { method: 'GET' });
      await transport.fetch('http://d/session', {
        method: 'POST',
        body: JSON.stringify({}),
      });

      const postCalls = calls.filter(
        (c) => c.url.endsWith('/acp') && c.method === 'POST',
      );
      const lastPost = postCalls[postCalls.length - 1];
      expect(lastPost.headers['acp-connection-id']).toBe('from-header');

      transport.dispose();
    });
  });

  // ---- URL→JSON-RPC mapping ---------------------------------------------
  // ---- URL → JSON-RPC の対応付け ----
  // 【補足】DaemonClient は REST 風の URL で fetch() を呼ぶので、トランスポートが
  // ルート表（acpRouteTable）でそれを JSON-RPC メソッドに変換する。例:
  //   GET /capabilities → initialize の結果（キャッシュ）を返す
  //   POST /session → session/new、POST /session/:id/cancel → 通知（応答なし、204）

  describe('URL→JSON-RPC mapping', () => {
    it('GET /capabilities returns cached init result', async () => {
      const { fetch } = initAwareFetch({
        capabilitiesResult: { v: 2, transports: ['acp-ws'] },
      });
      const transport = new AcpHttpTransport('http://d', undefined, fetch);

      const res = await transport.fetch('http://d/capabilities', {
        method: 'GET',
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.v).toBe(2);

      transport.dispose();
    });

    it('POST /session sends session/new JSON-RPC', async () => {
      const { fetch, calls } = initAwareFetch();
      const transport = new AcpHttpTransport('http://d', undefined, fetch);

      await transport.fetch('http://d/session', {
        method: 'POST',
        body: JSON.stringify({ model: 'test' }),
      });

      // Find the POST /acp call that carries session/new
      // session/new を載せた POST /acp 呼び出しを探す
      const postCalls = calls.filter(
        (c) => c.url.endsWith('/acp') && c.method === 'POST',
      );
      const sessionNewCall = postCalls.find((c) => {
        if (!c.body) return false;
        const parsed = JSON.parse(c.body);
        return parsed.method === 'session/new';
      });
      expect(sessionNewCall).toBeDefined();
      const parsed = JSON.parse(sessionNewCall!.body!);
      expect(parsed.params.model).toBe('test');

      transport.dispose();
    });

    // 【補足】呼び出し元が小文字の `authorization` ヘッダーを渡した場合、トランスポート既定の
    // トークンと二重にならず、大文字小文字を区別せずに 1 つへ上書きされることを確認する。
    // （HTTP ヘッダー名は大文字小文字を区別しないため、重複すると認証が不定になる）
    it('overrides authorization case-insensitively at the request boundary', async () => {
      const { fetch } = initAwareFetch({ connectionIdHeader: 'conn-1' });
      let rawHeaders: Record<string, string> | undefined;
      const captureFetch: typeof globalThis.fetch = async (input, init) => {
        if (
          typeof init?.body === 'string' &&
          JSON.parse(init.body).method === 'session/new'
        ) {
          rawHeaders = init.headers as Record<string, string>;
        }
        return fetch(input, init);
      };
      const transport = new AcpHttpTransport(
        'http://d',
        'transport',
        captureFetch,
      );

      try {
        const response = await transport.fetch('http://d/session', {
          method: 'POST',
          headers: { authorization: 'Bearer caller' },
          body: JSON.stringify({ model: 'test' }),
        });

        expect(response.status).toBe(200);
        expect(rawHeaders).toBeDefined();
        const authorization = Object.entries(rawHeaders!).filter(
          ([name]) => name.toLowerCase() === 'authorization',
        );
        expect(authorization).toHaveLength(1);
        expect(authorization[0][1]).toBe('Bearer caller');
        const headers = new Headers(rawHeaders);
        expect(headers.get('authorization')).toBe('Bearer caller');
        expect(headers.get('acp-connection-id')).toBe('conn-1');
      } finally {
        transport.dispose();
      }
    });

    it('returns 404 for unknown routes', async () => {
      const { fetch } = initAwareFetch();
      const transport = new AcpHttpTransport('http://d', undefined, fetch);

      const res = await transport.fetch('http://d/totally-unknown', {
        method: 'GET',
      });
      expect(res.status).toBe(404);

      transport.dispose();
    });

    it('POST /session/:id/cancel sends notification and returns 204', async () => {
      const { fetch } = initAwareFetch();
      const transport = new AcpHttpTransport('http://d', undefined, fetch);

      const res = await transport.fetch('http://d/session/s1/cancel', {
        method: 'POST',
      });
      expect(res.status).toBe(204);

      transport.dispose();
    });
  });

  // ---- Error handling ---------------------------------------------------
  // ---- エラー処理 ----
  // 【補足】JSON-RPC のエラーコードを HTTP ステータスに変換する（例: -32601 Method not found → 404）。
  // error.data.httpStatus があればそれを優先する。DaemonClient は HTTP ステータスで分岐するため重要。

  describe('error handling', () => {
    it('maps JSON-RPC error to HTTP error status', async () => {
      const { fetch } = initAwareFetch({
        subsequentReply: () =>
          jsonResponse(200, {
            jsonrpc: '2.0',
            id: 2,
            error: { code: -32601, message: 'Method not found' },
          }),
      });
      const transport = new AcpHttpTransport('http://d', undefined, fetch);

      const res = await transport.fetch('http://d/session', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(404);

      transport.dispose();
    });

    it('preserves HTTP status from error data.httpStatus', async () => {
      const { fetch } = initAwareFetch({
        subsequentReply: () =>
          jsonResponse(200, {
            jsonrpc: '2.0',
            id: 2,
            error: {
              code: -401,
              message: 'HTTP 401: Unauthorized',
              data: { httpStatus: 401 },
            },
          }),
      });
      const transport = new AcpHttpTransport('http://d', undefined, fetch);

      const res = await transport.fetch('http://d/session', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(401);

      transport.dispose();
    });
  });

  // ---- Abort signal forwarding ------------------------------------------
  // ---- 中断シグナル（AbortSignal）の転送 ----
  // 【補足】呼び出し元が渡した AbortSignal が、実際の HTTP fetch まで届くことを確認する。
  // 届かないとキャンセル操作をしても通信が止まらない。

  describe('abort signal forwarding', () => {
    it('forwards abort signal to underlying fetch', async () => {
      let capturedSignal: AbortSignal | null = null;
      const { fetch } = initAwareFetch({
        subsequentReply: (req) => {
          capturedSignal = req.signal ?? null;
          return jsonResponse(200, {
            jsonrpc: '2.0',
            id: 2,
            result: { ok: true },
          });
        },
      });
      const transport = new AcpHttpTransport('http://d', undefined, fetch);

      const ctrl = new AbortController();
      await transport.fetch('http://d/session', {
        method: 'POST',
        body: JSON.stringify({}),
        signal: ctrl.signal,
      });

      expect(capturedSignal).not.toBeNull();

      transport.dispose();
    });
  });

  // ---- Initialize retry -------------------------------------------------
  // ---- initialize の再試行 ----
  // 【補足】初回の initialize が失敗しても、その失敗した Promise をキャッシュし続けず、
  // 次の呼び出しで初期化をやり直せることを確認する（一時的な障害から回復するため）。

  describe('initialize retry on failure', () => {
    it('retries initialize after failure', async () => {
      let initAttempt = 0;
      const calls: CapturedRequest[] = [];
      const fetchImpl = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === 'string'
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          const method = init?.method ?? 'GET';
          const headers: Record<string, string> = {};
          if (init?.headers) {
            if (
              typeof init.headers === 'object' &&
              !Array.isArray(init.headers) &&
              !(init.headers instanceof Headers)
            ) {
              for (const [k, v] of Object.entries(init.headers)) {
                headers[k.toLowerCase()] = v;
              }
            }
          }
          const body = typeof init?.body === 'string' ? init.body : null;
          calls.push({ url, method, headers, body });

          if (url.endsWith('/acp') && method === 'POST') {
            const parsed = body ? JSON.parse(body) : {};
            if (parsed.method === 'initialize') {
              initAttempt++;
              if (initAttempt === 1) {
                // First attempt fails
                // 1 回目は失敗させる
                return jsonResponse(500, { error: 'server error' });
              }
              // Second attempt succeeds
              // 2 回目は成功させる
              return jsonResponse(200, {
                jsonrpc: '2.0',
                id: parsed.id,
                result: { v: 1 },
              });
            }
            return jsonResponse(200, {
              jsonrpc: '2.0',
              id: parsed.id,
              result: { ok: true },
            });
          }

          if (url.endsWith('/capabilities')) {
            return jsonResponse(200, { v: 1 });
          }

          return jsonResponse(200, {});
        },
      ) as unknown as typeof globalThis.fetch;

      const transport = new AcpHttpTransport('http://d', undefined, fetchImpl);

      // First attempt should fail
      // 1 回目は失敗するはず
      await expect(
        transport.fetch('http://d/capabilities', { method: 'GET' }),
      ).rejects.toThrow();

      // Second attempt should succeed (initPromise was reset)
      // 2 回目は成功するはず（initPromise がリセットされているため）
      const res = await transport.fetch('http://d/capabilities', {
        method: 'GET',
      });
      expect(res.status).toBe(200);
      expect(initAttempt).toBe(2);

      transport.dispose();
    });
  });

  // ---- dispose() --------------------------------------------------------
  // ---- dispose()（後片付け） ----
  // 【補足】dispose 後の fetch は DaemonTransportClosedError、2 回呼んでも例外なし（冪等）、
  // connected は false に戻ることを確認する。

  describe('dispose()', () => {
    it('fetch throws after dispose', async () => {
      const { fetch } = initAwareFetch();
      const transport = new AcpHttpTransport('http://d', undefined, fetch);
      transport.dispose();

      await expect(
        transport.fetch('http://d/capabilities', { method: 'GET' }),
      ).rejects.toThrow(DaemonTransportClosedError);
    });

    it('is idempotent', () => {
      const { fetch } = initAwareFetch();
      const transport = new AcpHttpTransport('http://d', undefined, fetch);
      transport.dispose();
      expect(() => transport.dispose()).not.toThrow();
    });

    it('connected is false after dispose', async () => {
      const { fetch } = initAwareFetch();
      const transport = new AcpHttpTransport('http://d', undefined, fetch);

      // Initialize first
      // まず初期化する
      await transport.fetch('http://d/capabilities', { method: 'GET' });
      expect(transport.connected).toBe(true);

      transport.dispose();
      expect(transport.connected).toBe(false);
    });
  });
});

// A streamed text/event-stream Response that emits the given raw SSE frames
// then closes, so subscribeEvents' read loop ends and the generator returns.
// 与えられた生の SSE フレームを流してから閉じる text/event-stream の Response。
// ストリームが閉じるので subscribeEvents の読み取りループが終わり、ジェネレーターも終了する。
// 【補足】ReadableStream は Web 標準のストリーム API。start() で全データを積んで即 close している。
function sseResponse(frames: string[]): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) controller.enqueue(enc.encode(f));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

// 【補足】ここからはセッション単位のイベントストリーム（GET /acp + Acp-Session-Id ヘッダー）の
// テスト。SSE で届く JSON-RPC メッセージは 3 種類あり、それぞれ扱いが違う:
//   - 通知（method あり・id なし）… DaemonEvent に変換してイベントとして yield する
//   - 応答（id あり・method なし）… 対応する pending を解決し、イベントとしては出さない
//   - 要求（id と method あり）… session/request_permission なら permission_request イベントにする
describe('AcpHttpTransport — subscribeEvents (session-scoped /acp stream)', () => {
  // One SSE frame: optional `id:` (bus cursor) + a `data:` JSON-RPC payload.
  // SSE フレーム 1 つ分: 任意の `id:` 行（イベントバスのカーソル）+ JSON-RPC 本体の `data:` 行。
  // 【補足】SSE は「フィールド名: 値」の行を並べ、空行（\n\n）でフレームを区切る形式。
  function frame(id: number | undefined, msg: unknown): string {
    const idLine = id !== undefined ? `id: ${id}\n` : '';
    return `${idLine}data: ${JSON.stringify(msg)}\n\n`;
  }

  // 【補足】Acp-Session-Id 付きの GET（セッションストリーム）には指定フレームの SSE を返し、
  // それ以外には単純な JSON-RPC 成功応答を返すモック fetch を作る。
  function sessionStreamFetch(frames: string[]) {
    return initAwareFetch({
      connectionIdHeader: 'conn-1',
      subsequentReply: (req) =>
        req.method === 'GET' && req.headers['acp-session-id']
          ? sseResponse(frames)
          : jsonResponse(200, { jsonrpc: '2.0', id: 1, result: { ok: true } }),
    });
  }

  // 【補足】subscribeEvents() は非同期ジェネレーター（async generator）なので、
  // `for await ... of` でストリームが閉じるまで全イベントを集めて配列で返す。
  async function collect(
    t: AcpHttpTransport,
    sessionId: string,
  ): Promise<Array<{ id?: number; type: string; data: unknown }>> {
    const out: Array<{ id?: number; type: string; data: unknown }> = [];
    for await (const e of t.subscribeEvents(sessionId)) {
      out.push(e as { id?: number; type: string; data: unknown });
    }
    return out;
  }

  // 【補足】イベントが 1 件も来ない（idle）ストリームでも、接続が受理された時点で
  // DaemonSessionClient.waitForEventStream() が解決し、プロンプト送信がブロックされないこと。
  // 1 秒のタイムアウト（AbortSignal.timeout）内に解決しなければテストは失敗する。
  it('unblocks prompt submission on an accepted idle ACP HTTP stream', async () => {
    const { fetch } = initAwareFetch({
      subsequentReply: () =>
        new Response(new ReadableStream(), {
          headers: { 'content-type': 'text/event-stream' },
        }),
    });
    const transport = new AcpHttpTransport('http://d', undefined, fetch);
    const client = new DaemonClient({ baseUrl: 'http://d', transport });
    const session = new DaemonSessionClient({
      client,
      session: { sessionId: 'sa-1', workspaceCwd: '', attached: false },
    });
    const controller = new AbortController();
    const read = session.events({ signal: controller.signal }).next();
    try {
      await session.waitForEventStream(AbortSignal.timeout(1000));
    } finally {
      controller.abort();
      await read.catch(() => undefined);
      transport.dispose();
    }
  });

  it('opens GET /acp with Acp-Session-Id + Acp-Connection-Id (not REST /session/:id/events)', async () => {
    const { fetch, calls } = sessionStreamFetch([]);
    const t = new AcpHttpTransport('http://d', undefined, fetch);
    await collect(t, 'sess-1');

    const getCall = calls.find(
      (c) => c.method === 'GET' && c.url.endsWith('/acp'),
    );
    expect(getCall).toBeDefined();
    expect(getCall?.headers['acp-session-id']).toBe('sess-1');
    expect(getCall?.headers['acp-connection-id']).toBe('conn-1');
    // Must NOT use the REST session-events endpoint.
    // REST 版のセッションイベント用エンドポイント（/session/:id/events）を使ってはならない。
    expect(calls.some((c) => c.url.includes('/session/'))).toBe(false);
  });

  it('yields a session/update notification as a DaemonEvent stamped with the bus id from the `id:` line', async () => {
    const { fetch } = sessionStreamFetch([
      frame(42, {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-1',
          update: { sessionUpdate: 'agent_message_chunk', text: 'hi' },
        },
      }),
    ]);
    const t = new AcpHttpTransport('http://d', undefined, fetch);
    const events = await collect(t, 'sess-1');

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('agent_message_chunk');
    expect(events[0].id).toBe(42); // real bus cursor, not the synthetic id （合成 ID ではなく、本物のイベントバスのカーソル）
  });

  it('RESOLVES the matching pending request from a JSON-RPC response frame WITHOUT yielding it as an event — the W2 no-hang dispatch', async () => {
    // A response frame (id, no method) must dispatch to pending-RESOLUTION (the
    // core W2 fix — a `session/prompt` reply routed onto the session stream by
    // the daemon's `replySession` settles its promise instead of hanging), not
    // merely be swallowed. The following notification proves the stream keeps
    // flowing past it.
    //
    // 日本語
    // 応答フレーム（id あり・method なし）は、単に読み捨てるのではなく pending の「解決」に
    // 回さなければならない（W2 修正の核心。デーモンの `replySession` がセッションストリームに
    // 流した `session/prompt` の応答で Promise を確定させ、ハングさせない）。
    // 後続の通知が届くことで、応答フレームの後もストリームが流れ続けることを示している。
    const { fetch } = sessionStreamFetch([
      frame(undefined, {
        jsonrpc: '2.0',
        id: 999,
        result: { stopReason: 'end_turn' },
      }),
      frame(7, {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-1',
          update: { sessionUpdate: 'agent_thought_chunk', text: 't' },
        },
      }),
    ]);
    const t = new AcpHttpTransport('http://d', undefined, fetch);

    // Register a pending request with the response's id so we can assert the
    // frame RESOLVES it (and clears the entry), not just that it isn't yielded.
    // 応答と同じ id の pending を登録しておき、「イベントとして出ない」だけでなく
    // フレームが実際にそれを解決し（エントリも削除する）ことを確認できるようにする。
    // 【補足】`as unknown as {...}` は private フィールドにテストから触るための型キャスト。
    // TypeScript の private はコンパイル時だけの制約なので、実行時には参照できる。
    const pending = (
      t as unknown as {
        pending: Map<
          number,
          { resolve: (r: unknown) => void; reject: (e: Error) => void }
        >;
      }
    ).pending;
    let resolved: unknown;
    pending.set(999, {
      resolve: (r) => {
        resolved = r;
      },
      reject: () => {},
    });

    const events = await collect(t, 'sess-1');

    expect(resolved).toMatchObject({
      id: 999,
      result: { stopReason: 'end_turn' },
    });
    expect(pending.has(999)).toBe(false); // deleted on resolve （解決時に削除される）
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('agent_thought_chunk');
  });

  it('resets the bus cursor when a later id: line in the same frame is invalid, rather than keeping the stale earlier one (MselW)', async () => {
    // A proxy-mangled trailing `id:` must not let a wrong cursor ride the event.
    // プロキシに壊された後続の `id:` 行があった場合、誤ったカーソルをイベントに載せてはならない。
    // 【補足】SSE の仕様では同じフレーム内で後の id 行が前の値を上書きする。不正な値なら
    // 「カーソル無し」に戻すのが安全（誤ったカーソルで再開すると取りこぼしや重複が起きる）。
    const raw =
      `id: 5\n` +
      `id: notanumber\n` +
      `data: ${JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-1',
          update: { sessionUpdate: 'agent_message_chunk', text: 'x' },
        },
      })}\n\n`;
    const { fetch } = sessionStreamFetch([raw]);
    const t = new AcpHttpTransport('http://d', undefined, fetch);
    const events = await collect(t, 'sess-1');

    expect(events).toHaveLength(1);
    // The valid `5` was overridden+reset by the invalid second `id:` line.
    // 有効な `5` は、2 行目の不正な `id:` 行で上書きされリセットされた。
    expect(events[0].id).toBeUndefined();
  });

  it('yields a _qwen/notify envelope tagged with `kind` (as the daemon sends it) as a DaemonEvent, not silently dropped (M2bvl)', async () => {
    // The daemon's translateEvent stamps session-stream notifies under `kind`
    // (state_resync_required / replay_complete / stream_error). Reading only
    // `type` would drop them — starving the SDK of the resume signals.
    // デーモンの translateEvent は、セッションストリーム上の通知の種別を `kind` に入れる
    // （state_resync_required / replay_complete / stream_error）。`type` だけを読むと
    // これらを落としてしまい、SDK が再開（resume）に必要な合図を受け取れなくなる。
    const { fetch } = sessionStreamFetch([
      frame(11, {
        jsonrpc: '2.0',
        method: '_qwen/notify',
        params: {
          kind: 'state_resync_required',
          data: { reason: 'ring_evicted' },
        },
      }),
    ]);
    const t = new AcpHttpTransport('http://d', undefined, fetch);
    const events = await collect(t, 'sess-1');

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('state_resync_required');
    expect(events[0].id).toBe(11);
  });

  it('throws when an SSE reader buffer exceeds MAX_SSE_BUF_CHARS without a frame boundary (M3w6g)', async () => {
    // A server/proxy that streams bytes without ever emitting a `\n\n` boundary
    // would grow the buffer unbounded (OOM). The 16 MiB cap must fire.
    // `\n\n` の区切りを一度も出さずにバイトを流し続けるサーバー/プロキシがあると、
    // バッファが際限なく増える（メモリ不足 OOM）。16 MiB の上限で例外にならなければならない。
    const oversized = 'a'.repeat(16 * 1024 * 1024 + 1); // one chunk, no boundary （区切りの無い 1 チャンク）
    const { fetch } = sessionStreamFetch([oversized]);
    const t = new AcpHttpTransport('http://d', undefined, fetch);
    await expect(collect(t, 'sess-1')).rejects.toThrow(/exceeded/i);
    t.dispose();
  });

  it('rejects (not strands) a session-scoped pending when the subscription fails fast before its read loop (M4DWq fast-fail)', async () => {
    // The session GET returns 401, so subscribeEventsInner throws at the res.ok
    // check — BEFORE its read-loop finally. The pending sweep lives in the
    // wrapper finally (which always runs), so the pending must still be rejected.
    // セッションの GET が 401 を返すため、subscribeEventsInner は res.ok の確認で例外になる。
    // これは読み取りループの finally より前。しかし pending の一掃（sweep）は必ず実行される
    // ラッパー側の finally にあるので、この場合でも pending は拒否（reject）されなければならない。
    // 【補足】拒否されないと、その応答を待つ呼び出し元が永遠に待ち続ける（strand）。
    const fetchImpl = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const method = init?.method ?? 'GET';
        const headers: Record<string, string> = {};
        if (init?.headers && typeof init.headers === 'object') {
          for (const [k, v] of Object.entries(
            init.headers as Record<string, string>,
          )) {
            headers[k.toLowerCase()] = v;
          }
        }
        const body = typeof init?.body === 'string' ? init.body : null;
        if (url.endsWith('/acp') && method === 'POST') {
          const parsed = body ? JSON.parse(body) : {};
          return jsonResponse(
            200,
            { jsonrpc: '2.0', id: parsed.id, result: { v: 1 } },
            { 'acp-connection-id': 'conn-1' },
          );
        }
        // Session GET → 401, throws before the read loop.
        // セッションの GET → 401。読み取りループの前で例外になる。
        if (
          url.endsWith('/acp') &&
          method === 'GET' &&
          headers['acp-session-id']
        ) {
          return new Response('unauthorized', { status: 401 });
        }
        return jsonResponse(200, {});
      },
    ) as unknown as typeof globalThis.fetch;

    const t = new AcpHttpTransport('http://d', undefined, fetchImpl);
    const pending = (
      t as unknown as {
        pending: Map<
          number,
          {
            resolve: (r: unknown) => void;
            reject: (e: Error) => void;
            sessionId?: string;
          }
        >;
      }
    ).pending;
    const reject = vi.fn();
    pending.set(7, { resolve: () => {}, reject, sessionId: 'sess-1' });

    await expect(collect(t, 'sess-1')).rejects.toThrow();
    expect(reject).toHaveBeenCalledTimes(1); // swept by the wrapper finally （ラッパーの finally で一掃された）
    // ...and with the REAL cause (the 401), not a generic message (M4W9a).
    // ……しかも汎用メッセージではなく、本当の原因（401）付きで拒否されること。
    const reason = reject.mock.calls[0][0] as Error;
    expect(reason.message).toMatch(/401/);
    expect(pending.has(7)).toBe(false);
    t.dispose();
  });

  it('does not resolve a pending scoped to a DIFFERENT session — cross-session guard, consumer path (M4W9e)', async () => {
    // A reply with id 7 arrives on sess-1's stream, but pending 7 belongs to
    // sess-2. The scope guard must not cross-deliver it.
    // id 7 の応答が sess-1 のストリームに届くが、pending 7 は sess-2 のもの。
    // スコープのガードにより、別セッションへ誤配してはならない。
    const { fetch } = sessionStreamFetch([
      frame(undefined, { jsonrpc: '2.0', id: 7, result: { ok: true } }),
    ]);
    const t = new AcpHttpTransport('http://d', undefined, fetch);
    const pending = (
      t as unknown as {
        pending: Map<
          number,
          {
            resolve: (r: unknown) => void;
            reject: (e: Error) => void;
            sessionId?: string;
          }
        >;
      }
    ).pending;
    const resolve = vi.fn();
    pending.set(7, { resolve, reject: () => {}, sessionId: 'sess-2' });

    await collect(t, 'sess-1');

    expect(resolve).not.toHaveBeenCalled();
    expect(pending.has(7)).toBe(true); // untouched — wrong session （セッション違いなので手付かず）
    t.dispose();
  });

  // 【補足】上と同じセッション間ガードを、購読者がいないとき用の応答ポンプ
  // （pumpSessionReplies。private メソッドを直接呼ぶ）の経路でも確認する。
  it('pumpSessionReplies does not resolve a pending scoped to a different session — cross-session guard, pump path (M4W9e)', async () => {
    const { fetch } = sessionStreamFetch([
      frame(undefined, { jsonrpc: '2.0', id: 7, result: { ok: true } }),
    ]);
    const t = new AcpHttpTransport('http://d', undefined, fetch);
    const internals = t as unknown as {
      pending: Map<
        number,
        {
          resolve: (r: unknown) => void;
          reject: (e: Error) => void;
          sessionId?: string;
        }
      >;
      pumpSessionReplies: (s: string, sig: AbortSignal) => Promise<void>;
    };
    const resolve = vi.fn();
    internals.pending.set(7, {
      resolve,
      reject: () => {},
      sessionId: 'sess-2',
    });

    await internals.pumpSessionReplies('sess-1', new AbortController().signal);

    expect(resolve).not.toHaveBeenCalled();
    expect(internals.pending.has(7)).toBe(true);
    t.dispose();
  });

  // 【補足】セッションストリームが閉じたら、そのセッションの応答待ち（session/prompt 等）は
  // もう届かないので拒否する。一方、接続単位の pending は別経路で届くので残す。
  it('rejects in-flight session-scoped pendings when the subscription stream closes (M2iHz) — a session/prompt caller does not hang', async () => {
    const { fetch } = sessionStreamFetch([]); // stream closes with no frames （フレーム無しで閉じる）
    const t = new AcpHttpTransport('http://d', undefined, fetch);

    const pending = (
      t as unknown as {
        pending: Map<
          number,
          {
            resolve: (r: unknown) => void;
            reject: (e: Error) => void;
            sessionId?: string;
          }
        >;
      }
    ).pending;
    const sessionReject = vi.fn();
    const connReject = vi.fn();
    pending.set(42, {
      resolve: () => {},
      reject: sessionReject,
      sessionId: 'sess-1',
    });
    // A connection-scoped pending must survive — different scope, different route.
    // 接続単位の pending は残らなければならない — スコープも配送経路も違うため。
    pending.set(43, {
      resolve: () => {},
      reject: connReject,
      sessionId: undefined,
    });

    // Drain the (empty) session stream to its close; the inner finally sweeps.
    // （空の）セッションストリームを閉じるまで読み切る。内側の finally が一掃する。
    await collect(t, 'sess-1');

    expect(sessionReject).toHaveBeenCalledTimes(1);
    expect(pending.has(42)).toBe(false);
    expect(connReject).not.toHaveBeenCalled();
    expect(pending.has(43)).toBe(true);
    t.dispose();
  });

  // 【補足】テストから private な内部状態（応答ポンプの表と pending 表）を覗くための型。
  // sessionReplyPumps はセッション ID → { 中断用 AbortController, 参照カウント refs }。
  type ReplyPumpInternals = {
    sessionReplyPumps: Map<string, { abort: AbortController; refs: number }>;
    pending: Map<
      number,
      {
        resolve: (r: unknown) => void;
        reject: (e: Error) => void;
        sessionId?: string;
      }
    >;
  };

  it('a consumer subscription that takes over from a reply pump aborts+removes it synchronously and DELIVERS the reply (M3BYa/M3w6Y happy path)', async () => {
    // The session stream is single-reader: a consumer GET makes the daemon
    // detach an earlier no-iter reply pump. The consumer now owns delivery — its
    // stream carries the prompt reply, which must resolve the pending.
    // セッションストリームの読み手は 1 つだけ。利用者（consumer）が GET すると、デーモンは
    // 先に開いていた（誰もイテレートしていない）応答ポンプを切り離す。以後は利用者側が
    // 配送を担い、そのストリームに載ったプロンプト応答で pending を解決しなければならない。
    const { fetch } = sessionStreamFetch([
      frame(undefined, {
        jsonrpc: '2.0',
        id: 7,
        result: { stopReason: 'end_turn' },
      }),
    ]);
    const t = new AcpHttpTransport('http://d', undefined, fetch);
    const internals = t as unknown as ReplyPumpInternals;
    const pumpAbort = new AbortController();
    internals.sessionReplyPumps.set('sess-1', { abort: pumpAbort, refs: 1 });
    let resolved: unknown;
    internals.pending.set(7, {
      resolve: (r) => {
        resolved = r;
      },
      reject: () => {},
      sessionId: 'sess-1',
    });

    await collect(t, 'sess-1');

    expect(pumpAbort.signal.aborted).toBe(true); // pump aborted... （ポンプは中断され……）
    expect(internals.sessionReplyPumps.has('sess-1')).toBe(false); // ...AND removed synchronously （……かつ同期的に表から削除される）
    expect(resolved).toMatchObject({
      id: 7,
      result: { stopReason: 'end_turn' },
    });
    expect(internals.pending.has(7)).toBe(false);
    t.dispose();
  });

  it('a consumer that exits WITHOUT delivering rejects the taken-over pending instead of stranding it (M3w6Y)', async () => {
    // The async-cleanup race: if the pump entry were only aborted (not deleted
    // synchronously), the consumer sweep would defer to the still-present entry
    // while the pump's own sweep skips on abort — stranding the pending forever.
    // Synchronous removal makes the consumer sweep reject it.
    // 非同期の後片付けによる競合（race）: ポンプのエントリを中断するだけで同期的に削除しないと、
    // 利用者側の一掃は「まだポンプがいる」と判断して任せてしまい、一方ポンプ側の一掃は
    // 中断されたためスキップする — 結果 pending が永遠に放置される。
    // 同期的に削除することで、利用者側の一掃がそれを拒否できる。
    const { fetch } = sessionStreamFetch([]); // consumer stream opens then closes empty （利用者のストリームは開いてすぐ空のまま閉じる）
    const t = new AcpHttpTransport('http://d', undefined, fetch);
    const internals = t as unknown as ReplyPumpInternals;
    const pumpAbort = new AbortController();
    internals.sessionReplyPumps.set('sess-1', { abort: pumpAbort, refs: 1 });
    const reject = vi.fn();
    internals.pending.set(7, {
      resolve: () => {},
      reject,
      sessionId: 'sess-1',
    });

    await collect(t, 'sess-1');

    expect(pumpAbort.signal.aborted).toBe(true);
    expect(internals.sessionReplyPumps.has('sess-1')).toBe(false);
    expect(reject).toHaveBeenCalledTimes(1); // rejected, NOT stranded （放置されずに拒否される）
    expect(internals.pending.has(7)).toBe(false);
    t.dispose();
  });

  // 【補足】デーモンからの権限確認要求（ツール実行の許可を求める JSON-RPC リクエスト）が、
  // SDK の permission_request イベント（requestId 付き）として利用者に届くことを確認する。
  it('surfaces a session/request_permission request as a permission_request event', async () => {
    const { fetch } = sessionStreamFetch([
      frame(9, {
        jsonrpc: '2.0',
        id: 5,
        method: 'session/request_permission',
        params: {
          sessionId: 'sess-1',
          toolCall: { name: 'write_file' },
          options: [{ optionId: 'allow' }],
          _meta: { qwen: { requestId: 'req-1' } },
        },
      }),
    ]);
    const t = new AcpHttpTransport('http://d', undefined, fetch);
    const events = await collect(t, 'sess-1');

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('permission_request');
    expect((events[0].data as { requestId: string }).requestId).toBe('req-1');
    expect(events[0].id).toBe(9);
  });

  it('writes the Last-Event-ID header on the outbound GET when resuming', async () => {
    // The entire resume value proposition depends on this cursor reaching the
    // wire; without this assertion a regression would silently degrade to
    // live-only with no test failing.
    // 再開（resume）機能の価値は、このカーソルが実際に通信に乗ることに全面的に依存している。
    // この検証が無いと、退行（regression）してもテストは落ちず、黙って「ライブのみ」
    // （切断中のイベントを取りこぼす）に劣化してしまう。
    // 【補足】Last-Event-ID は SSE 標準の再開用ヘッダー。サーバーはその ID より後のイベントから再送する。
    const { fetch, calls } = sessionStreamFetch([]);
    const t = new AcpHttpTransport('http://d', undefined, fetch);
    for await (const _e of t.subscribeEvents('sess-1', { lastEventId: 42 })) {
      // drain (empty stream)
      // 読み切るだけ（ストリームは空）
    }

    const getCall = calls.find(
      (c) => c.method === 'GET' && c.url.endsWith('/acp'),
    );
    expect(getCall).toBeDefined();
    expect(getCall?.headers['last-event-id']).toBe('42');
  });

  it('omits the Last-Event-ID header on a first (non-resume) connect', async () => {
    const { fetch, calls } = sessionStreamFetch([]);
    const t = new AcpHttpTransport('http://d', undefined, fetch);
    await collect(t, 'sess-1');

    const getCall = calls.find(
      (c) => c.method === 'GET' && c.url.endsWith('/acp'),
    );
    expect(getCall?.headers['last-event-id']).toBeUndefined();
  });

  // 【補足】REST 版 SSE 専用のオプション（clientId、接続理由、前回ストリーム ID、受理コールバック）は
  // ACP HTTP では使わないので、クエリ文字列やヘッダーに出さず、コールバックも呼ばないこと。
  it('ignores REST SSE identity, reason, lineage, and accepted callbacks', async () => {
    const { fetch, calls } = sessionStreamFetch([]);
    const t = new AcpHttpTransport('http://d', undefined, fetch);
    const onSseStreamAccepted = vi.fn();
    for await (const _e of t.subscribeEvents('sess-1', {
      clientId: 'client-1',
      sseConnectReason: 'prompt_restart',
      previousSseStreamId: '123e4567-e89b-42d3-a456-426614174000',
      onSseStreamAccepted,
    })) {
      // drain (empty stream)
      // 読み切るだけ（ストリームは空）
    }

    const getCall = calls.find(
      (c) => c.method === 'GET' && c.url.endsWith('/acp'),
    );
    expect(getCall).toBeDefined();
    expect(new URL(getCall!.url).search).toBe('');
    expect(getCall?.headers['x-qwen-client-id']).toBeUndefined();
    expect(onSseStreamAccepted).not.toHaveBeenCalled();
  });

  // 【補足】エポック（epoch）はデーモン側イベント列の「世代」。デーモン再起動などで
  // イベント ID が振り直された場合に、古いカーソルでの再開を検出するために再開カーソルと一緒に送る。
  it('sends X-Qwen-Event-Epoch alongside the resume cursor (DAEMON-001)', async () => {
    const { fetch, calls } = sessionStreamFetch([]);
    const t = new AcpHttpTransport('http://d', undefined, fetch);
    for await (const _e of t.subscribeEvents('sess-1', {
      lastEventId: 42,
      epoch: 'epoch-abc',
    })) {
      // drain (empty stream)
      // 読み切るだけ（ストリームは空）
    }

    const getCall = calls.find(
      (c) => c.method === 'GET' && c.url.endsWith('/acp'),
    );
    expect(getCall?.headers['last-event-id']).toBe('42');
    expect(getCall?.headers['x-qwen-event-epoch']).toBe('epoch-abc');
  });

  it('does NOT send the epoch header without a resume cursor (meaningless alone)', async () => {
    const { fetch, calls } = sessionStreamFetch([]);
    const t = new AcpHttpTransport('http://d', undefined, fetch);
    for await (const _e of t.subscribeEvents('sess-1', {
      epoch: 'epoch-abc',
    })) {
      // drain (empty stream)
      // 読み切るだけ（ストリームは空）
    }

    const getCall = calls.find(
      (c) => c.method === 'GET' && c.url.endsWith('/acp'),
    );
    expect(getCall?.headers['x-qwen-event-epoch']).toBeUndefined();
  });

  // 【補足】サーバーが返したエポックを onEpoch コールバックで利用者に通知する（次回の再開時に使う）。
  it('reports the response X-Qwen-Event-Epoch header via onEpoch', async () => {
    const { fetch } = initAwareFetch({
      connectionIdHeader: 'conn-1',
      subsequentReply: (req) => {
        if (req.method === 'GET' && req.headers['acp-session-id']) {
          const res = sseResponse([]);
          res.headers.set('x-qwen-event-epoch', 'epoch-from-server');
          return res;
        }
        return jsonResponse(200, {
          jsonrpc: '2.0',
          id: 1,
          result: { ok: true },
        });
      },
    });
    const t = new AcpHttpTransport('http://d', undefined, fetch);
    const onEpoch = vi.fn();
    for await (const _e of t.subscribeEvents('sess-1', { onEpoch })) {
      // drain (empty stream)
      // 読み切るだけ（ストリームは空）
    }
    expect(onEpoch).toHaveBeenCalledTimes(1);
    expect(onEpoch).toHaveBeenCalledWith('epoch-from-server');
  });

  it('does not invoke onEpoch when the response carries no epoch header', async () => {
    const { fetch } = sessionStreamFetch([]);
    const t = new AcpHttpTransport('http://d', undefined, fetch);
    const onEpoch = vi.fn();
    for await (const _e of t.subscribeEvents('sess-1', { onEpoch })) {
      // drain (empty stream)
      // 読み切るだけ（ストリームは空）
    }
    expect(onEpoch).not.toHaveBeenCalled();
  });

  it('does not raise an unhandled rejection when the signal is already aborted at entry', async () => {
    // The mock fetch ignores the signal, so the read loop is reached with
    // `signal.aborted === true`: the loop never enters and `Promise.race`
    // never consumes the abort rejection. The no-op `.catch` on abortPromise
    // keeps that from surfacing as an unhandled rejection (which vitest would
    // fail the run on).
    // モック fetch はシグナルを無視するので、`signal.aborted === true` の状態で読み取りループに
    // 到達する。するとループに入らず、`Promise.race` が中断による reject を消費しない。
    // abortPromise に付けた何もしない `.catch` が、それを「未処理の reject（unhandled rejection）」
    // として表面化させないようにしている（表面化すると vitest は実行全体を失敗にする）。
    const { fetch } = sessionStreamFetch([
      frame(1, {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-1',
          update: { sessionUpdate: 'agent_message_chunk', text: 'x' },
        },
      }),
    ]);
    const t = new AcpHttpTransport('http://d', undefined, fetch);
    const ctrl = new AbortController();
    ctrl.abort();

    const out: unknown[] = [];
    for await (const e of t.subscribeEvents('sess-1', {
      signal: ctrl.signal,
    })) {
      out.push(e);
    }
    expect(out).toEqual([]); // aborted at entry → no frames consumed （入口で中断済み → フレームは消費されない）
    // Give any stray rejection a tick to surface before the test ends.
    // テスト終了前に、取り残された reject が表面化する猶予を 1 ティック与える。
    await new Promise((r) => setTimeout(r, 0));
  });
});

// 【補足】ここからは「応答ポンプ（session-reply pump）」のテスト。session/prompt などの応答は
// セッションストリームに流れてくるため、利用者が subscribeEvents を開いていないと応答を
// 受け取れずハングする。そこでトランスポートが裏で GET /acp を開いて応答だけを拾う。
// 同一セッションの複数要求ではポンプを共有し（参照カウント）、最後の要求が終わったら閉じる。
describe('AcpHttpTransport — session-reply pump (no-subscriber session RPC)', () => {
  it('resolves a session/prompt whose reply rides the session stream WITHOUT the caller iterating subscribeEvents', async () => {
    // wenshao MsOpi: the daemon answers POST /session/:id/prompt with 202 and
    // routes the final JSON-RPC result onto the SESSION stream. A DaemonClient
    // that never opens subscribeEvents would hang. The transport now opens a
    // background reply pump for session-reply methods, so fetch() resolves.
    // （wenshao 氏の指摘 MsOpi）デーモンは POST /session/:id/prompt に 202 を返し、最終的な
    // JSON-RPC の結果はセッションストリームに流す。subscribeEvents を開かない DaemonClient は
    // ハングしてしまう。現在のトランスポートは、セッションで応答するメソッドについて裏で
    // 応答ポンプを開くので、fetch() が解決する。
    let promptId: number | undefined;
    const fetchImpl = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const method = init?.method ?? 'GET';
        const headers: Record<string, string> = {};
        if (init?.headers && typeof init.headers === 'object') {
          for (const [k, v] of Object.entries(
            init.headers as Record<string, string>,
          )) {
            headers[k.toLowerCase()] = v;
          }
        }
        const body = typeof init?.body === 'string' ? init.body : null;

        if (url.endsWith('/acp') && method === 'POST') {
          const parsed = body ? JSON.parse(body) : {};
          if (parsed.method === 'initialize') {
            return jsonResponse(
              200,
              { jsonrpc: '2.0', id: parsed.id, result: { v: 1 } },
              { 'acp-connection-id': 'conn-1' },
            );
          }
          if (parsed.method === 'session/prompt') {
            promptId = parsed.id as number;
            return new Response(null, { status: 202 });
          }
          return jsonResponse(200, {
            jsonrpc: '2.0',
            id: parsed.id,
            result: { ok: true },
          });
        }

        // Background session-reply pump: GET /acp + Acp-Session-Id → serve the
        // prompt's JSON-RPC result (id captured from the POST above).
        // 裏の応答ポンプ: GET /acp + Acp-Session-Id → プロンプトの JSON-RPC 結果を返す
        // （id は上の POST で取得したもの）。
        if (
          url.endsWith('/acp') &&
          method === 'GET' &&
          headers['acp-session-id']
        ) {
          return sseResponse([
            `data: ${JSON.stringify({
              jsonrpc: '2.0',
              id: promptId,
              result: { stopReason: 'end_turn' },
            })}\n\n`,
          ]);
        }
        // Connection-scoped stream (no Acp-Session-Id) → nothing to deliver.
        // 接続単位のストリーム（Acp-Session-Id なし）→ 配るものは無い。
        if (url.endsWith('/acp') && method === 'GET') {
          return sseResponse([]);
        }
        return jsonResponse(200, {});
      },
    ) as unknown as typeof globalThis.fetch;

    const t = new AcpHttpTransport('http://d', undefined, fetchImpl);
    const res = await t.fetch('http://d/session/sess-1/prompt', {
      method: 'POST',
      body: JSON.stringify({ prompt: [{ type: 'text', text: 'hi' }] }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ stopReason: 'end_turn' });
    t.dispose();
  });

  it('two concurrent session-scoped requests SHARE one reply pump (ref-counted): one GET /acp, both resolve, pump tears down only after both settle', async () => {
    // doudouOUC: the ref-counting contract (entry.refs++ per request, abort only
    // on the LAST release) is the core correctness property — a double-release
    // would abort the pump while a second request is still in-flight. Fire two
    // session/prompt POSTs concurrently and assert they share ONE GET /acp.
    // （doudouOUC 氏の指摘）参照カウントの約束事（要求ごとに entry.refs++、最後の解放でだけ中断）が
    // 正しさの核心。二重解放があると、2 つ目の要求がまだ処理中なのにポンプを止めてしまう。
    // session/prompt の POST を 2 つ同時に投げ、GET /acp が 1 回だけで共有されることを確認する。
    const promptIds: number[] = [];
    let sessionGetCalls = 0;
    const enc = new TextEncoder();
    const fetchImpl = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const method = init?.method ?? 'GET';
        const headers: Record<string, string> = {};
        if (init?.headers && typeof init.headers === 'object') {
          for (const [k, v] of Object.entries(
            init.headers as Record<string, string>,
          )) {
            headers[k.toLowerCase()] = v;
          }
        }
        const body = typeof init?.body === 'string' ? init.body : null;
        if (url.endsWith('/acp') && method === 'POST') {
          const parsed = body ? JSON.parse(body) : {};
          if (parsed.method === 'initialize') {
            return jsonResponse(
              200,
              { jsonrpc: '2.0', id: parsed.id, result: { v: 1 } },
              { 'acp-connection-id': 'conn-1' },
            );
          }
          if (parsed.method === 'session/prompt') {
            promptIds.push(parsed.id as number);
            return new Response(null, { status: 202 });
          }
          return jsonResponse(200, {
            jsonrpc: '2.0',
            id: parsed.id,
            result: { ok: true },
          });
        }
        // The shared session reply pump: ONE GET /acp with Acp-Session-Id serves
        // BOTH prompt replies. Enqueue on a macrotask so both POSTs have
        // registered their ids first.
        // 共有の応答ポンプ: Acp-Session-Id 付きの GET /acp 1 本で両方のプロンプト応答を配る。
        // 両方の POST が先に id を登録し終えるよう、マクロタスク（setTimeout 等）で積む。
        if (
          url.endsWith('/acp') &&
          method === 'GET' &&
          headers['acp-session-id']
        ) {
          sessionGetCalls++;
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                setTimeout(() => {
                  for (const id of promptIds) {
                    controller.enqueue(
                      enc.encode(
                        `data: ${JSON.stringify({
                          jsonrpc: '2.0',
                          id,
                          result: { stopReason: 'end_turn' },
                        })}\n\n`,
                      ),
                    );
                  }
                  controller.close();
                }, 0);
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        if (url.endsWith('/acp') && method === 'GET') return sseResponse([]);
        return jsonResponse(200, {});
      },
    ) as unknown as typeof globalThis.fetch;

    const t = new AcpHttpTransport('http://d', undefined, fetchImpl);
    const mkPrompt = () =>
      t
        .fetch('http://d/session/sess-1/prompt', {
          method: 'POST',
          body: JSON.stringify({ prompt: [{ type: 'text', text: 'hi' }] }),
        })
        .then((r) => r.json());
    const [a, b] = await Promise.all([mkPrompt(), mkPrompt()]);

    expect(a).toEqual({ stopReason: 'end_turn' });
    expect(b).toEqual({ stopReason: 'end_turn' });
    // Both shared a single reply pump (one session-scoped GET), not one each.
    // 両者は応答ポンプを 1 つ共有した（セッション単位の GET は 1 回）。それぞれに 1 つではない。
    expect(sessionGetCalls).toBe(1);
    // The pump tore down after the last release.
    // 最後の解放の後でポンプは片付けられた。
    expect(
      (
        t as unknown as { sessionReplyPumps: Map<string, unknown> }
      ).sessionReplyPumps.has('sess-1'),
    ).toBe(false);
    t.dispose();
  });

  // 【補足】応答ポンプの GET が SSE でない本文（CDN/プロキシのエラーページ等）を返した場合、
  // それを解析しようとしたりハングしたりせず、原因付きで要求を失敗させることを確認する。
  it('rejects (does not parse garbage / hang) a no-subscriber session/prompt when the reply pump GET returns a non-SSE content-type (M3pAM)', async () => {
    const fetchImpl = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const method = init?.method ?? 'GET';
        const headers: Record<string, string> = {};
        if (init?.headers && typeof init.headers === 'object') {
          for (const [k, v] of Object.entries(
            init.headers as Record<string, string>,
          )) {
            headers[k.toLowerCase()] = v;
          }
        }
        const body = typeof init?.body === 'string' ? init.body : null;
        if (url.endsWith('/acp') && method === 'POST') {
          const parsed = body ? JSON.parse(body) : {};
          if (parsed.method === 'initialize') {
            return jsonResponse(
              200,
              { jsonrpc: '2.0', id: parsed.id, result: { v: 1 } },
              { 'acp-connection-id': 'conn-1' },
            );
          }
          if (parsed.method === 'session/prompt') {
            return new Response(null, { status: 202 });
          }
          return jsonResponse(200, {
            jsonrpc: '2.0',
            id: parsed.id,
            result: { ok: true },
          });
        }
        // Reply pump GET → 200 but a non-SSE HTML body (CDN/proxy error page).
        // Must be rejected by the content-type guard, not fed to the parser.
        // 応答ポンプの GET → 200 だが本文は SSE でない HTML（CDN/プロキシのエラーページ）。
        // パーサーに渡さず、content-type の検査で弾かなければならない。
        if (
          url.endsWith('/acp') &&
          method === 'GET' &&
          headers['acp-session-id']
        ) {
          return new Response('<html>error</html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        }
        if (url.endsWith('/acp') && method === 'GET') {
          return sseResponse([]);
        }
        return jsonResponse(200, {});
      },
    ) as unknown as typeof globalThis.fetch;

    const t = new AcpHttpTransport('http://d', undefined, fetchImpl);
    // The rejection must carry the pump's actual cause (content-type guard),
    // not a generic "closed unexpectedly" — proves pumpError reaches the caller.
    // 拒否の理由は汎用の「予期せず閉じた」ではなく、ポンプの本当の原因（content-type 検査）で
    // なければならない — pumpError が呼び出し元まで届くことの証明。
    await expect(
      t.fetch('http://d/session/sess-1/prompt', {
        method: 'POST',
        body: JSON.stringify({ prompt: [{ type: 'text', text: 'hi' }] }),
      }),
    ).rejects.toThrow(/expected content-type/i);
    t.dispose();
  });

  it('a connection-stream failure rejects only CONNECTION-scoped pendings, never a session-scoped reply the session stream will deliver (MselM)', async () => {
    // The two stream pumps share one `pending` map. A connection-stream error
    // must sweep only its own scope — rejecting a session-scoped `session/prompt`
    // here would spuriously fail a request the session stream is about to
    // resolve (the non-deterministic cross-stream race MselM reports).
    // 2 つのストリームポンプは 1 つの `pending` 表を共有している。接続ストリームのエラーで
    // 一掃してよいのは自分のスコープ（接続単位）だけ。ここでセッション単位の `session/prompt` を
    // 拒否すると、セッションストリームがまさに解決しようとしている要求を誤って失敗させてしまう
    // （MselM が報告した、ストリーム間の非決定的な競合）。
    const fetchImpl = vi.fn(async () => {
      // Any GET /acp (the conn stream pump) fails → triggers the catch sweep.
      // どの GET /acp（接続ストリームのポンプ）も失敗 → catch 内の一掃が走る。
      throw new Error('conn stream boom');
    }) as unknown as typeof globalThis.fetch;
    const t = new AcpHttpTransport('http://d', undefined, fetchImpl);

    const pending = (
      t as unknown as {
        pending: Map<
          number,
          {
            resolve: (r: unknown) => void;
            reject: (e: Error) => void;
            sessionId?: string;
          }
        >;
      }
    ).pending;
    const sessionReject = vi.fn();
    const connReject = vi.fn();
    pending.set(1, {
      resolve: () => {},
      reject: sessionReject,
      sessionId: 'sess-1',
    });
    pending.set(2, {
      resolve: () => {},
      reject: connReject,
      sessionId: undefined,
    });

    // Open the connection stream; its pump rejects → the catch runs the sweep.
    // 接続ストリームを開く。そのポンプが reject → catch で一掃が走る。
    (t as unknown as { openConnStream: () => void }).openConnStream();
    // Let the rejected pump's microtasks settle.
    // reject されたポンプのマイクロタスク（Promise の後続処理）が落ち着くのを待つ。
    await new Promise((r) => setTimeout(r, 0));

    // Connection-scoped pending swept; session-scoped one preserved.
    // 接続単位の pending は一掃され、セッション単位のものは残る。
    expect(connReject).toHaveBeenCalledTimes(1);
    expect(pending.has(2)).toBe(false);
    expect(sessionReject).not.toHaveBeenCalled();
    expect(pending.has(1)).toBe(true);
    t.dispose();
  });

  it('resolves a conn-scoped reply delivered with CRLF (`\\r\\n\\r\\n`) frame separators, not just LF', async () => {
    // The conn-stream pump must use the same CRLF-aware framing as the session
    // readers. A server/proxy emitting `\r\n\r\n` separators produces no `\n\n`
    // substring, so the old LF-only `indexOf('\n\n')` never found a boundary —
    // the buffer grew to the cap and the pump died, leaving every conn-scoped
    // reply unresolved.
    // 接続ストリームのポンプも、セッション側の読み手と同じく CRLF を考慮したフレーム分割を
    // 使わなければならない。サーバー/プロキシが `\r\n\r\n` で区切ると `\n\n` という
    // 部分文字列は現れないため、旧実装の LF 専用 `indexOf('\n\n')` では区切りが見つからず、
    // バッファが上限まで膨らんでポンプが死に、接続単位の応答がすべて未解決のまま残っていた。
    const crlfFrame = `data: ${JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      result: { ok: true },
    })}\r\n\r\n`;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.endsWith('/acp')) return sseResponse([crlfFrame]);
      return jsonResponse(200, { ok: true });
    }) as unknown as typeof globalThis.fetch;
    const t = new AcpHttpTransport('http://d', undefined, fetchImpl);

    const pending = (
      t as unknown as {
        pending: Map<
          number,
          {
            resolve: (r: unknown) => void;
            reject: (e: Error) => void;
            sessionId?: string;
          }
        >;
      }
    ).pending;
    let resolved: unknown;
    pending.set(7, {
      resolve: (r) => {
        resolved = r;
      },
      reject: () => {},
      sessionId: undefined,
    });

    (t as unknown as { openConnStream: () => void }).openConnStream();
    // Let the pump read the body and dispatch.
    // ポンプが本文を読んで振り分けるのを待つ。
    await new Promise((r) => setTimeout(r, 0));

    expect(resolved).toMatchObject({ id: 7, result: { ok: true } });
    expect(pending.has(7)).toBe(false);
    t.dispose();
  });

  it('rejects conn-scoped pendings and reopens the stream when GET /acp returns 500 (no silent hang)', async () => {
    // A non-2xx conn stream must NOT resolve the pump silently: that would
    // leave connection-scoped pendings hung forever AND leave `connStreamAbort`
    // non-null so the next request never reopens the stream.
    // 2xx 以外の接続ストリームで、ポンプを黙って正常終了させてはならない。そうすると
    // 接続単位の pending が永遠にハングし、さらに `connStreamAbort` が残ったままになるので
    // 次のリクエストでもストリームが開き直されない。
    let getCalls = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.endsWith('/acp')) {
        getCalls++;
        return new Response('nope', {
          status: 500,
          statusText: 'Server Error',
        });
      }
      return jsonResponse(200, { ok: true });
    }) as unknown as typeof globalThis.fetch;
    const t = new AcpHttpTransport('http://d', undefined, fetchImpl);

    const internals = t as unknown as {
      pending: Map<
        number,
        {
          resolve: (r: unknown) => void;
          reject: (e: Error) => void;
          sessionId?: string;
        }
      >;
      connStreamAbort: AbortController | undefined;
      openConnStream: () => void;
      ensureConnStream: () => void;
    };
    const connReject = vi.fn();
    const sessionReject = vi.fn();
    internals.pending.set(1, {
      resolve: () => {},
      reject: connReject,
      sessionId: undefined,
    });
    internals.pending.set(2, {
      resolve: () => {},
      reject: sessionReject,
      sessionId: 'sess-1',
    });

    internals.openConnStream();
    await new Promise((r) => setTimeout(r, 0));

    // Conn-scoped pending rejected; session-scoped one left for its own stream.
    // 接続単位の pending は拒否され、セッション単位のものは自分のストリームのために残される。
    expect(connReject).toHaveBeenCalledTimes(1);
    expect(internals.pending.has(1)).toBe(false);
    expect(sessionReject).not.toHaveBeenCalled();
    expect(internals.pending.has(2)).toBe(true);

    // `connStreamAbort` cleared → the next request reopens rather than hanging.
    // `connStreamAbort` がクリアされた → 次のリクエストではハングせずストリームを開き直す。
    expect(internals.connStreamAbort).toBeUndefined();
    internals.ensureConnStream();
    await new Promise((r) => setTimeout(r, 0));
    expect(getCalls).toBe(2);

    t.dispose();
  });

  it('the conn-stream pump never resolves a SESSION-scoped pending (cross-stream scope guard, mirrors the session readers)', async () => {
    // doudouOUC: the connection stream carries only conn-scoped replies. A reply
    // frame whose id collides with a session-scoped pending (a daemon routing
    // regression) must NOT be cross-delivered here — the same guard the session
    // readers and the openConnStream error sweep already enforce.
    // （doudouOUC 氏の指摘）接続ストリームが運ぶのは接続単位の応答だけ。id がセッション単位の
    // pending と衝突する応答フレーム（デーモン側の配送の退行）が来ても、ここで誤配しては
    // ならない — セッション側の読み手や openConnStream のエラー一掃がすでに守っているのと同じガード。
    const replyFrame = `data: ${JSON.stringify({
      jsonrpc: '2.0',
      id: 5,
      result: { leaked: true },
    })}\n\n`;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.endsWith('/acp')) return sseResponse([replyFrame]);
      return jsonResponse(200, { ok: true });
    }) as unknown as typeof globalThis.fetch;
    const t = new AcpHttpTransport('http://d', undefined, fetchImpl);

    const pending = (
      t as unknown as {
        pending: Map<
          number,
          {
            resolve: (r: unknown) => void;
            reject: (e: Error) => void;
            sessionId?: string;
          }
        >;
      }
    ).pending;
    const resolve = vi.fn();
    pending.set(5, { resolve, reject: () => {}, sessionId: 'sess-1' });

    (t as unknown as { openConnStream: () => void }).openConnStream();
    await new Promise((r) => setTimeout(r, 0));

    // Session-scoped pending left untouched for its OWN session stream.
    // セッション単位の pending は、それ自身のセッションストリームのために手付かずで残す。
    expect(resolve).not.toHaveBeenCalled();
    expect(pending.has(5)).toBe(true);
    t.dispose();
  });
});
