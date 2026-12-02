/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: パッケージ @qwen-code/channel-generic-webhook のエントリポイント。
// 汎用 Webhook チャネルのプラグイン定義（ChannelPlugin）を `plugin` として公開する。
// - 読み込み元: packages/cli/src/commands/channel/channel-registry.ts が組み込みチャネルとして
//   `import('@qwen-code/channel-generic-webhook')` で動的に読み込み、plugin を登録する。
// - このチャネルは送信専用（outboundOnly）で、エージェントの能動送信（スケジュールタスクの結果通知など）を
//   設定済みの URL へ JSON で POST するだけ。受信（ユーザーからのメッセージ）は扱わない。
// - 実体は ./generic-webhook-channel.ts、設定検証は ./config.ts。
import type { ChannelPlugin } from '@qwen-code/channel-base';
import { parseGenericWebhookConfig } from './config.js';
import {
  GENERIC_WEBHOOK_DELIVERY_TARGET_ID,
  GenericWebhookChannel,
} from './generic-webhook-channel.js';

export { GenericWebhookChannel } from './generic-webhook-channel.js';

// 【補足】各プロパティの意味:
// - requiredConfigFields: 必須設定キー。CLI 側（config-utils.ts）で存在確認と `$VAR` 展開が行われる。
// - envResolvableConfigFields: 必須ではないが `$VAR` 形式の環境変数参照を展開してよいキー。
// - defaultDeliveryTarget: このチャネルの論理的な既定送信先。宛先は設定の URL 1 つだけなので
//   id は固定値 'default'（GENERIC_WEBHOOK_DELIVERY_TARGET_ID）。type 'chat' は
//   ChannelBase.deliverProactive() で isGroup=true の SessionTarget に変換される。
// - management: Web UI の設定フォーム定義と検証関数。kind 'secret' は値を伏せて表示する項目【推測】。
export const plugin: ChannelPlugin = {
  channelType: 'generic-webhook',
  displayName: 'Generic Webhook',
  requiredConfigFields: ['webhookUrl'],
  envResolvableConfigFields: ['bearerToken'],
  outboundOnly: true,
  defaultDeliveryTarget: {
    type: 'chat',
    id: GENERIC_WEBHOOK_DELIVERY_TARGET_ID,
    label: 'Configured endpoint',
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
        key: 'bearerToken',
        label: 'Bearer token',
        kind: 'secret',
        envResolvable: true,
      },
      {
        key: 'allowPrivateNetwork',
        label: 'Allow local and private targets',
        kind: 'boolean',
        description:
          'Allow this configured receiver on local or private HTTP(S) addresses. Local refers to the machine running Qwen Code.',
      },
    ],
    // 【補足】設定保存前の検証。保存値はまだ `$VAR` のままなので第 2 引数 true で参照を許可する。
    // 問題なしなら undefined、問題があればエラーメッセージ文字列を返す。
    validateConfig: (config) => {
      try {
        parseGenericWebhookConfig(config, true);
        return undefined;
      } catch (error) {
        return error instanceof Error
          ? error.message
          : 'Invalid generic webhook configuration.';
      }
    },
  },
  // 【補足】チャネルのインスタンスを生成するファクトリ。設定の検証は connect() 時に行われる。
  createChannel: (name, config, bridge, options) =>
    new GenericWebhookChannel(name, config, bridge, options),
};
