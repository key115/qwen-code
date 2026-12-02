import {
  MAX_POLL_INTERVAL_MS,
  PR_BINDING_ROLES,
} from '@qwen-code/channel-base';
import type { ChannelPlugin } from '@qwen-code/channel-base';
import {
  GithubChannel,
  validateBoundSessionConfig,
  validateRepoFilterConfig,
  PR_NOTIFICATION_REASONS,
  PR_WATCH_EVENTS,
  REPO_FILTER_MODES,
} from './GithubAdapter.js';

// 【補足】このファイルの役割: パッケージ @qwen-code/channel-github のエントリポイント（公開 API）。
// 1. GitHub チャネルのプラグイン定義 `plugin`（ChannelPlugin）を export する。
//    packages/cli/src/commands/channel/channel-registry.ts が動的 import('@qwen-code/channel-github')
//    で読み込み、channelType 'github' としてレジストリに登録する。
// 2. `plugin.management` は設定画面（管理 UI）向けのメタデータ: 各設定項目のラベル・種別・説明・
//    選択肢と、設定全体の検証関数 validateConfig を持つ。
// 3. マネージド（managed）版アダプター（ManagedGithubAdapter）と本番用依存の生成関数
//    createManagedGithubDeps も再 export する（packages/cli/src/commands/channel/managed-github.ts が利用）。
// レガシー版の本体は ./GithubAdapter.ts の GithubChannel。

/**
 * One-line meaning of each unqualified boundSessionActions key, shown by
 * management UIs next to the key and in the add picker. Role-qualified
 * keys reuse their base event's description; the role's job is named by
 * the picker group header instead.
 *
 * 日本語
 * ロール修飾なしの各 boundSessionActions キーの 1 行説明。管理 UI でキーの横と追加ピッカーに表示する。
 * ロール修飾付きのキー（例: review:mention）は元のイベントの説明を流用し、ロールの役割は
 * ピッカーのグループ見出しで示す。
 *
 * 【補足】Record<string, string> は Java の Map<String, String> に近いが、実体は普通の
 * オブジェクトリテラル。'watch:*' キーは非推奨で、デーモン側設定 serve.sessionPrWatch に移行済み。
 */
const BOUND_ACTION_DESCRIPTIONS: Record<string, string> = {
  default: 'Fallback template for any event without a more specific key',
  'watch:ci_failure': 'Deprecated (use serve.sessionPrWatch): checks turn red',
  'watch:merge_conflict':
    'Deprecated (use serve.sessionPrWatch): merge conflict',
  'watch:head_change': 'Deprecated (use serve.sessionPrWatch): head changes',
  'watch:state_change':
    'Deprecated (use serve.sessionPrWatch): merged or closed',
  mention: 'You are @mentioned in a comment',
  review_requested: 'A review is requested from you',
  assign: 'You are assigned to the PR',
  author: 'Activity on a PR you authored',
  comment: 'A new comment on a subscribed PR',
  ci_activity: 'CI activity on a subscribed PR',
  manual: 'You subscribed to the PR manually',
  state_change: 'The PR is closed or merged',
  subscribed: 'Activity on a PR you subscribed to',
  team_mention: 'A team you belong to is @mentioned',
  security_alert: 'A security alert on the repository',
  approval_requested: 'Approval is requested from you',
  invitation: 'You are invited to collaborate',
  member_feature_requested: 'A member feature request notification',
  security_advisory_credit: 'You are credited in a security advisory',
};

/**
 * The boundSessionActions key options offered by management UIs: the
 * fallback, every event class, and each role-qualified spelling — built
 * from the same constants the validator enforces so the three cannot
 * drift (the PR_WATCH_EVENTS pattern, R2-18). `group` buckets the picker
 * by binding role; `description` explains each key.
 *
 * 日本語
 * 管理 UI が提示する boundSessionActions のキー候補: フォールバック（default）、すべての
 * イベント種別、そしてロール修飾付きの各表記。バリデーターが強制するのと同じ定数から組み立てる
 * ことで、3 者（説明・UI の選択肢・バリデーター）がずれないようにしている（PR_WATCH_EVENTS と同じ
 * パターン、R2-18）。`group` はピッカーをバインディングロールごとに分け、`description` は各キーを説明する。
 *
 * 【補足】BOUND_ACTION_BASE_OPTIONS はロールなしの基本候補。スプレッド構文 `...` で配列を展開して連結し、
 * `.map()` で { value, label, description } に変換している。
 */
const BOUND_ACTION_BASE_OPTIONS = [
  'default',
  ...PR_WATCH_EVENTS.map((event) => `watch:${event}`),
  ...PR_NOTIFICATION_REASONS,
].map((value) => ({
  value,
  label: value,
  description: BOUND_ACTION_DESCRIPTIONS[value],
}));

