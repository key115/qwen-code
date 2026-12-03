/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: index.ts が公開する 3 つの WeCom プラグイン定義
// （plugin = 'wecom' ボット WebSocket、callbackPlugin = 'wecom-callback' 自建アプリ、
// webhookPlugin = 'wecom-webhook' 送信専用グループボット）のうち、主に webhookPlugin を検証するテスト。
// - プラグインのメタ情報（channelType・必須設定・送信専用フラグ・既定送信先）が期待どおりか
// - 設定検証 validateConfig() が環境変数参照と正規 URL を許し、不正値を拒否するか
// - createChannel() で作ったチャネルが実際に Webhook へ POST し、エージェント（bridge）を呼ばないか
// これらは packages/cli の channel-registry.ts がプラグインを登録・利用する際の前提になる。
import { EventEmitter } from 'node:events';
import type {
  ChannelAgentBridge,
  ChannelConfig,
} from '@qwen-code/channel-base';
import { describe, expect, it, vi } from 'vitest';
import { plugin, callbackPlugin, webhookPlugin } from './index.js';
import { WeComWebhookChannel } from './WeComWebhookChannel.js';

describe('WeCom webhook plugin', () => {
  // 【補足】webhook は送信専用（outboundOnly）で、設定は webhookUrl（secret 扱い・環境変数可）だけ。
  // 同時に、通常の 'wecom'（botId/secret 必須）や 'wecom-callback'（受信あり）と
  // 設定・種別が混ざっていない（独立したモードである）ことも確認している。
  it('declares an independent sending mode with secret configuration', () => {
    expect(webhookPlugin.channelType).toBe('wecom-webhook');
    expect(webhookPlugin.outboundOnly).toBe(true);
    expect(webhookPlugin.defaultDeliveryTarget).toEqual({
      type: 'chat',
      id: 'default',
      label: 'Configured group',
    });
    expect(webhookPlugin.requiredConfigFields).toEqual(['webhookUrl']);
    expect(webhookPlugin.envResolvableConfigFields).toBeUndefined();
    expect(webhookPlugin.management?.fields).toEqual([
      {
        key: 'webhookUrl',
        label: 'Webhook URL',
        kind: 'secret',
        required: true,
        envResolvable: true,
      },
    ]);
    expect(plugin.requiredConfigFields).toEqual(['botId', 'secret']);
    expect(plugin.channelType).toBe('wecom');
    expect(callbackPlugin.channelType).toBe('wecom-callback');
    expect(callbackPlugin.outboundOnly).not.toBe(true);
  });

  // 【補足】`$WECOM_WEBHOOK` のような環境変数参照は値が起動時まで不明なので許可し、
  // 直書き URL は qyapi.weixin.qq.com の Webhook URL だけを許可する。
  // 空文字・他ホスト・環境変数名として不正な形（ハイフン入り、末尾改行付き）は拒否される。
  // 他ホストを拒否するのは、秘密のキー付き URL を誤って第三者へ送らないため。
  it('allows environment-backed values while validating literal endpoint configuration', () => {
    const validate = webhookPlugin.management!.validateConfig!;
    expect(
      validate({
        webhookUrl: '$WECOM_WEBHOOK',
      }),
    ).toBeUndefined();
    expect(
      validate({
        webhookUrl:
          'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=token',
      }),
    ).toBeUndefined();
    expect(validate({ webhookUrl: '' })).toMatch(/^WeCom webhook URL must/);
    expect(
      validate({ webhookUrl: 'https://other.test/private-token' }),
    ).toMatch(/^WeCom webhook URL must/);
    for (const webhookUrl of ['$INVALID-ENV', '$WECOM_WEBHOOK\n']) {
      expect(validate({ webhookUrl })).toMatch(/^WeCom webhook URL must/);
    }
  });

  // 【補足】registerBridgeEvents が true/false の両方で、ファクトリーが WeComWebhookChannel を返し、
  // 1. true のときだけ bridge の 'backgroundResponse' イベントを購読すること
  // 2. deliverProactive()（エージェント側からの能動送信）で Webhook URL へ markdown_v2 を POST すること
  // 3. 送信専用なので bridge.newSession / prompt（エージェント呼び出し）が一切起きないこと
  // を確認する。fetch は vi.stubGlobal でグローバルごと差し替え、実ネットワークには出ない。
  it.each([true, false])(
    'creates a working webhook adapter with registerBridgeEvents=%s',
    async (registerBridgeEvents) => {
      const bridge = Object.assign(new EventEmitter(), {
        newSession: vi.fn(),
        prompt: vi.fn(),
        loadSession: vi.fn(),
      });
      const webhookUrl =
        'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=factory-token';
      const config: ChannelConfig & Record<string, unknown> = {
        type: 'wecom-webhook',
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
        .mockImplementation(async () => Response.json({ errcode: 0 }));
      vi.stubGlobal('fetch', fetchMock);
      let channel: ReturnType<typeof webhookPlugin.createChannel> | undefined;
      try {
        channel = webhookPlugin.createChannel(
          'factory-robot',
          config,
          bridge as unknown as ChannelAgentBridge,
          { registerBridgeEvents },
        );
        expect(channel).toBeInstanceOf(WeComWebhookChannel);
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
          msgtype: 'markdown_v2',
          markdown_v2: { content: 'Factory delivery' },
        });
        expect(bridge.newSession).not.toHaveBeenCalled();
        expect(bridge.prompt).not.toHaveBeenCalled();
      } finally {
        // 【補足】失敗時もリスナーとグローバルの fetch スタブを必ず元に戻し、他テストへの影響を防ぐ。
        await channel?.disconnect();
        await channel?.waitForDisconnect();
        bridge.removeAllListeners();
        vi.unstubAllGlobals();
      }
    },
  );
});
