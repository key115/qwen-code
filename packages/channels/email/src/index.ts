// 【補足】このファイルの役割: @qwen-code/channel-email パッケージのエントリポイント。
// メール（IMAP 受信 + SMTP 返信）を Qwen Code のチャンネルとして登録する ChannelPlugin `plugin` と、
// マネージド版（デーモンの制御プレーン経由で配信を管理する版）の ManagedEmailAdapter 等を公開する。
// 呼び出し元: packages/cli/src/commands/channel/channel-registry.ts（`import('@qwen-code/channel-email')`）、
// packages/cli/src/commands/channel/managed-email.ts（ManagedEmailAdapter / createManagedEmailDeps）。
import type { ChannelPlugin } from '@qwen-code/channel-base';
import { EmailChannel } from './email-channel.js';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_MAILBOX_PORT,
  MAX_MESSAGE_BYTES,
  MAX_POLL_INTERVAL_MS,
  MAX_TEXT_LENGTH,
  emailSettings,
} from './config.js';

export { EmailChannel };
export { ManagedEmailAdapter } from './managed-email-adapter.js';
export { createManagedEmailDeps } from './managed-email-deps.js';
export type {
  EmailReplyContext,
  ManagedChannelControlPlane,
  ManagedChannelPolicy,
  ManagedClaimedDelivery,
  ManagedEmailAdapterDeps,
  ManagedEmailAdapterOptions,
  ManagedInboundEvent,
  ManagedReceipt,
} from './managed-email-adapter.js';

// 【補足】必須設定項目。`as const` により各要素が文字列リテラル型の読み取り専用タプルになり、
// 下の `(typeof required)[number]` で 'address' | 'imapHost' | ... のユニオン型を取り出せる。
const required = [
  'address',
  'imapHost',
  'imapUser',
  'imapPassword',
  'smtpHost',
  'smtpUser',
  'smtpPassword',
] as const;

// Keyed by the tuple so adding a required field without a readable label is a
// compile error: the descriptor is public, and a raw key would reach any client
// that renders `label` without its own translation table.
//
// 日本語
// タプルをキーにしているので、読みやすいラベルなしで必須項目を追加するとコンパイルエラーになる。
// このディスクリプタは公開されており、生のキー名のままだと、独自の翻訳表を持たずに `label` を
// 表示するクライアントにそれがそのまま出てしまうためである。
const requiredLabels: Record<(typeof required)[number], string> = {
  address: 'Mailbox Address',
  imapHost: 'IMAP Host',
  imapUser: 'IMAP Username',
  imapPassword: 'IMAP Password',
  smtpHost: 'SMTP Host',
  smtpUser: 'SMTP Username',
  smtpPassword: 'SMTP Password',
};

// 【補足】チャンネル種別 'email' のプラグイン定義。
// - requiredConfigFields: 起動時に必須チェックされる項目。envResolvableConfigFields: 環境変数参照を許す項目
//   （パスワードを設定ファイルに直書きせず `$IMAP_PASSWORD` のように参照できる）。
// - management.fields: 設定 UI の項目定義。Password で終わるキーは kind: 'secret'（マスク表示）。
//   default が文字列（'true' / '60000'）なのは UI 表示用の値であるため【推測】。
// - privatePolicy には pairing が無い（config.ts の emailSettings でも拒否される）。
export const plugin: ChannelPlugin = {
  channelType: 'email',
  displayName: 'Email',
  defaultSessionScope: 'chat_thread',
  requiredConfigFields: [...required],
  envResolvableConfigFields: [...required, 'folder'],
  management: {
    fields: [
      ...required.map((key) => ({
        key,
        label: requiredLabels[key],
        kind: key.endsWith('Password')
          ? ('secret' as const)
          : ('string' as const),
        required: true,
        envResolvable: true,
      })),
      {
        key: 'folder',
        label: 'IMAP Folder',
        kind: 'string',
        default: 'INBOX',
        envResolvable: true,
      },
      {
        key: 'imapPort',
        label: 'IMAP Port',
        kind: 'number',
        exclusiveMinimum: 0,
        maximum: MAX_MAILBOX_PORT,
      },
      {
        key: 'smtpPort',
        label: 'SMTP Port',
        kind: 'number',
        exclusiveMinimum: 0,
        maximum: MAX_MAILBOX_PORT,
      },
      {
        key: 'imapSecure',
        label: 'IMAP Implicit TLS',
        kind: 'boolean',
        default: 'true',
        description: 'When disabled, STARTTLS is mandatory.',
      },
      {
        key: 'smtpSecure',
        label: 'SMTP Implicit TLS',
        kind: 'boolean',
        default: 'true',
        description: 'When disabled, STARTTLS is mandatory.',
      },
      {
        key: 'privatePolicy',
        label: 'Private Policy',
        kind: 'enum',
        default: 'allowlist',
        required: true,
        options: [
          { value: 'disabled', label: 'Disabled' },
          { value: 'allowlist', label: 'Allowlist' },
          { value: 'open', label: 'Open' },
        ],
      },
      {
        key: 'proactiveRecipients',
        label: 'Proactive Recipients',
        kind: 'string-list',
        description: 'Explicit bare addresses. Empty disables proactive email.',
      },
      {
        key: 'pollInterval',
        label: 'Poll Interval (ms)',
        kind: 'number',
        exclusiveMinimum: 0,
        maximum: MAX_POLL_INTERVAL_MS,
        default: '60000',
      },
      {
        key: 'maxMessageBytes',
        label: 'Message Size Limit (bytes)',
        kind: 'number',
        exclusiveMinimum: 0,
        maximum: MAX_MESSAGE_BYTES,
        default: '10485760',
      },
      {
        key: 'maxAttachmentBytes',
        label: 'Attachment Size Limit (bytes)',
        kind: 'number',
        exclusiveMinimum: 0,
        maximum: MAX_ATTACHMENT_BYTES,
        default: '5242880',
      },
      {
        key: 'maxTextLength',
        label: 'Text Character Limit',
        kind: 'number',
        exclusiveMinimum: 0,
        maximum: MAX_TEXT_LENGTH,
        default: '32000',
      },
    ],
    // 【補足】設定保存時の検証。emailSettings() の例外メッセージをそのままエラー文字列として返す
    // （検証ロジックを実行時と共有し、二重管理を避ける）。
    validateConfig(config) {
      try {
        emailSettings(config);
        return undefined;
      } catch (error) {
        return error instanceof Error
          ? error.message
          : 'Invalid email configuration.';
      }
    },
  },
  // 【補足】レガシー（単独・ポーリング型）の EmailChannel を生成する。マネージド版はこの経路ではなく
  // packages/cli/src/commands/channel/managed-email.ts から ManagedEmailAdapter として生成される。
  createChannel: (name, config, bridge, options) =>
    new EmailChannel(name, config, bridge, options),
};
