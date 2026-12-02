// 【補足】このファイルの役割: @qwen-code/channel-dingtalk パッケージのエントリーポイント。
// - Legacy の DingTalk Stream チャネル（DingtalkChannel）、Webhook 版（DingtalkWebhookChannel /
//   webhookPlugin）、managed 版アダプター（ManagedDingtalkAdapter）などを再エクスポートする。
// - `plugin` は ChannelPlugin（packages/channels/base/src/types.ts）の実装で、
//   packages/cli/src/commands/channel/channel-registry.ts の ensureBuiltins() が
//   `import('@qwen-code/channel-dingtalk')` で読み込み、channelType 'dingtalk' として登録する。
// - 実際のチャネル生成は packages/cli/src/commands/channel/runtime.ts の createChannel() が
//   plugin.createChannel() を呼ぶことで行われる。
// 【補足】`export { X } from '...'` は ESM の再エクスポート構文。`export type` は型だけを
// 再エクスポートし、コンパイル後の JS には残らない（verbatimModuleSyntax 用）。
export { DingtalkChannel } from './DingtalkAdapter.js';
export { DingtalkWebhookChannel } from './DingtalkWebhookChannel.js';
export { webhookPlugin } from './webhook-plugin.js';
export { downloadMedia } from './media.js';
export {
  ManagedDingtalkAdapter,
  dingtalkSettings,
} from './managed-dingtalk-adapter.js';
export type {
  DingtalkReplyContext,
  DingtalkSettings,
  ManagedDingtalkAdapterDeps,
  ManagedDingtalkAdapterOptions,
} from './managed-dingtalk-adapter.js';
export { createManagedDingtalkDeps } from './managed-dingtalk-deps.js';

import { DingtalkChannel } from './DingtalkAdapter.js';
import type { ChannelPlugin } from '@qwen-code/channel-base';
import { DINGTALK_INTERACTIVE_CARD_TIMEOUT_EXCLUSIVE_MINIMUM } from './interactive-card-types.js';

// 【補足】plugin: DingTalk（Stream モード）チャネルの定義。requiredConfigFields は設定に
// 必須の項目、management.fields は設定管理 UI / 設定ストアが扱う項目のスキーマ
// （kind: 'secret' は秘匿値として扱われる）。envResolvable: true の項目は
// `$VAR` 形式で環境変数を参照できる。
export const plugin: ChannelPlugin = {
  channelType: 'dingtalk',
  displayName: 'DingTalk',
  requiredConfigFields: ['clientId', 'clientSecret'],
  // The runtime resolves env references from this list (plus the known
  // credential fields); the settings store keys on management.fields[].
  // envResolvable. Both must name cardTemplateId or a $VAR template id reaches
  // the card API unresolved and every reply is terminally rejected (R2-3).
  //
  // 日本語
  // ランタイムはこのリスト（と既知の認証情報フィールド）から環境変数参照を解決する。
  // 一方、設定ストアは management.fields[].envResolvable を見る。cardTemplateId を
  // 両方に書いておかないと、`$VAR` 形式のテンプレート ID が未解決のままカード API に届き、
  // すべての返信が恒久的に拒否される（R2-3）。
  // 【補足】ランタイム側の読み取り箇所は packages/cli/src/commands/channel/config-utils.ts。
  envResolvableConfigFields: ['cardTemplateId'],
  supportsOutputMode: true,
  management: {
    fields: [
      {
        key: 'clientId',
        label: 'Client ID',
        kind: 'string',
        required: true,
        envResolvable: true,
      },
      {
        key: 'clientSecret',
        label: 'Client Secret',
        kind: 'secret',
        required: true,
        envResolvable: true,
      },
      {
        key: 'cardTemplateId',
        label: 'Card Template ID',
        kind: 'string',
        envResolvable: true,
        description:
          'Operator-authored DingTalk card template id. When set, the managed ' +
          'path (managed-dingtalk) renders each reply as one interactive card ' +
          'instead of text messages; absent keeps the text path.',
      },
      {
        key: 'interactiveCards',
        label: 'Interactive Cards',
        kind: 'object',
        properties: [
          {
            key: 'enabled',
            label: 'Enabled',
            kind: 'boolean',
          },
          {
            key: 'statusCard',
            label: 'Status Card',
            kind: 'object',
            properties: [
              {
                key: 'enabled',
                label: 'Enabled',
                kind: 'boolean',
              },
            ],
          },
          {
            key: 'questionCard',
            label: 'Question Card',
            kind: 'object',
            properties: [
              {
                key: 'enabled',
                label: 'Enabled',
                kind: 'boolean',
              },
              {
                key: 'timeoutMs',
                label: 'Timeout (ms)',
                kind: 'number',
                exclusiveMinimum:
                  DINGTALK_INTERACTIVE_CARD_TIMEOUT_EXCLUSIVE_MINIMUM,
              },
            ],
          },
          {
            key: 'permissionCard',
            label: 'Permission Card',
            kind: 'object',
            properties: [
              {
                key: 'enabled',
                label: 'Enabled',
                kind: 'boolean',
              },
              {
                key: 'timeoutMs',
                label: 'Timeout (ms)',
                kind: 'number',
                exclusiveMinimum:
                  DINGTALK_INTERACTIVE_CARD_TIMEOUT_EXCLUSIVE_MINIMUM,
              },
            ],
          },
        ],
      },
    ],
  },
  // 【補足】interactiveCards はステータスカード / 質問カード / 権限確認カードの有効化と
  // タイムアウトの設定。timeoutMs は exclusiveMinimum（0 より大きいこと）で検証される。
  // 【補足】createChannel: チャネル名・設定・エージェントとの通信路（ChannelAgentBridge）・
  // オプションを受け取り、DingtalkChannel インスタンスを生成するファクトリ関数。
  createChannel: (name, config, bridge, options) =>
    new DingtalkChannel(name, config, bridge, options),
};
