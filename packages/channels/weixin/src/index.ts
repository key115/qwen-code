// 【補足】このファイルの役割: @qwen-code/channel-weixin パッケージのエントリーポイント。
// チャネルプラグイン定義 `plugin`（ChannelPlugin 型）を export する。CLI 側の
// packages/cli/src/commands/channel/channel-registry.ts が `import('@qwen-code/channel-weixin')` で
// 動的に読み込み、channelType 'weixin' の設定があると createChannel() で WeixinChannel を生成する。
// management.fields は管理 UI（チャネル設定エディター）に表示する設定項目の定義。
// なお accounts.ts と login.ts は package.json の exports で個別のサブパスとしても公開されている。
// ESM ではインポート先に拡張子 `.js` を付ける（ソースは .ts でもコンパイル後の .js を指す）。

export { WeixinChannel } from './WeixinAdapter.js';

import { WeixinChannel } from './WeixinAdapter.js';
import type { ChannelPlugin } from '@qwen-code/channel-base';

export const plugin: ChannelPlugin = {
  channelType: 'weixin',
  displayName: 'WeChat',
  management: {
    fields: [
      // No `baseUrl` here on purpose. `connect()` replaces the configured root
      // with the one stored at login, and both login paths always store one, so
      // an editor field for it would promise an override that can never reach a
      // request. Exposing it needs the adapter's precedence fixed first.
      //
      // 日本語
      // ここに `baseUrl` が無いのは意図的。`connect()` は設定された接続先を、ログイン時に保存したものに
      // 置き換え、しかも 2 つのログイン経路はどちらも必ずそれを保存する。そのため編集用フィールドを
      // 用意しても、リクエストに決して反映されない上書きを約束することになる。公開するには、まず
      // アダプター側の優先順位を直す必要がある。
      {
        // The iLink Bot only ever produces direct messages, so the other three
        // policies would configure a mode the adapter can never reach.
        // iLink Bot はダイレクトメッセージしか生成しないので、他の 3 つのポリシーを選ぶと、
        // アダプターが決して到達しないモードを設定することになる（そのため選択肢は disabled のみ）。
        key: 'groupPolicy',
        label: 'Group Policy',
        kind: 'enum',
        required: true,
        default: 'disabled',
        description: 'WeChat iLink Bot is direct-message only',
        options: [{ value: 'disabled', label: 'Disabled' }],
      },
    ],
  },
  // 【補足】ファクトリー関数。引数の型は ChannelPlugin の定義から推論されるので型注釈は不要。
  createChannel: (name, config, bridge, options) =>
    new WeixinChannel(name, config, bridge, options),
};
