/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: RestSseTransport（デーモン SDK の既定トランスポート）のユニットテスト。
// RestSseTransport は `qwen serve` デーモンへ
//   - 通常の API 呼び出し → そのまま HTTP fetch（REST）
//   - セッションのイベント購読 → GET /session/<id>/events の SSE（Server-Sent Events）ストリーム
// を行うクラス（packages/sdk-typescript/src/daemon/RestSseTransport.ts）。DaemonClient から使われる。
// 本テストでは本物のネットワークを使わず、fetch を差し替え（依存性注入）てリクエスト内容を記録し、
// ヘッダー・URL・再送（resume）用の情報・中断（AbortSignal）による接続の後始末を検証する。
// 特に「どの終了経路でも fetch を abort して TCP 接続を閉じる」ことはリソースリーク防止のため重要。
import { describe, it, expect, vi } from 'vitest';
import { RestSseTransport } from '../../src/daemon/RestSseTransport.js';
import { DaemonTransportClosedError } from '../../src/daemon/DaemonTransport.js';
import { DaemonHttpError } from '../../src/daemon/DaemonHttpError.js';

// ---------------------------------------------------------------------------
// Test helpers
// テスト用ヘルパー
// ---------------------------------------------------------------------------

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  signal?: AbortSignal | null;
}

// 【補足】fetch のモックを作る。呼ばれるたびに URL・メソッド・ヘッダー（小文字キーに正規化）・ボディ・
// AbortSignal を calls 配列に記録し、引数 reply が返す Response を返す。
// signal を記録しておくことで「テスト後にリクエストが abort されたか」を検査できる。
// `as unknown as typeof globalThis.fetch` は vi.fn() の型を fetch 型に無理やり合わせるための二段キャスト
// （TypeScript では無関係な型への直接キャストが禁止されるため unknown を経由する）。
function recordingFetch(
  reply: (req: CapturedRequest) => Response | Promise<Response>,
): { fetch: typeof globalThis.fetch; calls: CapturedRequest[] } {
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
        const h = new Headers(init.headers);
        h.forEach((v, k) => (headers[k.toLowerCase()] = v));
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
      return reply(captured);
    },
  ) as unknown as typeof globalThis.fetch;
  return { fetch: fetchImpl, calls };
}

// 【補足】指定ステータスの JSON レスポンスを作る小さなヘルパー。
function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// 【補足】SSE 形式のレスポンスを作る。frames（`data: {...}\n\n` を連結した文字列）を一度に流し、
// すぐにストリームを close する（＝サーバーが送信を終えた状態）。追加ヘッダーも指定できる。
function sseResponse(
  frames: string,
  headers: Record<string, string> = {},
): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(frames));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream', ...headers },
  });
}

