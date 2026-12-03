/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { AcpWsTransport } from '../../src/daemon/AcpWsTransport.js';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonSessionClient } from '../../src/daemon/DaemonSessionClient.js';
import { DaemonTransportClosedError } from '../../src/daemon/DaemonTransport.js';
import {
  matchRoute,
  synthesizeResponse,
  jsonRpcErrorToHttpStatus,
} from '../../src/daemon/acpTransportUtils.js';

// 【補足】このファイルの役割: src/daemon/AcpWsTransport.ts（WebSocket 1 本で ACP を話す
// DaemonTransport 実装）と、HTTP 版と共有する src/daemon/acpTransportUtils.ts のユニットテスト。
// 本物の WebSocket サーバーは使わず、globalThis.WebSocket / globalThis.fetch を
// 偽物（FakeWebSocket など）に差し替えて検証する。差し替えたグローバルは finally や
// afterEach で必ず元に戻す（他のテストへの影響を防ぐため）。

// ---------------------------------------------------------------------------
// Since real WebSocket testing is impractical, we test:
// 1. Constructor & static properties
// 2. The route matching + response synthesis used by AcpWsTransport
// 3. Dispose behavior
// 4. acpTransportUtils shared helpers
//
// 日本語
// 本物の WebSocket を使ったテストは現実的でないため、次の点をテストする:
// 1. コンストラクタと固定プロパティ
// 2. AcpWsTransport が使うルート照合とレスポンス合成
// 3. dispose の挙動
// 4. acpTransportUtils の共有ヘルパー
// ---------------------------------------------------------------------------

