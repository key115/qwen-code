/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChannelPlugin } from '@qwen-code/channel-base';
import {
  DINGTALK_WEBHOOK_DELIVERY_TARGET_ID,
  DingtalkWebhookChannel,
  parseDingtalkWebhookConfig,
} from './DingtalkWebhookChannel.js';

// 【補足】このファイルの役割: DingTalk の「カスタムロボット Webhook」を使う送信専用チャネル
// （channelType: 'dingtalk-webhook'）のプラグイン定義。メッセージ受信や会話は行わず、
// 設定されたグループへ通知を送るだけ（outboundOnly: true）。
// - 登録: packages/cli/src/commands/channel/channel-registry.ts が index.ts 経由で動的 import する
// - 実体: ./DingtalkWebhookChannel.ts の DingtalkWebhookChannel（createChannel() で生成）
// - management: CLI / Web UI の設定フォームの項目定義と、保存前の設定検証関数
// webhookUrl / signingSecret は秘密情報（kind: 'secret'）で、`$ENV_NAME` 形式で環境変数を参照できる。
export const webhookPlugin: ChannelPlugin = {
  channelType: 'dingtalk-webhook',
  displayName: 'DingTalk Webhook',
  requiredConfigFields: ['webhookUrl'],
  envResolvableConfigFields: ['signingSecret'],
  outboundOnly: true,
  defaultDeliveryTarget: {
    type: 'chat',
    id: DINGTALK_WEBHOOK_DELIVERY_TARGET_ID,
    label: 'Configured group',
  },
  management: {
    fields: [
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
    ],
    // 【補足】設定の妥当性検証。問題なければ undefined、問題があればエラーメッセージ文字列を返す。
    // webhookUrl が `$VAR_NAME` のような環境変数参照の場合、保存時点では実際の URL が分からないため、
    // 形式上正しいダミー URL に差し替えて残りの項目（署名シークレット等）だけを検証する。
    validateConfig: (config) => {
      try {
        const webhookUrl = config['webhookUrl'];
        parseDingtalkWebhookConfig({
          ...config,
          webhookUrl:
            typeof webhookUrl === 'string' &&
            /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(webhookUrl)
              ? 'https://oapi.dingtalk.com/robot/send?access_token=environment'
              : webhookUrl,
        });
        return undefined;
      } catch (error) {
        return error instanceof Error
          ? error.message
          : 'Invalid DingTalk webhook configuration.';
      }
    },
  },
  createChannel: (name, config, bridge, options) =>
    new DingtalkWebhookChannel(name, config, bridge, options),
};
