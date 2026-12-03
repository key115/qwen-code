/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChannelAgentBridge,
  ChannelConfig,
  SessionTarget,
} from '@qwen-code/channel-base';
import {
  DingtalkWebhookChannel,
  parseDingtalkWebhookConfig,
} from './DingtalkWebhookChannel.js';

// 【補足】このファイルの役割: DingtalkWebhookChannel.ts（DingTalk カスタムロボット Webhook への
// 送信専用チャネル）の単体テスト。グローバル fetch をモックに差し替え、
// - parseDingtalkWebhookConfig() による URL / 署名シークレットの厳格な検証
// - deliverProactive()（ChannelBase の能動送信 API）→ sendMessage() → post() の送信内容・署名・
//   エラー分類（transient / permanent）と、秘密情報（URL のトークンや署名シークレット）を漏らさないこと
// - connect / disconnect のライフサイクル（中断・タイムアウト・実行中リクエストの drain）
// を検証する。プロキシ経由の送信は DingtalkWebhookChannel.proxy.test.ts で実サーバーを使って検証する。

// 【補足】テスト用の定数。WEBHOOK_URL の access_token と SIGNING_SECRET は「秘密」として扱われ、
// エラーメッセージ等に含まれていないことを各テストで確認する。TARGET は ChannelBase.deliverProactive()
// に渡す宛先（ChannelProactiveTarget）で、グループチャット（type: 'chat'）の固定 ID 'default'。
// `'chat' as const` はリテラル型 'chat' として扱わせる指定（付けないと string 型に広がる）。
const WEBHOOK_URL =
  'https://oapi.dingtalk.com/robot/send?access_token=private-token';
const SIGNING_SECRET = 'SEC-test-signing-secret';
const TARGET = { channelName: 'robot', type: 'chat' as const, id: 'default' };

// 【補足】TestChannel: protected な宛先判定フック 3 種（配信先 / ループ / Webhook）をテストから
// 呼べるようにする公開ラッパー。Java と同様、サブクラスからは protected メンバーにアクセスできる。
class TestChannel extends DingtalkWebhookChannel {
  accepts(target: SessionTarget, source: 'delivery' | 'loop' | 'webhook') {
    if (source === 'delivery')
      return this.supportsProactiveDeliveryTarget(target);
    if (source === 'loop') return this.supportsProactiveTarget(target);
    return this.supportsProactiveWebhookTarget(target);
  }
}

// 【補足】channels: 作成したチャネルを記録し、afterEach でまとめて切断・drain する。
// fetchMock: グローバル fetch の代役（`vi.fn<typeof fetch>()` で fetch と同じ型シグネチャを持たせる）。
const channels: DingtalkWebhookChannel[] = [];
const fetchMock = vi.fn<typeof fetch>();

