/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { createServer } from 'node:http';
import { connect as netConnect, type AddressInfo } from 'node:net';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { fetch as undiciFetch, type Dispatcher } from 'undici';
import {
  getOrCreateSharedDispatcher,
  preloadRuntimeFetchModule,
  resetDispatcherCache,
} from './runtimeFetchOptions.js';

// 【補足】このファイルの役割: runtimeFetchOptions.ts の getOrCreateSharedDispatcher() が返す
// 共有プロキシ Dispatcher（undici の EnvHttpProxyAgent）が、環境変数 NO_PROXY / no_proxy を
// 正しく尊重するかを、実際にローカルで HTTP サーバーを 2 つ（接続先 origin とプロキシ）立てて検証する結合寄りのテスト。
// プロキシ設定時、LLM API への fetch はこの Dispatcher を通るため、NO_PROXY が効かないと
// 社内のローカルモデル（例: 127.0.0.1 の推論サーバー）にまでプロキシ経由でアクセスしてしまい失敗する。

describe('shared proxy dispatcher NO_PROXY behavior', () => {
  // 【補足】テストで NO_PROXY を書き換えるので、元の値を保存しておき afterEach で復元する
  // （環境変数はプロセス全体で共有されるため、戻さないと他テストに影響する）。
  const savedEnv = {
    NO_PROXY: process.env['NO_PROXY'],
    no_proxy: process.env['no_proxy'],
  };

  // 【補足】undici モジュールは遅延ロードされるため、getOrCreateSharedDispatcher（同期関数）を呼ぶ前に読み込んでおく。
  beforeAll(async () => {
    await preloadRuntimeFetchModule();
  });

  beforeEach(() => {
    delete process.env['NO_PROXY'];
    delete process.env['no_proxy'];
    resetDispatcherCache();
    // 【補足】undici の実験的機能に関する警告などがテスト出力に出ないよう、process.emitWarning を握りつぶす。
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
  });

  afterEach(() => {
    if (savedEnv.NO_PROXY === undefined) {
      delete process.env['NO_PROXY'];
    } else {
      process.env['NO_PROXY'] = savedEnv.NO_PROXY;
    }
    if (savedEnv.no_proxy === undefined) {
      delete process.env['no_proxy'];
    } else {
      process.env['no_proxy'] = savedEnv.no_proxy;
    }
    resetDispatcherCache();
    vi.restoreAllMocks();
  });

  // 【補足】NO_PROXY（大文字）と no_proxy（小文字）のどちらでも、接続先が一致すればプロキシを迂回することを確認する。
  // プロキシ側は来たリクエストを数えて 502 を返すだけのダミー。origin に 1 回届き、プロキシには 0 回なら成功。
  // サーバーは listen(0) で空きポートを自動割り当てし、address() で実際のポートを取得している。
  it.each(['NO_PROXY', 'no_proxy'] as const)(
    'bypasses the explicit proxy when %s matches the target',
    async (noProxyKey) => {
      let originRequests = 0;
      let proxyRequests = 0;
      const origin = createServer((_request, response) => {
        originRequests += 1;
        response.end('direct');
      });
      const proxy = createServer((_request, response) => {
        proxyRequests += 1;
        response.writeHead(502).end();
      });
      proxy.on('connect', (_request, socket) => {
        proxyRequests += 1;
        socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      });

      origin.listen(0, '127.0.0.1');
      proxy.listen(0, '127.0.0.1');
      await Promise.all([once(origin, 'listening'), once(proxy, 'listening')]);

      const originPort = (origin.address() as AddressInfo).port;
      const proxyPort = (proxy.address() as AddressInfo).port;
      process.env[noProxyKey] = '127.0.0.1';
      let dispatcher: Dispatcher | undefined;

      try {
        dispatcher = getOrCreateSharedDispatcher(
          `http://127.0.0.1:${proxyPort}`,
        );
        const response = await undiciFetch(
          `http://127.0.0.1:${originPort}/v1/chat/completions`,
          {
            dispatcher,
            signal: AbortSignal.timeout(2_000),
          },
        );

        expect(await response.text()).toBe('direct');
        expect(originRequests).toBe(1);
        expect(proxyRequests).toBe(0);
      } finally {
        await dispatcher?.close();
        const closed = Promise.all([
          once(origin, 'close'),
          once(proxy, 'close'),
        ]);
        origin.close();
        proxy.close();
        await closed;
      }
    },
  );

  // 【補足】逆に NO_PROXY が一致しない場合はプロキシ経由になることを確認する。
  // HTTP 宛てでもプロキシには CONNECT メソッド（トンネル）が来るので、'connect' イベントで接続先 host:port を記録し、
  // net.connect で origin へ双方向にパイプして本物のプロキシのように中継している。
  it('still routes through the proxy when NO_PROXY does not match the target', async () => {
    let originRequests = 0;
    const proxyConnects: string[] = [];
    const origin = createServer((_request, response) => {
      originRequests += 1;
      response.end('via-proxy');
    });
    const proxy = createServer((_request, response) => {
      response.writeHead(405).end();
    });
    proxy.on('connect', (request, clientSocket, head) => {
      proxyConnects.push(request.url ?? '');
      const [host, port] = (request.url ?? '').split(':');
      const upstream = netConnect(Number(port), host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
      clientSocket.on('close', () => upstream.destroy());
      upstream.on('close', () => clientSocket.destroy());
    });

    origin.listen(0, '127.0.0.1');
    proxy.listen(0, '127.0.0.1');
    await Promise.all([once(origin, 'listening'), once(proxy, 'listening')]);

    const originPort = (origin.address() as AddressInfo).port;
    const proxyPort = (proxy.address() as AddressInfo).port;
    process.env['NO_PROXY'] = 'example.com';
    let dispatcher: Dispatcher | undefined;

    try {
      dispatcher = getOrCreateSharedDispatcher(`http://127.0.0.1:${proxyPort}`);
      const response = await undiciFetch(
        `http://127.0.0.1:${originPort}/v1/chat/completions`,
        {
          dispatcher,
          signal: AbortSignal.timeout(2_000),
        },
      );

      expect(await response.text()).toBe('via-proxy');
      expect(originRequests).toBe(1);
      expect(proxyConnects).toEqual([`127.0.0.1:${originPort}`]);
    } finally {
      await dispatcher?.close();
      const closed = Promise.all([once(origin, 'close'), once(proxy, 'close')]);
      origin.close();
      proxy.close();
      await closed;
    }
  });
});
