/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: FeishuWebhookChannel.ts（Feishu グループのカスタムボット Webhook へ
// 一方向に送るだけの送信専用チャネル）の単体テスト。プロキシ経由の経路は別ファイル FeishuWebhookChannel.proxy.test.ts。
// 検証の柱:
// 1. 設定検証（parseFeishuWebhookConfig）: webhookUrl を open.feishu.cn の決まったパスだけに限定し（SSRF 防止）、
//    エラーメッセージに URL やトークンを漏らさないこと
// 2. 送信（deliverProactive → sendMessage → post）: カード形式の本文・署名・20,000 バイト上限・宛先の厳格な判定・
//    エラーの transient（再試行可）/permanent（再試行不可）分類・秘密情報を漏らさないこと
// 3. ライフサイクル: connect/disconnect と実行中リクエストの中断・完了待ち（drain）・タイムアウト
// グローバル fetch を vi.fn（fetchMock）に差し替えて、実際の通信なしで検証する（一部は本物のローカル HTTP サーバーを使う）。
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
  FeishuWebhookChannel,
  parseFeishuWebhookConfig,
} from './FeishuWebhookChannel.js';

// 【補足】テスト共通の定数。TARGET は ChannelBase.deliverProactive() に渡す能動送信の宛先（このチャネルの固定宛先 'default'）。
const WEBHOOK_URL =
  'https://open.feishu.cn/open-apis/bot/v2/hook/private-token';
const SIGNING_SECRET = 'test-secret';
const TARGET = { channelName: 'robot', type: 'chat' as const, id: 'default' };

// 【補足】protected な宛先判定メソッドをテストから呼べるようにするためのサブクラス。
// source で 'delivery'（配信先）/'loop'（通常の会話相手）/'webhook'（チャネル Webhook 設定）のどの判定を呼ぶか切り替える。
class TestChannel extends FeishuWebhookChannel {
  accepts(target: SessionTarget, source: 'delivery' | 'loop' | 'webhook') {
    if (source === 'delivery')
      return this.supportsProactiveDeliveryTarget(target);
    if (source === 'loop') return this.supportsProactiveTarget(target);
    return this.supportsProactiveWebhookTarget(target);
  }
}

// 【補足】作成したチャネルを記録して afterEach でまとめて切断する。realFetch は本物の fetch を退避しておき、
// 実サーバーを使うテスト（リダイレクト検証）で使う。
const channels: FeishuWebhookChannel[] = [];
const fetchMock = vi.fn<typeof fetch>();
const realFetch = globalThis.fetch;

// 【補足】テスト用チャネルの生成ヘルパー。bridge（エージェントとの橋渡し）は EventEmitter に
// newSession/prompt/loadSession のスパイを足した偽物で、「送信専用なのでセッションを作らない」ことの確認に使う。
// extra で設定値（webhookUrl, signingSecret など）を上書きできる。
function make(extra: Record<string, unknown> = {}) {
  const bridge = Object.assign(new EventEmitter(), {
    newSession: vi.fn(),
    prompt: vi.fn(),
    loadSession: vi.fn(),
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

// 【補足】期待される送信本文（JSON）を組み立てるヘルパー。マークダウン要素 1 つのインタラクティブカードで、
// 署名ありなら timestamp と sign をトップレベルに含める（`...undefined` は何も足さない）。
function expectedPayload(
  content: string,
  signature?: { timestamp: string; sign: string },
) {
  return {
    msg_type: 'interactive',
    card: {
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content }] },
    },
    ...signature,
  };
}

// 【補足】各テスト前に fetchMock をリセットし、既定では Feishu の成功応答 { code: 0 } を返すようにしてグローバル fetch を差し替える。
// 各テスト後はチャネルを切断・完了待ちし、偽タイマーとグローバルの差し替えを元に戻す。
beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => Response.json({ code: 0 }));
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

