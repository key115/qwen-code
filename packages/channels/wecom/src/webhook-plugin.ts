/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChannelPlugin } from '@qwen-code/channel-base';
import {
  WECOM_WEBHOOK_DELIVERY_TARGET_ID,
  WeComWebhookChannel,
  parseWeComWebhookConfig,
} from './WeComWebhookChannel.js';

// 【補足】このファイルの役割: 送信専用チャネル 'wecom-webhook'（WeCom グループボット Webhook）の
// ChannelPlugin 定義。index.ts から再エクスポートされ、packages/cli/src/commands/channel/channel-registry.ts
// が `import('@qwen-code/channel-wecom')` の webhookPlugin を channelType 'wecom-webhook' として登録する。
// - outboundOnly: true … メッセージを受信せず、通知の送信だけを行うチャネルであることを示す
// - defaultDeliveryTarget … 送信先は設定済みの 1 グループ（ID は固定値 'default'）
// - management.validateConfig … 設定画面などで保存前に呼ばれる検証関数。エラー文字列か undefined を返す
// 実体のチャネルは WeComWebhookChannel.ts。
export const webhookPlugin: ChannelPlugin = {
  channelType: 'wecom-webhook',
  displayName: 'WeCom Webhook',
  requiredConfigFields: ['webhookUrl'],
  outboundOnly: true,
  defaultDeliveryTarget: {
    type: 'chat',
    id: WECOM_WEBHOOK_DELIVERY_TARGET_ID,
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
    ],
    // 【補足】webhookUrl が `$ENV_NAME` 形式（環境変数参照）の場合は、実際の値が起動時まで
    // 分からないので、形式上正しいダミー URL に置き換えて他の項目だけを検証する。
    // それ以外はそのまま parseWeComWebhookConfig() で検証し、例外メッセージをエラーとして返す。
    validateConfig: (config) => {
      try {
        const webhookUrl = config['webhookUrl'];
        parseWeComWebhookConfig({
          ...config,
          webhookUrl:
            typeof webhookUrl === 'string' &&
            webhookUrl === webhookUrl.trim() &&
            /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(webhookUrl)
              ? 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=environment'
              : webhookUrl,
        });
        return undefined;
      } catch (error) {
        return error instanceof Error
          ? error.message
          : 'Invalid WeCom webhook configuration.';
      }
    },
  },
  createChannel: (name, config, bridge, options) =>
    new WeComWebhookChannel(name, config, bridge, options),
};
