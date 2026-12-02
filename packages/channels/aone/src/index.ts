// 【補足】このファイルの役割: Aone Code（Alibaba 社内のコード基盤。CR＝コードレビュー／MR を扱う）チャネル
// プラグインのエントリポイント。拡張機能マニフェスト packages/channels/aone/qwen-extension.json の
// channels.aone.entry が dist/index.js（このファイルのビルド結果）を指しており、Qwen Code の
// チャネル基盤はここで export される `plugin`（ChannelPlugin）を読み込んで使う。
// - management.fields: 管理画面・設定検証用の設定項目の記述子（descriptor）
// - validateConfig: 設定値の検証（AoneAdapter.ts の validateAoneConfig を共有）
// - createChannel: 実体となる AoneChannel（ポーリング型アダプター）を生成するファクトリ
// 設計: docs/design/2026-11-16-aone-channel-plugin.md
import type { ChannelPlugin } from '@qwen-code/channel-base';
import { MAX_POLL_INTERVAL_MS } from '@qwen-code/channel-base';
import { AoneChannel, validateAoneConfig } from './AoneAdapter.js';

export { AoneChannel } from './AoneAdapter.js';
export { validateAoneConfig } from './AoneAdapter.js';

// 【補足】fields の description は英語の UI 表示文字列（実行時の値）なので翻訳しない。要旨:
// - repos: 監視するリポジトリパス（group/project）。Aone には通知受信箱が無いので明示的に列挙する
// - triggerPrefixes: CR コメントがこの接頭辞で始まるとエージェントを起動（大文字小文字無視、接頭辞は除去）
// - groupPolicy: Aone の受信はすべて「グループ」扱い（リポジトリ単位）なので、これが配信可否を決める。
//   共通の注入フィールドの既定値は disabled（何も配信しない）なので、ここで既定 open を宣言している
// - promptTemplate: プロンプトに付与するメタデータのテンプレート（%repo% 等の変数を置換）
// - pollInterval: ポーリング間隔（ミリ秒、既定 60000）。上限は基底パッケージの MAX_POLL_INTERVAL_MS（1 日）
// defaultSessionScope: 'chat_thread' により、セッションはリポジトリ＋MR（threadId "mr:<id>"）単位になる。
export const plugin: ChannelPlugin = {
  channelType: 'aone',
  displayName: 'Aone',
  requiredConfigFields: ['repos', 'triggerPrefixes'],
  defaultSessionScope: 'chat_thread',
  management: {
    fields: [
      {
        key: 'repos',
        label: 'Repositories',
        kind: 'string-list',
        required: true,
        description:
          'Aone repository paths to watch (group/project, nested groups allowed). ' +
          'There is no notification inbox on Aone, so the watch list is explicit. ' +
          'Example: middleware/tddl5',
      },
      {
        key: 'triggerPrefixes',
        label: 'Trigger Prefixes',
        kind: 'string-list',
        required: true,
        description:
          'A CR comment triggers the agent when its body starts with any of these prefixes ' +
          '(case-insensitive). The matched prefix is stripped from the prompt. Example: qwen:',
      },
      {
        key: 'groupPolicy',
        label: 'Group Policy',
        kind: 'enum',
        required: true,
        description:
          'Every Aone inbound is group-shaped (repository traffic), so this gates dispatch. ' +
          '"Open" admits any watched repository; "Allowlist" requires the repository listed under groups; ' +
          '"Pairing" requires one-time group approval. Declared here (default open) because the shared ' +
          'injected field defaults to disabled, which would dispatch nothing.',
        default: 'open',
        options: [
          { value: 'open', label: 'Open' },
          { value: 'allowlist', label: 'Allowlist' },
          { value: 'pairing', label: 'Pairing' },
          { value: 'disabled', label: 'Disabled' },
        ],
      },
      {
        key: 'promptTemplate',
        label: 'Prompt Metadata Template',
        kind: 'string',
        multiline: true,
        description:
          'Metadata appended to the prompt (the comment body stays the message text). ' +
          'Variables: %repo%, %mr_id%, %mr_iid%, %author%, %comment_id%, %title%, %url%. ' +
          '%title%/%url% fetch the MR view (one call per MR per poll). Use %% for a literal %. ' +
          'Leave empty for the default template.',
      },
      {
        key: 'pollInterval',
        label: 'Poll Interval (ms)',
        kind: 'number',
        exclusiveMinimum: 0,
        maximum: MAX_POLL_INTERVAL_MS,
        default: '60000',
        description:
          "How often to poll each repository's comment event stream. Default 60000 (one minute).",
      },
    ],
    validateConfig: (config) => validateAoneConfig(config, 'aone'),
  },
  createChannel: (name, config, bridge, options) =>
    new AoneChannel(name, config, bridge, options),
};
