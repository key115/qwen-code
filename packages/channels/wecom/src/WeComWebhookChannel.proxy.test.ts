/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import type {
  ChannelAgentBridge,
  ChannelConfig,
} from '@qwen-code/channel-base';
import undici, { getGlobalDispatcher } from 'undici';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WeComWebhookChannel } from './WeComWebhookChannel.js';

// 【補足】このファイルの役割: WeComWebhookChannel（WeComWebhookChannel.ts）がチャネル設定の
// proxy（ワークスペースのプロキシ設定）を使って送信するときの「通信経路」を検証する結合寄りのテスト。
// 実際の HTTP サーバーをローカル（127.0.0.1）に立ててプロキシ役・送信先役にし、
// 1) プロキシ指定時は undici の EnvHttpProxyAgent（dispatcher）経由の fetch だけが使われ、
//    グローバルの fetch（プロキシを通らない）は呼ばれないこと
// 2) プロキシ URL の認証情報が Proxy-Authorization ヘッダーとして送られること
// 3) NO_PROXY に一致する宛先はプロキシを経由せず直接接続されること
// 4) 送信後・キャンセル後に dispatcher が必ず破棄（destroy）され、グローバル dispatcher を汚さないこと
// を確認する。プロキシが無視されると社内ネットワーク等で送信できない／認証情報が漏れる経路になるため重要。
// 通常の送信ロジック（本文・エラー分類など）は WeComWebhookChannel.test.ts 側でテストしている。

// 【補足】undici モジュールをモックし、default エクスポートの fetch だけを vi.fn() に差し替える。
// それ以外（EnvHttpProxyAgent など）は本物のまま。各テストで mockImplementation により、
// 「dispatcher が付いているか」を検査してから本物の fetch に流す。
// importOriginal は「モック前の本物のモジュール」を取得する関数。
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    default: { ...actual.default, fetch: vi.fn<typeof actual.fetch>() },
  };
});

