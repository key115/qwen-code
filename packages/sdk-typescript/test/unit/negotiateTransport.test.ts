/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { negotiateTransport } from '../../src/daemon/negotiateTransport.js';

// ---------------------------------------------------------------------------
// We need to mock globalThis.fetch since negotiateTransport uses it.
// ---------------------------------------------------------------------------
// negotiateTransport はグローバルの fetch を使うので、globalThis.fetch をモックに差し替える必要がある。
//
// 【補足】このファイルの役割: src/daemon/negotiateTransport.ts のテスト。negotiateTransport は
// DaemonClient がデーモンへ接続する際に `GET /capabilities` を呼び、応答の transports 配列を見て
// 使う通信方式を決める。優先順位は acp-ws（WebSocket）→ acp-http → rest で、
// capabilities の取得失敗・タイムアウト・不正な応答では常に最も保守的な rest に代替（fallback）する。
// ここでは選択ロジック、probe のタイムアウト（既定 5000ms）、トークンの送り方、返るトランスポートの性質を検証する。

// 【補足】テスト後に元へ戻すため、本物の fetch を退避しておく。
const originalFetch = globalThis.fetch;

// 【補足】globalThis.fetch を、URL 文字列と init を handler に渡すモックへ差し替える。
// fetch の第 1 引数は string / URL / Request のいずれも取りうるので、URL 文字列に正規化している。
function installMockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): void {
  globalThis.fetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      return handler(url, init);
    },
  ) as unknown as typeof globalThis.fetch;
}

