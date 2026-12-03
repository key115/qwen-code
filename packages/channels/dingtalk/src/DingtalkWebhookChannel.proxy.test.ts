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
import { DingtalkWebhookChannel } from './DingtalkWebhookChannel.js';

// 【補足】このファイルの役割: DingtalkWebhookChannel.ts の「プロキシ経由送信」部分の結合テスト。
// チャネルに proxy オプション（ChannelBaseOptions.proxy）を渡すと、post() は undici の
// EnvHttpProxyAgent を dispatcher として undici.fetch を使う。ここでは実際の TCP サーバーを 2 つ立て、
// - origin: DingTalk の Webhook サーバーの代役（受け取った JSON を記録し errcode を返す）
// - proxy: HTTP CONNECT トンネルを張る簡易プロキシ（CONNECT 先を記録して origin へ中継）
// として、本物のトランスポートでリクエストがプロキシを通ること、NO_PROXY で迂回できること、
// リクエストごとに作った dispatcher が後で破棄され、グローバル dispatcher を汚さないことを確認する。
// 通常（プロキシなし）の送信の検証は DingtalkWebhookChannel.test.ts 側にある。

// 【補足】undici モジュールをモックするが、default エクスポートの fetch だけを vi.fn に差し替え、
// EnvHttpProxyAgent など他はすべて本物（importOriginal）を使う部分モック。
// 本体は `const { default: undici } = await import('undici')` で読み込むので、この差し替えが効く。
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    default: { ...actual.default, fetch: vi.fn<typeof actual.fetch>() },
  };
});

