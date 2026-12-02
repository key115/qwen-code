// 【補足】このファイルの役割: @qwen-code/channel-wecom パッケージのエントリーポイント。
// WeCom（企業微信、中国の業務チャット）向けに 3 種類のチャネルと managed 版アダプターを公開する。
// - `plugin`（channelType 'wecom'）: AI ボット SDK の WebSocket で送受信する WeComChannel（WeComAdapter.ts）
// - `callbackPlugin`（'wecom-callback'）: 自建アプリの HTTP コールバックを受ける WeComCallbackChannel
// - `webhookPlugin`（'wecom-webhook'）: グループボット Webhook への送信専用 WeComWebhookChannel
// - ManagedWecomAdapter / createManagedWecomDeps: 制御プレーン経由の managed 経路用
//   （packages/cli/src/commands/channel/managed-wecom.ts から使われる）
// packages/cli/src/commands/channel/channel-registry.ts が `import('@qwen-code/channel-wecom')` で
// 動的に読み込み、上記 3 つの plugin をそれぞれの channelType で登録する。
// 【補足】`export { X } from '...'` は ESM の再エクスポート構文。`export type` は型だけを
// 再エクスポートし、コンパイル後の JS には残らない（verbatimModuleSyntax 用）。
export { WeComChannel } from './WeComAdapter.js';
export { WeComCallbackChannel } from './wecom-callback-adapter.js';
export { callbackPlugin } from './callback-plugin.js';
export { WeComWebhookChannel } from './WeComWebhookChannel.js';
export { webhookPlugin } from './webhook-plugin.js';
export { ManagedWecomAdapter, wecomSettings } from './managed-wecom-adapter.js';
export type {
  WecomReplyContext,
  WecomSettings,
  ManagedWecomAdapterDeps,
  ManagedWecomAdapterOptions,
} from './managed-wecom-adapter.js';
export { createManagedWecomDeps } from './managed-wecom-deps.js';

import { WeComChannel } from './WeComAdapter.js';
import type { ChannelPlugin } from '@qwen-code/channel-base';

// 【補足】ChannelPlugin（packages/channels/base/src/types.ts）の実装。
// requiredConfigFields は起動時に必須チェックされる項目、envResolvableConfigFields は
// `$ENV_NAME` 形式で環境変数を参照できる項目。management.fields は Web Shell などの
// 設定画面がフォームを組み立てるためのメタデータ（kind: 'secret' は値を伏せて扱う）。
// createChannel() は packages/cli/src/commands/channel/runtime.ts の createChannel() から呼ばれる。
export const plugin: ChannelPlugin = {
  channelType: 'wecom',
  displayName: 'WeCom',
  requiredConfigFields: ['botId', 'secret'],
  envResolvableConfigFields: ['wsUrl'],
  management: {
    fields: [
      {
        key: 'botId',
        label: 'Bot ID',
        kind: 'string',
        required: true,
        envResolvable: true,
      },
      {
        key: 'secret',
        label: 'Bot Secret',
        kind: 'secret',
        required: true,
        envResolvable: true,
      },
      {
        key: 'wsUrl',
        label: 'WebSocket URL',
        kind: 'string',
        envResolvable: true,
      },
    ],
  },
  createChannel: (name, config, bridge, options) =>
    new WeComChannel(name, config, bridge, options),
};