// 【補足】「途中で止まる（stall する）」fetch を仕込むテスト用の仕掛け（fixture）。タイムアウト検証に使う。
// オプション:
// - firstChunk: ヘッダー送信後、ボディの最初に流すデータ（その後は止まる）。
// - headers: 応答ヘッダー。
// - abortBody: false にすると、AbortSignal で中断されてもボディを失敗させない（既定は失敗させる）。
// - stallBeforeHeaders: true ならヘッダーすら返さず、Promise を保留したままにする。
// 返り値で、リクエスト開始の通知（requestStarted）、渡された AbortSignal、ボディを外から操作する
// controller、後片付け用 cleanup() を公開する。ReadableStream の controller を使うと、
// テストが任意のタイミングでデータ追加（enqueue）・終了（close）・失敗（error）を起こせる。
function installStallingFetch(
  opts: {
    firstChunk?: string;
    headers?: HeadersInit;
    abortBody?: boolean;
    stallBeforeHeaders?: boolean;
  } = {},
) {
  let signal: AbortSignal | undefined;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let release!: (reason: unknown) => void;
  let started!: () => void;
  const requestStarted = new Promise<void>((resolve) => {
    started = resolve;
  });

  installMockFetch((_url, init) => {
    signal = init?.signal ?? undefined;
    const response = opts.stallBeforeHeaders
      ? new Promise<Response>((_resolve, reject) => {
          release = reject;
        })
      : new Response(
          new ReadableStream<Uint8Array>({
            start(bodyController) {
              controller = bodyController;
              release = (reason) => controller.error(reason);
              if (opts.firstChunk !== undefined) {
                controller.enqueue(new TextEncoder().encode(opts.firstChunk));
              }
            },
          }),
          { headers: opts.headers },
        );
    if (opts.abortBody !== false) {
      signal?.addEventListener('abort', () => release(signal?.reason), {
        once: true,
      });
    }
    started();
    return response;
  });

  return {
    requestStarted,
    get signal() {
      return signal;
    },
    get controller() {
      return controller;
    },
    async cleanup(pending?: ReturnType<typeof negotiateTransport>) {
      release(new Error('fixture cleanup'));
      (await pending)?.dispose();
    },
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
// テスト本体

// 【補足】まず fixture（installStallingFetch）自体が意図どおり動くことを確かめる。
// 最初のチャンクとヘッダーは届き、続きの read() は止まったままで、abort すると中断理由で reject される。
// これが壊れていると、以下のタイムアウト系テストの結果が信用できなくなる。
describe('capabilities fetch fixture', () => {
  it('delivers the first chunk and headers, then rejects a stalled read on abort', async () => {
    const fixture = installStallingFetch({
      firstChunk: '{"transports":',
      headers: { 'content-type': 'application/json' },
    });
    const abort = new AbortController();
    const response = await fetch('http://localhost:8080/capabilities', {
      signal: abort.signal,
    });
    const reader = response.body!.getReader();
    try {
      expect(response.headers.get('content-type')).toBe('application/json');
      expect(await reader.read()).toEqual({
        done: false,
        value: new TextEncoder().encode('{"transports":'),
      });
      const readRejected = vi.fn();
      void reader.read().catch(readRejected);
      const reason = new Error('fixture aborted');
      abort.abort(reason);
      await Promise.resolve();
      expect(readRejected).toHaveBeenCalledWith(reason);
    } finally {
      await fixture.cleanup();
      reader.releaseLock();
    }
  });
});

describe('negotiateTransport', () => {
  // ---- REST fallback cases ----------------------------------------------
  // REST への代替（fallback）となるケース
  // 【補足】transports が無い・rest のみ・空配列・取得失敗・500 応答のいずれでも rest を選ぶこと。

  describe('REST fallback', () => {
    it('returns REST when capabilities has no transports field', async () => {
      installMockFetch((url) => {
        if (url.includes('/capabilities')) {
          return jsonResponse(200, { v: 1 });
        }
        return jsonResponse(200, {});
      });

      const transport = await negotiateTransport('http://localhost:8080');
      expect(transport.type).toBe('rest');
      transport.dispose();
    });

    it('returns REST when capabilities has transports: ["rest"]', async () => {
      installMockFetch((url) => {
        if (url.includes('/capabilities')) {
          return jsonResponse(200, { v: 1, transports: ['rest'] });
        }
        return jsonResponse(200, {});
      });

      const transport = await negotiateTransport('http://localhost:8080');
      expect(transport.type).toBe('rest');
      transport.dispose();
    });

    it('returns REST when capabilities has empty transports array', async () => {
      installMockFetch((url) => {
        if (url.includes('/capabilities')) {
          return jsonResponse(200, { v: 1, transports: [] });
        }
        return jsonResponse(200, {});
      });

      const transport = await negotiateTransport('http://localhost:8080');
      expect(transport.type).toBe('rest');
      transport.dispose();
    });

    it('falls back to REST on capabilities fetch failure', async () => {
      installMockFetch(() => {
        throw new Error('connection refused');
      });

      const transport = await negotiateTransport('http://localhost:8080');
      expect(transport.type).toBe('rest');
      transport.dispose();
    });

    it('falls back to REST on capabilities non-ok response', async () => {
      installMockFetch(() => {
        return jsonResponse(500, { error: 'server error' });
      });

      const transport = await negotiateTransport('http://localhost:8080');
      expect(transport.type).toBe('rest');
      transport.dispose();
    });
  });

  // ---- ACP-HTTP preference ----------------------------------------------
  // ACP-HTTP を優先するケース（acp-ws が無ければ rest より acp-http を選ぶ）

  describe('acp-http preference', () => {
    it('returns acp-http when capabilities includes acp-http but not acp-ws', async () => {
      installMockFetch((url) => {
        if (url.includes('/capabilities')) {
          return jsonResponse(200, { v: 1, transports: ['rest', 'acp-http'] });
        }
        return jsonResponse(200, {});
      });

      const transport = await negotiateTransport('http://localhost:8080');
      expect(transport.type).toBe('acp-http');
      transport.dispose();
    });
  });

  // ---- ACP-WS probe -----------------------------------------------------
  // ACP-WS（WebSocket）の疎通確認（probe）
  // 【補足】テスト環境には本物の WebSocket サーバーが無いので probe は失敗し、次の候補へ代替する。

  describe('acp-ws probe', () => {
    it('attempts WS probe when acp-ws is in transports list', async () => {
      // WS probe will fail since no real WebSocket server exists
      // 本物の WebSocket サーバーが無いので WS の probe は失敗する
      installMockFetch((url) => {
        if (url.includes('/capabilities')) {
          return jsonResponse(200, { v: 1, transports: ['acp-ws'] });
        }
        return jsonResponse(200, {});
      });

      // Should fall back to REST since WS probe fails
      // WS の probe が失敗するので REST に代替するはず
      const transport = await negotiateTransport(
        'http://localhost:8080',
        undefined,
        {
          probeTimeoutMs: 100,
        },
      );
      // It will fall back because the WS probe can't connect
      // WS の probe が接続できないので代替される
      // 【補足】環境差で万一つながっても落ちないよう、期待値は 'rest' と 'acp-ws' のどちらも許している。
      expect(['rest', 'acp-ws']).toContain(transport.type);
      transport.dispose();
    });

    it('falls back to REST on WS probe failure with acp-ws only', async () => {
      installMockFetch((url) => {
        if (url.includes('/capabilities')) {
          return jsonResponse(200, { v: 1, transports: ['acp-ws'] });
        }
        return jsonResponse(200, {});
      });

      const transport = await negotiateTransport(
        'http://localhost:8080',
        undefined,
        {
          probeTimeoutMs: 100,
        },
      );
      // WS won't connect in test, should fall back
      // テストでは WS が接続できないので代替されるはず
      expect(transport.type).toBe('rest');
      transport.dispose();
    });

    it('falls back to acp-http when WS probe fails and acp-http is available', async () => {
      installMockFetch((url) => {
        if (url.includes('/capabilities')) {
          return jsonResponse(200, {
            v: 1,
            transports: ['acp-ws', 'acp-http'],
          });
        }
        return jsonResponse(200, {});
      });

      const transport = await negotiateTransport(
        'http://localhost:8080',
        undefined,
        {
          probeTimeoutMs: 100,
        },
      );
      // WS fails, should try acp-http next
      // WS が失敗したら次に acp-http を試すはず
      expect(['acp-http', 'rest']).toContain(transport.type);
      transport.dispose();
    });
  });

  // ---- Probe timeout behavior -------------------------------------------
  // probe のタイムアウト動作
  // 【補足】フェイクタイマーで時間を 1ms 単位で進め、締め切り直前（99ms）では中断されず、
  // ちょうど締め切り（100ms）で AbortSignal が中断されて rest に代替することを確かめる。
  // 逆に、締め切り前に応答が完結した場合や JSON パースに失敗した場合は、タイマーが解除され
  // 後から abort されないこと（signal.aborted が false のまま）も確認する。

  describe('probe timeout', () => {
    it('falls back to REST when the capabilities body stalls after headers', async () => {
      vi.useFakeTimers();
      const fixture = installStallingFetch({
        firstChunk: '{"transports":',
        headers: { 'content-type': 'application/json' },
      });
      const pending = negotiateTransport('http://localhost:8080', undefined, {
        probeTimeoutMs: 100,
      });
      try {
        await fixture.requestStarted;
        await vi.advanceTimersByTimeAsync(99);
        expect(fixture.signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(fixture.signal?.aborted).toBe(true);
        expect((await pending).type).toBe('rest');
      } finally {
        await fixture.cleanup(pending);
      }
    });

    it('keeps a complete delayed capabilities response and clears its deadline', async () => {
      vi.useFakeTimers();
      const fixture = installStallingFetch({ abortBody: false });
      const pending = negotiateTransport('http://localhost:8080', undefined, {
        probeTimeoutMs: 100,
      });
      try {
        await fixture.requestStarted;
        await vi.advanceTimersByTimeAsync(99);
        fixture.controller.enqueue(
          new TextEncoder().encode('{"transports":["acp-http"]}'),
        );
        fixture.controller.close();
        expect((await pending).type).toBe('acp-http');
        await vi.advanceTimersByTimeAsync(100);
        expect(fixture.signal?.aborted).toBe(false);
      } finally {
        await fixture.cleanup(pending);
      }
    });

    it('clears the capabilities deadline when body parsing fails', async () => {
      vi.useFakeTimers();
      const fixture = installStallingFetch({ firstChunk: '{' });
      const pending = negotiateTransport('http://localhost:8080', undefined, {
        probeTimeoutMs: 100,
      });
      try {
        await fixture.requestStarted;
        fixture.controller.close();
        expect((await pending).type).toBe('rest');
        await vi.advanceTimersByTimeAsync(100);
        expect(fixture.signal?.aborted).toBe(false);
      } finally {
        await fixture.cleanup(pending);
      }
    });

    it('uses default 5000ms timeout when not specified', async () => {
      vi.useFakeTimers();
      const fixture = installStallingFetch();
      const pending = negotiateTransport('http://localhost:8080');
      try {
        await fixture.requestStarted;
        await vi.advanceTimersByTimeAsync(4_999);
        expect(fixture.signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(fixture.signal?.aborted).toBe(true);
        expect((await pending).type).toBe('rest');
      } finally {
        await fixture.cleanup(pending);
      }
    });

    it('custom probeTimeoutMs aborts a request whose headers never arrive', async () => {
      vi.useFakeTimers();
      const fixture = installStallingFetch({ stallBeforeHeaders: true });
      const pending = negotiateTransport('http://localhost:8080', undefined, {
        probeTimeoutMs: 100,
      });
      try {
        await fixture.requestStarted;
        await vi.advanceTimersByTimeAsync(99);
        expect(fixture.signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(fixture.signal?.aborted).toBe(true);
        expect((await pending).type).toBe('rest');
      } finally {
        await fixture.cleanup(pending);
      }
    });
  });

  // ---- Token handling ---------------------------------------------------
  // トークンの扱い
  // 【補足】トークンがあれば capabilities 取得時に `Authorization: Bearer <token>` を付け、無ければ付けないこと。

  describe('token handling', () => {
    it('passes token as Authorization header to capabilities probe', async () => {
      const capturedHeaders: Record<string, string> = {};
      installMockFetch((url, init) => {
        if (url.includes('/capabilities')) {
          if (init?.headers) {
            const h = new Headers(init.headers);
            h.forEach((v, k) => (capturedHeaders[k.toLowerCase()] = v));
          }
          return jsonResponse(200, { v: 1 });
        }
        return jsonResponse(200, {});
      });

      const transport = await negotiateTransport(
        'http://localhost:8080',
        'secret-token',
      );
      expect(capturedHeaders['authorization']).toBe('Bearer secret-token');
      transport.dispose();
    });

    it('does not send Authorization when no token', async () => {
      const capturedHeaders: Record<string, string> = {};
      installMockFetch((url, init) => {
        if (url.includes('/capabilities')) {
          if (init?.headers) {
            const h = new Headers(init.headers);
            h.forEach((v, k) => (capturedHeaders[k.toLowerCase()] = v));
          }
          return jsonResponse(200, { v: 1 });
        }
        return jsonResponse(200, {});
      });

      const transport = await negotiateTransport('http://localhost:8080');
      expect(capturedHeaders['authorization']).toBeUndefined();
      transport.dispose();
    });
  });

  // ---- supportsReplay ---------------------------------------------------
  // supportsReplay（イベントの再送＝リプレイに対応するか）などのトランスポートの性質
  // 【補足】REST トランスポートはリプレイ対応で、生成直後から接続済み（connected=true）として返ること。

  describe('transport properties', () => {
    it('REST transport supports replay', async () => {
      installMockFetch(() => jsonResponse(200, { v: 1 }));
      const transport = await negotiateTransport('http://localhost:8080');
      expect(transport.supportsReplay).toBe(true);
      transport.dispose();
    });

    it('returned transport is connected (REST)', async () => {
      installMockFetch(() => jsonResponse(200, { v: 1 }));
      const transport = await negotiateTransport('http://localhost:8080');
      expect(transport.connected).toBe(true);
      transport.dispose();
    });
  });
});
