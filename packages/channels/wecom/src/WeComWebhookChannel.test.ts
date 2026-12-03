/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChannelAgentBridge,
  ChannelConfig,
  SessionTarget,
} from '@qwen-code/channel-base';
import {
  WeComWebhookChannel,
  parseWeComWebhookConfig,
} from './WeComWebhookChannel.js';

// 【補足】このファイルの役割: 送信専用チャネル WeComWebhookChannel（WeComWebhookChannel.ts、
// channelType 'wecom-webhook'）の単体テスト。大きく 3 つの観点を検証する。
// 1) configuration: webhookUrl の厳格な検証（公式ホスト・パス・key 1 つだけ）と、
//    エラーメッセージに秘密の key を含めないこと
// 2) delivery: 送信本文（markdown_v2）、4096 バイト上限、宛先の判定、HTTP/WeCom エラーの
//    'permanent'（再試行しても無駄）/'transient'（再試行してよい・届いた可能性あり）分類、
//    応答本文の読み込み上限、リダイレクト拒否、例外の中身（URL や本文）を外に漏らさないこと
// 3) lifecycle: connect/disconnect の世代管理、タイムアウト、送信中リクエストの中断と完了待ち（drain）
// グローバルの fetch を vi.fn() に差し替え（stubGlobal）、実際の WeCom には通信しない。
// プロキシ経由の送信は WeComWebhookChannel.proxy.test.ts 側で検証している。

// 【補足】テスト用の Webhook URL（key=private-token が秘密値。エラー文に出ないかの検査に使う）と、
// 能動送信（deliverProactive）の宛先。`as const` で type をリテラル型 'chat' に固定している
// （付けないと string 型に広がり、宛先の型に合わなくなる）。
const WEBHOOK_URL =
  'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=private-token';
const TARGET = { channelName: 'robot', type: 'chat' as const, id: 'default' };

// 【補足】protected な判定メソッドをテストから呼ぶためのサブクラス。
// source ごとに、能動送信（delivery）・ループ（loop、定期実行の結果送信など）・
// Webhook 起点（webhook）の宛先として受け付けるかを返す。
class TestChannel extends WeComWebhookChannel {
  accepts(target: SessionTarget, source: 'delivery' | 'loop' | 'webhook') {
    if (source === 'delivery')
      return this.supportsProactiveDeliveryTarget(target);
    if (source === 'loop') return this.supportsProactiveTarget(target);
    return this.supportsProactiveWebhookTarget(target);
  }
}

const channels: WeComWebhookChannel[] = [];
const fetchMock = vi.fn<typeof fetch>();
const realFetch = globalThis.fetch;

