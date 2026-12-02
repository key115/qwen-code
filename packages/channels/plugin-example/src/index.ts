// 【補足】このファイルの役割: チャネルプラグインの作り方を示すサンプルパッケージ
// （@qwen-code/channel-plugin-example）のエントリポイント。
//   - `plugin`: ChannelPlugin 記述子。qwen-extension.json の channels.plugin-example.entry（dist/index.js）
//     として拡張機能から読み込まれ、createChannel() で MockPluginChannel を生成する
//   - createMockServer など: 結合テスト（integration-tests/channel-plugin.test.ts）が直接 import して使う
// 外部プラグインはこの形（channelType・requiredConfigFields・createChannel を持つ plugin オブジェクトを
// export する）に従えば、CLI 本体を変更せずにチャネルを追加できる。
import type { ChannelPlugin } from '@qwen-code/channel-base';
import { MockPluginChannel } from './MockPluginChannel.js';

export { MockPluginChannel } from './MockPluginChannel.js';
export type { MockPluginConfig } from './MockPluginChannel.js';
export { createMockServer } from './mock-server.js';
export type { MockServerHandle, MockServerOptions } from './mock-server.js';
export type { InboundMessage, OutboundMessage, WsMessage } from './protocol.js';

// 【補足】`config as typeof config & { serverWsUrl: string }` は型アサーション（Java のキャストに近いが
// 実行時チェックはしない）。requiredConfigFields で serverWsUrl の存在が起動時に検証される前提で、型だけ付け足している。
export const plugin: ChannelPlugin = {
  channelType: 'plugin-example',
  displayName: 'Plugin Example',
  requiredConfigFields: ['serverWsUrl'],
  createChannel: (name, config, bridge, options) =>
    new MockPluginChannel(
      name,
      config as typeof config & { serverWsUrl: string },
      bridge,
      options,
    ),
};
