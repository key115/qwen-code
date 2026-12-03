/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 送信専用の DingTalk Webhook チャネルプラグイン（./webhook-plugin.ts の
// webhookPlugin）と、双方向の Stream モードプラグイン（./index.ts の plugin）の定義内容を検証するテスト。
// - プラグインのメタ情報（channelType・必須設定項目・管理画面用フィールド定義）が期待どおりか
// - management.validateConfig が環境変数参照（`$VAR`）を許容しつつ、リテラル URL は正しく検証するか
// - createChannel() で作ったアダプタが実際に Webhook へ POST できるか（fetch をモックして確認）
// プラグイン定義は packages/cli/src/commands/channel/channel-registry.ts から読み込まれ、CLI の
// `channel` 設定画面やチャネル起動処理に影響するため、定義の取り違えをここで早期に検出する。
import { EventEmitter } from 'node:events';
import type {
  ChannelAgentBridge,
  ChannelConfig,
} from '@qwen-code/channel-base';
import { describe, expect, it, vi } from 'vitest';
import { plugin, webhookPlugin } from './index.js';
import { DingtalkWebhookChannel } from './DingtalkWebhookChannel.js';

describe('DingTalk webhook plugin', () => {
  // 【補足】Webhook プラグインは「送信専用（outboundOnly）」で、既定の送信先は設定済みのグループ 1 つ。
  // 管理画面用フィールドの kind: 'secret' は UI でマスク表示・秘匿保存するための指定。
  // 最後の 2 行は、同じ index.ts から export される Stream モード用 plugin（clientId/clientSecret 必須）と
  // 混同していないことを確認している。
  it('declares an independent sending mode with secret configuration', () => {
    expect(webhookPlugin.channelType).toBe('dingtalk-webhook');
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
    expect(plugin.channelType).toBe('dingtalk');
  });

  // 【補足】validateConfig の戻り値は「undefined = OK / 文字列 = エラーメッセージ」。
  // - `$DINGTALK_WEBHOOK` のような環境変数参照は保存時点で実値が分からないので検証をスキップ（OK）
  // - 正規の DingTalk ドメイン（oapi.dingtalk.com/robot/send）の URL は OK
  // - 空文字や他ドメインの URL はエラー（トークン付き URL を別ホストへ送ってしまう事故を防ぐ）
  // - 署名シークレットが空文字ならエラー
  it('allows environment-backed values while validating literal endpoint configuration', () => {
    const validate = webhookPlugin.management!.validateConfig!;
    expect(
      validate({
        webhookUrl: '$DINGTALK_WEBHOOK',
        signingSecret: '$DINGTALK_SIGNING_SECRET',
      }),
    ).toBeUndefined();
    expect(
      validate({
        webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=token',
      }),
    ).toBeUndefined();
    expect(validate({ webhookUrl: '' })).toMatch(/^DingTalk webhook URL must/);
    expect(
      validate({ webhookUrl: 'https://other.test/private-token' }),
    ).toMatch(/^DingTalk webhook URL must/);
    expect(
      validate({ webhookUrl: '$DINGTALK_WEBHOOK', signingSecret: '' }),
    ).toBe(
      'DingTalk signing secret must be a non-empty string without surrounding whitespace.',
    );
  });

  // 【補足】it.each は同じテストを引数を変えて複数回実行する（JUnit の @ParameterizedTest に相当）。
  // registerBridgeEvents が true のときだけブリッジの 'backgroundResponse' イベントを購読することと、
  // どちらの場合も deliverProactive()（エージェント側からの能動的な送信）で Webhook へ
  // Markdown メッセージが POST されることを確認する。
  it.each([true, false])(
    'creates a working webhook adapter with registerBridgeEvents=%s',
    async (registerBridgeEvents) => {
      // 【補足】ChannelAgentBridge の代用品。EventEmitter に必要なメソッドだけを vi.fn() で足した最小モック。
      // 送信専用チャネルなので newSession/prompt が呼ばれないこと（エージェントを起動しないこと）も後で検証する。
      const bridge = Object.assign(new EventEmitter(), {
        newSession: vi.fn(),
        prompt: vi.fn(),
        loadSession: vi.fn(),
      });
      const webhookUrl =
        'https://oapi.dingtalk.com/robot/send?access_token=factory-token';
      const config: ChannelConfig & Record<string, unknown> = {
        type: 'dingtalk-webhook',
        token: '',
        privatePolicy: 'disabled',
        groupPolicy: 'disabled',
        allowedUsers: [],
        groups: {},
        sessionScope: 'user',
        cwd: process.cwd(),
        webhookUrl,
      };
      // 【補足】グローバル fetch を差し替え、DingTalk API の成功応答（errcode: 0）を返すようにする。
      // 実ネットワークへ出ずに、送信 URL とリクエストボディを検査できる。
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
        expect(channel).toBeInstanceOf(DingtalkWebhookChannel);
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
          msgtype: 'markdown',
          markdown: { title: 'Factory delivery', text: 'Factory delivery' },
        });
        expect(bridge.newSession).not.toHaveBeenCalled();
        expect(bridge.prompt).not.toHaveBeenCalled();
      } finally {
        // 【補足】テストが途中で失敗しても、接続・イベントリスナー・グローバルのスタブを確実に後片付けし、
        // 他のテストへ影響が漏れないようにする。
        await channel?.disconnect();
        await channel?.waitForDisconnect();
        bridge.removeAllListeners();
        vi.unstubAllGlobals();
      }
    },
  );
});