// 【補足】vi.stubEnv / vi.stubGlobal で書き換えた環境変数・グローバル（fetch）とモックの呼び出し履歴を
// テストごとに元へ戻す。
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('DingTalk webhook workspace proxy', () => {
  // 【補足】3 パターンをパラメーター化（it.each）して同じ検証を行う:
  // 1) errcode=0・プロキシ経由: 送信成功し、プロキシに CONNECT が 1 回届く。
  // 2) errcode=310000・プロキシ経由: 業務エラーとして permanent で reject され、エラーに cause
  //    （元の例外。URL やトークンを含みうる）が付かない。
  // 3) errcode=0・NO_PROXY=127.0.0.1: EnvHttpProxyAgent が環境変数 NO_PROXY を尊重し、プロキシを
  //    迂回して直接 origin に届く（CONNECT は記録されない）。
  // いずれの場合も、グローバル fetch（プロキシを通らない経路）が使われないこと、dispatcher が
  // EnvHttpProxyAgent で送信後に destroyed になること、グローバル dispatcher が変わらないことを確認する。
  // `$errcode` などはテスト名にパラメーター値を埋め込む vitest の書式。
  it.each([
    { errcode: 0, bypass: false },
    { errcode: 310000, bypass: false },
    { errcode: 0, bypass: true },
  ])(
    'routes and releases the request dispatcher (errcode=$errcode, bypass=$bypass)',
    async ({ errcode, bypass }) => {
      vi.stubEnv('NO_PROXY', bypass ? '127.0.0.1' : '');
      vi.stubEnv('no_proxy', undefined);
      // 【補足】グローバル fetch は呼ばれたら失敗するモックにして、プロキシ設定があるのに
      // 素の fetch へフォールバックする誤りを検出する。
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
      // 【補足】origin: リクエスト本文を最後まで読み（for await でストリームのチャンクを連結）、
      // パスと JSON を received に記録して { errcode } を返す DingTalk 代役サーバー。
      const origin = createServer(async (request, response) => {
        let body = '';
        for await (const chunk of request) body += chunk;
        received.push({ path: request.url!, body: JSON.parse(body) });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ errcode }));
      });
      // 【補足】proxy: 通常の HTTP リクエスト（転送型プロキシ）は 405 で拒否し、CONNECT メソッド
      // （'connect' イベント）だけをトンネルとして扱う。CONNECT 先（host:port）を connects に記録し、
      // origin へ TCP 接続して「200 Connection Established」を返した後、双方向に pipe で中継する。
      // どちらかの接続がエラー/クローズしたら相手側も破棄して、ソケットを残さない。
      const proxy = createServer((_request, response) => {
        response.writeHead(405).end();
      });
      // 【補足】track: テスト終了時に確実に破棄できるよう、開いているソケットを集合で追跡する
      // （keep-alive 接続が残ると server.close() が完了しないため）。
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
        type: 'dingtalk-webhook',
        token: '',
        privatePolicy: 'disabled',
        groupPolicy: 'disabled',
        allowedUsers: [],
        groups: {},
        sessionScope: 'user',
        cwd: process.cwd(),
        webhookUrl:
          'https://oapi.dingtalk.com/robot/send?access_token=local-token',
      };
      let channel: DingtalkWebhookChannel | undefined;
      let dispatcher: import('undici').Dispatcher | undefined;
      try {
        // 【補足】ポート 0 を指定すると OS が空きポートを割り当てる。両サーバーの 'listening' を待つ。
        origin.listen(0, '127.0.0.1');
        proxy.listen(0, '127.0.0.1');
        await Promise.all([
          once(origin, 'listening'),
          once(proxy, 'listening'),
        ]);
        const originPort = (origin.address() as AddressInfo).port;
        const proxyPort = (proxy.address() as AddressInfo).port;
        vi.mocked(undici.fetch).mockImplementation((input, options) => {
          const target = new URL(String(input));
          expect(target.origin).toBe('https://oapi.dingtalk.com');
          dispatcher = options?.dispatcher;
          // Keep the real dispatcher/transport, replacing only the remote origin.
          // 本物の dispatcher / トランスポートはそのまま使い、宛先のオリジンだけを差し替える。
          // 【補足】本体が渡した URL が https://oapi.dingtalk.com であることを確認し、渡された dispatcher
          // （EnvHttpProxyAgent）を記録してから、宛先をローカルの origin（http://127.0.0.1:port）に
          // 書き換えて本物の undici.fetch に渡す。これで実ネットワークに出ずにプロキシ経路を通せる。
          target.protocol = 'http:';
          target.hostname = '127.0.0.1';
          target.port = String(originPort);
          return realUndici.fetch(target, options);
        });
        // 【補足】第 4 引数 options.proxy に認証情報付きのプロキシ URL を渡す。ブリッジ
        // （ChannelAgentBridge）は送信専用チャネルでは使われないため、空の EventEmitter をキャストして渡す。
        channel = new DingtalkWebhookChannel(
          'robot',
          config,
          new EventEmitter() as ChannelAgentBridge,
          { proxy: `http://proxy-user:proxy-password@127.0.0.1:${proxyPort}` },
        );
        await channel.connect();
        const result = channel.sendMessage('default', '# Proxy message\nBody');
        if (errcode === 0) {
          await result;
        } else {
          await expect(result).rejects.toMatchObject({
            message: 'DingTalk webhook rejected the message (code 310000).',
            disposition: 'permanent',
          });
          await expect(result).rejects.not.toHaveProperty('cause');
        }
        // 【補足】以降の検証: プロキシ経由なら CONNECT が origin 宛てに 1 回、Markdown 本文
        // （タイトルは先頭見出しから抽出）が origin に 1 回だけ届き、dispatcher は使用後に破棄済み。
        expect(connects).toEqual(bypass ? [] : [`127.0.0.1:${originPort}`]);
        expect(received).toEqual([
          {
            path: '/robot/send?access_token=local-token',
            body: {
              msgtype: 'markdown',
              markdown: {
                title: 'Proxy message',
                text: '# Proxy message\nBody',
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
        // 【補足】成否に関わらず、チャネル切断・dispatcher 破棄・残存ソケット破棄・両サーバー停止を行い、
        // テストプロセスにハンドルを残さない。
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