// 【補足】テスト用チャネルを生成するヘルパー。bridge（エージェントとの橋渡し）は EventEmitter に
// newSession/prompt/loadSession のモックを足しただけの偽物で、送信専用チャネルが
// エージェントのセッションを作ったり prompt を送ったりしないことの確認に使う。
// 生成したチャネルは channels に積み、afterEach でまとめて切断する。
function make(extra: Record<string, unknown> = {}) {
  const bridge = Object.assign(new EventEmitter(), {
    newSession: vi.fn(),
    prompt: vi.fn(),
    loadSession: vi.fn(),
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
    webhookUrl: WEBHOOK_URL,
    ...extra,
  };
  const channel = new TestChannel(
    'robot',
    config,
    bridge as unknown as ChannelAgentBridge,
  );
  channels.push(channel);
  return { channel, bridge };
}

function expectedPayload(content: string) {
  return { msgtype: 'markdown_v2', markdown_v2: { content } };
}

// 【補足】既定では fetch は常に `{ errcode: 0 }`（WeCom の成功応答）を返す。各テストで必要に応じて上書きする。
beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => Response.json({ errcode: 0 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(async () => {
  for (const channel of channels.splice(0)) {
    channel.disconnect();
    await channel.waitForDisconnect();
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('WeCom webhook configuration', () => {
  // 【補足】拒否すべき URL の一覧。未設定・空・数値、前後の空白/改行、未解決の環境変数参照、
  // key なし/空、パーセントエンコードによる偽装（%70rivate, %6bey, %73end）、key の重複や余分な
  // パラメータ、パスの `./` や `../`、バックスラッシュ、フラグメント、http、類似ドメイン
  // （qyapi.weixin.qq.com.evil.test）、別ポート、ユーザー情報付き、別パスなど。
  // URL パーサの正規化で見た目と実際の宛先がずれる攻撃を防ぐため、細かく列挙している。
  // エラーメッセージは固定文言で、入力値（秘密の key を含みうる）を含めないことも確認する。
  it.each([
    undefined,
    '',
    42,
    ' ' + WEBHOOK_URL,
    WEBHOOK_URL + '\n',
    '$UNRESOLVED_URL',
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send',
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=',
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=%20',
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=secret+key',
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=%70rivate-token',
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=token%0A',
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=token&key=other',
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=token&other=value',
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=token&',
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?%6bey=token',
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/./send?key=token',
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/extra/../send?key=token',
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/%73end?key=token',
    'https://qyapi.wei\nxin.qq.com/cgi-bin/webhook/send?key=token',
    'https://qyapi.weixin.qq.com/cgi-bin/webhook\\send?key=token',
    WEBHOOK_URL + '#',
    WEBHOOK_URL + '#fragment',
    'http://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=token',
    'https://qyapi.weixin.qq.com.evil.test/cgi-bin/webhook/send?key=token',
    'https://qyapi.weixin.qq.com:444/cgi-bin/webhook/send?key=token',
    'https://user:password@qyapi.weixin.qq.com/cgi-bin/webhook/send?key=token',
    'https://qyapi.weixin.qq.com/cgi-bin/message/send?key=token',
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send/?key=token',
  ])(
    'rejects invalid endpoints without exposing their value (%s)',
    (webhookUrl) => {
      expect(() => parseWeComWebhookConfig({ webhookUrl })).toThrow(
        'WeCom webhook URL must be https://qyapi.weixin.qq.com/cgi-bin/webhook/send with one URL-safe key parameter.',
      );
    },
  );

  // 【補足】key は UUID 形式などを要求せず、URL で予約されていない文字（英数字と `._~-`）なら受け付ける。
  it('accepts URL-unreserved keys without requiring an undocumented UUID shape', () => {
    const webhookUrl =
      'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=Token_123.~-';
    expect(parseWeComWebhookConfig({ webhookUrl }).webhookUrl.href).toBe(
      webhookUrl,
    );
  });

  // 【補足】不正な URL のまま connect() した場合、例外になり（メッセージに key が含まれない）、
  // その後の送信も「準備できていない」として 'permanent' で拒否され、fetch も呼ばれないこと。
  it('rejects an untrusted endpoint while connecting and stays unready', async () => {
    const { channel } = make({
      webhookUrl:
        'https://qyapi.weixin.qq.com.evil.test/cgi-bin/webhook/send?key=private-token',
    });
    const connecting = channel.connect();
    await expect(connecting).rejects.toThrow(
      'WeCom webhook URL must be https://qyapi.weixin.qq.com/cgi-bin/webhook/send with one URL-safe key parameter.',
    );
    await expect(connecting).rejects.toHaveProperty(
      'message',
      expect.not.stringContaining('private-token'),
    );
    await expect(channel.sendMessage('default', 'text')).rejects.toMatchObject({
      disposition: 'permanent',
      message: 'WeCom webhook Channel is not ready.',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // 【補足】connect() は設定検証だけで、WeCom への疎通確認（テスト送信）もエージェントのセッション作成もしない。
  // 疎通確認で余計なメッセージがグループに投稿されるのを避けるため。
  it('does not verify remote credentials or create a session while connecting', async () => {
    const { channel, bridge } = make();
    await channel.connect();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(bridge.newSession).not.toHaveBeenCalled();
    expect(bridge.prompt).not.toHaveBeenCalled();
  });
});

describe('WeCom webhook delivery', () => {
  // 【補足】ChannelBase.deliverProactive()（能動送信の入口）から送ると、Webhook URL へ
  // POST・JSON・redirect: 'error'（リダイレクトを追わない）・中断用 signal 付きで、
  // markdown_v2 形式の本文がそのまま送られること。中国語・絵文字・Markdown・長文で確認する。
  it.each([
    '完成报告 😀\nsecond line',
    '## Daily report\n\n**Completed**\n> Summary\n[Details](https://example.com/report)',
    '中'.repeat(1_000),
  ])('sends Markdown V2 through the proactive boundary', async (text) => {
    const { channel, bridge } = make();
    await channel.connect();
    await channel.deliverProactive(TARGET, text);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, request] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(WEBHOOK_URL);
    expect(request).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
    });
    expect(JSON.parse(String(request?.body))).toEqual(expectedPayload(text));
    expect(request?.signal).toBeInstanceOf(AbortSignal);
    expect(bridge.newSession).not.toHaveBeenCalled();
    expect(bridge.prompt).not.toHaveBeenCalled();
  });

  // 【補足】`<@all>` や `@all` のようなメンション風の文字列があっても、mentioned_list などの
  // メンション用フィールドを勝手に追加せず、本文を改変せずに送ること（意図しない全員通知を防ぐ）。
  it('preserves Markdown and mention-like input without adding mention fields', async () => {
    const { channel } = make();
    const text = [
      '**Result** <@all> <@user-id> <at id=all></at> @all',
      '- First item',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
      'After table',
      '```ts',
      'const message = "完成 😀";',
      '```',
    ].join('\n');
    await channel.connect();
    await channel.deliverProactive(TARGET, text);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual(
      expectedPayload(text),
    );
  });

  // 【補足】上限は「文字数」ではなく本文の UTF-8 バイト数で 4096 バイト。中国語（3 バイト）、
  // 絵文字（4 バイト）、JSON でエスケープされて長くなる `"` や `\\` でも、
  // ちょうど 4096 バイトなら送れて（JSON 化後の送信データは 4096 超でもよい）、
  // 1 バイト超えると fetch せずに 'permanent' で拒否されることを確認する。
  // （黙って切り詰めると内容が欠けるので、拒否して呼び出し側に知らせる設計）
  it.each([
    ['ASCII', 'a'.repeat(4_096)],
    ['Chinese', '中'.repeat(1_365) + 'a'],
    ['emoji', '😀'.repeat(1_024)],
    ['JSON quotes', '"'.repeat(4_096)],
    ['JSON backslashes', '\\'.repeat(4_096)],
  ])('enforces the content byte boundary for %s', async (_label, text) => {
    expect(Buffer.byteLength(text, 'utf8')).toBe(4_096);
    const { channel } = make();
    await channel.connect();
    await channel.deliverProactive(TARGET, text);
    expect(fetchMock).toHaveBeenCalledOnce();
    const sent = String(fetchMock.mock.calls[0]![1]?.body);
    expect(Buffer.byteLength(sent, 'utf8')).toBeGreaterThan(4_096);
    expect(JSON.parse(sent)).toEqual(expectedPayload(text));

    fetchMock.mockClear();
    await expect(
      channel.deliverProactive(TARGET, text + 'x'),
    ).rejects.toMatchObject({
      disposition: 'permanent',
      message: 'WeCom webhook content exceeds the 4096-byte limit.',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // 【補足】宛先の判定。このチャネルが送れるのは「自チャネル名・chat 型・id 'default'」の
  // 1 グループだけ。別チャネル名・user 型・別 id・URL を id に入れたものは拒否する。
  // また SessionTarget としては能動送信（delivery）だけ受け付け、スレッド付きや
  // loop/webhook 起点（エージェント実行の結果をここへ返す用途）は受け付けない。
  // 空白だけの本文も送らない。
  it('accepts only its exact logical group target and excludes execution targets', async () => {
    const { channel } = make();
    await channel.connect();
    for (const target of [
      { ...TARGET, channelName: 'other' },
      { ...TARGET, type: 'user' as const },
      { ...TARGET, id: 'another' },
      { ...TARGET, id: WEBHOOK_URL },
    ]) {
      await expect(
        channel.deliverProactive(target, 'message'),
      ).rejects.toThrow();
    }
    const target: SessionTarget = {
      channelName: 'robot',
      senderId: 'default',
      chatId: 'default',
      isGroup: true,
    };
    expect(channel.accepts(target, 'delivery')).toBe(true);
    expect(channel.accepts({ ...target, threadId: 'thread' }, 'delivery')).toBe(
      false,
    );
    expect(channel.accepts(target, 'loop')).toBe(false);
    expect(channel.accepts(target, 'webhook')).toBe(false);
    await expect(channel.sendMessage('another', 'text')).rejects.toThrow();
    await expect(channel.sendMessage('default', ' ')).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // 【補足】HTTP 200 でも本文の errcode が 0 以外なら失敗。-1（システム繁忙）、45009/45033
  // （呼び出し頻度・同時実行の上限）は時間を置けば成功しうるので 'transient'、
  // それ以外（無効な key など）は 'permanent'。エラー文はコード番号だけで、
  // WeCom の errmsg（URL や本文を含みうる）や元例外（cause）を含めないことを確認する。
  it.each([
    [93000, 'permanent'],
    [93001, 'permanent'],
    [93004, 'permanent'],
    [40058, 'permanent'],
    [-1, 'transient'],
    [45009, 'transient'],
    [45033, 'transient'],
  ])(
    'rejects business code %s without exposing provider text',
    async (code, disposition) => {
      const { channel } = make();
      fetchMock.mockResolvedValueOnce(
        Response.json({
          errcode: code,
          errmsg: `${WEBHOOK_URL} message-body`,
          code: 0,
        }),
      );
      await channel.connect();
      const result = channel.deliverProactive(TARGET, 'message-body');
      await expect(result).rejects.toMatchObject({
        disposition,
        message: `WeCom webhook rejected the message (code ${code}).`,
      });
      await expect(result).rejects.not.toHaveProperty('cause');
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  // 【補足】HTTP エラーは 408/425/429/5xx を 'transient'、それ以外の 4xx を 'permanent' に分類。
  // 応答本文は読まずに cancel()（接続資源を解放）し、自動リトライもしない（fetch は 1 回だけ）。
  it.each([
    [400, 'permanent'],
    [403, 'permanent'],
    [408, 'transient'],
    [425, 'transient'],
    [429, 'transient'],
    [503, 'transient'],
  ] as const)(
    'reports HTTP %s without a response body or retries',
    async (status, disposition) => {
      const { channel } = make();
      const response = new Response(WEBHOOK_URL, {
        status,
      });
      const cancel = vi.spyOn(response.body!, 'cancel');
      fetchMock.mockResolvedValueOnce(response);
      await channel.connect();
      await expect(
        channel.deliverProactive(TARGET, 'message'),
      ).rejects.toMatchObject({
        disposition,
        message: `WeCom webhook request failed (HTTP ${status}).`,
      });
      expect(cancel).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  // 【補足】成功ステータスでも本文が無ければ WeCom が受理したと確認できないので、
  // 「届いた可能性あり」の 'transient' エラーにする。
  it.each([200, 204])(
    'rejects HTTP %s without a body as an unacknowledged delivery',
    async (status) => {
      const { channel } = make();
      fetchMock.mockResolvedValueOnce(new Response(null, { status }));
      await channel.connect();
      const result = channel.deliverProactive(TARGET, 'message');
      await expect(result).rejects.toMatchObject({
        disposition: 'transient',
        message:
          'WeCom webhook request failed or returned an invalid response; delivery may have been accepted.',
      });
      await expect(result).rejects.not.toHaveProperty('cause');
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  // 【補足】ローカルに 302 を返す本物の HTTP サーバーを立て、本物の fetch で確認する。
  // redirect: 'error' によりリダイレクト先へはアクセスせず（受信パスは '/hook' のみ）、
  // エラー文にもリダイレクト先（key を含む）を出さないこと。
  it('rejects a real redirect without following it or exposing its destination', async () => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url!);
      response.writeHead(302, {
        location: '/redirect-target?key=private-token',
      });
      response.end(WEBHOOK_URL);
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
      fetchMock.mockImplementationOnce((_url, options) =>
        realFetch(endpoint, options),
      );
      const { channel } = make();
      await channel.connect();
      const result = channel.deliverProactive(TARGET, 'message');
      await expect(result).rejects.toMatchObject({
        disposition: 'transient',
        message:
          'WeCom webhook request failed or returned an invalid response; delivery may have been accepted.',
      });
      await expect(result).rejects.not.toHaveProperty('cause');
      expect(fetchMock.mock.calls[0]![1]?.redirect).toBe('error');
      expect(requests).toEqual(['/hook']);
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // 【補足】成功応答の形式が不正なケース。JSON でない、オブジェクトでない、errcode が無い・
  // 文字列・真偽値・安全な整数の範囲外・無限大・小数など。errcode が厳密に数値の 0 でなければ
  // 成功と見なさず 'transient' で失敗させる（成功を誤認すると通知が欠落したことに気づけない）。
  it.each([
    'not-json',
    'null',
    '[]',
    '{}',
    '{"errcode":false}',
    '{"errcode":"0"}',
    '{"code":0}',
    '{"errcode":9007199254740992}',
    '{"errcode":1e309}',
    '{"errcode":0.5}',
    '{"errcode":"0-secret"}',
  ])('rejects malformed success responses (%s)', async (body) => {
    const { channel } = make();
    fetchMock.mockResolvedValueOnce(new Response(body));
    await channel.connect();
    await expect(
      channel.deliverProactive(TARGET, 'message'),
    ).rejects.toMatchObject({
      disposition: 'transient',
      message: 'WeCom webhook returned an invalid response.',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  // 【補足】応答本文の読み込み上限（16384 バイト）ちょうどなら受け付ける境界値テスト。
  it('accepts numeric success at the response byte limit', async () => {
    const { channel } = make();
    const body = JSON.stringify({ errcode: 0 });
    fetchMock.mockResolvedValueOnce(
      new Response(body + ' '.repeat(16_384 - Buffer.byteLength(body))),
    );
    await channel.connect();
    await channel.deliverProactive(TARGET, 'message');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  // 【補足】上限を超える応答本文（中国語 5500 文字 ≒ 16.5KB）は、文字数でなくバイト数で判定して
  // 読み込みを打ち切り、ストリームを cancel() すること（巨大応答でメモリを使い切らないため）。
  it('bounds response reading in bytes and cancels an oversized body', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            JSON.stringify({ errcode: 0, errmsg: '中'.repeat(5_500) }),
          ),
        );
      },
      cancel,
    });
    fetchMock.mockResolvedValueOnce(new Response(body));
    const { channel } = make();
    await channel.connect();
    const result = channel.deliverProactive(TARGET, 'message');
    await expect(result).rejects.toMatchObject({
      disposition: 'transient',
      message:
        'WeCom webhook request failed or returned an invalid response; delivery may have been accepted.',
    });
    await expect(result).rejects.not.toHaveProperty('cause');
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  // 【補足】1 つ 1 つは小さいチャンク（8KB）でも、合計で上限を超えたら打ち切ること。
  // チャンク単位でしか見ていないと、小分けにした巨大応答をすり抜けさせてしまう。
  it('bounds the cumulative response size across individually small chunks', async () => {
    const bytes = new TextEncoder().encode(
      JSON.stringify({ errcode: 0 }) + ' '.repeat(3 * 8_192),
    );
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < bytes.length; offset += 8_192) {
          controller.enqueue(bytes.slice(offset, offset + 8_192));
        }
      },
      pull(controller) {
        controller.close();
      },
      cancel,
    });
    fetchMock.mockResolvedValueOnce(new Response(body));
    const { channel } = make();
    await channel.connect();
    await expect(
      channel.deliverProactive(TARGET, 'message'),
    ).rejects.toMatchObject({
      disposition: 'transient',
      message:
        'WeCom webhook request failed or returned an invalid response; delivery may have been accepted.',
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  // 【補足】通信例外（fetch の reject）のメッセージに URL や本文が含まれていても、
  // それを外に出さず固定文言の 'transient' エラーにすること。また送信本文は切り詰めずにそのまま送っていること。
  it('does not truncate outgoing text or expose a transport exception', async () => {
    const text = 'x'.repeat(4_096);
    fetchMock.mockRejectedValueOnce(new Error(`${WEBHOOK_URL} ${text}`));
    const { channel } = make();
    await channel.connect();
    const result = channel.deliverProactive(TARGET, text);
    await expect(result).rejects.toMatchObject({
      message:
        'WeCom webhook request failed or returned an invalid response; delivery may have been accepted.',
    });
    await expect(result).rejects.not.toHaveProperty('cause');
    expect(
      JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)).markdown_v2.content,
    ).toBe(text);
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe('WeCom webhook lifecycle', () => {
  // 【補足】fetch を「応答が返ってこない」状態にするヘルパー。AbortSignal が発火したときだけ reject する。
  // タイムアウトや disconnect による中断を検証するために使う。
  function stall() {
    fetchMock.mockImplementation(
      (_url, options) =>
        new Promise<Response>((_resolve, reject) => {
          options?.signal?.addEventListener(
            'abort',
            () => reject(new Error(WEBHOOK_URL)),
            { once: true },
          );
        }),
    );
  }

  // 【補足】connect() の完了前に disconnect() されたら、connect() は 'permanent' のキャンセルエラーで終わり、
  // 後から接続済み状態にならないこと（世代番号 lifecycle による古い connect の無効化）。
  it('does not become ready after disconnect interrupts startup', async () => {
    const { channel } = make();
    const connecting = channel.connect();
    channel.disconnect();
    await expect(connecting).rejects.toMatchObject({
      disposition: 'permanent',
      message: 'WeCom webhook connection was cancelled.',
    });
    await expect(channel.sendMessage('default', 'text')).rejects.toMatchObject({
      disposition: 'permanent',
      message: 'WeCom webhook Channel is not ready.',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // 【補足】偽のタイマー（vi.useFakeTimers）で時間を進め、15 秒のタイムアウトを検証する。
  // 1) 未接続なら送信は拒否 2) 14.999 秒時点ではまだ中断されていない
  // 3) 15 秒ちょうどで signal が abort され、「届いた可能性あり」の 'transient' タイムアウトエラーになる。
  // `void pending.then(...)` は Promise の完了を settled フラグで観測するためのもの（void は戻り値を無視する明示）。
  it('requires readiness and aborts an actual pending request at its timeout', async () => {
    vi.useFakeTimers();
    const { channel } = make();
    await expect(channel.sendMessage('default', 'text')).rejects.toMatchObject({
      disposition: 'permanent',
      message: 'WeCom webhook Channel is not ready.',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    await channel.connect();
    stall();
    const pending = channel.deliverProactive(TARGET, 'text');
    let settled = false;
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.advanceTimersByTimeAsync(14_999);
    const signal = fetchMock.mock.calls[0]![1]?.signal;
    expect(signal?.aborted).toBe(false);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    await expect(pending).rejects.toMatchObject({
      disposition: 'transient',
      message:
        'WeCom webhook request timed out; delivery may have been accepted.',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  // 【補足】2 件を並行送信し、1 件目が完了（成功/失敗）した後に disconnect() した場合、
  // 中断（abort）されるのは送信中の 2 件目だけで、完了済みの 1 件目には影響しないこと。
  // さらに waitForDisconnect() は 2 件目が実際に終わる（release で reject させる）まで解決しないこと。
  // `await new Promise(setImmediate)` はイベントループを 1 周させ、保留中の処理を進めるための定番の書き方。
  it.each([true, false])(
    'only cancels and drains the pending request after another settles (success=%s)',
    async (success) => {
      const { channel } = make();
      fetchMock.mockResolvedValueOnce(
        Response.json({ errcode: success ? 0 : 93000 }),
      );
      let release!: () => void;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise<Response>((_resolve, reject) => {
            release = () => reject(new Error(WEBHOOK_URL));
          }),
      );
      await channel.connect();
      const first = channel.sendMessage('default', 'first');
      const second = expect(
        channel.sendMessage('default', 'second'),
      ).rejects.toThrow('cancelled');
      try {
        if (success) {
          await first;
        } else {
          await expect(first).rejects.toThrow('code 93000');
        }
        expect(fetchMock).toHaveBeenCalledTimes(2);
        const firstSignal = fetchMock.mock.calls[0]![1]?.signal;
        const secondSignal = fetchMock.mock.calls[1]![1]?.signal;
        expect(firstSignal?.aborted).toBe(false);
        expect(secondSignal?.aborted).toBe(false);

        channel.disconnect();
        let drained = false;
        const drain = channel.waitForDisconnect().then(() => {
          drained = true;
        });
        expect(firstSignal?.aborted).toBe(false);
        expect(secondSignal?.aborted).toBe(true);
        await new Promise(setImmediate);
        expect(drained).toBe(false);
        release();
        await second;
        await drain;
        expect(drained).toBe(true);
      } finally {
        release();
        await Promise.allSettled([first, second]);
      }
    },
  );

  // 【補足】disconnect() 直後に再接続（connect()）しても、前の世代の送信中リクエストが終わる（drain）までは
  // 接続完了にならず、その間の送信は「準備できていない」で拒否されること。
  // 前世代のリクエストが終わった後は再接続が完了し、普通に送信できる。
  it('keeps reconnect pending until the previous lifecycle has drained', async () => {
    let release!: () => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((_resolve, reject) => {
          release = () => reject(new Error(WEBHOOK_URL));
        }),
    );
    const { channel } = make();
    await channel.connect();
    const pending = expect(
      channel.sendMessage('default', 'before disconnect'),
    ).rejects.toMatchObject({
      disposition: 'transient',
      message:
        'WeCom webhook request cancelled; delivery may have been accepted.',
    });
    channel.disconnect();
    let connected = false;
    const reconnect = channel.connect().then(() => {
      connected = true;
    });
    try {
      await new Promise(setImmediate);
      expect(connected).toBe(false);
      await expect(
        channel.sendMessage('default', 'during drain'),
      ).rejects.toMatchObject({
        disposition: 'permanent',
        message: 'WeCom webhook Channel is not ready.',
      });
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      release();
      await Promise.all([pending, reconnect]);
    }
    expect(connected).toBe(true);
    await channel.sendMessage('default', 'after drain');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // 【補足】並行する 2 件の送信中に disconnect() すると、両方が即座に abort され、
  // 両方が終わるまで waitForDisconnect() は解決しない（1 件終わっただけではまだ）。
  // 切断後は送信不可、再度 connect() すれば送信できるようになることも確認する。
  it('cancels and drains concurrent sends on disconnect, then can reconnect', async () => {
    const { channel } = make();
    await channel.connect();
    const releases: Array<() => void> = [];
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((_resolve, reject) => {
          releases.push(() => reject(new Error(WEBHOOK_URL)));
        }),
    );
    const first = expect(
      channel.deliverProactive(TARGET, 'first'),
    ).rejects.toThrow('cancelled');
    const second = expect(
      channel.deliverProactive(TARGET, 'second'),
    ).rejects.toThrow('cancelled');
    channel.disconnect();
    let drained = false;
    const drain = channel.waitForDisconnect().then(() => {
      drained = true;
    });
    try {
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(
        fetchMock.mock.calls.every(([, options]) => options?.signal?.aborted),
      ).toBe(true);
      await new Promise(setImmediate);
      expect(drained).toBe(false);
      releases[0]!();
      await first;
      await new Promise(setImmediate);
      expect(drained).toBe(false);
    } finally {
      for (const release of releases) release();
      await Promise.all([first, second, drain]);
    }
    expect(drained).toBe(true);
    await expect(channel.sendMessage('default', 'text')).rejects.toThrow(
      'not ready',
    );
    fetchMock.mockResolvedValueOnce(Response.json({ errcode: 0 }));
    await channel.connect();
    await channel.deliverProactive(TARGET, 'after reconnect');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
