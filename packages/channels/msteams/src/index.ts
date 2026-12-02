// 【補足】このファイルの役割: Microsoft Teams チャネルパッケージ（@qwen-code/channel-msteams）のエントリポイント。
// 2 つの使い方に向けて公開 API をまとめている:
//   1. スタンドアロン拡張: qwen-extension.json が msteams チャネルを宣言し、Qwen Code が `plugin`
//      （ChannelPlugin 記述子）の createChannel() で TeamsChannel を生成する（CLI の組み込みレジストリ変更は不要）
//   2. ホストモード: 外部ゲートウェイが createTeamsIngress()（受付のみ）や TeamsChannel + TeamsHost を
//      直接使い、永続化・認可・再送制御を自前で行う（README.md の "Hosted mode" 参照）
// `export type { ... }` は型だけの再エクスポートで、コンパイル後の JS には残らない（verbatimModuleSyntax 対応）。
import type { ChannelPlugin } from '@qwen-code/channel-base';
import { TeamsChannel } from './TeamsChannel.js';
import type { TeamsConfig } from './types.js';

export { TeamsChannel, TeamsDeliveryError } from './TeamsChannel.js';
export { FileTeamsReferenceStore } from './reference-store.js';
export { createTeamsIngress } from './ingress.js';
export type {
  TeamsChannelOptions,
  TeamsConfig,
  TeamsCredentials,
  TeamsHost,
  TeamsPromptOutcome,
  TeamsInboundEvent,
  TeamsIngress,
  TeamsReferenceStore,
  TeamsSendContext,
  TeamsSendReceipt,
  TeamsTarget,
  TeamsWebhookRequest,
  TeamsWebhookResponse,
} from './types.js';

// 【補足】requiredConfigFields に approvalMode を含め、ツール実行の承認モードを明示的に設定させる
// （TeamsChannel のコンストラクタでも未指定ならエラー）。defaultSessionScope 'chat_thread' により
// グループチャット/チャネル投稿のスレッド単位でセッションを共有する。
export const plugin: ChannelPlugin = {
  channelType: 'msteams',
  displayName: 'Microsoft Teams',
  defaultSessionScope: 'chat_thread',
  requiredConfigFields: ['appId', 'appPassword', 'tenantId', 'approvalMode'],
  createChannel: (name, config, bridge, options) =>
    new TeamsChannel(
      name,
      config as TeamsConfig & Record<string, unknown>,
      bridge,
      options,
    ),
};
