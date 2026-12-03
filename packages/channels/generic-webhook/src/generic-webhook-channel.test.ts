/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: generic-webhook-channel.ts の GenericWebhookChannel（設定した URL へ
// エージェントの通知を JSON で POST する送信専用チャネル）のユニットテスト。
// ネットワークには一切出ない: DNS 解決とネットワークポリシー検査を行う resolveNetworkTarget() をモックし、
// HTTP クライアント undici の fetch もスパイで差し替える。実際のソケットを使う検証は
// generic-webhook-channel.network.test.ts 側で行う。
// 主な観点:
//   - 本文 {version: 1, text} の形式と Bearer 認証ヘッダー、リダイレクト非追従
//   - HTTP ステータスの分類（permanent = 再試行しても無駄 / transient = 再試行で成功しうる）
//   - 本文サイズ上限（655,360 バイト）と 15 秒の全体期限（DNS・後始末を含む）
//   - 送信先の制限、エラーメッセージに URL やトークンを含めないこと
//   - connect / disconnect の競合時の振る舞い
import { EventEmitter } from 'node:events';
import type { LookupFunction } from 'node:net';
import type {
  ChannelAgentBridge,
  ChannelConfig,
  SessionTarget,
} from '@qwen-code/channel-base';
import {
  NetworkPolicyError,
  resolveNetworkTarget,
} from '@qwen-code/network-policy';
import undici from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GenericWebhookChannel } from './generic-webhook-channel.js';
import { plugin } from './index.js';

// 【補足】network-policy の他の関数（NetworkPolicyError 等）は本物を使い、resolveNetworkTarget だけを
// モック関数に差し替える（DNS 解決を行わず、テストごとに結果や失敗を自由に返させるため）。
vi.mock('@qwen-code/network-policy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/network-policy')>()),
  resolveNetworkTarget: vi.fn(),
}));

// 【補足】URL_VALUE は秘密を含む URL を模している。エラーメッセージにこの値が漏れないことを各所で確認する。
// TARGET は能動送信（deliverProactive）の正しい送信先（チャネル名 reports・固定 ID 'default'）。
// lookup は DNS 解決の代わりに固定 IP（93.184.216.34 = 公開アドレス）を返す関数。
const URL_VALUE = 'https://receiver.example/private-url?key=secret-value';
const TARGET = { channelName: 'reports', type: 'chat' as const, id: 'default' };
const channels: GenericWebhookChannel[] = [];
const lookup: LookupFunction = (_hostname, _options, callback) =>
  callback(null, '93.184.216.34', 4);
const resolveMock = vi.mocked(resolveNetworkTarget);

// 【補足】protected な判定メソッド（どの種類の送信先を受け付けるか）をテストから呼べるようにするサブクラス。
// delivery = 能動送信、loop = ループ（定期実行）タスクの宛先、webhook = Webhook トリガーの宛先。
class InspectableChannel extends GenericWebhookChannel {
  accepts(target: SessionTarget, kind: 'delivery' | 'loop' | 'webhook') {
    if (kind === 'delivery')
      return this.supportsProactiveDeliveryTarget(target);
    if (kind === 'loop') return this.supportsProactiveTarget(target);
    return this.supportsProactiveWebhookTarget(target);
  }
}

// 【補足】テスト用のチャネルを作るヘルパー。ブリッジ（ChannelAgentBridge）は EventEmitter に
// 必要なメソッドだけを足した簡易モック。作ったチャネルは channels に記録し、afterEach で必ず切断する。
function make(extra: Record<string, unknown> = {}) {
  const bridge = Object.assign(new EventEmitter(), {
    newSession: vi.fn(),
    prompt: vi.fn(),
    loadSession: vi.fn(),
  });
  const config: ChannelConfig & Record<string, unknown> = {
    type: 'generic-webhook',
    token: '',
    privatePolicy: 'disabled',
    groupPolicy: 'disabled',
    allowedUsers: [],
    groups: {},
    sessionScope: 'user',
    cwd: process.cwd(),
    webhookUrl: URL_VALUE,
    ...extra,
  };
  const channel = new InspectableChannel(
    'reports',
    config,
    bridge as unknown as ChannelAgentBridge,
  );
  channels.push(channel);
  return { channel, bridge, config };
}