describe('AcpWsTransport', () => {
  // ---- Static properties ------------------------------------------------
  // ---- 固定プロパティ ----
  // 【補足】WS 版は supportsReplay が false（切断中のイベント再送＝リプレイに対応しない）。

  describe('static properties', () => {
    it('type is "acp-ws"', () => {
      const transport = new AcpWsTransport('ws://localhost:8080/acp');
      expect(transport.type).toBe('acp-ws');
      transport.dispose();
    });

    it('supportsReplay is false', () => {
      const transport = new AcpWsTransport('ws://localhost:8080/acp');
      expect(transport.supportsReplay).toBe(false);
      transport.dispose();
    });

    it('connected starts as false', () => {
      const transport = new AcpWsTransport('ws://localhost:8080/acp');
      expect(transport.connected).toBe(false);
      transport.dispose();
    });
  });

  // ---- Constructor ------------------------------------------------------
  // ---- コンストラクタ ----

  describe('constructor', () => {
    it('stores wsUrl and optional token', () => {
      const t1 = new AcpWsTransport('ws://host/acp', 'tok-123');
      expect(t1.type).toBe('acp-ws');
      t1.dispose();

      const t2 = new AcpWsTransport('ws://host/acp');
      expect(t2.type).toBe('acp-ws');
      t2.dispose();
    });

    // 【補足】GET /capabilities は ACP の initialize 応答を流用せず、REST の /capabilities を
    // 通常の fetch で取得して返すこと（features などデーモン固有の情報は REST 側にしかないため）。
    // FakeWebSocket は接続直後に onopen を呼び、送られた要求には initialize 風の応答を返す偽物。
    // queueMicrotask() は「現在の処理が終わった直後」にコールバックを実行させる関数で、
    // 本物の WebSocket のイベントが非同期に届く様子を真似ている。
    it('uses REST capabilities instead of the ACP initialize envelope', async () => {
      const originalWebSocket = globalThis.WebSocket;
      const originalFetch = Object.getOwnPropertyDescriptor(
        globalThis,
        'fetch',
      );
      class FakeWebSocket {
        onopen: (() => void) | null = null;
        onmessage: ((event: { data: string }) => void) | null = null;
        onclose: (() => void) | null = null;
        onerror: (() => void) | null = null;

        constructor() {
          queueMicrotask(() => this.onopen?.());
        }

        send(payload: string) {
          const request = JSON.parse(payload) as { id: number };
          queueMicrotask(() =>
            this.onmessage?.({
              data: JSON.stringify({
                jsonrpc: '2.0',
                id: request.id,
                result: { protocolVersion: 1, agentCapabilities: {} },
              }),
            }),
          );
        }

        close() {
          this.onclose?.();
        }
      }
      Object.defineProperty(globalThis, 'WebSocket', {
        configurable: true,
        value: FakeWebSocket,
      });
      const restFetch = vi.fn(async () =>
        synthesizeResponse(200, {
          v: 1,
          mode: 'http-bridge',
          features: ['session_id_override'],
          transports: ['acp-ws'],
        }),
      );
      Object.defineProperty(globalThis, 'fetch', {
        configurable: true,
        value: restFetch,
      });
      const transport = new AcpWsTransport('ws://daemon/acp');

      try {
        const response = await transport.fetch('http://daemon/capabilities', {
          method: 'GET',
        });
        await expect(response.json()).resolves.toMatchObject({
          features: ['session_id_override'],
        });
        expect(restFetch).toHaveBeenCalledOnce();
      } finally {
        transport.dispose();
        Object.defineProperty(globalThis, 'WebSocket', {
          configurable: true,
          value: originalWebSocket,
        });
        if (originalFetch) {
          Object.defineProperty(globalThis, 'fetch', originalFetch);
        } else {
          Reflect.deleteProperty(globalThis, 'fetch');
        }
      }
    });

    // 【補足】fetch が存在しない環境（古い実行環境など）でもコンストラクタ自体は例外を投げないこと。
    it('constructs when globalThis.fetch is undefined', () => {
      const originalFetch = Object.getOwnPropertyDescriptor(
        globalThis,
        'fetch',
      );
      Reflect.deleteProperty(globalThis, 'fetch');
      try {
        expect(() => new AcpWsTransport('ws://host/acp')).not.toThrow();
      } finally {
        if (originalFetch) {
          Object.defineProperty(globalThis, 'fetch', originalFetch);
        }
      }
    });

    // 【補足】REST の /capabilities が 200 でも中身がデーモンの形式でなければ採用せず、
    // ACP initialize の結果から作った最小限の能力情報（features: []）にフォールバックすること。
    // 一方 401 などの HTTP エラーはそのまま呼び出し元に返す（認証エラーを隠さない）。
    it('falls back for a malformed 200 and preserves REST errors', async () => {
      const originalWebSocket = globalThis.WebSocket;
      const originalFetch = Object.getOwnPropertyDescriptor(
        globalThis,
        'fetch',
      );
      class FakeWebSocket {
        onopen: (() => void) | null = null;
        onmessage: ((event: { data: string }) => void) | null = null;
        onclose: (() => void) | null = null;
        onerror: (() => void) | null = null;

        constructor() {
          queueMicrotask(() => this.onopen?.());
        }

        send(payload: string) {
          const request = JSON.parse(payload) as { id: number };
          queueMicrotask(() =>
            this.onmessage?.({
              data: JSON.stringify({
                jsonrpc: '2.0',
                id: request.id,
                result: { protocolVersion: 1, agentCapabilities: {} },
              }),
            }),
          );
        }

        close() {
          this.onclose?.();
        }
      }
      Object.defineProperty(globalThis, 'WebSocket', {
        configurable: true,
        value: FakeWebSocket,
      });
      // A reverse proxy / SPA answering 200 with a body that is not the
      // daemon capabilities envelope must not be accepted as one.
      // リバースプロキシや SPA（シングルページアプリ）が、デーモンの capabilities 形式ではない
      // 本文で 200 を返してきても、それを capabilities として受け入れてはならない。
      const restFetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(
          synthesizeResponse(200, { index: 'spa fallback, no features' }),
        )
        .mockResolvedValueOnce(
          synthesizeResponse(401, { error: 'unauthorized' }),
        );
      Object.defineProperty(globalThis, 'fetch', {
        configurable: true,
        value: restFetch,
      });
      const transport = new AcpWsTransport('ws://daemon/acp');

      try {
        const response = await transport.fetch('http://daemon/capabilities', {
          method: 'GET',
        });
        await expect(response.json()).resolves.toMatchObject({
          protocolVersion: 1,
          features: [],
        });
        const unauthorized = await transport.fetch(
          'http://daemon/capabilities',
          { method: 'GET' },
        );
        expect(unauthorized.status).toBe(401);
        expect(restFetch).toHaveBeenCalledTimes(2);
      } finally {
        transport.dispose();
        Object.defineProperty(globalThis, 'WebSocket', {
          configurable: true,
          value: originalWebSocket,
        });
        if (originalFetch) {
          Object.defineProperty(globalThis, 'fetch', originalFetch);
        } else {
          Reflect.deleteProperty(globalThis, 'fetch');
        }
      }
    });
  });

  // 【補足】接続済みトランスポートでのセッション操作のテスト。beforeEach で FakeWebSocket を
  // 差し込み、送信された JSON-RPC フレームを frames 配列に記録して検査する。
  // initialize にだけ応答を返し、それ以外（session/prompt など）には応答しない。
  describe('connected session transport', () => {
    let original: PropertyDescriptor | undefined;
    let frames: Array<Record<string, unknown>>;
    let transport: AcpWsTransport;

    beforeEach(() => {
      original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
      frames = [];
      class FakeWebSocket {
        static readonly OPEN = 1;
        readonly readyState = 1;
        onopen: (() => void) | null = null;
        onmessage: ((event: { data: string }) => void) | null = null;
        onclose: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor() {
          queueMicrotask(() => this.onopen?.());
        }
        send(payload: string) {
          const frame = JSON.parse(payload) as Record<string, unknown>;
          frames.push(frame);
          if (frame['method'] === 'initialize')
            queueMicrotask(() =>
              this.onmessage?.({
                data: JSON.stringify({
                  jsonrpc: '2.0',
                  id: frame['id'],
                  result: { protocolVersion: 1, agentCapabilities: {} },
                }),
              }),
            );
        }
        close() {
          this.onclose?.();
        }
      }
      Object.defineProperty(globalThis, 'WebSocket', {
        configurable: true,
        value: FakeWebSocket,
      });
      transport = new AcpWsTransport('ws://daemon/acp');
    });

    afterEach(() => {
      transport.dispose();
      if (original) Object.defineProperty(globalThis, 'WebSocket', original);
      else Reflect.deleteProperty(globalThis, 'WebSocket');
    });

    // 【補足】イベントが来ない購読でも waitForEventStream() が解決し、プロンプト送信を
    // ブロックしないこと（HTTP 版の同名テストと対になる）。
    it('unblocks prompt submission on an idle ACP WebSocket subscription', async () => {
      const client = new DaemonClient({ baseUrl: 'http://daemon', transport });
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
      }
    });

    // 【補足】DaemonClient.cancel() の取り消し理由（cancelReason）とクライアント ID が、
    // session/cancel 通知の params._meta に両方載ること。
    it('preserves both explicit cancellation reason and header client identity', async () => {
      const client = new DaemonClient({ baseUrl: 'http://daemon', transport });
      await client.cancel('s-1', 'client-1', { cancelReason: 'interrupted' });
      expect(
        frames.filter((frame) => frame['method'] === 'session/cancel'),
      ).toEqual([
        expect.objectContaining({
          params: {
            sessionId: 's-1',
            _meta: {
              'qwen.cancelReason': 'interrupted',
              clientId: 'client-1',
            },
          },
        }),
      ]);
    });

    // 【補足】it.each は同じテストを引数違いで繰り返す vitest の機能（JUnit の
    // @ParameterizedTest に相当）。進行中の session/prompt を AbortController で中断すると、
    // 理由の有無にかかわらず cancelReason='interrupted' の session/cancel 通知が送られ、
    // 呼び出し元の Promise は AbortError で reject されることを確認する。
    it.each([
      [undefined, 'interrupted'],
      ['caller stopped', 'interrupted'],
    ] as const)(
      'forwards an abort as %s cancellation',
      async (reason, expected) => {
        const controller = new AbortController();
        const request = transport.fetch('http://daemon/session/s1/prompt', {
          method: 'POST',
          body: '{}',
          signal: controller.signal,
        });
        await vi.waitFor(() =>
          expect(
            frames.some((frame) => frame['method'] === 'session/prompt'),
          ).toBe(true),
        );
        controller.abort(reason);
        await expect(request).rejects.toMatchObject({ name: 'AbortError' });
        expect(frames).toContainEqual(
          expect.objectContaining({
            method: 'session/cancel',
            params: {
              sessionId: 's1',
              _meta: { 'qwen.cancelReason': expected },
            },
          }),
        );
      },
    );
  });

  // ---- dispose() --------------------------------------------------------
  // ---- dispose()（後片付け）: dispose 後は fetch も subscribeEvents も例外になる ----

  describe('dispose()', () => {
    it('sets connected to false', () => {
      const transport = new AcpWsTransport('ws://host/acp');
      transport.dispose();
      expect(transport.connected).toBe(false);
    });

    it('is idempotent', () => {
      const transport = new AcpWsTransport('ws://host/acp');
      transport.dispose();
      expect(() => transport.dispose()).not.toThrow();
    });

    it('fetch throws after dispose', async () => {
      const transport = new AcpWsTransport('ws://host/acp');
      transport.dispose();
      await expect(
        transport.fetch('http://h/capabilities', { method: 'GET' }),
      ).rejects.toThrow(DaemonTransportClosedError);
    });

    it('subscribeEvents throws after dispose', async () => {
      const transport = new AcpWsTransport('ws://host/acp');
      transport.dispose();
      const gen = transport.subscribeEvents('s1');
      await expect(gen.next()).rejects.toThrow(DaemonTransportClosedError);
    });
  });
});

