/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChannelPlugin } from '@qwen-code/channel-base';
import {
  FEISHU_WEBHOOK_DELIVERY_TARGET_ID,
  FeishuWebhookChannel,
  parseFeishuWebhookConfig,
} from './FeishuWebhookChannel.js';

// 【補足】このファイルの役割: Feishu グループの「カスタムボット Webhook」を使う送信専用チャネル
// （channelType: 'feishu-webhook'）のプラグイン定義。メッセージ受信や会話は行わず、
// 設定されたグループへ通知を送るだけ（outboundOnly: true）。
// - 登録: packages/cli/src/commands/channel/channel-registry.ts の ensureBuiltins() が index.ts 経由で動的 import する
// - 実体: ./FeishuWebhookChannel.ts の FeishuWebhookChannel（createChannel() で生成）
// - management: CLI / Web UI の設定フォームの項目定義と、保存前の設定検証関数
// webhookUrl / signingSecret は秘密情報（kind: 'secret'）で、`$ENV_NAME` 形式で環境変数を参照できる。
// defaultDeliveryTarget は能動送信の既定の宛先（固定 ID 'default' のグループ）。
export const webhookPlugin: ChannelPlugin = {
  channelType: 'feishu-webhook',
  displayName: 'Feishu Webhook',
  requiredConfigFields: ['webhookUrl'],
  envResolvableConfigFields: ['signingSecret'],
  outboundOnly: true,
  defaultDeliveryTarget: {
    type: 'chat',
    id: FEISHU_WEBHOOK_DELIVERY_TARGET_ID,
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
    // 【補足】validateConfig: 設定保存前の検証。問題なければ undefined、あればエラーメッセージ文字列を返す。
    // webhookUrl が `$ENV_NAME` 形式（環境変数参照）の場合は、この時点では実際の URL が分からないので
    // 形式上正しいダミー URL に差し替えて残りの項目（signingSecret など）だけを検証する。
    // 実際の値は接続時（FeishuWebhookChannel.connect()）に環境変数を展開した設定で再検証される。
    validateConfig: (config) => {
      try {
        const webhookUrl = config['webhookUrl'];
        parseFeishuWebhookConfig({
          ...config,
          webhookUrl:
            typeof webhookUrl === 'string' &&
            /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(webhookUrl)
              ? 'https://open.feishu.cn/open-apis/bot/v2/hook/environment'
              : webhookUrl,
        });
        return undefined;
      } catch (error) {
        return error instanceof Error
          ? error.message
          : 'Invalid Feishu webhook configuration.';
      }
    },
  },
  createChannel: (name, config, bridge, options) =>
    new FeishuWebhookChannel(name, config, bridge, options),
};