// 【補足】設定値の検証（parseFeishuWebhookConfig と connect()）のテスト群。
describe('Feishu webhook configuration', () => {
  // 【補足】不正な webhookUrl をすべて同じ汎用メッセージで拒否すること（メッセージに入力値を含めない）。
  // 対象例: 空・非文字列・前後空白・パーセントエンコードによる偽装（%70 = 'p' など）・パスの過不足・
  // . や ..・バックスラッシュ・クエリ/フラグメント・http・別ホスト（偽装ドメイン、larksuite）・ポート指定・ユーザー情報付き。
  // ホストとパスを厳密に固定するのは、任意の宛先に POST させる SSRF を防ぐため。
  it.each([
    undefined,
    '',
    42,
    ' ' + WEBHOOK_URL,
    WEBHOOK_URL + '\n',
    '$UNRESOLVED_URL',
    'https://open.feishu.cn/open-apis/bot/v2/hook/',
    'https://open.feishu.cn/open-apis/bot/v2/hook/token/extra',
    'https://open.feishu.cn/open-apis/bot/v2/hook/token/',
    'https://open.feishu.cn/open-apis/bot/v2/hook/%20',
    'https://open.feishu.cn/open-apis/bot/v2/hook/%70rivate-token',
    'https://open.feishu.cn/open-apis/bot/v2/hook/token%2Fextra',
    'https://open.feishu.cn/open-apis/bot/v2/hook/token%0A',
    'https://open.feishu.cn/open-apis/bot/v2/hook/.',
    'https://open.feishu.cn/open-apis/bot/v2/hook/..',
    'https://open.fei\nshu.cn/open-apis/bot/v2/hook/private-token',
    'https://open.feishu.cn/open-apis/bot/v2/hook\\private-token',
    WEBHOOK_URL + '?',
    WEBHOOK_URL + '#',
    WEBHOOK_URL + '?timestamp=stale',
    WEBHOOK_URL + '#fragment',
    'http://open.feishu.cn/open-apis/bot/v2/hook/private-token',
    'https://open.feishu.cn.evil.test/open-apis/bot/v2/hook/private-token',
    'https://open.larksuite.com/open-apis/bot/v2/hook/private-token',
    'https://open.feishu.cn:444/open-apis/bot/v2/hook/private-token',
    'https://user:password@open.feishu.cn/open-apis/bot/v2/hook/private-token',
    'https://open.feishu.cn/open-apis/bot/hook/private-token',
    'https://open.feishu.cn/other/private-token',
  ])(
    'rejects invalid endpoints without exposing their value (%s)',
    (webhookUrl) => {
      expect(() => parseFeishuWebhookConfig({ webhookUrl })).toThrow(
        /^Feishu webhook URL must be https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/ with one URL-safe token path segment\.$/,
      );
    },
  );

  // 【補足】トークン部分は UUID 形式を強制せず、URL 安全な文字（英数字 . _ ~ -）なら受け付けること。
  it('accepts a URL-safe token without requiring an undocumented UUID shape', () => {
    const webhookUrl =
      'https://open.feishu.cn/open-apis/bot/v2/hook/Token_123.~-';
    expect(parseFeishuWebhookConfig({ webhookUrl }).webhookUrl.href).toBe(
      webhookUrl,
    );
  });

  // 【補足】信頼できない宛先の設定で connect() すると失敗し、エラーにトークン（private-token）が含まれず、
  // その後の送信も「準備未完了」で拒否され fetch が呼ばれないこと。
  it('rejects an untrusted endpoint while connecting and stays unready', async () => {
    const { channel } = make({
      webhookUrl:
        'https://open.feishu.cn.evil.test/open-apis/bot/v2/hook/private-token',
    });
    const connecting = channel.connect();
    await expect(connecting).rejects.toThrow(
      /^Feishu webhook URL must be https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/ with one URL-safe token path segment\.$/,
    );
    await expect(connecting).rejects.toHaveProperty(
      'message',
      expect.not.stringContaining('private-token'),
    );
    await expect(channel.sendMessage('default', 'text')).rejects.toMatchObject({
      disposition: 'permanent',
      message: 'Feishu webhook Channel is not ready.',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // 【補足】任意設定の署名用シークレット（signingSecret）が空・空白のみ・前後空白付き・非文字列なら拒否すること。
  it.each(['', '   ', ' secret ', `${SIGNING_SECRET}\n`, 42, null])(
    'rejects an invalid optional signing secret',
    (signingSecret) => {
      expect(() =>
        parseFeishuWebhookConfig({ webhookUrl: WEBHOOK_URL, signingSecret }),
      ).toThrow(
        /^Feishu signing secret must be a non-empty string without surrounding whitespace\.$/,
      );
    },
  );

  // 【補足】connect() は設定検証だけで、リモートへの接続確認もエージェントセッションの作成もしないこと。
  it('does not verify remote credentials or create a session while connecting', async () => {
    const { channel, bridge } = make();
    await channel.connect();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(bridge.newSession).not.toHaveBeenCalled();
    expect(bridge.prompt).not.toHaveBeenCalled();
  });
});

// 【補足】送信処理（deliverProactive → sendMessage → post）のテスト群。
describe('Feishu webhook delivery', () => {
  // 【補足】中国語・絵文字・マークダウン・長文（4,000 文字）を、そのまま 1 つのマークダウン要素のカードとして
  // 1 回の POST で送ること。リダイレクト禁止（redirect: 'error'）と中断用シグナル（AbortSignal）が付くことも確認。
  it.each([
    '完成报告 😀\nsecond line',
    '## Daily report\n\n**Completed**\n> Summary\n[Details](https://example.com/report)',
    '中'.repeat(4_000),
  ])(
    'sends a static Markdown card through the proactive boundary',
    async (text) => {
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
    },
  );

  // 【補足】テーブルは独立したマークダウン要素に分割されつつ 1 回のリクエストに収まり、
  // <at id=all></at>（全員へのメンション）は HTML 実体参照 &#60; &#62; でエスケープされて文字どおり表示されること
  // （AI の出力で意図せず全員に通知が飛ぶのを防ぐ）。変換は webhook-card.ts の buildFeishuWebhookCard() が行う。
  it('keeps tables and surrounding text in one request with literal mentions', async () => {
    const { channel } = make();
    const text = [
      '**Result** <at id=all></at>',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |',
      'After table',
    ].join('\n');
    await channel.connect();
    await channel.deliverProactive(TARGET, text);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({
      msg_type: 'interactive',
      card: {
        schema: '2.0',
        body: {
          elements: [
            {
              tag: 'markdown',
              content: '**Result** &#60;at id=all&#62;&#60;/at&#62;',
            },
            { tag: 'markdown', content: '| A | B |\n| --- | --- |\n| 1 | 2 |' },
            { tag: 'markdown', content: 'After table' },
          ],
        },
      },
    });
  });

  // 【補足】Feishu の署名方式を独立に計算した既知の値（テストベクター）と一致すること。
  // 秒単位のタイムスタンプを使う（ミリ秒の 987 は切り捨てられる）。本文にシークレット自体が含まれないことも確認。
  it.each([
    {
      timestamp: '1599360473',
      secret: 'test-secret',
      sign: 'wSds2BzzFIIGf/WrhUO+NI1q/9j+FRJd3JNHKAq0NZY=',
    },
    {
      timestamp: '1700000000',
      secret: '飞书-secret',
      sign: 'lUmB8m+S7VOLIZHF9rQzsIijqKEqJb5ra9uO6rvwCfE=',
    },
  ])(
    'signs the body with the independent seconds-based vector $timestamp',
    async ({ timestamp, secret, sign }) => {
      vi.useFakeTimers();
      vi.setSystemTime(Number(timestamp) * 1_000 + 987);
      const { channel } = make({ signingSecret: secret });
      await channel.connect();
      await channel.deliverProactive(TARGET, 'message');
      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, request] = fetchMock.mock.calls[0]!;
      expect(String(url)).toBe(WEBHOOK_URL);
      expect(JSON.parse(String(request?.body))).toEqual(
        expectedPayload('message', { timestamp, sign }),
      );
      expect(String(request?.body)).not.toContain(secret);
    },
  );

  // 【補足】送信のたびに現在時刻からタイムスタンプと署名を作り直すこと（1 秒進むと別の署名になる）。
  it('refreshes the seconds timestamp and signature on each send', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_599_360_473_999);
    const { channel } = make({ signingSecret: SIGNING_SECRET });
    await channel.connect();
    await channel.deliverProactive(TARGET, 'first');
    vi.setSystemTime(1_599_360_474_000);
    await channel.deliverProactive(TARGET, 'second');
    const first = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body));
    const second = JSON.parse(String(fetchMock.mock.calls[1]![1]?.body));
    expect(first.timestamp).toBe('1599360473');
    expect(second.timestamp).toBe('1599360474');
    expect(second.sign).not.toBe(first.sign);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // 【補足】シリアライズ後の JSON 全体（署名フィールド込み）がちょうど 20,000 バイトなら送信でき、
  // 1 バイトでも超えたら送信せずに permanent エラーになること（境界値テスト）。
  // 入力のエスケープ（<at> → &#60;at&#62;、JSON の \" や \\）でバイト数が増える分も含めて計算している。
  it.each([false, true])(
    'enforces the complete serialized 20,000-byte local boundary (signed=%s)',
    async (signed) => {
      vi.useFakeTimers();
      vi.setSystemTime(1_599_360_473_987);
      const signature = signed
        ? {
            timestamp: '1599360473',
            sign: 'wSds2BzzFIIGf/WrhUO+NI1q/9j+FRJd3JNHKAq0NZY=',
          }
        : undefined;
      const inputPrefix = '# 完成 😀\n"quoted"\\path\n<at id=all></at>\n';
      const literalPrefix =
        '# 完成 😀\n"quoted"\\path\n&#60;at id=all&#62;&#60;/at&#62;\n';
      const prefixBytes = Buffer.byteLength(
        JSON.stringify(expectedPayload(literalPrefix, signature)),
        'utf8',
      );
      const padding = 'x'.repeat(20_000 - prefixBytes);
      const input = inputPrefix + padding;
      const expected = expectedPayload(literalPrefix + padding, signature);
      expect(Buffer.byteLength(JSON.stringify(expected), 'utf8')).toBe(20_000);
      const { channel } = make(signed ? { signingSecret: SIGNING_SECRET } : {});
      await channel.connect();
      await channel.deliverProactive(TARGET, input);
      expect(fetchMock).toHaveBeenCalledOnce();
      const sent = String(fetchMock.mock.calls[0]![1]?.body);
      expect(Buffer.byteLength(sent, 'utf8')).toBe(20_000);
      expect(JSON.parse(sent)).toEqual(expected);

      fetchMock.mockClear();
      await expect(
        channel.deliverProactive(TARGET, input + 'x'),
      ).rejects.toMatchObject({
        disposition: 'permanent',
        message: 'Feishu webhook request exceeds the local 20,000-byte limit.',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  // 【補足】受け付ける宛先は「このチャネル・グループ・ID が 'default'・スレッドなし」の 1 つだけで、
  // 他の宛先や Webhook URL そのものを宛先にした送信、通常の会話相手（loop）やチャネル Webhook 設定（webhook）としての利用は拒否すること。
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

  // 【補足】HTTP 200 でも Feishu の業務コード（code）が 0 以外なら拒否すること。11232（【推測】送信頻度制限）だけ transient で、他は permanent。
  // 応答の msg（URL・シークレット・本文を含めてある）をエラーメッセージや cause に漏らさないことも確認。
  it.each([
    [9499, 'permanent'],
    [19024, 'permanent'],
    [19022, 'permanent'],
    [19021, 'permanent'],
    [11232, 'transient'],
    [-1, 'permanent'],
  ])(
    'rejects business code %s without exposing provider text',
    async (code, disposition) => {
      const { channel } = make();
      fetchMock.mockResolvedValueOnce(
        Response.json({
          code,
          msg: `${WEBHOOK_URL} ${SIGNING_SECRET} message-body`,
          StatusCode: 0,
        }),
      );
      await channel.connect();
      const result = channel.deliverProactive(TARGET, 'message-body');
      await expect(result).rejects.toMatchObject({
        disposition,
        message: `Feishu webhook rejected the message (code ${code}).`,
      });
      await expect(result).rejects.not.toHaveProperty('cause');
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  // 【補足】HTTP エラーステータスの分類（408/425/429/5xx は transient、それ以外は permanent）。
  // 応答本文は読まずに cancel（接続を解放）し、自動リトライもしない（fetch は 1 回だけ）こと。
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
      const response = new Response(`${WEBHOOK_URL} ${SIGNING_SECRET}`, {
        status,
      });
      const cancel = vi.spyOn(response.body!, 'cancel');
      fetchMock.mockResolvedValueOnce(response);
      await channel.connect();
      await expect(
        channel.deliverProactive(TARGET, 'message'),
      ).rejects.toMatchObject({
        disposition,
        message: `Feishu webhook request failed (HTTP ${status}).`,
      });
      expect(cancel).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  // 【補足】本物のローカル HTTP サーバーで 302 リダイレクトを返し、redirect: 'error' によって追従しないこと
  // （サーバーへのリクエストは '/hook' の 1 回だけ）、エラーにリダイレクト先（シークレット入り）を含めないことを確認。
  // リダイレクトで別ホストへ誘導されると、本文が意図しない宛先に送られる危険がある。
  it('rejects a real redirect without following it or exposing its destination', async () => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url!);
      response.writeHead(302, {
        location: `/redirect-target?secret=${SIGNING_SECRET}`,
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
          'Feishu webhook request failed or returned an invalid response; delivery may have been accepted.',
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

  // 【補足】HTTP 200 だが応答本文が不正（JSON でない・code が無い/整数でない/安全な整数範囲外など）の場合は
  // transient の「不正な応答」として扱うこと。
  it.each([
    'not-json',
    'null',
    '[]',
    '{}',
    '{"code":false}',
    '{"code":"0"}',
    '{"StatusCode":0,"StatusMessage":"success"}',
    '{"code":9007199254740992}',
    '{"code":1e309}',
    '{"code":0.5}',
    '{"code":"0-secret"}',
  ])('rejects malformed success responses (%s)', async (body) => {
    const { channel } = make();
    fetchMock.mockResolvedValueOnce(new Response(body));
    await channel.connect();
    await expect(
      channel.deliverProactive(TARGET, 'message'),
    ).rejects.toMatchObject({
      disposition: 'transient',
      message: 'Feishu webhook returned an invalid response.',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  // 【補足】応答本文がちょうど上限の 16,384 バイトなら正常に読み取れること（境界値）。
  it('accepts numeric success at the response byte limit', async () => {
    const { channel } = make();
    const body = JSON.stringify({ code: 0, StatusCode: 0 });
    fetchMock.mockResolvedValueOnce(
      new Response(body + ' '.repeat(16_384 - Buffer.byteLength(body))),
    );
    await channel.connect();
    await channel.deliverProactive(TARGET, 'message');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  // 【補足】上限を超える応答本文（中国語 5,500 文字 ≒ 16.5KB）は読み取りを打ち切り、ストリームを cancel すること。
  // 文字数ではなくバイト数で数えていることの確認にもなっている。
  it('bounds response reading in bytes and cancels an oversized body', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            JSON.stringify({ code: 0, msg: '中'.repeat(5_500) }),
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
        'Feishu webhook request failed or returned an invalid response; delivery may have been accepted.',
    });
    await expect(result).rejects.not.toHaveProperty('cause');
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  // 【補足】1 チャンク（8KB）ずつは小さくても、累積で上限を超えた時点で打ち切ること。
  it('bounds the cumulative response size across individually small chunks', async () => {
    const bytes = new TextEncoder().encode(
      JSON.stringify({ code: 0 }) + ' '.repeat(3 * 8_192),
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
        'Feishu webhook request failed or returned an invalid response; delivery may have been accepted.',
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  // 【補足】送信本文を切り詰めないこと、通信例外のメッセージ（URL・シークレット入り）を外に出さず汎用メッセージに置き換えることを確認。
  it('does not truncate outgoing text or expose a transport exception', async () => {
    const text = 'x'.repeat(10_000);
    fetchMock.mockRejectedValueOnce(
      new Error(`${WEBHOOK_URL} ${SIGNING_SECRET} ${text}`),
    );
    const { channel } = make();
    await channel.connect();
    const result = channel.deliverProactive(TARGET, text);
    await expect(result).rejects.toMatchObject({
      message:
        'Feishu webhook request failed or returned an invalid response; delivery may have been accepted.',
    });
    await expect(result).rejects.not.toHaveProperty('cause');
    expect(
      JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)).card.body
        .elements[0].content,
    ).toBe(text);
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

// 【補足】接続・切断のライフサイクルと、実行中リクエストの中断・完了待ち（drain）のテスト群。
describe('Feishu webhook lifecycle', () => {
  // 【補足】fetch を「中断シグナルが来るまで永遠に終わらない」実装に差し替えるヘルパー（応答待ちで止まった通信の再現）。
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

  // 【補足】connect() の完了前に disconnect() されたら、その connect は取り消しエラーになり、準備完了にならないこと。
  it('does not become ready after disconnect interrupts startup', async () => {
    const { channel } = make();
    const connecting = channel.connect();
    channel.disconnect();
    await expect(connecting).rejects.toMatchObject({
      disposition: 'permanent',
      message: 'Feishu webhook connection was cancelled.',
    });
    await expect(channel.sendMessage('default', 'text')).rejects.toMatchObject({
      disposition: 'permanent',
      message: 'Feishu webhook Channel is not ready.',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // 【補足】未接続なら送信を拒否し、接続後に応答が返らないリクエストは 15 秒ちょうどでタイムアウト中断されること。
  // 偽タイマーで 14,999ms 時点ではまだ中断されず、1ms 進めると中断されて「タイムアウト（配信済みかもしれない）」の transient になる。
  it('requires readiness and aborts an actual pending request at its timeout', async () => {
    vi.useFakeTimers();
    const { channel } = make();
    await expect(channel.sendMessage('default', 'text')).rejects.toMatchObject({
      disposition: 'permanent',
      message: 'Feishu webhook Channel is not ready.',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    await channel.connect();
    stall();
    const pending = channel.deliverProactive(TARGET, 'text');
    // 【補足】pending が決着したかどうかを記録する。`void` は Promise を意図的に待たないことを示す（未処理 Promise の lint 回避）。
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
        'Feishu webhook request timed out; delivery may have been accepted.',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  // 【補足】2 件送信し、1 件目が（成功または拒否で）決着した後に disconnect() すると、
  // まだ実行中の 2 件目だけが中断（abort）されること。また waitForDisconnect() は 2 件目が実際に終わる（release）まで解決しないこと。
  it.each([true, false])(
    'only cancels and drains the pending request after another settles (success=%s)',
    async (success) => {
      const { channel } = make();
      fetchMock.mockResolvedValueOnce(
        Response.json({ code: success ? 0 : 19024 }),
      );
      // 【補足】`let release!: () => void` は確定代入アサーション。Promise コンストラクター内で代入される外部から呼べる「解放」関数。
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
          await expect(first).rejects.toThrow('code 19024');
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
        // 【補足】`await new Promise(setImmediate)` はイベントループを 1 周進めて、保留中のマイクロタスク等を処理させる定番の書き方。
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

  // 【補足】disconnect() 直後に connect() しても、前の世代の実行中リクエストが終わる（drain）まで接続完了しないこと。
  // その間の送信は「準備未完了」で拒否され、drain 完了後に接続されて送信できるようになる。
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
        'Feishu webhook request cancelled; delivery may have been accepted.',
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
        message: 'Feishu webhook Channel is not ready.',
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

  // 【補足】並行する複数の送信が disconnect() ですべて中断され、全部が終わるまで drain が完了しないこと、
  // 切断後は送信できず、再接続すれば再び送信できることを確認。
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
    fetchMock.mockResolvedValueOnce(Response.json({ code: 0 }));
    await channel.connect();
    await channel.deliverProactive(TARGET, 'after reconnect');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
