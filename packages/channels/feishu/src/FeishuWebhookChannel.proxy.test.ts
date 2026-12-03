/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: FeishuWebhookChannel.ts の「ワークスペース用プロキシ（options.proxy）経由の送信」を、
// 本物のソケットと HTTP サーバーを使って検証する統合寄りの単体テスト。
// - プロキシ設定があるとき、送信は undici の EnvHttpProxyAgent（環境変数風のプロキシ設定を解釈する dispatcher）
//   経由で行われ、Node 組み込みの fetch は使われないこと
// - NO_PROXY に一致する宛先はプロキシを迂回（bypass）すること
// - 送信が終わったら（成功・失敗・中断いずれでも）dispatcher が破棄され、グローバルな dispatcher を汚さないこと
// 外部の open.feishu.cn には一切接続しないよう、直接接続を遮断したり宛先をローカルサーバーへ書き換えたりしている。
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import type {
  ChannelAgentBridge,
  ChannelConfig,
} from '@qwen-code/channel-base';
import undici, { getGlobalDispatcher } from 'undici';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FeishuWebhookChannel } from './FeishuWebhookChannel.js';

// 【補足】undici モジュールをモックし、default エクスポートの fetch だけを vi.fn に差し替える。
// FeishuWebhookChannel は `const { default: undici } = await import('undici')` で読み込むので、
// テストから undici.fetch の呼ばれ方を観察・差し替えできるようになる。それ以外（EnvHttpProxyAgent 等）は本物。
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    default: { ...actual.default, fetch: vi.fn<typeof actual.fetch>() },
  };
});

// 【補足】各テスト後に、差し替えた環境変数・グローバル（fetch）・スパイ・モックの呼び出し履歴をすべて元に戻す。
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