// 【補足】各テスト後に、stubEnv で書き換えた環境変数・stubGlobal で差し替えた fetch・spy を元に戻す。
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('WeCom webhook workspace proxy', () => {
  // 【補足】本物の WeCom ホスト（qyapi.weixin.qq.com:443）宛ての送信経路を検証する。
  // 外部へ実際に通信しないよう、
  // - プロキシ役のサーバーは CONNECT を受けたら記録して 407（プロキシ認証が必要）を返して切る
  // - 直接接続（NO_PROXY で迂回した場合）は EnvHttpProxyAgent の connect をフックして記録後に失敗させる
  // どちらも失敗するので sendMessage は 'transient'（再試行可。届いた可能性もある）で reject される。
  // bypass=false ならプロキシへの CONNECT が 1 回（Basic 認証付き）、bypass=true なら直接接続が 1 回
  // 記録されることを確認し、どちらの場合も dispatcher が 1 つだけ作られ破棄されていることを確かめる。
  // HTTP_PROXY/HTTPS_PROXY（環境変数）にはダミー（127.0.0.1:1）を入れ、
  // チャネル設定の proxy の方が優先されることも暗に確認している。
  it.each([false, true])(
    'routes the HTTPS origin with workspace credentials (NO_PROXY bypass=%s)',
    async (bypass) => {
      vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:1');
      vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:1');
      vi.stubEnv('http_proxy', undefined);
      vi.stubEnv('https_proxy', undefined);
      vi.stubEnv('NO_PROXY', bypass ? 'qyapi.weixin.qq.com' : '');
      vi.stubEnv('no_proxy', undefined);
      const unproxiedFetch = vi
        .fn()
        .mockRejectedValue(new Error('Unexpected unproxied request'));
      vi.stubGlobal('fetch', unproxiedFetch);
      const realUndici =
        await vi.importActual<typeof import('undici')>('undici');
      const directConnections: Array<{ hostname: string; protocol: string }> =
        [];
      const dispatchers: Array<import('undici').EnvHttpProxyAgent> = [];
      vi.spyOn(undici, 'EnvHttpProxyAgent').mockImplementation((options) => {
        const dispatcher = new realUndici.EnvHttpProxyAgent({
          ...options,
          // Preserve routing decisions, but stop direct sockets before external I/O.
          // プロキシを使うか直接接続するかの判断（ルーティング）はそのまま生かしつつ、
          // 直接接続のソケットは外部への I/O が起きる前に止める。
          connect: (target, callback) => {
            directConnections.push({
              hostname: target.hostname,
              protocol: target.protocol,
            });
            callback(new Error('Direct socket blocked by fixture'), null);
          },
        });
        dispatchers.push(dispatcher);
        return dispatcher;
      });
      vi.mocked(undici.fetch).mockImplementation((input, options) => {
        if (!options?.dispatcher) {
          throw new Error('Unexpected unproxied fetch');
        }
        return realUndici.fetch(input, options);
      });
      // 【補足】プロキシ役のサーバー。HTTPS 通信はプロキシに対して CONNECT メソッドで
      // 「host:443 へのトンネルを張って」と依頼するので、'connect' イベントで宛先と
      // Proxy-Authorization ヘッダーを記録する。sockets はテスト終了時に確実に閉じるための追跡用。
      const connects: Array<{ authority: string; authorization?: string }> = [];
      const sockets = new Set<Socket>();
      const proxy = createServer((_request, response) =>
        response.writeHead(405).end(),
      );
      proxy.on('connection', (socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
      });
      proxy.on('connect', (request, client) => {
        connects.push({
          authority: request.url!,
          authorization: request.headers['proxy-authorization'],
        });
        client.end(
          'HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
        );
      });
      let channel: WeComWebhookChannel | undefined;
      try {
        proxy.listen(0, '127.0.0.1');
        await once(proxy, 'listening');
        channel = new WeComWebhookChannel(
          'robot',
          {
            type: 'wecom-webhook',
            token: '',
            privatePolicy: 'disabled',
            groupPolicy: 'disabled',
            allowedUsers: [],
            groups: {},
            sessionScope: 'user',
            cwd: process.cwd(),
            webhookUrl:
              'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=private-token',
          },
          new EventEmitter() as unknown as ChannelAgentBridge,
          {
            proxy: `http://proxy-user:proxy-password@127.0.0.1:${(proxy.address() as AddressInfo).port}`,
          },
        );
        await channel.connect();
        await expect(
          channel.sendMessage('default', 'Routing probe'),
        ).rejects.toMatchObject({
          disposition: 'transient',
          message:
            'WeCom webhook request failed or returned an invalid response; delivery may have been accepted.',
        });
        expect(undici.fetch).toHaveBeenCalledOnce();
        expect(unproxiedFetch).not.toHaveBeenCalled();
        expect(connects).toEqual(
          bypass
            ? []
            : [
                {
                  authority: 'qyapi.weixin.qq.com:443',
                  authorization: `Basic ${Buffer.from('proxy-user:proxy-password').toString('base64')}`,
                },
              ],
        );
        expect(directConnections).toEqual(
          bypass
            ? [{ hostname: 'qyapi.weixin.qq.com', protocol: 'https:' }]
            : [],
        );
        expect(dispatchers).toHaveLength(1);
        expect(dispatchers[0]).toHaveProperty('destroyed', true);
      } finally {
        channel?.disconnect();
        await channel?.waitForDisconnect();
        await Promise.all(
          dispatchers.map((dispatcher) => dispatcher.destroy()),
        );
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
      }
    },
  );

  // 【補足】送信が実際に成功・失敗・キャンセルされる場合の経路と後始末を検証する。
  // 宛先 URL だけをローカルの origin サーバー（HTTP）に書き換え、dispatcher/トランスポートは本物を使う。
  // パラメータの意味:
  // - code: origin が返す WeCom の errcode。0=成功、93000=WeCom 側の拒否（'permanent' エラーになる）
  // - bypass: NO_PROXY=127.0.0.1 にしてプロキシを迂回させるか
  // - cancel: origin が応答を返さず、その間に disconnect() して送信中リクエストを中断するか
  // いずれの場合も、送信本文（markdown_v2 形式）、プロキシ経由の有無、dispatcher の破棄、
  // グローバル dispatcher が変わっていないこと（プロセス全体の通信設定を汚さない）を確認する。
  it.each([
    { code: 0, bypass: false, cancel: false },
    { code: 93000, bypass: false, cancel: false },
    { code: 0, bypass: true, cancel: false },
    { code: 0, bypass: false, cancel: true },
  ])(
    'routes and releases the request dispatcher (code=$code, bypass=$bypass, cancel=$cancel)',
    async ({ code, bypass, cancel }) => {
      vi.stubEnv('NO_PROXY', bypass ? '127.0.0.1' : '');
      vi.stubEnv('no_proxy', undefined);
      const unproxiedFetch = vi
        .fn()
        .mockRejectedValue(new Error('Unexpected unproxied request'));
      vi.stubGlobal('fetch', unproxiedFetch);
      const realUndici =
        await vi.importActual<typeof import('undici')>('undici');
      const globalDispatcher = getGlobalDispatcher();
      const sockets = new Set<Socket>();
      const connects: string[] = [];
      const received: Array<{ path: string; body: unknown }> = [];
      // 【補足】`let x!: T` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
      // Promise のコンストラクタ内で resolve 関数を外へ取り出し、origin がリクエストを受けた
      // 瞬間をテスト側で待てるようにしている（キャンセルのタイミング合わせに使う）。
      let receiveRequest!: () => void;
      const requestReceived = new Promise<void>((resolve) => {
        receiveRequest = resolve;
      });
      const origin = createServer(async (request, response) => {
        let body = '';
        for await (const chunk of request) body += chunk;
        received.push({ path: request.url!, body: JSON.parse(body) });
        receiveRequest();
        if (cancel) return;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ errcode: code }));
      });
      const proxy = createServer((_request, response) => {
        response.writeHead(405).end();
      });
      const track = (socket: Socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
      };
      origin.on('connection', track);
      proxy.on('connection', track);
      // 【補足】こちらのプロキシ役は本当にトンネルを張る。CONNECT を受けたら origin へ TCP 接続し、
      // 200 Connection Established を返したうえで双方向にデータを中継（pipe）する。
      // どちらかのソケットが閉じたりエラーになったら、もう片方も破棄して後始末する。
      proxy.on('connect', (request, client, head) => {
        connects.push(request.url!);
        const upstream = connect(
          (origin.address() as AddressInfo).port,
          '127.0.0.1',
          () => {
            client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            upstream.write(head);
            upstream.pipe(client);
            client.pipe(upstream);
          },
        );
        track(upstream);
        upstream.on('error', () => client.destroy());
        client.on('error', () => upstream.destroy());
        client.on('close', () => upstream.destroy());
        upstream.on('close', () => client.destroy());
      });
      const config: ChannelConfig & Record<string, unknown> = {
        type: 'wecom-webhook',
        token: '',
        privatePolicy: 'disabled',
        groupPolicy: 'disabled',
        allowedUsers: [],
        groups: {},
        sessionScope: 'user',
        cwd: process.cwd(),
        webhookUrl:
          'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=private-token',
      };
      let channel: WeComWebhookChannel | undefined;
      let dispatcher: import('undici').Dispatcher | undefined;
      try {
        origin.listen(0, '127.0.0.1');
        proxy.listen(0, '127.0.0.1');
        await Promise.all([
          once(origin, 'listening'),
          once(proxy, 'listening'),
        ]);
        const originPort = (origin.address() as AddressInfo).port;
        const proxyPort = (proxy.address() as AddressInfo).port;
        vi.mocked(undici.fetch).mockImplementation((input, options) => {
          if (!options?.dispatcher) {
            throw new Error('Unexpected unproxied fetch');
          }
          const target = new URL(String(input));
          expect(target.origin).toBe('https://qyapi.weixin.qq.com');
          dispatcher = options?.dispatcher;
          // Keep the real dispatcher/transport, replacing only the remote origin.
          // 本物の dispatcher/トランスポートはそのまま使い、送信先（オリジン）だけをローカルに差し替える。
          target.protocol = 'http:';
          target.hostname = '127.0.0.1';
          target.port = String(originPort);
          return realUndici.fetch(target, options);
        });
        channel = new WeComWebhookChannel(
          'robot',
          config,
          new EventEmitter() as unknown as ChannelAgentBridge,
          { proxy: `http://proxy-user:proxy-password@127.0.0.1:${proxyPort}` },
        );
        await channel.connect();
        const result = channel.sendMessage('default', '# Proxy message\nBody');
        // 【補足】cancel の場合: origin がリクエストを受け取るまで待ってから disconnect() し、
        // dispatcher が破棄され、送信が 'transient'（届いた可能性あり）のキャンセルエラーになることを確認。
        // result.catch を先に付けておくのは、reject が未処理（unhandled rejection）扱いにならないため。
        if (cancel) {
          const deliveryError = result.catch((error: unknown) => error);
          await Promise.race([requestReceived, result]);
          expect(sockets.size).toBeGreaterThan(0);
          channel.disconnect();
          await channel.waitForDisconnect();
          expect(dispatcher).toHaveProperty('destroyed', true);
          expect(await deliveryError).toMatchObject({
            disposition: 'transient',
            message:
              'WeCom webhook request cancelled; delivery may have been accepted.',
          });
        } else if (code === 0) {
          await result;
        } else {
          await expect(result).rejects.toMatchObject({
            message: 'WeCom webhook rejected the message (code 93000).',
            disposition: 'permanent',
          });
          // 【補足】WeCom の拒否エラーに元の例外（cause）を含めないことも確認する。
          await expect(result).rejects.not.toHaveProperty('cause');
        }
        expect(connects).toEqual(bypass ? [] : [`127.0.0.1:${originPort}`]);
        expect(received).toEqual([
          {
            path: '/cgi-bin/webhook/send?key=private-token',
            body: {
              msgtype: 'markdown_v2',
              markdown_v2: { content: '# Proxy message\nBody' },
            },
          },
        ]);
        expect(undici.fetch).toHaveBeenCalledOnce();
        expect(unproxiedFetch).not.toHaveBeenCalled();
        expect(dispatcher).toBeInstanceOf(undici.EnvHttpProxyAgent);
        expect(dispatcher).toHaveProperty('destroyed', true);
        expect(getGlobalDispatcher()).toBe(globalDispatcher);
      } finally {
        channel?.disconnect();
        await channel?.waitForDisconnect();
        await dispatcher?.destroy();
        for (const socket of sockets) socket.destroy();
        await Promise.all([
          new Promise<void>((resolve) => origin.close(() => resolve())),
          new Promise<void>((resolve) => proxy.close(() => resolve())),
        ]);
      }
    },
  );
});