// 【補足】make: 最小限の ChannelConfig で TestChannel を作るヘルパー。extra で webhookUrl 以外の
// 設定（signingSecret 等）を追加・上書きできる。bridge は newSession / prompt をモックした
// EventEmitter で、送信専用チャネルがエージェント側（セッション作成やプロンプト送信）に一切
// 触れないことを確認するために使う。
function make(extra: Record<string, unknown> = {}) {
  const bridge = Object.assign(new EventEmitter(), {
    newSession: vi.fn(),
    prompt: vi.fn(),
    loadSession: vi.fn(),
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

// 【補足】各テスト前に fetch を「常に errcode: 0（成功）を返す」既定動作にリセットしてグローバルに差し込み、
// 各テスト後にチャネルを切断して実行中リクエストの完了を待ち、タイマーとグローバルを元に戻す。
// `channels.splice(0)` は配列を空にしつつ取り出した要素を返す（後始末と同時にリストをクリア）。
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

// 【補足】設定の検証（parseDingtalkWebhookConfig）と connect() の副作用に関するテスト群。
describe('DingTalk webhook configuration', () => {
  // 【補足】不正な Webhook URL をすべて拒否し、エラーメッセージに入力値（トークン等の秘密）を含めず
  // 固定文言だけを返すことを検証する（正規表現の ^...$ で完全一致を確認）。対象の例:
  // 未設定・空・前後の空白/改行・未展開の環境変数（$UNRESOLVED_URL）・access_token なし/空/空白のみ・
  // access_token の重複・余計なクエリ（古い sign）・フラグメント・http・ドメイン偽装
  // （oapi.dingtalk.com.evil.test）・ポート指定・ユーザー情報付き・パス違い。
  // いずれも「別ホストへトークンや本文を送ってしまう」「署名が二重になる」などの事故を防ぐための検証。
  it.each([
    undefined,
    '',
    ` ${WEBHOOK_URL}`,
    `${WEBHOOK_URL}\n`,
    '$UNRESOLVED_URL',
    'https://oapi.dingtalk.com/robot/send',
    'https://oapi.dingtalk.com/robot/send?access_token=',
    'https://oapi.dingtalk.com/robot/send?access_token=%20',
    'https://oapi.dingtalk.com/robot/send?access_token=%09%20',
    'https://oapi.dingtalk.com/robot/send?access_token=a&access_token=b',
    'https://oapi.dingtalk.com/robot/send?access_token=a&sign=stale',
    'https://oapi.dingtalk.com/robot/send?access_token=a#fragment',
    'http://oapi.dingtalk.com/robot/send?access_token=private-token',
    'https://oapi.dingtalk.com.evil.test/robot/send?access_token=private-token',
    'https://oapi.dingtalk.com:444/robot/send?access_token=private-token',
    'https://user:password@oapi.dingtalk.com/robot/send?access_token=private-token',
    'https://oapi.dingtalk.com/other?access_token=private-token',
  ])(
    'rejects invalid endpoints without exposing their value (%s)',
    (webhookUrl) => {
      expect(() => parseDingtalkWebhookConfig({ webhookUrl })).toThrow(
        /^DingTalk webhook URL must be https:\/\/oapi\.dingtalk\.com\/robot\/send with one access_token parameter\.$/,
      );
    },
  );

  // 【補足】任意項目の署名シークレットが指定された場合、空・空白のみ・前後に空白/改行あり・
  // 文字列以外（数値、null）を拒否すること。前後の空白を黙って trim しないのは、署名計算に使う値が
  // ユーザーの意図とずれるのを避けるため【推測】。
  it.each(['', '   ', ' secret ', `${SIGNING_SECRET}\n`, 42, null])(
    'rejects an invalid optional signing secret',
    (signingSecret) => {
      expect(() =>
        parseDingtalkWebhookConfig({ webhookUrl: WEBHOOK_URL, signingSecret }),
      ).toThrow(
        'DingTalk signing secret must be a non-empty string without surrounding whitespace.',
      );
    },
  );

  // 【補足】connect() はネットワークに出ず（資格情報の疎通確認もしない）、エージェント側の
  // セッション作成やプロンプト送信も行わないことを確認する（設定検証だけで接続済みになる）。
  it('does not verify remote credentials or create a session while connecting', async () => {
    const { channel, bridge } = make();
    await channel.connect();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(bridge.newSession).not.toHaveBeenCalled();
    expect(bridge.prompt).not.toHaveBeenCalled();
  });
});

// 【補足】送信処理（post()）の内容・署名・応答解釈・エラー分類に関するテスト群。
describe('DingTalk webhook delivery', () => {
  // 【補足】ChannelBase.deliverProactive() という実際の能動送信の入口から送ると、
  // POST・JSON ヘッダー・redirect: 'error'（リダイレクトでトークン付き URL を転送させない）・
  // 中断用 signal 付きで、msgtype: 'markdown' の本文が 1 回だけ送られることを検証する。
  // title は本文の 1 行目（Markdown 見出しなら記号を除いたもの）から抽出される（markdown.ts の extractTitle）。
  // errcode は数値 0 でも文字列 '0' でも成功として扱う。絵文字・中国語などのマルチバイト文字も確認している。
  it.each([
    {
      errcode: 0,
      text: '完成报告 😀\nsecond line',
      title: '完成报告 😀',
    },
    {
      errcode: '0',
      text: '## Daily report\n\n**Completed**\n> Summary\n[Details](https://example.com/report)',
      title: 'Daily report',
    },
  ])(
    'sends Markdown through the real proactive boundary ($errcode)',
    async ({ errcode, text, title }) => {
      const { channel, bridge } = make();
      fetchMock.mockResolvedValueOnce(Response.json({ errcode, errmsg: 'ok' }));
      await channel.connect();
      await channel.deliverProactive(TARGET, text);
      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, request] = fetchMock.mock.calls[0]!;
      expect(String(url)).toBe(WEBHOOK_URL);
      expect(request).toMatchObject({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        redirect: 'error',
        body: JSON.stringify({
          msgtype: 'markdown',
          markdown: { title, text },
        }),
      });
      expect(request?.signal).toBeInstanceOf(AbortSignal);
      expect(bridge.newSession).not.toHaveBeenCalled();
      expect(bridge.prompt).not.toHaveBeenCalled();
    },
  );

  // 【補足】署名（DingTalk の「加签」）の検証。vi.setSystemTime で Date.now() を固定し、
  // - クエリが access_token / sign / timestamp の 3 つだけで、シークレット自体は URL に含まれないこと
  // - timestamp はミリ秒単位で、リクエストごとに現在時刻から作り直されること（使い回すと DingTalk が
  //   古い署名として拒否するため）
  // - sign が既知の期待値（HMAC-SHA256 の Base64）と一致し、Base64 の '=' が '%3D' にエンコードされること
  // - 時刻が違えば sign も変わること
  // を確認する。
  it('signs each request with fresh millisecond timestamp and query encoding', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_123);
    const { channel } = make({ signingSecret: SIGNING_SECRET });
    await channel.connect();
    await channel.deliverProactive(TARGET, 'first');
    vi.setSystemTime(1_700_000_000_124);
    await channel.deliverProactive(TARGET, 'second');
    const first = new URL(String(fetchMock.mock.calls[0]![0]));
    const second = new URL(String(fetchMock.mock.calls[1]![0]));
    for (const url of [first, second]) {
      expect([...url.searchParams.keys()].sort()).toEqual([
        'access_token',
        'sign',
        'timestamp',
      ]);
      expect(url.searchParams.get('access_token')).toBe('private-token');
      expect(url.href).not.toContain(SIGNING_SECRET);
    }
    expect(first.searchParams.get('timestamp')).toBe('1700000000123');
    expect(first.searchParams.get('sign')).toBe(
      'C5cuHoQaMOGsCAIKR0GjupkFPEbOu7QC42oH2qVvkkc=',
    );
    expect(first.href).toContain('%3D');
    expect(second.searchParams.get('timestamp')).toBe('1700000000124');
    expect(second.searchParams.get('sign')).not.toBe(
      first.searchParams.get('sign'),
    );
  });

  // 【補足】宛先の制限を検証する。
  // - deliverProactive: チャネル名違い・個人宛て（type: 'user'）・ID 違い・URL を ID にしたもの、はすべて拒否。
  // - 宛先判定フック: 'delivery'（配信先）は固定のグループ宛先だけ true、スレッド付きは false。
  //   'loop'（エージェント実行結果の返信先）と 'webhook' は常に false（このチャネルは実行の起点にならない）。
  // - sendMessage を直接呼んでも、ID 違い・空白のみの本文は拒否。
  // いずれも fetch が呼ばれないこと（ネットワークに出る前に弾くこと）を確認する。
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

  // 【補足】HTTP 200 でも本文の errcode が 0 以外なら拒否する（業務エラー）。分類は
  // 310000 → permanent（再試行しても無駄）、410100（文字列でも数値として解釈）と -1 → transient（再試行可）。
  // errmsg に URL・シークレット・本文を仕込み、エラーの message にも cause にも含まれないこと、
  // 再試行せず fetch が 1 回だけであることを確認する。
  it.each([
    [310000, 'permanent'],
    ['410100', 'transient'],
    [-1, 'transient'],
  ])(
    'rejects business code %s without exposing provider text',
    async (errcode, disposition) => {
      const { channel } = make();
      fetchMock.mockResolvedValueOnce(
        Response.json({
          errcode,
          errmsg: `${WEBHOOK_URL} ${SIGNING_SECRET} message-body`,
        }),
      );
      await channel.connect();
      const result = channel.deliverProactive(TARGET, 'message-body');
      await expect(result).rejects.toMatchObject({
        disposition,
        message: `DingTalk webhook rejected the message (code ${errcode}).`,
      });
      await expect(result).rejects.not.toHaveProperty('cause');
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  // 【補足】HTTP エラーの分類（interactive-card-client.ts の isRetryableDingtalkStatus を共用）:
  // 400 / 403 は permanent、408 / 425 / 429 / 503 は transient。応答本文（秘密を仕込んである）は
  // メッセージに含めず、チャネル内で自動再試行もしない（再試行の判断は呼び出し側に委ねる）。
  // `as const` で配列を読み取り専用のタプル型にし、各要素の型（数値と 'permanent' 等のリテラル）を保つ。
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
      fetchMock.mockResolvedValueOnce(
        new Response(`${WEBHOOK_URL} ${SIGNING_SECRET}`, { status }),
      );
      await channel.connect();
      await expect(
        channel.deliverProactive(TARGET, 'message'),
      ).rejects.toMatchObject({
        disposition,
        message: `DingTalk webhook request failed (HTTP ${status}).`,
      });
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  // 【補足】HTTP 200 だが本文が解釈できない場合（JSON でない・null・配列・errcode なし・真偽値・
  // 小数・数字以外を含む文字列）は「無効な応答」として transient で拒否することを検証する。
  // 送信自体は届いた可能性があるので permanent にはしない。
  it.each([
    'not-json',
    'null',
    '[]',
    '{}',
    '{"errcode":false}',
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
      message: 'DingTalk webhook returned an invalid response.',
    });
  });

  // 【補足】応答本文の読み込み上限（16,384 バイト）の検証。ReadableStream で上限を 1 バイト超える
  // 本文を返し、読み込みを打ち切ってストリームを cancel すること、エラーが transient の汎用文言で
  // cause を持たない（本文に仕込んだ秘密を漏らさない）ことを確認する。
  it('bounds response reading and cancels an oversized body', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const prefix = new TextEncoder().encode(
          `${WEBHOOK_URL} ${SIGNING_SECRET}`,
        );
        controller.enqueue(prefix);
        controller.enqueue(new Uint8Array(16_385 - prefix.byteLength));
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
        'DingTalk webhook request failed or returned an invalid response; delivery may have been accepted.',
    });
    await expect(result).rejects.not.toHaveProperty('cause');
    expect(cancel).toHaveBeenCalledOnce();
  });

  // 【補足】25,000 文字の長文でもチャネル側で切り詰めずにそのまま送ること、fetch 自体の例外
  // （メッセージに URL・シークレット・本文を含む）は汎用の transient エラーに置き換えて cause も付けないこと、
  // 再試行しないことを検証する。
  it('does not truncate outgoing text or expose a transport exception', async () => {
    const text = 'x'.repeat(25_000);
    fetchMock.mockRejectedValueOnce(
      new Error(`${WEBHOOK_URL} ${SIGNING_SECRET} ${text}`),
    );
    const { channel } = make();
    await channel.connect();
    const result = channel.deliverProactive(TARGET, text);
    await expect(result).rejects.toMatchObject({
      message:
        'DingTalk webhook request failed or returned an invalid response; delivery may have been accepted.',
    });
    await expect(result).rejects.not.toHaveProperty('cause');
    expect(
      JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)).markdown.text,
    ).toBe(text);
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