// 【補足】ワークスペース設定のプロキシ経由で Feishu Webhook に送るときの経路制御を検証するテスト群。
describe('Feishu webhook workspace proxy', () => {
  // 【補足】it.each で NO_PROXY による迂回なし（false）/あり（true）の 2 通りを実行する。
  // 狙い: プロセスの環境変数 HTTP(S)_PROXY（ここではわざと到達不能な 127.0.0.1:1）ではなく、
  // ワークスペース設定の proxy（認証情報付き）が使われ、CONNECT リクエストに Proxy-Authorization ヘッダーが付くこと。
  // 手順:
  // 1. ローカルにダミーのプロキシサーバーを立て、CONNECT を受けたら記録して 407 を返す（外部へは繋がない）
  // 2. EnvHttpProxyAgent の生成をスパイし、直接接続（プロキシ迂回時）のソケットは記録だけして失敗させる
  // 3. sendMessage が「配信されたかもしれない」旨の transient エラーで失敗することを確認
  // 4. 迂回なしなら CONNECT が 1 回（open.feishu.cn:443 宛て・Basic 認証付き）、迂回ありなら直接接続が 1 回あること
  // 5. dispatcher が 1 つだけ作られ、送信後に破棄（destroyed）されていること
  it.each([false, true])(
    'routes the HTTPS origin with workspace credentials (NO_PROXY bypass=%s)',
    async (bypass) => {
      vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:1');
      vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:1');
      vi.stubEnv('http_proxy', undefined);
      vi.stubEnv('https_proxy', undefined);
      vi.stubEnv('NO_PROXY', bypass ? 'open.feishu.cn' : '');
      vi.stubEnv('no_proxy', undefined);
      // 【補足】グローバル fetch は呼ばれてはいけないので、呼ばれたら失敗する偽物に差し替える。
      const unproxiedFetch = vi
        .fn()
        .mockRejectedValue(new Error('Unexpected unproxied request'));
      vi.stubGlobal('fetch', unproxiedFetch);
      const realUndici =
        await vi.importActual<typeof import('undici')>('undici');
      const directConnections: Array<{ hostname: string; protocol: string }> =
        [];
      const dispatchers: Array<import('undici').EnvHttpProxyAgent> = [];
      // 【補足】本物の EnvHttpProxyAgent を生成しつつ、connect オプション（直接接続時のソケット作成処理）だけを差し替える。
      vi.spyOn(undici, 'EnvHttpProxyAgent').mockImplementation((options) => {
        const dispatcher = new realUndici.EnvHttpProxyAgent({
          ...options,
          // Preserve routing decisions, but stop direct sockets before external I/O.
          // ルーティングの判断はそのまま保ちつつ、外部への I/O が起きる前に直接接続のソケットを止める。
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
      // 【補足】dispatcher 無しで fetch されたら（＝プロキシ設定が無視されたら）例外にする。あれば本物の undici.fetch に任せる。
      vi.mocked(undici.fetch).mockImplementation((input, options) => {
        if (!options?.dispatcher) {
          throw new Error('Unexpected unproxied fetch');
        }
        return realUndici.fetch(input, options);
      });
      const connects: Array<{ authority: string; authorization?: string }> = [];
      const sockets = new Set<Socket>();
      // 【補足】ダミーのプロキシサーバー。通常の HTTP リクエストには 405、CONNECT（HTTPS トンネル要求）には
      // 記録したうえで 407（Proxy Authentication Required）を返して接続を閉じる。sockets は後片付け用に追跡する。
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
      let channel: FeishuWebhookChannel | undefined;
      try {
        proxy.listen(0, '127.0.0.1');
        await once(proxy, 'listening');
        channel = new FeishuWebhookChannel(
          'robot',
          {
            type: 'feishu-webhook',
            token: '',
            privatePolicy: 'disabled',
            groupPolicy: 'disabled',
            allowedUsers: [],
            groups: {},
            sessionScope: 'user',
            cwd: process.cwd(),
            webhookUrl:
              'https://open.feishu.cn/open-apis/bot/v2/hook/private-token',
          },
          new EventEmitter() as unknown as ChannelAgentBridge,
          {
            // 【補足】第 4 引数 options.proxy がワークスペース設定のプロキシ URL（ユーザー名・パスワード付き）。
            proxy: `http://proxy-user:proxy-password@127.0.0.1:${(proxy.address() as AddressInfo).port}`,
          },
        );
        await channel.connect();
        await expect(
          channel.sendMessage('default', 'Routing probe'),
        ).rejects.toMatchObject({
          disposition: 'transient',
          message:
            'Feishu webhook request failed or returned an invalid response; delivery may have been accepted.',
        });
        expect(undici.fetch).toHaveBeenCalledOnce();
        expect(unproxiedFetch).not.toHaveBeenCalled();
        expect(connects).toEqual(
          bypass
            ? []
            : [
                {
                  authority: 'open.feishu.cn:443',
                  authorization: `Basic ${Buffer.from('proxy-user:proxy-password').toString('base64')}`,
                },
              ],
        );
        expect(directConnections).toEqual(
          bypass ? [{ hostname: 'open.feishu.cn', protocol: 'https:' }] : [],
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

  // 【補足】プロキシ経由（または迂回）で実際に応答を受け取るケースと、途中で中断するケースを検証する。
  // - code=0: Feishu が成功を返す → sendMessage が成功
  // - code=19024: Feishu が拒否 → permanent エラー（cause は付かない）
  // - bypass=true: NO_PROXY=127.0.0.1 でプロキシを迂回
  // - cancel=true: 応答前に disconnect() → 「キャンセルされた（配信済みかもしれない）」transient エラー
  // どのケースでも、使った dispatcher が破棄され、グローバル dispatcher が変わっていないことを確認する。
  it.each([
    { code: 0, bypass: false, cancel: false },
    { code: 19024, bypass: false, cancel: false },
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
      // 【補足】送信処理がグローバルな dispatcher を書き換えていないことを最後に確認するため、元の値を控えておく。
      const globalDispatcher = getGlobalDispatcher();
      const sockets = new Set<Socket>();
      const connects: string[] = [];
      const received: Array<{ path: string; body: unknown }> = [];
      // 【補足】`let x!: T` は確定代入アサーション（definite assignment）。直後の Promise コンストラクター内で
      // 代入されることをコンパイラに伝える。サーバーがリクエストを受け取った瞬間を外から待つために使う。
      let receiveRequest!: () => void;
      const requestReceived = new Promise<void>((resolve) => {
        receiveRequest = resolve;
      });
      // 【補足】Feishu の代わりになるローカルの応答元（origin）サーバー。受け取った本文を記録し、
      // cancel のときは応答を返さずにぶら下げたままにする（中断処理を検証するため）。
      const origin = createServer(async (request, response) => {
        let body = '';
        for await (const chunk of request) body += chunk;
        received.push({ path: request.url!, body: JSON.parse(body) });
        receiveRequest();
        if (cancel) return;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ code }));
      });
      // 【補足】ダミーのプロキシ。CONNECT を受けたら origin サーバーへ TCP 接続し、
      // 「200 Connection Established」を返してクライアントと origin のソケットを双方向にパイプする（本物の HTTPS プロキシと同じ動き）。
      // 片方が閉じたりエラーになったらもう片方も破棄する。
      const proxy = createServer((_request, response) => {
        response.writeHead(405).end();
      });
      const track = (socket: Socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
      };
      origin.on('connection', track);
      proxy.on('connection', track);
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
        type: 'feishu-webhook',
        token: '',
        privatePolicy: 'disabled',
        groupPolicy: 'disabled',
        allowedUsers: [],
        groups: {},
        sessionScope: 'user',
        cwd: process.cwd(),
        webhookUrl:
          'https://open.feishu.cn/open-apis/bot/v2/hook/private-token',
      };
      let channel: FeishuWebhookChannel | undefined;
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
        // 【補足】fetch を差し替え、宛先 URL が open.feishu.cn であることを確認したうえで、
        // 宛先だけをローカルの origin サーバー（http）に書き換えて本物の undici.fetch に渡す。
        vi.mocked(undici.fetch).mockImplementation((input, options) => {
          if (!options?.dispatcher) {
            throw new Error('Unexpected unproxied fetch');
          }
          const target = new URL(String(input));
          expect(target.origin).toBe('https://open.feishu.cn');
          dispatcher = options?.dispatcher;
          // Keep the real dispatcher/transport, replacing only the remote origin.
          // 本物の dispatcher／通信経路はそのまま使い、リモートの宛先（origin）だけを差し替える。
          target.protocol = 'http:';
          target.hostname = '127.0.0.1';
          target.port = String(originPort);
          return realUndici.fetch(target, options);
        });
        channel = new FeishuWebhookChannel(
          'robot',
          config,
          new EventEmitter() as unknown as ChannelAgentBridge,
          { proxy: `http://proxy-user:proxy-password@127.0.0.1:${proxyPort}` },
        );
        await channel.connect();
        const result = channel.sendMessage('default', '# Proxy message\nBody');
        // 【補足】cancel ケース: origin がリクエストを受け取る（またはエラーで終わる）まで待ってから disconnect し、
        // dispatcher が破棄され、エラーが「キャンセル」の transient になることを確認する。
        // result.catch で先にエラーを受け取っておくのは、未処理の Promise 拒否（unhandled rejection）を避けるため。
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
              'Feishu webhook request cancelled; delivery may have been accepted.',
          });
        } else if (code === 0) {
          await result;
        } else {
          await expect(result).rejects.toMatchObject({
            message: 'Feishu webhook rejected the message (code 19024).',
            disposition: 'permanent',
          });
          await expect(result).rejects.not.toHaveProperty('cause');
        }
        // 【補足】迂回なしならプロキシに CONNECT が 1 回届き、迂回ありなら届かない。
        // 本文はマークダウン要素 1 つのインタラクティブカード（msg_type: 'interactive'、schema 2.0）であること。
        expect(connects).toEqual(bypass ? [] : [`127.0.0.1:${originPort}`]);
        expect(received).toEqual([
          {
            path: '/open-apis/bot/v2/hook/private-token',
            body: {
              msg_type: 'interactive',
              card: {
                schema: '2.0',
                body: {
                  elements: [
                    { tag: 'markdown', content: '# Proxy message\nBody' },
                  ],
                },
              },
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