// ---------------------------------------------------------------------------
// acpTransportUtils — shared by both AcpWsTransport and AcpHttpTransport
// acpTransportUtils — AcpWsTransport と AcpHttpTransport の両方が使う共通ヘルパー
// ---------------------------------------------------------------------------

describe('acpTransportUtils', () => {
  // ---- matchRoute -------------------------------------------------------
  // ---- matchRoute: HTTP メソッド + パス → JSON-RPC メソッド（とパスパラメータ）の照合 ----
  // 【補足】一致しなければ null を返し、トランスポートは 404 を合成する。

  describe('matchRoute', () => {
    it('POST /session → session/new', () => {
      const result = matchRoute('/session', 'POST');
      expect(result).not.toBeNull();
      expect(result!.mapping.method).toBe('session/new');
    });

    it('POST /session/:id/prompt → session/prompt with sessionId', () => {
      const result = matchRoute('/session/abc/prompt', 'POST');
      expect(result).not.toBeNull();
      expect(result!.mapping.method).toBe('session/prompt');
      const params = result!.mapping.extractParams(
        result!.segments,
        { message: 'hello' },
        'POST',
      );
      expect(params.sessionId).toBe('abc');
      expect(params.message).toBe('hello');
    });

    it('DELETE /session/:id → session/close', () => {
      const result = matchRoute('/session/xyz', 'DELETE');
      expect(result).not.toBeNull();
      expect(result!.mapping.method).toBe('session/close');
    });

    it('GET /capabilities → _capabilities', () => {
      const result = matchRoute('/capabilities', 'GET');
      expect(result).not.toBeNull();
      expect(result!.mapping.method).toBe('_capabilities');
    });

    it('GET /health → _qwen/health', () => {
      const result = matchRoute('/health', 'GET');
      expect(result).not.toBeNull();
      expect(result!.mapping.method).toBe('_qwen/health');
    });

    it('returns null for unknown path', () => {
      expect(matchRoute('/totally-unknown', 'GET')).toBeNull();
    });

    it('returns null for wrong HTTP method', () => {
      expect(matchRoute('/session', 'GET')).toBeNull();
    });
  });

  // ---- synthesizeResponse -----------------------------------------------
  // ---- synthesizeResponse: JSON-RPC の結果から擬似的な HTTP Response を作る ----

  describe('synthesizeResponse', () => {
    it('creates a response with the given status', () => {
      const res = synthesizeResponse(200, { hello: 'world' });
      expect(res.status).toBe(200);
    });

    it('JSON-encodes the body', async () => {
      const res = synthesizeResponse(200, { key: 'value' });
      const body = await res.json();
      expect(body).toEqual({ key: 'value' });
    });

    it('sets content-type to application/json when body is present', () => {
      const res = synthesizeResponse(200, { data: true });
      expect(res.headers.get('content-type')).toBe('application/json');
    });

    it('returns empty body for null', async () => {
      const res = synthesizeResponse(204, null);
      expect(res.status).toBe(204);
      const text = await res.text();
      expect(text).toBe('');
    });

    it('handles nested objects', async () => {
      const res = synthesizeResponse(200, { a: { b: [1, 2, 3] } });
      const body = await res.json();
      expect(body.a.b).toEqual([1, 2, 3]);
    });
  });

  // ---- jsonRpcErrorToHttpStatus -----------------------------------------
  // ---- jsonRpcErrorToHttpStatus: JSON-RPC 標準エラーコード → HTTP ステータスの変換 ----
  // 【補足】DaemonClient は HTTP ステータスでエラー種別を判断するため、この対応表が重要。

  describe('jsonRpcErrorToHttpStatus', () => {
    it('-32600 (invalid request) → 400', () => {
      expect(jsonRpcErrorToHttpStatus(-32600)).toBe(400);
    });

    it('-32601 (method not found) → 404', () => {
      expect(jsonRpcErrorToHttpStatus(-32601)).toBe(404);
    });

    it('-32602 (invalid params) → 400', () => {
      expect(jsonRpcErrorToHttpStatus(-32602)).toBe(400);
    });

    it('-32603 (internal error) → 500', () => {
      expect(jsonRpcErrorToHttpStatus(-32603)).toBe(500);
    });

    it('-32700 (parse error) → 400', () => {
      expect(jsonRpcErrorToHttpStatus(-32700)).toBe(400);
    });

    it('unknown code → 500 (default)', () => {
      expect(jsonRpcErrorToHttpStatus(-1)).toBe(500);
      expect(jsonRpcErrorToHttpStatus(42)).toBe(500);
    });
  });
});