// 【補足】connect / disconnect と実行中リクエストの中断・待機（drain）に関するテスト群。
describe('DingTalk webhook lifecycle', () => {
  // 【補足】stall: fetch を「応答を返さず、signal が abort されたら reject する」状態にする。
  // 実際の fetch と同様に中断シグナル（AbortSignal）に反応するリクエストを再現する。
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

  // 【補足】connect() の完了前に disconnect() すると、connect は「cancelled」で reject され、
  // 後から接続済みにならない（送信は「not ready」で拒否される）ことを確認する。
  // connect() 内の世代番号（lifecycle）比較による競合防止の検証。
  it('does not become ready after disconnect interrupts startup', async () => {
    const { channel } = make();
    const connecting = channel.connect();
    channel.disconnect();
    await expect(connecting).rejects.toThrow('connection was cancelled');
    await expect(channel.sendMessage('default', 'text')).rejects.toThrow(
      'not ready',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // 【補足】(1) connect 前の送信は「not ready」で拒否され fetch も呼ばれないこと、
  // (2) 接続後に応答が返らないリクエストは 15 秒で実際に abort され（fetch に渡した signal が aborted）、
  // 「timed out; delivery may have been accepted」（相手側で受理済みの可能性あり）で reject されること。
  // expect(...).rejects を先に作っておき、偽タイマーを進めてから await するのは、reject 前に
  // ハンドラーを付けて未処理拒否（unhandled rejection）の警告を避けるため。
  it('requires readiness and aborts an actual pending request at its timeout', async () => {
    vi.useFakeTimers();
    const { channel } = make();
    await expect(channel.sendMessage('default', 'text')).rejects.toThrow(
      'not ready',
    );
    expect(fetchMock).not.toHaveBeenCalled();
    await channel.connect();
    stall();
    const result = expect(
      channel.deliverProactive(TARGET, 'text'),
    ).rejects.toThrow('timed out; delivery may have been accepted');
    await vi.advanceTimersByTimeAsync(15_000);
    await result;
    expect(fetchMock.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    'only cancels and drains the pending request after another settles (success=%s)',
    async (success) => {
      const { channel } = make();
      fetchMock.mockResolvedValueOnce(
        Response.json({ errcode: success ? 0 : 310000 }),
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
          await expect(first).rejects.toThrow('code 310000');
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