// 【補足】最終的なキー候補一覧: ロールなしの基本候補（group: 'any'）に加え、
// PR_BINDING_ROLES（'review' | 'verify' | 'fix'）× 基本候補の全組み合わせ（例: 'fix:ci_activity'）を
// flatMap で生成する（flatMap は map の結果の配列を 1 段平坦化する。Java の Stream.flatMap に相当）。
const BOUND_ACTION_KEY_OPTIONS = [
  ...BOUND_ACTION_BASE_OPTIONS.map((option) => ({ ...option, group: 'any' })),
  ...PR_BINDING_ROLES.flatMap((role) =>
    BOUND_ACTION_BASE_OPTIONS.map((option) => ({
      value: `${role}:${option.value}`,
      label: `${role}:${option.value}`,
      description: option.description,
      group: role,
    })),
  ),
];

export { GithubChannel };

export {
  ManagedGithubAdapter,
  githubSettings,
} from './managed-github-adapter.js';
export type {
  GithubCiObservation,
  GithubPrWatchBinding,
  GithubPrWatchControlPlane,
  GithubPullObservation,
  GithubReplyContext,
  GithubSettings,
  ManagedGithubAdapterDeps,
  ManagedGithubAdapterOptions,
  ManagedGithubClient,
} from './managed-github-adapter.js';
export type {
  ManagedGithubCiAggregate,
  ManagedGithubPrTransition,
} from './managed-state.js';
export { createManagedGithubDeps } from './managed-github-deps.js';

