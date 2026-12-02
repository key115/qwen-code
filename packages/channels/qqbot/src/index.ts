// 【補足】このファイルの役割: QQ チャネル（@qwen-code/channel-qqbot パッケージ）のエントリポイント。
// チャネル基盤が読み込む `plugin`（ChannelPlugin）オブジェクトを公開する。plugin には
// チャネル種別 'qq'、Web 管理画面に表示する設定項目（management.fields）、設定の相互検証
// （validateConfig）、QR ログインの入口（login.ts の startQrLogin）、チャネル生成関数
// （createChannel → QQChannel.ts）が含まれる。
// 主な利用元: packages/cli/src/commands/channel/channel-registry.ts（組み込みチャネルの登録）や
// packages/cli/src/serve/channel-management-service.ts（管理 API）。
// 【補足】`.js` 拡張子付きの import は ESM の規約（TypeScript ソースでもビルド後の .js を指す）。
export { QQChannel } from './QQChannel.js';

import { QQChannel } from './QQChannel.js';
import { startQrLogin } from './login.js';
import type { ChannelPlugin } from '@qwen-code/channel-base';

// 【補足】`import type` は型情報だけを読み込む ESM/TypeScript の構文で、実行時には消える
// （verbatimModuleSyntax 有効のため、型のみの import はこの形で書く必要がある）。
export const plugin: ChannelPlugin = {
  channelType: 'qq',
  displayName: 'QQ',
  // Both appID and appSecret are optional at config level because
  // fetchToken() resolves them via a fallback chain:
  //   config values → persisted credentials file → QR code login
  // If we required them here, parseChannelConfig() would reject the config
  // before QQChannel is ever constructed — QR-only login would be unreachable
  // through the built-in channel path.
  //
  // 日本語
  // appID と appSecret は設定レベルではどちらも任意項目にしている。fetchToken() が
  // フォールバックの連鎖で解決するためである:
  //   設定値 → 保存済み資格情報ファイル → QR コードログイン
  // ここで必須にすると、QQChannel が生成される前に parseChannelConfig() が設定を拒否してしまい、
  // 組み込みチャネル経由では QR のみによるログインに到達できなくなる。
  requiredConfigFields: [],
  // 【補足】management は Web 管理画面（qwen serve）向けの定義。fields の各要素が設定フォームの
  // 1 項目になり、kind（string / secret / boolean / enum / string-list / record / number）で
  // 入力 UI と値の型が決まる。envResolvable: true は環境変数参照（例: $QQ_APP_ID）で値を与えられることを示す【推測】。
  // description / label の文字列は UI にそのまま表示される。
  management: {
    qrLogin: { start: startQrLogin },
    fields: [
      {
        key: 'appID',
        label: 'App ID',
        kind: 'string',
        envResolvable: true,
        description: 'Leave empty to bind by scanning a QR code instead',
      },
      {
        key: 'appSecret',
        label: 'App Secret',
        kind: 'secret',
        envResolvable: true,
        description: 'Leave empty to bind by scanning a QR code instead',
      },
      {
        key: 'sandbox',
        label: 'Sandbox Environment',
        kind: 'boolean',
        default: 'false',
        description: 'Use the QQ sandbox API instead of production',
      },
      {
        key: 'groupAllPolicy',
        label: 'Non-Mention Group Messages',
        kind: 'enum',
        default: 'log',
        description:
          'How to handle group messages that do not mention the bot. Requires Per Thread sessions, Named Sessions off, and Require Mention off for a group.',
        options: [
          { value: 'log', label: 'Log Only' },
          { value: 'keyword', label: 'Keyword Triggered' },
          { value: 'all', label: 'Reply To All' },
        ],
      },
      {
        key: 'keywordTriggers',
        label: 'Keyword Triggers',
        kind: 'string-list',
        description:
          'Case-insensitive keywords that trigger a reply when the policy is Keyword Triggered',
      },
      {
        key: 'allowMention',
        label: 'Allow Mention Passthrough',
        kind: 'boolean',
        default: 'true',
        description:
          'Keep raw mention tags so the model can mention group members',
      },
      {
        key: 'chatTypes',
        label: 'Chat Types',
        kind: 'record',
        description:
          'Map chat openid to "c2c" or "group" for scheduled messages to chats not yet seen inbound',
      },
      {
        key: 'cron-msg-experimental',
        label: 'Experimental Scheduled Messages',
        kind: 'boolean',
        default: 'false',
        description:
          'Enable experimental cron message features at your own risk',
      },
      {
        key: 'bufferFlushLength',
        label: 'Buffer Flush Length',
        kind: 'number',
        exclusiveMinimum: 0,
        description:
          'Characters buffered before forcing a flush. Default 4096.',
      },
      {
        key: 'maxReconnectAttempts',
        label: 'Max Reconnect Attempts',
        kind: 'number',
        description:
          'Reconnect attempts before giving up. Default 20; 0 is unlimited.',
      },
      {
        key: 'maxFlushRetries',
        label: 'Max Flush Retries',
        kind: 'number',
        description:
          'Delivery retries per streamed message. Default 3; 0 is unlimited.',
      },
      {
        key: 'maxGwRetries',
        label: 'Max Gateway Retries',
        kind: 'number',
        description:
          'Gateway retries per reconnect cycle. Default 5; 0 is unlimited.',
      },
    ],
    // 【補足】validateConfig は個々の項目ではなく「項目同士の組み合わせ」を検証する。
    // 問題があればユーザー向けのエラーメッセージ文字列を、問題が無ければ undefined を返す。
    // groupAllPolicy が 'keyword' / 'all'（メンション無しのグループ発言にも反応する）の場合のみ、
    // 以下の前提条件を順にチェックする:
    //  1. Named Sessions（multiSession）がオフであること
    //  2. sessionScope が 'thread'（グループ単位で 1 セッション）であること
    //  3. 少なくとも 1 つのグループで requireMention が false であること
    //  4. 'keyword' の場合はキーワードが 1 つ以上設定されていること
    validateConfig: (config) => {
      const policy = config['groupAllPolicy'];
      if (policy !== 'keyword' && policy !== 'all') return undefined;
      // multiSession pins sessionScope to 'user', which fragments group
      // messages per sender, so the two features cannot coexist.
      // 日本語: multiSession は sessionScope を 'user' に固定し、グループのメッセージを送信者ごとに
      // 分断してしまうため、この 2 つの機能は共存できない。
      if (config['multiSession'] === true) {
        return 'Non-mention group messages are not supported with Named Sessions enabled; turn Named Sessions off or choose Log Only.';
      }
      // Absent scope resolves to this plugin's defaultSessionScope.
      // 日本語: scope が未指定なら、このプラグインの defaultSessionScope（'thread'）に解決される。
      // 【補足】`??` は null 合体演算子。左辺が null/undefined のときだけ右辺を使う（'' や false は残る）。
      const scope = config['sessionScope'] ?? 'thread';
      if (scope !== 'thread') {
        return 'Non-mention group messages require Session Scope "Per Thread"; other scopes either fragment group messages per sender or merge direct messages into the group context.';
      }
      // GroupGate accepts a per-group override, not just the wildcard entry.
      // 日本語: GroupGate はワイルドカードのエントリ（"*"）だけでなく、グループ個別の上書き設定も受け付ける。
      // 【補足】そのため groups 内のいずれか 1 つでも requireMention === false なら OK とする。
      // config の値は unknown なので、typeof とキャスト（as）で段階的に型を絞り込んでいる。
      const groups = config['groups'];
      const anyMentionOff =
        groups !== null &&
        typeof groups === 'object' &&
        Object.values(groups as Record<string, unknown>).some(
          (group) =>
            group !== null &&
            typeof group === 'object' &&
            (group as Record<string, unknown>)['requireMention'] === false,
        );
      if (!anyMentionOff) {
        return 'Non-mention group messages require "Require Mention" to be off for at least one group, otherwise the group gate drops them.';
      }
      if (policy === 'keyword') {
        const triggers = config['keywordTriggers'];
        if (!Array.isArray(triggers) || triggers.length === 0) {
          return 'Keyword Triggered requires at least one keyword trigger.';
        }
      }
      return undefined;
    },
  },
  // Per-group/per-chat thread sessions by default: routing key is
  // channel:chatId, so every group / private chat gets its own shared session.
  // groupAllPolicy 'keyword'/'all' relies on this for shared group context;
  // without it, zero-config users would fragment group messages per sender
  // ('user' scope). Explicit sessionScope in config still wins (see
  // parseChannelConfig in packages/cli/src/commands/channel/config-utils.ts).
  //
  // 日本語
  // 既定ではグループ／チャット単位の thread セッション: ルーティングキーが channel:chatId なので、
  // 各グループ／プライベートチャットがそれぞれ 1 つの共有セッションを持つ。
  // groupAllPolicy 'keyword'/'all' はグループの文脈共有のためにこれを前提としている。
  // これが無いと、設定をしていないユーザーではグループのメッセージが送信者ごと（'user' スコープ）に
  // 分断されてしまう。config で明示した sessionScope は引き続き優先される
  // （packages/cli/src/commands/channel/config-utils.ts の parseChannelConfig を参照）。
  defaultSessionScope: 'thread',
  // 【補足】チャネル基盤がチャネルインスタンスを生成する際に呼ぶファクトリ関数。
  // bridge はエージェントとの橋渡し（ChannelAgentBridge。AcpBridge または DaemonChannelBridge）、
  // options は実行時オプション（ChannelBaseOptions）。
  createChannel: (name, config, bridge, options) =>
    new QQChannel(name, config, bridge, options),
};