// 【補足】各テストの既定: DNS 解決は公開 IP で成功し、fetch は 204（No Content）を返す。
beforeEach(() => {
  resolveMock.mockReset();
  resolveMock.mockResolvedValue({
    url: new URL(URL_VALUE),
    lookup,
    address: '93.184.216.34',
    family: 4,
    curlResolve: 'receiver.example:443:93.184.216.34',
  });
  vi.spyOn(undici, 'fetch').mockResolvedValue(
    new undici.Response(null, { status: 204 }),
  );
});

afterEach(async () => {
  for (const channel of channels.splice(0)) {
    channel.disconnect();
    await channel.waitForDisconnect();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// 【補足】送信処理（sendMessage / deliverProactive）と接続管理のテスト群。
describe('generic webhook delivery', () => {
  // 【補足】connect() は設定を検証するだけでネットワークに触れない。送信時に初めて DNS 解決（public ポリシー）し、
  // POST・redirect: 'manual'（リダイレクトを追わない = 別の宛先への転送で SSRF を回避されないため）で送る。
  // 本文はテキストを一切加工せず（Markdown や `<@all>` もそのまま）{version: 1, text} に包む。
  // トークン設定時だけ Authorization ヘッダーを付け、送信専用なのでエージェントのセッションは作らない。
  it('connects without network access, preserves text and only sends optional Bearer authentication', async () => {
    const { channel, bridge } = make({ bearerToken: 'valid-token' });
    await channel.connect();
    expect(resolveMock).not.toHaveBeenCalled();
    expect(undici.fetch).not.toHaveBeenCalled();
    const text = '**完成 😀**\n| A | B |\n|---|---|\n| 1 | 2 |\n<@all>\n';
    await channel.deliverProactive(TARGET, text);
    expect(resolveMock).toHaveBeenCalledWith(
      URL_VALUE,
      'public',
      expect.any(AbortSignal),
    );
    expect(undici.fetch).toHaveBeenCalledOnce();
    const [url, request] = vi.mocked(undici.fetch).mock.calls[0]!;
    expect(String(url)).toBe(URL_VALUE);
    expect(request).toMatchObject({
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-token',
      },
    });
    expect(JSON.parse(String(request?.body))).toEqual({ version: 1, text });
    expect(bridge.newSession).not.toHaveBeenCalled();
    expect(bridge.prompt).not.toHaveBeenCalled();

    const anonymous = make().channel;
    await anonymous.connect();
    await anonymous.sendMessage('default', 'anonymous');
    expect(vi.mocked(undici.fetch).mock.lastCall?.[1]?.headers).toEqual({
      'Content-Type': 'application/json',
    });
  });

  // 【補足】2xx なら本文を解釈せずに成功とする（相手が独自形式で何を返しても、本文は読まない）。
  it.each([200, 201, 202, 204, 299])(
    'accepts HTTP %s without interpreting a body',
    async (status) => {
      const response = new undici.Response(
        status === 204 ? null : '{"code":1,"continue":true}',
        { status },
      );
      const json = vi.spyOn(response, 'json');
      vi.mocked(undici.fetch).mockResolvedValueOnce(response);
      const { channel } = make();
      await channel.connect();
      await expect(
        channel.deliverProactive(TARGET, 'result'),
      ).resolves.toBeUndefined();
      expect(json).not.toHaveBeenCalled();
    },
  );

  // 【補足】成功後の後始末（レスポンス本文の cancel）が失敗しても、送信成功の結果は覆さない。
  it('does not reverse acceptance when response cleanup fails', async () => {
    const response = new undici.Response('unused body', { status: 200 });
    const cancel = vi
      .spyOn(response.body!, 'cancel')
      .mockRejectedValue(new Error('private-url'));
    vi.mocked(undici.fetch).mockResolvedValueOnce(response);
    const { channel } = make();
    await channel.connect();
    await expect(
      channel.sendMessage('default', 'result'),
    ).resolves.toBeUndefined();
    expect(cancel).toHaveBeenCalledOnce();
  });

  // 【補足】接続プールの破棄（Agent.destroy）が永遠に終わらなくても、15 秒の全体期限で打ち切って完了すること。
  // 14,999ms ではまだ待っており、15,000ms で完了する。タイマーも残さない（vi.getTimerCount() が 0）。
  it('bounds stalled cleanup by the total deadline without reversing acceptance', async () => {
    vi.useFakeTimers();
    const destroy = vi
      .spyOn(undici.Agent.prototype, 'destroy')
      .mockReturnValue(new Promise(() => {}));
    const { channel } = make();
    await channel.connect();
    let finished = false;
    const delivery = channel.sendMessage('default', 'result').then(() => {
      finished = true;
    });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(destroy).toHaveBeenCalledOnce();
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await delivery;
    expect(finished).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】fetch がタイムアウトで中断された後に後始末へ入るケース。既に中断済みの signal でも後始末を待ち続けず、
  // 「タイムアウトした。相手は受け付けたかもしれない」という transient エラーで即座に終わること（URL はメッセージに含めない）。
  it('settles cleanup entered after the request deadline has already aborted', async () => {
    vi.useFakeTimers();
    let releaseDestroy!: () => void;
    const destroy = vi.spyOn(undici.Agent.prototype, 'destroy').mockReturnValue(
      new Promise<void>((resolve) => {
        releaseDestroy = resolve;
      }),
    );
    vi.mocked(undici.fetch).mockImplementationOnce(
      (_url, request) =>
        new Promise((_resolve, reject) => {
          request!.signal!.addEventListener(
            'abort',
            () => reject(new Error(URL_VALUE)),
            { once: true },
          );
        }),
    );
    const { channel } = make();
    await channel.connect();
    let finished = false;
    const rejected = expect(channel.sendMessage('default', 'result'))
      .rejects.toMatchObject({
        disposition: 'transient',
        message:
          'Generic webhook request timed out; delivery may have been accepted.',
      })
      .then(() => {
        finished = true;
      });
    try {
      await vi.advanceTimersByTimeAsync(15_000);
      expect(destroy).toHaveBeenCalledOnce();
      expect(finished).toBe(true);
      channel.disconnect();
      await channel.waitForDisconnect();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      releaseDestroy();
      await rejected;
    }
  });

  // 【補足】HTTP エラーの分類: 400/401 などは再試行しても無駄なので permanent、408（タイムアウト）・425（Too Early）・
  // 429（レート制限）・5xx は transient。本文（ここでは URL を含む）は読まず、チャネル自身は再試行しない
  // （再試行の判断は呼び出し側に任せる）。
  it.each([
    [400, 'permanent'],
    [401, 'permanent'],
    [408, 'transient'],
    [425, 'transient'],
    [429, 'transient'],
    [500, 'transient'],
    [503, 'transient'],
  ] as const)(
    'classifies HTTP %s without reading its body or retrying',
    async (status, disposition) => {
      vi.mocked(undici.fetch).mockResolvedValueOnce(
        new undici.Response(URL_VALUE, { status }),
      );
      const { channel } = make();
      await channel.connect();
      await expect(
        channel.sendMessage('default', 'result'),
      ).rejects.toMatchObject({
        disposition,
        message: `Generic webhook request failed (HTTP ${status}).`,
      });
      expect(undici.fetch).toHaveBeenCalledOnce();
    },
  );

  // 【補足】大きなテキスト（制御文字・孤立サロゲート・マルチバイト文字）でも送信でき、JSON にシリアライズした
  // 本文全体の UTF-8 バイト数が上限以内であること。文字数ではなく実際に送るバイト数で数えている点が重要
  // （制御文字は JSON で \u0000 の 6 バイトに膨らむ、などの差がある）。
  it.each([
    ['controls', '\u0000'.repeat(100_000)],
    ['lone surrogates', '\ud800'.repeat(100_000)],
    ['Unicode', '完成😀'.repeat(25_000)],
  ])(
    'supports shared delivery-sized %s and counts the complete serialized UTF-8 body',
    async (_name, text) => {
      const { channel } = make();
      await channel.connect();
      await channel.sendMessage('default', text);
      const body = String(vi.mocked(undici.fetch).mock.lastCall?.[1]?.body);
      expect(JSON.parse(body)).toEqual({ version: 1, text });
      expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(655_360);
    },
  );

  // 【補足】上限ちょうど（655,360 バイト）は送れ、1 バイトでも超えると permanent エラー。
  // 655,360 - 23 の 23 は JSON の枠 `{"version":1,"text":""}` の長さ。超過判定は DNS 解決や fetch の前に行う。
  it('accepts the exact byte budget and rejects oversized ASCII and UTF-8 bodies before DNS or fetch', async () => {
    const { channel } = make();
    await channel.connect();
    const text = 'x'.repeat(655_360 - 23);
    await channel.sendMessage('default', text);
    expect(
      Buffer.byteLength(
        String(vi.mocked(undici.fetch).mock.lastCall?.[1]?.body),
      ),
    ).toBe(655_360);
    resolveMock.mockClear();
    vi.mocked(undici.fetch).mockClear();
    // The second body has fewer UTF-16 units than the limit, but 655,364 bytes.
    // 2 つ目の本文は UTF-16 の単位数では上限未満だが、UTF-8 では 655,364 バイトになる（'中' は 3 バイト）。
    for (const oversized of [text + '中', '中'.repeat(218_447)]) {
      await expect(
        channel.sendMessage('default', oversized),
      ).rejects.toMatchObject({
        disposition: 'permanent',
        message: 'Generic webhook request exceeds the 655,360-byte limit.',
      });
    }
    expect(resolveMock).not.toHaveBeenCalled();
    expect(undici.fetch).not.toHaveBeenCalled();
  });

  // 【補足】connect 前は 'not ready' で拒否。接続後も、設定された固定の送信先（ID 'default'）以外
  // （URL を ID に指定、user 型、他チャネル名）や空白だけのテキストは拒否する。
  // 能動送信の宛先としては受け付けるが、スレッド付きや、ループ／Webhook トリガーの宛先としては受け付けない。
  it('only accepts its configured delivery target and requires readiness', async () => {
    const { channel } = make();
    await expect(channel.sendMessage('default', 'result')).rejects.toThrow(
      /not ready/,
    );
    await channel.connect();
    await expect(
      channel.sendMessage(URL_VALUE, 'result'),
    ).rejects.toMatchObject({
      disposition: 'permanent',
      message:
        'Generic webhook requires its configured destination and non-empty text.',
    });
    for (const target of [
      { ...TARGET, id: URL_VALUE },
      { ...TARGET, type: 'user' as const },
      { ...TARGET, channelName: 'other' },
    ]) {
      await expect(
        channel.deliverProactive(target, 'result'),
      ).rejects.toThrow();
    }
    const sessionTarget: SessionTarget = {
      channelName: 'reports',
      senderId: 'default',
      chatId: 'default',
      isGroup: true,
    };
    expect(channel.accepts(sessionTarget, 'delivery')).toBe(true);
    expect(
      channel.accepts({ ...sessionTarget, threadId: 'thread' }, 'delivery'),
    ).toBe(false);
    expect(channel.accepts(sessionTarget, 'loop')).toBe(false);
    expect(channel.accepts(sessionTarget, 'webhook')).toBe(false);
    await expect(channel.sendMessage('default', '  ')).rejects.toThrow();
    expect(resolveMock).not.toHaveBeenCalled();
    expect(undici.fetch).not.toHaveBeenCalled();
  });

  // 【補足】ネットワークポリシー違反（例: プライベート IP に解決された）は設定の問題なので permanent、
  // DNS 解決などのその他の失敗は transient。どちらもメッセージは固定文で URL を含めない。
  it('reports policy denial permanently and resolver failures transiently without sensitive diagnostics', async () => {
    const { channel } = make();
    await channel.connect();
    resolveMock.mockRejectedValueOnce(new NetworkPolicyError(URL_VALUE));
    await expect(
      channel.sendMessage('default', 'result'),
    ).rejects.toMatchObject({
      disposition: 'permanent',
      message:
        'Generic webhook destination is not permitted by its network policy.',
    });
    resolveMock.mockRejectedValueOnce(new Error(URL_VALUE));
    await expect(
      channel.sendMessage('default', 'result'),
    ).rejects.toMatchObject({
      disposition: 'transient',
      message:
        'Generic webhook request failed; delivery may have been accepted.',
    });
    expect(undici.fetch).not.toHaveBeenCalled();
  });

  // 【補足】DNS 解決が止まっても 15 秒の全体期限で中断され、fetch には進まないこと（DNS 時間も期限に含む）。
  it('includes DNS in the total deadline', async () => {
    vi.useFakeTimers();
    resolveMock.mockImplementationOnce(
      (_url, _policy, signal) =>
        new Promise((_resolve, reject) => {
          signal!.addEventListener('abort', () => reject(signal!.reason), {
            once: true,
          });
        }),
    );
    const { channel } = make();
    await channel.connect();
    const delivery = channel.sendMessage('default', 'result');
    const assertion = expect(delivery).rejects.toMatchObject({
      disposition: 'transient',
      message:
        'Generic webhook request timed out; delivery may have been accepted.',
    });
    await vi.advanceTimersByTimeAsync(15_000);
    await assertion;
    expect(undici.fetch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】connect() の途中で disconnect() されたら、その connect は「キャンセルされた」で失敗し、
  // 後から接続状態に戻ってしまわないこと。新たに connect() すれば再び使える。
  it('does not resurrect a connect superseded by disconnect', async () => {
    const { channel } = make();
    const connecting = channel.connect();
    channel.disconnect();
    await expect(connecting).rejects.toThrow(/connection was cancelled/);
    await channel.waitForDisconnect();
    await expect(channel.sendMessage('default', 'result')).rejects.toThrow(
      /not ready/,
    );
    await channel.connect();
    await channel.sendMessage('default', 'result');
  });

  // 【補足】送信中に disconnect() すると fetch の signal が中断される。その fetch が実際に終わるまで
  // waitForDisconnect() と再 connect() は完了しないこと（古いリクエストと新しい接続が重ならないようにするため）。
  // `await new Promise(setImmediate)` はイベントループを 1 周させて、保留中の非同期処理を進めるイディオム。
  it('keeps disconnect and reconnect pending until the aborted request settles', async () => {
    let releaseFetch!: () => void;
    vi.mocked(undici.fetch).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          releaseFetch = () => reject(new Error(URL_VALUE));
        }),
    );
    const { channel } = make();
    await channel.connect();
    const rejected = expect(
      channel.sendMessage('default', 'result'),
    ).rejects.toThrow('cancelled');
    await new Promise(setImmediate);
    expect(undici.fetch).toHaveBeenCalledOnce();
    channel.disconnect();
    let drained = false;
    const drain = channel.waitForDisconnect().then(() => {
      drained = true;
    });
    let connected = false;
    const reconnect = channel.connect().then(() => {
      connected = true;
    });
    try {
      await new Promise(setImmediate);
      expect(vi.mocked(undici.fetch).mock.calls[0]![1]?.signal?.aborted).toBe(
        true,
      );
      expect(drained).toBe(false);
      expect(connected).toBe(false);
      releaseFetch();
      await Promise.all([rejected, drain, reconnect]);
      expect(drained).toBe(true);
      expect(connected).toBe(true);
    } finally {
      releaseFetch();
      await Promise.allSettled([rejected, drain, reconnect]);
    }
  });

  // 【補足】plugin.createChannel() 経由で作った場合も、registerBridgeEvents が true のときだけ
  // ブリッジの 'backgroundResponse' イベントを購読すること。
  it.each([true, false])(
    'honors registerBridgeEvents=%s through the plugin factory',
    async (registerBridgeEvents) => {
      const { bridge, config } = make();
      bridge.removeAllListeners();
      const channel = plugin.createChannel(
        'reports',
        config,
        bridge as unknown as ChannelAgentBridge,
        { registerBridgeEvents },
      );
      channels.push(channel as GenericWebhookChannel);
      expect(bridge.listenerCount('backgroundResponse')).toBe(
        registerBridgeEvents ? 1 : 0,
      );
      await channel.connect();
      await channel.deliverProactive(TARGET, 'result');
    },
  );
});
