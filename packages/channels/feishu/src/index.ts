// 【補足】このファイルの役割: @qwen-code/channel-feishu パッケージの公開エントリー（ESM のバレル）。
// Feishu（飛書 / Lark）をチャットの入出力先として使う 2 種類のチャネルプラグインを公開する。
// - plugin（channelType: 'feishu'）: アプリボットで送受信する双方向チャネル。実体は FeishuAdapter.ts の FeishuChannel
// - webhookPlugin（channelType: 'feishu-webhook'）: グループのカスタムボット Webhook への送信専用チャネル
// packages/cli/src/commands/channel/channel-registry.ts の ensureBuiltins() が
// import('@qwen-code/channel-feishu') で動的に読み込み、plugin と webhookPlugin を登録する。
// 【補足】`export { X } from '...'` は再エクスポート構文。Java には直接の対応はなく、
// 他モジュールのシンボルをこのモジュールの公開 API として見せる（拡張子 .js は ESM の解決規則による）。
export { FeishuWebhookChannel } from './FeishuWebhookChannel.js';
export { webhookPlugin } from './webhook-plugin.js';
export { FeishuChannel } from './FeishuAdapter.js';
export { downloadMedia } from './media.js';

import { FeishuChannel } from './FeishuAdapter.js';
import type { ChannelPlugin } from '@qwen-code/channel-base';

// 【補足】双方向 Feishu チャネルのプラグイン定義。
// - requiredConfigFields: 設定に必須の項目。clientId = Feishu アプリの App ID、clientSecret = App Secret
// - management.fields: CLI / Web UI の設定フォームに出す項目。kind: 'secret' は表示時にマスクされる秘密情報、
//   envResolvable: true は `$ENV_NAME` 形式で環境変数を参照できることを表す
// - createChannel: チャネル起動時に呼ばれるファクトリー。name はチャネル名、bridge はエージェント
//   （ACP ブリッジ）との接続口、options は起動オプション
export const plugin: ChannelPlugin = {
  channelType: 'feishu',
  displayName: 'Feishu',
  requiredConfigFields: ['clientId', 'clientSecret'],
  management: {
    fields: [
      {
        key: 'clientId',
        label: 'App ID',
        kind: 'string',
        required: true,
        envResolvable: true,
      },
      {
        key: 'clientSecret',
        label: 'App Secret',
        kind: 'secret',
        required: true,
        envResolvable: true,
      },
    ],
  },
  createChannel: (name, config, bridge, options) =>
    new FeishuChannel(name, config, bridge, options),
};
