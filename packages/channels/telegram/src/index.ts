// 【補足】このファイルの役割: Telegram チャネル（@qwen-code/channel-telegram パッケージ）のエントリポイント。
// チャネル基盤が読み込む `plugin`（ChannelPlugin）を公開する。チャネル種別は 'telegram'、必須設定は
// Bot トークン（token）のみで、createChannel() が TelegramAdapter.ts の TelegramChannel を生成する。
// 主な利用元: packages/cli/src/commands/channel/channel-registry.ts（組み込みチャネルとして動的 import される）。
export { TelegramChannel } from './TelegramAdapter.js';

import { TelegramChannel } from './TelegramAdapter.js';
import type { ChannelPlugin } from '@qwen-code/channel-base';

export const plugin: ChannelPlugin = {
  channelType: 'telegram',
  displayName: 'Telegram',
  // 【補足】設定解析（parseChannelConfig）時に存在が必須となる項目。Telegram は BotFather で発行した
  // Bot トークンが無いと接続できない（QQ のような QR ログインの代替手段は無い）。
  requiredConfigFields: ['token'],
  createChannel: (name, config, bridge, options) =>
    new TelegramChannel(name, config, bridge, options),
};
