import type { ChannelPlugin } from '@qwen-code/channel-base';
import {
  parseCallbackConfig,
  WeComCallbackChannel,
} from './wecom-callback-adapter.js';

// 【補足】このファイルの役割: 'wecom-callback' チャネル（WeCom 自建アプリの HTTP コールバック方式）の
// ChannelPlugin 定義。index.ts から再エクスポートされ、packages/cli/src/commands/channel/channel-registry.ts
// が `import('@qwen-code/channel-wecom')` の callbackPlugin を channelType 'wecom-callback' として登録する。
// 必須項目は企業 ID（corpId）、アプリ ID（agentId）、アプリの Secret（corpSecret）、
// コールバック検証用の Token と EncodingAESKey（メッセージ暗号鍵）。
// webhookHost/webhookPort はコールバックを受ける HTTP サーバーの待ち受けアドレス（既定 127.0.0.1:8645）。
// 実体のチャネルは wecom-callback-adapter.ts の WeComCallbackChannel。
export const callbackPlugin: ChannelPlugin = {
  channelType: 'wecom-callback',
  displayName: 'WeCom Callback',
  requiredConfigFields: [
    'corpId',
    'agentId',
    'corpSecret',
    'token',
    'encodingAESKey',
  ],
  envResolvableConfigFields: ['webhookHost'],
  management: {
    fields: [
      {
        key: 'corpId',
        label: 'Corp ID',
        kind: 'string',
        required: true,
        envResolvable: true,
      },
      {
        key: 'agentId',
        label: 'Agent ID',
        kind: 'string',
        required: true,
        envResolvable: true,
      },
      {
        key: 'corpSecret',
        label: 'App Secret',
        kind: 'secret',
        required: true,
        envResolvable: true,
      },
      {
        key: 'token',
        label: 'Callback Token',
        kind: 'secret',
        required: true,
        envResolvable: true,
      },
      {
        key: 'encodingAESKey',
        label: 'EncodingAESKey',
        kind: 'secret',
        required: true,
        envResolvable: true,
      },
      {
        key: 'webhookHost',
        label: 'Webhook Host',
        kind: 'string',
        envResolvable: true,
        default: '127.0.0.1',
      },
      {
        key: 'webhookPort',
        label: 'Webhook Port',
        kind: 'number',
        default: '8645',
        exclusiveMinimum: 0,
      },
    ],
    // 【補足】保存前の設定検証。agentId と encodingAESKey が `$ENV_NAME` 形式なら、
    // 形式上正しいダミー値（'1'、43 文字の 'A'）に置き換えてから parseCallbackConfig() で検証する。
    validateConfig: (config) => {
      try {
        const probe = { ...config };
        for (const [field, placeholder] of Object.entries({
          agentId: '1',
          encodingAESKey: 'A'.repeat(43),
        })) {
          const value = probe[field];
          if (
            typeof value === 'string' &&
            /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(value)
          ) {
            // Environment values receive full validation when the channel starts.
            // 環境変数から得る値は、チャネル起動時に完全な検証を受ける。
            probe[field] = placeholder;
          }
        }
        parseCallbackConfig(probe);
        return undefined;
      } catch (error) {
        return error instanceof Error
          ? error.message
          : 'Invalid WeCom Callback configuration';
      }
    },
  },
  createChannel: (name, config, bridge, options) =>
    new WeComCallbackChannel(name, config, bridge, options),
};
