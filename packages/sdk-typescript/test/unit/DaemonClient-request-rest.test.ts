/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import type { DaemonTransport } from '../../src/daemon/DaemonTransport.js';

// 【補足】このファイルの役割: DaemonClient.requestRest()（src/daemon/DaemonClient.ts）のテスト。
// requestRest() は、ACP トランスポート（WebSocket/HTTP）を使っている場合でも、
// JSON-RPC に変換せず素の REST API をデーモンへ直接呼ぶための入口。
// 認証トークンを付けて送るため、「指定パスがデーモン以外のホストや base パスの外へ
// 抜け出さないこと」（資格情報の漏えい防止）を特に厳しく検証している。
// 第 3 引数はタイムアウト（ミリ秒）で、0 はタイムアウト無効を意味する。

// 【補足】タイムアウトのテストで偽タイマー（vi.useFakeTimers）を使うので、毎回本物に戻す。
afterEach(() => vi.useRealTimers());

describe('DaemonClient.requestRest', () => {
  // 【補足】トランスポートが ACP（acp-ws）でも、transport.fetch（JSON-RPC 経路）ではなく
  // transport.restFetch（素の HTTP）を使うこと。さらに baseUrl のプレフィックス（/prefix/）、
  // エンコード済みのパス・クエリ、呼び出し元ヘッダー、signal・keepalive がそのまま渡り、
  // Authorization: Bearer トークンが自動で付くことを確認する。
  it('uses native REST with ACP and retains the base prefix, route and headers', async () => {
    const response = new Response('conflict', { status: 409 });
    const restFetch = vi.fn().mockResolvedValue(response);
    const transportFetch = vi.fn();
    const transport = {
      type: 'acp-ws',
      restFetch,
      fetch: transportFetch,
    } as unknown as DaemonTransport;
    const client = new DaemonClient({
      baseUrl: 'https://daemon.example/prefix/',
      token: 'secret',
      transport,
    });
    const signal = new AbortController().signal;
    await expect(
      client.requestRest(
        '/workspaces/%2Frepo/agent?cursor=a%2Fb',
        {
          method: 'POST',
          body: '{}',
          headers: [
            ['Content-Type', 'application/json'],
            ['X-Qwen-Client-Id', 'client'],
          ],
          signal,
          keepalive: true,
        },
        0,
      ),
    ).resolves.toBe(response);
    expect(transportFetch).not.toHaveBeenCalled();
    const [url, init] = restFetch.mock.calls[0];
    expect(url).toBe(
      'https://daemon.example/prefix/workspaces/%2Frepo/agent?cursor=a%2Fb',
    );
    expect(init).toMatchObject({
      method: 'POST',
      body: '{}',
      signal,
      keepalive: true,
    });
    expect(new Headers(init.headers).get('authorization')).toBe(
      'Bearer secret',
    );
    expect(new Headers(init.headers).get('content-type')).toBe(
      'application/json',
    );
    expect(new Headers(init.headers).get('x-qwen-client-id')).toBe('client');
  });

  // 【補足】DaemonClient に fetch を明示的に注入した場合は、トランスポートの restFetch より優先される。
  it('honors explicit fetch injection before a transport native fetch', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('ok'));
    const restFetch = vi.fn();
    const client = new DaemonClient({
      baseUrl: '',
      fetch,
      transport: { restFetch } as unknown as DaemonTransport,
    });
    await client.requestRest(
      '/health',
      { headers: new Headers({ 'X-Test': '1' }) },
      0,
    );
    expect(fetch.mock.calls[0][0]).toBe('/health');
    expect(new Headers(fetch.mock.calls[0][1].headers).get('x-test')).toBe('1');
    expect(restFetch).not.toHaveBeenCalled();
  });

  // 【補足】セキュリティテスト。`https://other/...` のような絶対 URL や、`//host` のような
  // プロトコル相対 URL（`/\` や改行入りなど、ブラウザ/URL パーサーが `//` と同様に解釈する
  // 変種を含む）、先頭 `/` の無い相対パスはすべて拒否し、fetch を一度も呼ばないこと。
  // これを許すと Bearer トークンが攻撃者のホストへ送られてしまう。
  it('does not allow an absolute or protocol-relative target to receive credentials', async () => {
    const fetch = vi.fn();
    const client = new DaemonClient({
      baseUrl: 'https://daemon',
      token: 'secret',
      fetch,
    });
    for (const path of [
      'https://other/health',
      '//daemon.invalid/secret',
      '/\\daemon.invalid/secret',
      '/\n/daemon.invalid/secret',
      '//other/health',
      '/\\other/health',
      '/\n/other/health',
      'health',
    ]) {
      await expect(client.requestRest(path)).rejects.toThrow(
        'absolute route path',
      );
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  // 【補足】`/../admin` のようなドットセグメントで baseUrl のパス（/prefix）の外へ
  // 抜け出すことも拒否する（パストラバーサル対策）。
  it('rejects dot segments that escape the configured base path', async () => {
    const fetch = vi.fn();
    const client = new DaemonClient({
      baseUrl: 'https://daemon.example/prefix',
      token: 'secret',
      fetch,
    });
    for (const path of ['/../admin', '/a/../../admin']) {
      await expect(client.requestRest(path)).rejects.toThrow('base path');
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  // 【補足】タイムアウトは「応答ヘッダーが返るまで」にだけ効くことを確認する。
  //   1. 1 回目: 応答しない fetch → 10ms 経過で TimeoutError になる。
  //   2. 2 回目: すぐ応答が返る（本文はストリーム）→ その後 100ms 経っても signal は中断されず、
  //      後から流れてきた本文を最後まで読める。
  // SSE のような長時間のストリームを、タイムアウトで途中切断しないために重要。
  // vi.advanceTimersByTimeAsync() は偽タイマーの時間を進め、その間のタイマー処理を実行する。
  it('times out a stalled connection but leaves an accepted streaming body alive', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason),
            { once: true },
          );
        }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const failed = client
      .requestRest('/health', {}, 10)
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10);
    expect(await failed).toMatchObject({ name: 'TimeoutError' });

    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
      },
    });
    fetch.mockResolvedValueOnce(new Response(stream));
    const response = await client.requestRest('/events', {}, 10);
    const signal = fetch.mock.calls[1][1]?.signal;
    await vi.advanceTimersByTimeAsync(100);
    expect(signal?.aborted).toBe(false);
    controller.enqueue(new TextEncoder().encode('data: hello\n\n'));
    controller.close();
    expect(await response.text()).toBe('data: hello\n\n');
  });
});