// 【補足】GitHub チャネルのプラグイン定義。チャネルレジストリが channelType をキーに登録し、
// 設定に従って createChannel() でアダプター（GithubChannel）を生成する。
// - envResolvableConfigFields: 値に環境変数参照を書ける項目（baseUrl。token は各 field の envResolvable で指定）。
// - defaultSessionScope 'chat_thread': 既定ではチャット（＋スレッド）単位、つまり送信者に関係なく
//   同じ PR/Issue の会話を 1 つのセッションにまとめる（SessionRouter.ts の routingKey() 参照）。
// - management.fields: 管理 UI の設定フォーム定義。kind は入力部品の種類（secret はマスク表示、
//   record はキー → テンプレートの辞書など）。
export const plugin: ChannelPlugin = {
  channelType: 'github',
  displayName: 'GitHub',
  envResolvableConfigFields: ['baseUrl'],
  defaultSessionScope: 'chat_thread',
  management: {
    fields: [
      {
        key: 'token',
        label: 'Personal Access Token',
        kind: 'secret',
        envResolvable: true,
        description:
          'Optional classic PAT with "notifications" scope. Overrides local gh authentication',
      },
      {
        key: 'useLocalGh',
        label: 'Use Local GitHub CLI Authentication',
        kind: 'boolean',
        description:
          'Reuse the daemon host GitHub CLI login when no token is configured',
      },
      {
        key: 'baseUrl',
        label: 'Base URL',
        kind: 'string',
        envResolvable: true,
        description:
          'GitHub Enterprise API root (e.g. https://ghe.example.com/api/v3). Leave empty for github.com',
      },
      {
        key: 'pollInterval',
        label: 'Poll Interval (ms)',
        kind: 'number',
        exclusiveMinimum: 0,
        maximum: MAX_POLL_INTERVAL_MS,
        default: '60000',
        description:
          "How often to poll the notifications API, in ms. Kept between 1 and 86400000 (one day): a smaller positive value is raised to 1. Leave empty for 60000. A steady-state poll is raised to the endpoint's X-Poll-Interval when that is larger, which paces the PR watch too; at the 60000 default the header is also 60s, so nothing changes",
      },
      {
        key: 'groupPolicy',
        label: 'Group Policy',
        kind: 'enum',
        required: true,
        description:
          'Must be "Open", "Allowlist", or "Pairing" for notifications to flow',
        default: 'open',
        options: [
          { value: 'open', label: 'Open' },
          { value: 'allowlist', label: 'Allowlist' },
          { value: 'pairing', label: 'Pairing' },
          { value: 'disabled', label: 'Disabled' },
        ],
      },
      {
        key: 'reasonFilter',
        label: 'Reason Filter',
        kind: 'string-list',
        description:
          'Optional. Only notifications with a selected reason are processed. ' +
          'Leave every reason unselected to process all of them.',
        // Built from the adapter's exported vocabulary so the UI options
        // can never drift from the boundSessionActions key validator.
        // （アダプターが export する語彙から組み立てるので、UI の選択肢が
        // boundSessionActions キーのバリデーターとずれることはない。）
        options: PR_NOTIFICATION_REASONS.map((value) => ({
          value,
          label: value,
        })),
      },
      {
        key: 'repoFilterMode',
        label: 'Repository Filter',
        kind: 'enum',
        default: 'off',
        description:
          'Filter incoming notifications by repository: allowlist processes only the listed repositories, blocklist processes all except the listed ones. Notifications about PRs bound to a session are filtered too; only their PR state watch events bypass the filter.',
        // Built from the adapter's exported vocabulary so the UI options
        // cannot drift from the validator (the PR_WATCH_EVENTS pattern).
        // （アダプターが export する語彙から組み立てるので、UI の選択肢がバリデーターと
        // ずれない（PR_WATCH_EVENTS と同じパターン）。）
        options: REPO_FILTER_MODES.map((value) => ({ value, label: value })),
      },
      {
        key: 'repoFilter',
        label: 'Filtered Repositories',
        kind: 'string-list',
        description:
          'Comma-separated owner/repo repository names used by the repository filter. Requires Repository Filter to be set to allowlist or blocklist.',
      },
      {
        key: 'deliverToBoundSessions',
        label: 'Deliver To PR-Bound Sessions',
        kind: 'boolean',
        description:
          'Deliver events for PRs bound to a live session into that session as a prompt, instead of a channel-owned session. Requires a daemon-managed channel.',
        default: 'false',
      },
      {
        key: 'requireBoundWatch',
        label: 'Require Active Watch For Review/Verify Sessions',
        kind: 'boolean',
        description:
          'Only deliver events to review/verify bound sessions while they hold an active watch on that PR (an /autofix-pr watch or /verify-pr --watch). One-shot /review and /verify-pr sessions stay bound but receive nothing; events with no eligible session retire privately instead of a public reply. Requires Deliver To PR-Bound Sessions. Unknown watch state (detection failure) keeps delivering.',
        default: 'false',
      },
      {
        key: 'prCommentWatch',
        label: 'PR Comment Watch',
        kind: 'boolean',
        description:
          'Poll conversation and inline review comments on bound PRs and deliver each new one to every bound session that did not post it (including comments by the same GitHub account used by another session/agent). Requires Deliver To PR-Bound Sessions. Enabled by default; set false to disable.',
        default: 'true',
      },
      {
        key: 'prWatchEvents',
        label: 'PR Watch Events (Deprecated)',
        kind: 'string-list',
        description:
          'Deprecated. The daemon now detects PR-state transitions: configure serve.sessionPrWatch in the daemon settings. This channel no longer watches bound PRs. For one minor release the key is accepted and read as a per-host alias when that setting is unset, for PRs on this channel’s web host; read only while Deliver To PR-Bound Sessions is on.',
        // Built from the adapter's exported vocabulary so the UI options can
        // never drift from the alias vocabulary (R2-18).
        // （アダプターが export する語彙から組み立てるので、UI の選択肢が
        // 別名（alias）として受け付ける語彙とずれない（R2-18）。）
        options: PR_WATCH_EVENTS.map((value) => ({ value, label: value })),
      },
      {
        key: 'boundSessionActions',
        label: 'Bound Session Actions',
        kind: 'record',
        description:
          'Optional. Instruction templates delivered to PR-bound sessions. Pick an event key below; a role prefix (review:, verify:, fix:) targets that binding role only. Requires Deliver To PR-Bound Sessions. Each role with a matching key gets its own delivery; roles without one skip the event. The watch:* keys are deprecated: configure serve.sessionPrWatch.actions for state transitions. Variables: %repo%, %pr%, %url%, %title%, %event%, %sender%, %role%; %% for a literal %. Leave empty for the default generic prompt.',
        options: BOUND_ACTION_KEY_OPTIONS,
      },
    ],
    // 【補足】設定全体の検証。問題があればエラーメッセージ文字列、なければ undefined を返す。
    // 1. token（空白除去後）も useLocalGh=true も無ければ認証手段が無いのでエラー。
    // 2. バウンドセッション関連設定 → リポジトリフィルター設定の順に検証し、最初のエラーを返す
    //    （`??` は左辺が null/undefined のときだけ右辺を評価する Null 合体演算子）。
    validateConfig: (config) => {
      const token =
        typeof config['token'] === 'string' ? config['token'].trim() : '';
      if (!token && config['useLocalGh'] !== true) {
        return 'Channel requires a token or local GitHub CLI authentication (useLocalGh).';
      }
      return (
        validateBoundSessionConfig(config, 'github') ??
        validateRepoFilterConfig(config, 'github')
      );
    },
  },
  createChannel: (name, config, bridge, options) =>
    new GithubChannel(name, config, bridge, options),
};