// ---------------------------------------------------------------------------
// Event queue cap & session filter behavior
// These are tested via the exported MAX_GENERATOR_QUEUE_SIZE constant
// behavior description; we verify the constant indirectly via route table
// since the queue is internal.
//
// 日本語
// イベントキューの上限とセッションによる絞り込みの挙動。
// これらはエクスポートされた MAX_GENERATOR_QUEUE_SIZE 定数の挙動説明を通じてテストする
// ことになっている。キューは内部実装なので、定数はルート表を通じて間接的に確認する。
// 【注意: 実装との差異】下の describe は実際にはルート照合（matchRoute）しか検証しておらず、
// キュー上限やセッション絞り込みのテストは含まれていない。
// ---------------------------------------------------------------------------

describe('AcpWsTransport – route mapping used by fetch()', () => {
  // These tests verify that the URL→method mapping the transport would
  // use at runtime is correct. In a real scenario, `fetch()` calls
  // `matchRoute()` internally.
  // これらのテストは、トランスポートが実行時に使う URL → メソッドの対応が正しいことを
  // 確認する。実際の動作では `fetch()` が内部で `matchRoute()` を呼ぶ。

  // 【補足】cancel は応答を待たない「通知」（JSON-RPC の id なし）として扱われる。
  it('POST /session/:id/cancel is a notification', () => {
    const result = matchRoute('/session/s1/cancel', 'POST');
    expect(result).not.toBeNull();
    expect(result!.mapping.notification).toBe(true);
    expect(result!.mapping.method).toBe('session/cancel');
  });

  it('POST /session/:id/load extracts sessionId', () => {
    const result = matchRoute('/session/my-session/load', 'POST');
    expect(result).not.toBeNull();
    const params = result!.mapping.extractParams(
      result!.segments,
      { checkpoint: 5 },
      'POST',
    );
    expect(params).toEqual({ sessionId: 'my-session', checkpoint: 5 });
  });

  it('POST /session/:id/permission/:reqId extracts both params', () => {
    const result = matchRoute('/session/s1/permission/r2', 'POST');
    expect(result).not.toBeNull();
    const params = result!.mapping.extractParams(
      result!.segments,
      { allow: true },
      'POST',
    );
    expect(params.sessionId).toBe('s1');
    expect(params.requestId).toBe('r2');
    expect(params.allow).toBe(true);
  });

  it('GET /workspace/path/to/file extracts path', () => {
    const result = matchRoute('/workspace/path/to/file', 'GET');
    expect(result).not.toBeNull();
    const params = result!.mapping.extractParams(
      result!.segments,
      undefined,
      'GET',
    );
    expect(params.path).toBe('path/to/file');
  });

  it('PATCH /session/:id/metadata extracts sessionId', () => {
    const result = matchRoute('/session/s5/metadata', 'PATCH');
    expect(result).not.toBeNull();
    const params = result!.mapping.extractParams(
      result!.segments,
      { title: 'new' },
      'PATCH',
    );
    expect(params.sessionId).toBe('s5');
    expect(params.title).toBe('new');
  });
});
