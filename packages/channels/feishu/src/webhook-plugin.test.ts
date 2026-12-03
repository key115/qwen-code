/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: index.ts がエクスポートする 2 つのチャネルプラグイン定義
// （webhookPlugin = 送信専用の feishu-webhook、plugin = 対話型の feishu）のテスト。
// プラグイン定義は packages/cli/src/commands/channel/channel-registry.ts から読み込まれ、
// 設定フォーム（management.fields）・設定検証（validateConfig）・チャネル生成（createChannel）に使われる。
// ここではメタデータの宣言内容、設定検証の振る舞い、生成したチャネルが実際に Webhook へ送信できることを確認する。
import { EventEmitter } from 'node:events';
import type {
  ChannelAgentBridge,
  ChannelConfig,
} from '@qwen-code/channel-base';
import { describe, expect, it, vi } from 'vitest';
import { plugin, webhookPlugin } from './index.js';
import { FeishuWebhookChannel } from './FeishuWebhookChannel.js';

describe('Feishu webhook plugin', () => {
  // 【補足】feishu-webhook は送信専用（outboundOnly）で、既定の送信先は固定 ID 'default' のグループ。
  // webhookUrl と signingSecret（署名用シークレット）は秘密情報（kind: 'secret'）として扱い、
  // `$環境変数名` で値を参照できる（envResolvable）。対話型の feishu プラグインとは必須項目が異なることも確認する。
  it('declares an independent sending mode with secret configuration', () => {
    expect(webhookPlugin.channelType).toBe('feishu-webhook');
    expect(webhookPlugin.outboundOnly).toBe(true);
    expect(webhookPlugin.defaultDeliveryTarget).toEqual({
      type: 'chat',
      id: 'default',
      label: 'Configured group',
    });
    expect(webhookPlugin.requiredConfigFields).toEqual(['webhookUrl']);
    expect(webhookPlugin.envResolvableConfigFields).toContain('signingSecret');
    expect(webhookPlugin.management?.fields).toEqual([
      {
        key: 'webhookUrl',
        label: 'Webhook URL',
        kind: 'secret',
        required: true,
        envResolvable: true,
      },
      {
        key: 'signingSecret',
        label: 'Signing Secret',
        kind: 'secret',
        envResolvable: true,
      },
    ]);
    expect(plugin.requiredConfigFields).toEqual(['clientId', 'clientSecret']);
    expect(plugin.channelType).toBe('feishu');
  });

  // 【補足】validateConfig() は設定保存前の検証。`$FEISHU_WEBHOOK` のような環境変数参照は値が後で決まるので
  // そのまま許可し、直接書かれた URL は Feishu の正規の Webhook エンドポイント（open.feishu.cn/.../bot/v2/hook/）かを確認する。
  // 別ホストの URL を許すと、メッセージ（とトークン）を第三者に送ってしまう恐れがある。
  // 署名シークレットは空文字や前後空白付きを拒否する。戻り値 undefined が「問題なし」、文字列がエラーメッセージ。
  it('allows environment-backed values while validating literal endpoint configuration', () => {
    const validate = webhookPlugin.management!.validateConfig!;
    expect(
      validate({
        webhookUrl: '$FEISHU_WEBHOOK',
        signingSecret: '$FEISHU_SIGNING_SECRET',
      }),
    ).toBeUndefined();
    expect(
      validate({
        webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/token',
      }),
    ).toBeUndefined();
    expect(validate({ webhookUrl: '' })).toMatch(/^Feishu webhook URL must/);
    expect(
      validate({ webhookUrl: 'https://other.test/private-token' }),
    ).toMatch(/^Feishu webhook URL must/);
    expect(validate({ webhookUrl: '$FEISHU_WEBHOOK', signingSecret: '' })).toBe(
      'Feishu signing secret must be a non-empty string without surrounding whitespace.',
    );
  });

  // 【補足】createChannel() で作ったチャネルが FeishuWebhookChannel であり、実際に Webhook URL へ
  // msg_type: 'interactive' のカードを POST できることを、fetch をスタブして確認する。
  // registerBridgeEvents が true のときだけ、ブリッジ（エージェントとの橋渡し役 ChannelAgentBridge）の
  // 'backgroundResponse' イベント（バックグラウンド処理の結果通知）を購読する。
  // 送信専用なので、エージェントのセッション作成（newSession）やプロンプト送信（prompt）は一切呼ばれないこと。
  // ブリッジは EventEmitter に必要なメソッドだけを足した簡易モック。finally で接続とグローバルのスタブを必ず元に戻す。
  it.each([true, false])(
    'creates a working webhook adapter with registerBridgeEvents=%s',
    async (registerBridgeEvents) => {
      const bridge = Object.assign(new EventEmitter(), {
        newSession: vi.fn(),
        prompt: vi.fn(),
        loadSession: vi.fn(),
      });
      const webhookUrl =
        'https://open.feishu.cn/open-apis/bot/v2/hook/factory-token';
      const config: ChannelConfig & Record<string, unknown> = {
        type: 'feishu-webhook',
        token: '',
        privatePolicy: 'disabled',
        groupPolicy: 'disabled',
        allowedUsers: [],
        groups: {},
        sessionScope: 'user',
        cwd: process.cwd(),
        webhookUrl,
      };
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockImplementation(async () => Response.json({ code: 0 }));
      vi.stubGlobal('fetch', fetchMock);
      let channel: ReturnType<typeof webhookPlugin.createChannel> | undefined;
      try {
        channel = webhookPlugin.createChannel(
          'factory-robot',
          config,
          bridge as unknown as ChannelAgentBridge,
          { registerBridgeEvents },
        );
        expect(channel).toBeInstanceOf(FeishuWebhookChannel);
        expect(bridge.listenerCount('backgroundResponse')).toBe(
          registerBridgeEvents ? 1 : 0,
        );
        await channel.connect();
        const { type, id } = webhookPlugin.defaultDeliveryTarget!;
        await channel.deliverProactive(
          { channelName: 'factory-robot', type, id },
          'Factory delivery',
        );
        expect(fetchMock).toHaveBeenCalledOnce();
        const [url, request] = fetchMock.mock.calls[0]!;
        expect(String(url)).toBe(webhookUrl);
        expect(JSON.parse(String(request?.body))).toEqual({
          msg_type: 'interactive',
          card: {
            schema: '2.0',
            body: {
              elements: [{ tag: 'markdown', content: 'Factory delivery' }],
            },
          },
        });
        expect(bridge.newSession).not.toHaveBeenCalled();
        expect(bridge.prompt).not.toHaveBeenCalled();
      } finally {
        await channel?.disconnect();
        await channel?.waitForDisconnect();
        bridge.removeAllListeners();
        vi.unstubAllGlobals();
      }
    },
  );
});
