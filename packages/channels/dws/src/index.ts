/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: @qwen-code/channel-dws パッケージのエントリポイント。
// DingTalk Workspace（DWS、中国の業務チャット「钉钉」のワークスペース）を Qwen Code の
// 「チャンネル」（外部チャットからエージェントにタスクを依頼する仕組み）として登録する
// ChannelPlugin オブジェクト `plugin` を公開する。
// 呼び出し元: packages/cli/src/commands/channel/channel-registry.ts が
// `import('@qwen-code/channel-dws')` で動的に読み込み、plugin.createChannel() でチャンネルを生成する。
// 関連: dws-channel.ts（チャンネル本体）、dws-client.ts（dws CLI 呼び出し）、dws-event-stream.ts（イベント購読）。
// 【補足】`import type` は型情報だけを取り込み、コンパイル後の JS には残らない（Java の import と違い実行時に消える）。
import type { ChannelPlugin } from '@qwen-code/channel-base';
import { DEFAULT_START_REACTION, DwsChannel } from './dws-channel.js';

// 【補足】以下はパッケージ外（CLI やテスト）から使うクラス・関数・型の再エクスポート。
// ESM では拡張子付きの './dws-client.js' で参照する（TS ソースでも出力後の .js 名を書く）。
export { DwsChannel };
export { DwsClient, DwsCommandError, parseDwsImEvent } from './dws-client.js';
export type {
  DwsCommandOutcome,
  DwsClientLike,
  DwsClientOptions,
  DwsIdentity,
  DwsImDispatch,
  DwsImMessage,
  DwsImMessageResult,
  DwsImSource,
  DwsImTarget,
  DwsMessageHistoryPage,
  DwsTodoTask,
} from './dws-client.js';
export {
  DwsEventProcessError,
  startDwsEventProcess,
} from './dws-event-stream.js';
export type {
  DwsEventProcessStarter,
  DwsEventSubscription,
} from './dws-event-stream.js';

// 【補足】チャンネル種別 'dws' のプラグイン定義。
// - envResolvableConfigFields: profile の値に環境変数参照（例: "$DWS_PROFILE"）を書けるようにする。
// - defaultSessionScope: 'chat_thread' = チャット（＋スレッド）単位でエージェントのセッションを分ける。
// - management.fields: Web/CLI の設定管理 UI に表示する項目（キー・表示名・型・既定値・説明）。
//   ここの description 文字列は UI に出る文言なので訳は付けない（文字列は変更禁止）。
// - groupPolicy / privatePolicy: グループ会話・個人宛て（DM・ドキュメント通知・ToDo）で
//   誰がタスクを開始できるかの方針。pairing = ペアリング済みユーザーのみ、allowlist = allowedUsers のみ、
//   open = 誰でも、disabled = 無効。
export const plugin: ChannelPlugin = {
  channelType: 'dws',
  displayName: 'DingTalk Workspace',
  envResolvableConfigFields: ['profile'],
  defaultSessionScope: 'chat_thread',
  management: {
    fields: [
      {
        key: 'profile',
        label: 'DWS profile',
        kind: 'string',
        envResolvable: true,
        description:
          'Exact profile name or corpId from dws profile list. Leave empty to pin the active profile at startup',
      },
      {
        key: 'groupPolicy',
        label: 'Group Policy',
        kind: 'enum',
        required: true,
        default: 'pairing',
        description:
          'Controls which DingTalk group conversations may start tasks',
        options: [
          { value: 'pairing', label: 'Pairing' },
          { value: 'allowlist', label: 'Allowlist' },
          { value: 'open', label: 'Open' },
          { value: 'disabled', label: 'Disabled' },
        ],
      },
      {
        key: 'privatePolicy',
        label: 'Private Policy',
        kind: 'enum',
        required: true,
        default: 'pairing',
        description:
          'Controls which DingTalk users may start direct-message, document-notification, and native-todo tasks',
        options: [
          { value: 'disabled', label: 'Disabled' },
          { value: 'pairing', label: 'Pairing' },
          { value: 'allowlist', label: 'Allowlist' },
          { value: 'open', label: 'Open' },
        ],
      },
      {
        key: 'allowedUsers',
        label: 'Allowed Users',
        kind: 'string-list',
        description: 'DingTalk IDs used by Allowlist and Pairing policies',
      },
      {
        key: 'quotePrivateReply',
        label: 'Quote Private Replies',
        kind: 'boolean',
        description:
          'Quote the originating direct message in the final response. Disabled by default',
      },
      {
        key: 'quoteGroupReply',
        label: 'Quote Group Replies',
        kind: 'boolean',
        description:
          'Quote the originating group message in the final response. Disabled by default',
      },
      {
        key: 'watchTodos',
        label: 'Watch Native Todos',
        kind: 'boolean',
        description:
          'Poll pending todos assigned to this DWS account and run newly assigned or changed tasks',
      },
      {
        key: 'startReaction',
        label: 'Start Reaction',
        kind: 'string',
        default: DEFAULT_START_REACTION,
        description: `DingTalk reaction emoji or name added while a task is running. Leave empty to use ${DEFAULT_START_REACTION}`,
      },
      {
        key: 'endReaction',
        label: 'End Reaction',
        kind: 'string',
        description:
          'DingTalk reaction emoji or name added after a task ends. Leave empty to disable it',
      },
    ],
    // 【補足】設定保存時にフィールド横断の検証を行う（packages/cli/src/serve/channel-settings-store.ts から呼ばれる）。
    // 戻り値がエラーメッセージ文字列なら不正、undefined なら妥当。Java の例外送出ではなく戻り値で知らせる方式。
    // 1. profile は空でなく、カンマ区切りの複数指定でない「ちょうど 1 つ」のログインプロファイルであること。
    // 2. approvalMode は default / plan / yolo のみ（チャット経由では他のモードを許さない）。
    // 3. 真偽値・文字列フィールドの型チェック（`as const` で配列要素をリテラル型に固定し、config[field] を型安全に参照）。
    validateConfig: (config) => {
      if (
        config['profile'] !== undefined &&
        (typeof config['profile'] !== 'string' ||
          !config['profile'].trim() ||
          config['profile'].includes(','))
      ) {
        return 'DWS profile must select exactly one login profile.';
      }
      if (
        config['approvalMode'] !== undefined &&
        config['approvalMode'] !== 'default' &&
        config['approvalMode'] !== 'plan' &&
        config['approvalMode'] !== 'yolo'
      ) {
        return 'DWS channels require approvalMode "default", "plan", or "yolo".';
      }
      for (const field of [
        'watchTodos',
        'quotePrivateReply',
        'quoteGroupReply',
      ] as const) {
        if (config[field] !== undefined && typeof config[field] !== 'boolean') {
          return `DWS ${field} must be a boolean.`;
        }
      }
      for (const field of ['startReaction', 'endReaction'] as const) {
        if (config[field] !== undefined && typeof config[field] !== 'string') {
          return `DWS ${field} must be a string.`;
        }
      }
      return undefined;
    },
  },
  // 【補足】チャンネル起動時に呼ばれ、DwsChannel インスタンスを生成する。
  // bridge はエージェント（ACP セッション）とやり取りするための橋渡しオブジェクト。
  createChannel: (name, config, bridge, options) =>
    new DwsChannel(name, config, bridge, options),
};