// 【補足】frames を送った後もストリームを閉じない（サーバーが接続を保持し続ける）SSE レスポンス。
// 実際の SSE 接続と同じく「次のイベント待ち」の状態を再現する。クライアント側が読み取りを
// キャンセルすると cancel() → onCancel が呼ばれるので、「接続を正しく切ったか」を確認できる。
function heldOpenSseResponse(frames: string, onCancel?: () => void): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(frames));
    },
    cancel() {
      onCancel?.();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

// ---------------------------------------------------------------------------
// Tests
// テスト本体
// ---------------------------------------------------------------------------

describe('RestSseTransport', () => {
  // ---- Static properties ------------------------------------------------
  // ---- 静的なプロパティ（type / supportsReplay / connected）

  // 【補足】トランスポートの基本属性。type='rest' は DaemonClient 等がトランスポート種別を判別するため、
  // supportsReplay=true は SSE が Last-Event-ID による再送に対応していることを示す。
  // connected は REST がステートレスなので dispose 前は常に true、dispose 後に false になる。
  describe('static properties', () => {
    it('type is "rest"', () => {
      const { fetch } = recordingFetch(() => jsonResponse(200, {}));
      const transport = new RestSseTransport('http://d', undefined, fetch);
      expect(transport.type).toBe('rest');
    });

    it('supportsReplay is true', () => {
      const { fetch } = recordingFetch(() => jsonResponse(200, {}));
      const transport = new RestSseTransport('http://d', undefined, fetch);
      expect(transport.supportsReplay).toBe(true);
    });

    it('connected is true before dispose', () => {
      const { fetch } = recordingFetch(() => jsonResponse(200, {}));
      const transport = new RestSseTransport('http://d', undefined, fetch);
      expect(transport.connected).toBe(true);
    });

    it('connected is false after dispose', () => {
      const { fetch } = recordingFetch(() => jsonResponse(200, {}));
      const transport = new RestSseTransport('http://d', undefined, fetch);
      transport.dispose();
      expect(transport.connected).toBe(false);
    });
  });

  // ---- fetch() ----------------------------------------------------------
  // ---- fetch()：通常の REST 呼び出し

  // 【補足】fetch() は注入された fetch へ URL・ヘッダー・ボディをそのまま委譲し、レスポンスも加工せず返すこと、
  // dispose 後は DaemonTransportClosedError を投げること、ネットワークエラーはそのまま伝搬することを確認する。
  describe('fetch()', () => {
    it('delegates url and init to the injected fetch', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(200, { ok: 1 }),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);

      const res = await transport.fetch('http://d/health', {
        method: 'GET',
        headers: { 'X-Custom': 'val' },
      });
      expect(res.status).toBe(200);
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe('http://d/health');
      expect(calls[0].method).toBe('GET');
    });

    it('passes headers through', async () => {
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, {}));
      const transport = new RestSseTransport('http://d', undefined, fetch);

      await transport.fetch('http://d/foo', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer xyz',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });

      expect(calls[0].headers['authorization']).toBe('Bearer xyz');
      expect(calls[0].headers['content-type']).toBe('application/json');
    });

    it('passes body through', async () => {
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, {}));
      const transport = new RestSseTransport('http://d', undefined, fetch);

      const body = JSON.stringify({ prompt: 'hi' });
      await transport.fetch('http://d/session', {
        method: 'POST',
        body,
      });
      expect(calls[0].body).toBe(body);
    });

    it('returns the injected fetch response directly', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(201, { sessionId: 's1' }),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);

      const res = await transport.fetch('http://d/session', { method: 'POST' });
      expect(res.status).toBe(201);
      const data = await res.json();
      expect(data).toEqual({ sessionId: 's1' });
    });

    it('throws DaemonTransportClosedError after dispose', async () => {
      const { fetch } = recordingFetch(() => jsonResponse(200, {}));
      const transport = new RestSseTransport('http://d', undefined, fetch);
      transport.dispose();
      await expect(
        transport.fetch('http://d/health', { method: 'GET' }),
      ).rejects.toThrow(DaemonTransportClosedError);
    });

    it('propagates fetch errors', async () => {
      const { fetch } = recordingFetch(() => {
        throw new Error('network down');
      });
      const transport = new RestSseTransport('http://d', undefined, fetch);
      await expect(
        transport.fetch('http://d/health', { method: 'GET' }),
      ).rejects.toThrow('network down');
    });
  });

  // ---- subscribeEvents() ------------------------------------------------
  // ---- subscribeEvents()：SSE によるイベント購読

  // 【補足】subscribeEvents() は AsyncGenerator を返し、gen.next() を最初に呼んだ時点で実際に fetch が走る
  // （ジェネレーターは遅延実行）。そのため各テストは `await gen.next()` してから calls を確認している。
  // 検証観点:
  //   1. URL（/session/<id>/events、maxQueued クエリ、診断用クエリ）とヘッダー（Authorization、
  //      Last-Event-ID、X-Qwen-Event-Epoch、Accept）の組み立て
  //   2. レスポンス検証（content-type が SSE でない・非 2xx・ボディ無し → エラー）
  //   3. SSE フレームを DaemonEvent に変換して yield すること
  //   4. どんな終わり方（正常終了・break・return・throw・エラー・signal・dispose）でも
  //      リクエストを abort して接続を解放すること
  describe('subscribeEvents()', () => {
    it('builds correct URL from baseUrl + sessionId', async () => {
      const { fetch, calls } = recordingFetch(() =>
        sseResponse('data: {"type":"a","data":{},"id":1,"v":1}\n\n'),
      );
      const transport = new RestSseTransport(
        'http://daemon:8080',
        undefined,
        fetch,
      );

      const gen = transport.subscribeEvents('session-42');
      const first = await gen.next();
      expect(first.done).toBe(false);
      expect(calls[0].url).toBe('http://daemon:8080/session/session-42/events');
    });

    it('sets Authorization header when token provided', async () => {
      const { fetch, calls } = recordingFetch(() =>
        sseResponse('data: {"type":"a","data":{},"id":1,"v":1}\n\n'),
      );
      const transport = new RestSseTransport(
        'http://d',
        'my-secret-token',
        fetch,
      );
      const gen = transport.subscribeEvents('s1');
      await gen.next();
      expect(calls[0].headers['authorization']).toBe('Bearer my-secret-token');
    });

    it('does not set Authorization header when no token', async () => {
      const { fetch, calls } = recordingFetch(() =>
        sseResponse('data: {"type":"a","data":{},"id":1,"v":1}\n\n'),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const gen = transport.subscribeEvents('s1');
      await gen.next();
      expect(calls[0].headers['authorization']).toBeUndefined();
    });

    it('sets Last-Event-ID header when lastEventId provided', async () => {
      const { fetch, calls } = recordingFetch(() =>
        sseResponse('data: {"type":"a","data":{},"id":2,"v":1}\n\n'),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const gen = transport.subscribeEvents('s1', { lastEventId: 99 });
      await gen.next();
      expect(calls[0].headers['last-event-id']).toBe('99');
    });

    // 【補足】epoch はデーモンのイベント番号系列の「世代」を表す ID。デーモン再起動などでイベント ID が
    // 振り直された場合に、古い lastEventId で誤った位置から再送されるのを防ぐため、再送カーソル
    // （Last-Event-ID）と一緒に送る。
    it('sends X-Qwen-Event-Epoch alongside the resume cursor', async () => {
      const { fetch, calls } = recordingFetch(() =>
        sseResponse('data: {"type":"a","data":{},"id":2,"v":1}\n\n'),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const gen = transport.subscribeEvents('s1', {
        lastEventId: 99,
        epoch: 'epoch-abc',
      });
      await gen.next();
      expect(calls[0].headers['last-event-id']).toBe('99');
      expect(calls[0].headers['x-qwen-event-epoch']).toBe('epoch-abc');
    });

    it('does NOT send the epoch header without a resume cursor (meaningless alone)', async () => {
      const { fetch, calls } = recordingFetch(() =>
        sseResponse('data: {"type":"a","data":{},"id":1,"v":1}\n\n'),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const gen = transport.subscribeEvents('s1', { epoch: 'epoch-abc' });
      await gen.next();
      expect(calls[0].headers['x-qwen-event-epoch']).toBeUndefined();
    });

    // 【補足】サーバーが返した現在の epoch を onEpoch コールバックで呼び出し側へ通知すること。
    // 呼び出し側（再接続ロジック）は次回の再接続時にこの値を送り返す。
    it('reports the response X-Qwen-Event-Epoch header via onEpoch', async () => {
      const { fetch } = recordingFetch(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    'data: {"type":"a","data":{},"id":1,"v":1}\n\n',
                  ),
                );
                controller.close();
              },
            }),
            {
              status: 200,
              headers: {
                'content-type': 'text/event-stream',
                'x-qwen-event-epoch': 'epoch-from-server',
              },
            },
          ),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const onEpoch = vi.fn();
      const gen = transport.subscribeEvents('s1', { onEpoch });
      await gen.next();
      expect(onEpoch).toHaveBeenCalledTimes(1);
      expect(onEpoch).toHaveBeenCalledWith('epoch-from-server');
    });

    it('does not invoke onEpoch when the response carries no epoch header', async () => {
      const { fetch } = recordingFetch(() =>
        sseResponse('data: {"type":"a","data":{},"id":1,"v":1}\n\n'),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const onEpoch = vi.fn();
      const gen = transport.subscribeEvents('s1', { onEpoch });
      await gen.next();
      expect(onEpoch).not.toHaveBeenCalled();
    });

    it('applies maxQueued query parameter', async () => {
      const { fetch, calls } = recordingFetch(() =>
        sseResponse('data: {"type":"a","data":{},"id":1,"v":1}\n\n'),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const gen = transport.subscribeEvents('s1', { maxQueued: 50 });
      await gen.next();
      expect(calls[0].url).toContain('?maxQueued=50');
    });

    // 【補足】診断情報: クライアント ID（ヘッダー）、接続理由 connectReason と直前のストリーム ID
    // previousStreamId（クエリ）を送り、サーバーが返す x-qwen-sse-stream-id（UUID）を onSseStreamAccepted で
    // 通知する。大文字で返っても小文字に正規化されることも確認している。デーモン側のログで
    // 「どの SSE 接続がどの接続の張り直しか」を追跡するための仕組み【推測】。
    it('sends SSE diagnostics and accepts a valid response stream id', async () => {
      const streamId = '019535d9-3df7-7a61-8f6d-6f37c39c5f19';
      const predecessor = '22222222-2222-4222-8222-222222222222';
      const { fetch, calls } = recordingFetch(() =>
        sseResponse('data: {"type":"a","data":{},"id":1,"v":1}\n\n', {
          'x-qwen-sse-stream-id': streamId.toUpperCase(),
        }),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const onSseStreamAccepted = vi.fn();
      const gen = transport.subscribeEvents('s1', {
        clientId: 'client-1',
        sseConnectReason: 'prompt_restart',
        previousSseStreamId: predecessor,
        onSseStreamAccepted,
      });

      await gen.next();

      const url = new URL(calls[0].url);
      expect(calls[0].headers['x-qwen-client-id']).toBe('client-1');
      expect(url.searchParams.get('connectReason')).toBe('prompt_restart');
      expect(url.searchParams.get('previousStreamId')).toBe(predecessor);
      expect(onSseStreamAccepted).toHaveBeenCalledOnce();
      expect(onSseStreamAccepted).toHaveBeenCalledWith(streamId);
    });

    // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。ストリーム ID ヘッダーが
    // 無い／UUID でない場合は undefined として通知される（接続自体は受け入れる）ことを確認する。
    it.each([undefined, 'not-a-stream-id'])(
      'reports an omitted or invalid response stream id as undefined (%s)',
      async (streamId) => {
        const { fetch } = recordingFetch(() =>
          sseResponse(
            'data: {"type":"a","data":{},"id":1,"v":1}\n\n',
            streamId ? { 'x-qwen-sse-stream-id': streamId } : {},
          ),
        );
        const transport = new RestSseTransport('http://d', undefined, fetch);
        const onSseStreamAccepted = vi.fn();
        const gen = transport.subscribeEvents('s1', {
          onSseStreamAccepted,
        });

        await gen.next();

        expect(onSseStreamAccepted).toHaveBeenCalledOnce();
        expect(onSseStreamAccepted).toHaveBeenCalledWith(undefined);
      },
    );

    it('does not append maxQueued when not specified', async () => {
      const { fetch, calls } = recordingFetch(() =>
        sseResponse('data: {"type":"a","data":{},"id":1,"v":1}\n\n'),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const gen = transport.subscribeEvents('s1');
      await gen.next();
      expect(calls[0].url).not.toContain('maxQueued');
    });

    // 【補足】ここから 3 つは異常レスポンスのテスト。いずれもエラーを投げるだけでなく、
    // 使わなくなったリクエストを abort（signal.aborted === true）して接続を残さないこと、
    // onSseStreamAccepted を呼ばない（接続成立とみなさない）ことを確認する。
    it('rejects non-SSE content-type', async () => {
      const { fetch, calls } = recordingFetch(
        () =>
          new Response('not sse', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const onSseStreamAccepted = vi.fn();
      const gen = transport.subscribeEvents('s1', { onSseStreamAccepted });
      await expect(gen.next()).rejects.toThrow(DaemonHttpError);
      expect(calls[0].signal?.aborted).toBe(true);
      expect(onSseStreamAccepted).not.toHaveBeenCalled();
    });

    it('throws DaemonHttpError on non-ok response', async () => {
      const { fetch, calls } = recordingFetch(() =>
        jsonResponse(404, { error: 'session not found' }),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const onSseStreamAccepted = vi.fn();
      const gen = transport.subscribeEvents('s1', { onSseStreamAccepted });
      await expect(gen.next()).rejects.toThrow(DaemonHttpError);
      expect(calls[0].signal?.aborted).toBe(true);
      expect(onSseStreamAccepted).not.toHaveBeenCalled();
    });

    it('throws DaemonHttpError with correct status on non-ok response', async () => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(401, { error: 'unauthorized' }),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const gen = transport.subscribeEvents('s1');
      try {
        await gen.next();
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(DaemonHttpError);
        expect((err as DaemonHttpError).status).toBe(401);
      }
    });

    it('throws when response has no body', async () => {
      const { fetch, calls } = recordingFetch(
        () =>
          new Response(null, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const onSseStreamAccepted = vi.fn();
      const gen = transport.subscribeEvents('s1', { onSseStreamAccepted });
      await expect(gen.next()).rejects.toThrow('No SSE body');
      expect(calls[0].signal?.aborted).toBe(true);
      expect(onSseStreamAccepted).not.toHaveBeenCalled();
    });

    // 【補足】2 つの SSE フレームが 2 つの DaemonEvent として順に yield され、ストリーム終了後に abort されること。
    it('parses SSE frames into DaemonEvents', async () => {
      const frames = [
        'data: {"type":"update","data":{"msg":"hello"},"id":1,"v":1}\n\n',
        'data: {"type":"done","data":{},"id":2,"v":1}\n\n',
      ].join('');
      const { fetch, calls } = recordingFetch(() => sseResponse(frames));
      const transport = new RestSseTransport('http://d', undefined, fetch);

      const events: unknown[] = [];
      for await (const event of transport.subscribeEvents('s1')) {
        events.push(event);
      }
      expect(events).toHaveLength(2);
      expect((events[0] as { type: string }).type).toBe('update');
      expect((events[1] as { type: string }).type).toBe('done');
      expect(calls[0].signal?.aborted).toBe(true);
    });

    // 【補足】以下は「途中で購読をやめた場合」の後始末テスト。gen.return()（= for-await の break でも内部で呼ばれる）
    // や gen.throw() でジェネレーターを終了させると、fetch の signal が abort され、レスポンスボディの
    // cancel（onCancel）も呼ばれること。これが無いとデーモン側の購読者と TCP 接続がリークする。
    it('aborts the request when the generator is returned early', async () => {
      const onCancel = vi.fn();
      const { fetch, calls } = recordingFetch(() =>
        heldOpenSseResponse(
          'data: {"type":"a","data":{},"id":1,"v":1}\n\n',
          onCancel,
        ),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const gen = transport.subscribeEvents('s1');

      expect((await gen.next()).done).toBe(false);
      expect(calls[0].signal?.aborted).toBe(false);
      await gen.return(undefined);

      expect(calls[0].signal?.aborted).toBe(true);
      expect(onCancel).toHaveBeenCalledOnce();
    });

    it('aborts the request when for-await exits early', async () => {
      const onCancel = vi.fn();
      const { fetch, calls } = recordingFetch(() =>
        heldOpenSseResponse(
          'data: {"type":"a","data":{},"id":1,"v":1}\n\n',
          onCancel,
        ),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);

      for await (const _event of transport.subscribeEvents('s1')) {
        break;
      }

      expect(calls[0].signal?.aborted).toBe(true);
      expect(onCancel).toHaveBeenCalledOnce();
    });

    it('aborts the request when the generator is thrown into', async () => {
      const upstream = new Error('consumer stopped');
      const { fetch, calls } = recordingFetch(() =>
        heldOpenSseResponse('data: {"type":"a","data":{},"id":1,"v":1}\n\n'),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const gen = transport.subscribeEvents('s1');

      expect((await gen.next()).done).toBe(false);
      await expect(gen.throw(upstream)).rejects.toBe(upstream);

      expect(calls[0].signal?.aborted).toBe(true);
    });

    // 【補足】ストリーム読み取り中や接続時に起きた元のエラーを、後始末の abort による AbortError で
    // 上書きせず、そのまま呼び出し側に伝えること（原因調査のため元のエラーが重要）。
    it('aborts the request without replacing a stream error', async () => {
      const upstream = new Error('upstream network drop');
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(upstream);
        },
      });
      const { fetch, calls } = recordingFetch(
        () =>
          new Response(body, {
            headers: { 'content-type': 'text/event-stream' },
          }),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const gen = transport.subscribeEvents('s1');

      await expect(gen.next()).rejects.toBe(upstream);
      expect(calls[0].signal?.aborted).toBe(true);
    });

    it('aborts the request without replacing a connection error', async () => {
      const upstream = new Error('connection refused');
      const { fetch, calls } = recordingFetch(() => {
        throw upstream;
      });
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const gen = transport.subscribeEvents('s1');

      await expect(gen.next()).rejects.toBe(upstream);
      expect(calls[0].signal?.aborted).toBe(true);
    });

    it('URL-encodes sessionId in path', async () => {
      const { fetch, calls } = recordingFetch(() =>
        sseResponse('data: {"type":"a","data":{},"id":1,"v":1}\n\n'),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const gen = transport.subscribeEvents('has space/slash');
      await gen.next();
      expect(calls[0].url).toContain('has%20space%2Fslash');
    });

    it('throws DaemonTransportClosedError after dispose', async () => {
      const { fetch } = recordingFetch(() => sseResponse(''));
      const transport = new RestSseTransport('http://d', undefined, fetch);
      transport.dispose();
      const gen = transport.subscribeEvents('s1');
      await expect(gen.next()).rejects.toThrow(DaemonTransportClosedError);
    });

    it('sets Accept header to text/event-stream', async () => {
      const { fetch, calls } = recordingFetch(() =>
        sseResponse('data: {"type":"a","data":{},"id":1,"v":1}\n\n'),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const gen = transport.subscribeEvents('s1');
      await gen.next();
      expect(calls[0].headers['accept']).toBe('text/event-stream');
    });

    // 【補足】connectTimeoutMs は「接続確立（レスポンスヘッダー受信）まで」のタイムアウト。
    // 応答しないサーバーに対して、指定時間後にリクエストを abort してエラーにすること。
    it('connect-phase timeout triggers abort', async () => {
      // Create a fetch that hangs until aborted
      // abort されるまで応答しない（ハングする）fetch を作る
      let capturedSignal: AbortSignal | null | undefined;
      const fetchFn = vi.fn(
        async (_input: RequestInfo | URL, init?: RequestInit) => {
          capturedSignal = init?.signal;
          return new Promise<Response>((_, reject) => {
            if (init?.signal) {
              init.signal.addEventListener('abort', () => {
                reject(
                  new DOMException('The operation was aborted', 'AbortError'),
                );
              });
            }
          });
        },
      ) as unknown as typeof globalThis.fetch;

      const transport = new RestSseTransport('http://d', undefined, fetchFn);
      const gen = transport.subscribeEvents('s1', { connectTimeoutMs: 50 });
      await expect(gen.next()).rejects.toThrow();
      expect(capturedSignal?.aborted).toBe(true);
    });

    // 【補足】逆に、接続確立後の SSE ボディ（長時間開いたままが正常）には接続タイムアウトを適用しないこと。
    // 10ms のタイムアウトを設定し 30ms 待っても abort されていないことで確認する。
    it('does not apply the connect timeout to the SSE body', async () => {
      const { fetch, calls } = recordingFetch(() =>
        heldOpenSseResponse('data: {"type":"a","data":{},"id":1,"v":1}\n\n'),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const gen = transport.subscribeEvents('s1', { connectTimeoutMs: 10 });

      expect((await gen.next()).done).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(calls[0].signal?.aborted).toBe(false);

      await gen.return(undefined);
      expect(calls[0].signal?.aborted).toBe(true);
    });

    it('signal abort prevents iteration', async () => {
      const ctrl = new AbortController();
      ctrl.abort();

      // When the signal is pre-aborted, the fetch call will receive
      // 日本語
      // signal が事前に abort 済みの場合、fetch 呼び出しには abort 済みの signal が渡される。
      // モックの fetch は構わず処理を進めるが、parseSseStream が abort 済みの signal を見て即座に終了する。
      // the aborted signal. The mock fetch proceeds anyway, but
      // parseSseStream sees the aborted signal and returns immediately.
      const { fetch, calls } = recordingFetch(() =>
        sseResponse('data: {"type":"a","data":{},"id":1,"v":1}\n\n'),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const gen = transport.subscribeEvents('s1', { signal: ctrl.signal });
      // With a pre-aborted signal, the generator should either throw
      // abort 済み signal の場合、ジェネレーターは例外を投げるか、即座に完了（イベント 0 件）するかのどちらか。
      // or return done immediately (no events yielded).
      const events: unknown[] = [];
      try {
        for await (const event of gen) {
          events.push(event);
        }
      } catch {
        // AbortError is acceptable too
        // AbortError が投げられても可
      }
      // Either way, no events should be yielded
      // いずれにせよイベントは 1 件も yield されないこと
      expect(events).toHaveLength(0);
      expect(calls[0].signal?.aborted).toBe(true);
    });

    // 【補足】購読中に呼び出し側の AbortController を abort すると、次の gen.next() が done で終わり、接続も閉じること。
    it('signal abort ends an active iteration', async () => {
      const ctrl = new AbortController();
      const onCancel = vi.fn();
      const { fetch, calls } = recordingFetch(() =>
        heldOpenSseResponse(
          'data: {"type":"a","data":{},"id":1,"v":1}\n\n',
          onCancel,
        ),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const gen = transport.subscribeEvents('s1', { signal: ctrl.signal });

      expect((await gen.next()).done).toBe(false);
      ctrl.abort();
      expect((await gen.next()).done).toBe(true);

      expect(calls[0].signal?.aborted).toBe(true);
      expect(onCancel).toHaveBeenCalledOnce();
    });

    it('aborts the underlying fetch when the consumer breaks early without a caller signal', async () => {
      // Regression for #7238: a consumer that opens a subscription,
      // receives an event, and `break`s out — without supplying
      // opts.signal — must still tear down the fetch/TCP connection so
      // the daemon EventBus subscriber is released. Previously the
      // request-lifetime controller was never aborted on normal iterator
      // exit, so the fetch signal stayed unaborted and the connection
      // leaked.
      //
      // 日本語
      // #7238 の回帰テスト: 購読を開いてイベントを 1 件受け取り、opts.signal を渡さずに `break` で抜けた
      // 利用者でも、fetch/TCP 接続は確実に閉じられ、デーモンの EventBus 購読者が解放されなければならない。
      // 以前はイテレーターの通常終了時にリクエスト寿命用の AbortController が abort されず、
      // fetch の signal が未 abort のまま残って接続がリークしていた。
      const frames = [
        'data: {"type":"a","data":{},"id":1,"v":1}\n\n',
        'data: {"type":"b","data":{},"id":2,"v":1}\n\n',
      ].join('');
      const { fetch, calls } = recordingFetch(() => sseResponse(frames));
      const transport = new RestSseTransport('http://d', undefined, fetch);

      const events: unknown[] = [];
      for await (const event of transport.subscribeEvents('s1')) {
        events.push(event);
        break; // exit after the first event, no caller signal （最初のイベントで抜ける。呼び出し側 signal なし）
      }

      expect(events).toHaveLength(1);
      expect(calls[0].signal).not.toBeNull();
      expect(calls[0].signal?.aborted).toBe(true);
    });

    it('aborts the underlying fetch after the stream completes normally', async () => {
      // The request-lifetime controller must be aborted on every exit
      // path, including normal end-of-stream, so no fetch/TCP connection
      // is left dangling.
      // 日本語
      // リクエスト寿命用の AbortController は、ストリームの正常終了を含むあらゆる終了経路で abort されなければならない。
      // そうすれば fetch/TCP 接続が宙ぶらりんで残らない。
      const { fetch, calls } = recordingFetch(() =>
        sseResponse('data: {"type":"a","data":{},"id":1,"v":1}\n\n'),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);

      const events: unknown[] = [];
      for await (const event of transport.subscribeEvents('s1')) {
        events.push(event);
      }

      expect(events).toHaveLength(1);
      expect(calls[0].signal?.aborted).toBe(true);
    });
  });

  // ---- dispose() --------------------------------------------------------
  // ---- dispose()：トランスポートの破棄

  // 【補足】dispose() は冪等（何度呼んでも例外なし）であり、進行中のすべての SSE リクエスト
  // （接続済み・接続中の両方）を abort し、読み取り待ちのイテレーターを done で解放すること。
  // アプリ終了時やクライアント破棄時に接続を残さないための保証。
  describe('dispose()', () => {
    it('does not throw on first call', () => {
      const { fetch } = recordingFetch(() => jsonResponse(200, {}));
      const transport = new RestSseTransport('http://d', undefined, fetch);
      expect(() => transport.dispose()).not.toThrow();
    });

    it('is idempotent', () => {
      const { fetch } = recordingFetch(() => jsonResponse(200, {}));
      const transport = new RestSseTransport('http://d', undefined, fetch);
      transport.dispose();
      expect(() => transport.dispose()).not.toThrow();
    });

    it('aborts every active SSE request', async () => {
      const { fetch, calls } = recordingFetch(() =>
        heldOpenSseResponse('data: {"type":"a","data":{},"id":1,"v":1}\n\n'),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const first = transport.subscribeEvents('s1');
      const second = transport.subscribeEvents('s2');

      await Promise.all([first.next(), second.next()]);
      expect(calls).toHaveLength(2);
      expect(calls.every((call) => call.signal?.aborted === false)).toBe(true);

      transport.dispose();

      expect(calls.every((call) => call.signal?.aborted === true)).toBe(true);
      await Promise.all([first.return(undefined), second.return(undefined)]);
    });

    it('unblocks a pending iterator read', async () => {
      const { fetch } = recordingFetch(() =>
        heldOpenSseResponse('data: {"type":"a","data":{},"id":1,"v":1}\n\n'),
      );
      const transport = new RestSseTransport('http://d', undefined, fetch);
      const gen = transport.subscribeEvents('s1');

      expect((await gen.next()).done).toBe(false);
      const pending = gen.next();
      transport.dispose();

      await expect(pending).resolves.toEqual({ done: true, value: undefined });
    });

    it('aborts a request that is still connecting', async () => {
      const aborted = new DOMException(
        'The operation was aborted',
        'AbortError',
      );
      let capturedSignal: AbortSignal | null | undefined;
      const fetchFn = vi.fn(
        async (_input: RequestInfo | URL, init?: RequestInit) => {
          capturedSignal = init?.signal;
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(aborted), {
              once: true,
            });
          });
        },
      ) as unknown as typeof globalThis.fetch;
      const transport = new RestSseTransport('http://d', undefined, fetchFn);
      const gen = transport.subscribeEvents('s1');

      const pending = gen.next();
      await vi.waitFor(() => expect(capturedSignal).toBeDefined());
      transport.dispose();

      expect(capturedSignal?.aborted).toBe(true);
      await expect(pending).rejects.toBe(aborted);
    });
  });
});
