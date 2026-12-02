/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネル編集ダイアログの「状態ロジック」（React に依存しない純粋関数群）。
// - createChannelEditorDraft: デーモンの既存設定（DaemonChannelInstanceSnapshot）とフィールド定義
//   （DaemonChannelTypeDescriptor）から、フォーム用の下書き（ChannelEditorDraft、値はほぼ文字列）を作る。
// - validateChannelEditorDraft: 下書きを検証し、フィールドキー → エラーコードのマップを返す。
// - buildChannelUpsertRequest: 下書きをデーモンの保存 API 用リクエスト（DaemonChannelUpsertRequest）に変換する。
// 主な呼び出し元は ./ChannelEditorDialog.tsx。テストは channel-editor-state.test.ts と
// channel-editor-parity.test.ts（デーモン側の検証との整合性）。
// GitHub / GitLab（リポジトリ専用）と Email（DM 専用）向けの特別扱いが多いのが特徴。
import type {
  DaemonChannelConfigFieldDescriptor,
  DaemonChannelInstanceSnapshot,
  DaemonChannelSecretUpdate,
  DaemonChannelTypeDescriptor,
  DaemonChannelUpsertRequest,
} from '@qwen-code/sdk/daemon';
import {
  isPrivateOnlyChannelType,
  isRepositoryOnlyChannelType,
} from './channel-platform';

// 【補足】DM（1 対 1 メッセージ）の受け付けポリシー。disabled=拒否 / allowlist=許可リストのみ /
// pairing=ペアリング承認制 / open=誰でも。'' は「未設定（このフォームでは扱わない）」。
export type ChannelPrivatePolicy =
  | 'disabled'
  | 'allowlist'
  | 'pairing'
  | 'open'
  | '';
/** `groups["*"].senders`; `''` means the config leaves it unset. （`groups["*"].senders` に対応。`''` は設定で未指定の意味） */
export type ChannelGroupSenders = 'open' | 'allowlist' | '';

// 【補足】シークレット（トークン等）の下書き。operation は preserve（保存済みの値を維持）/ replace（value で置換）/
// clear（削除）。ブラウザには保存済みの値そのものは返らないため、値ではなく「操作」として扱う。
export interface ChannelSecretDraft {
  operation: DaemonChannelSecretUpdate['operation'];
  value?: string;
}

// 【補足】フォームの下書き全体。
// - values: 通常フィールドの値（boolean 以外は入力欄の文字列のまま。数値・リスト・JSON もここでは文字列）
// - secrets: シークレットフィールドの操作
// - privatePolicy / allowedGroupIds / groupSenders / groupAllowedUsers: 記述子に無い場合にフォームが補う
//   アクセス制御（groups["*"] など）の値。allowedGroupIds はカンマ区切り文字列
// - groupOverrides: リポジトリ（グループ）ごとの上書き設定（GitHub / GitLab 用）。キーは小文字のリポジトリ ID
export interface ChannelEditorDraft {
  name: string;
  values: Record<string, string | boolean>;
  secrets: Record<string, ChannelSecretDraft>;
  privatePolicy: ChannelPrivatePolicy;
  allowedGroupIds: string;
  groupSenders: ChannelGroupSenders;
  groupAllowedUsers: string;
  groupOverrides: Record<string, ChannelGroupOverrideDraft>;
}

/**
 * Per-repository settings. `''` means the key is absent, so the repository
 * inherits from `groups["*"]` and then from the built-in default.
 *
 * 日本語
 * リポジトリごとの設定。`''` はキーが存在しないことを意味し、そのリポジトリは `groups["*"]`、
 * さらに組み込みの既定値から継承する。
 */
export interface ChannelGroupOverrideDraft {
  requireMention: '' | 'true' | 'false';
  senders: '' | 'open' | 'allowlist';
  allowedUsers: string;
}

// 【補足】検証エラーコード。ChannelEditorDialog.tsx 側で各コードを表示文言（i18n）に変換する。
export type ChannelEditorValidationCode =
  | 'required'
  | 'credential'
  | 'duplicate'
  | 'invalid'
  | 'invalidGroupId'
  | 'invalidOption'
  | 'invalidRepoId'
  | 'repoFilterRequired'
  | 'conflictingRepoAliases'
  | 'invalidGroupEntry'
  | 'number'
  | 'outOfRange'
  | 'policy'
  | 'requiresBoundDeliveryForWatchGate';

export type ChannelEditorValidationErrors = Record<
  string,
  ChannelEditorValidationCode
>;

// 【補足】チャネル名などに使わせないキー。設定はオブジェクトのキーとして保存されるため、これらを許すと
// プロトタイプ汚染（prototype pollution）の原因になりうる。
const UNSAFE_OBJECT_KEYS = ['__proto__', 'constructor', 'prototype'];

/** Access fields that only gate direct messages, which repository-only channels never receive. （DM だけを制御するアクセス設定フィールド。リポジトリ専用チャネルは DM を受け取らない） */
export const PRIVATE_ONLY_FIELD_KEYS = new Set([
  'privatePolicy',
  'allowedUsers',
]);

/**
 * The mirror set: access fields that only gate group traffic, which
 * private-only channels never receive. `operators` stays out — it governs
 * shared sessions, which a private-only channel can still have under
 * `chat_thread` or `single`.
 *
 * 日本語
 * 対になる集合: グループ通信だけを制御するアクセス設定フィールド。DM 専用チャネルはグループ通信を受け取らない。
 * `operators` は含めない — これは共有セッションを統治する設定であり、DM 専用チャネルでも
 * `chat_thread` や `single` スコープでは共有セッションを持ちうるため。
 */
export const GROUP_ONLY_FIELD_KEYS = new Set(['groupPolicy']);

const REPOSITORY_FULL_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// GitLab project paths nest subgroups (group/subgroup/project); GitHub
// repositories are exactly owner/repo. The runtime matches arbitrary group
// keys, so this shape is a usability guard keyed on the channel, not a
// security boundary.
// GitLab のプロジェクトパスはサブグループを入れ子にできる（group/subgroup/project）が、GitHub のリポジトリは
// ちょうど owner/repo。ランタイムは任意のグループキーと照合するので、この形はチャネル種別ごとの使い勝手のための
// ガードであって、セキュリティ境界ではない。
const GITLAB_PROJECT_PATH_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/;

function repositoryIdPattern(type: unknown): RegExp {
  return type === 'gitlab' ? GITLAB_PROJECT_PATH_RE : REPOSITORY_FULL_NAME_RE;
}

/**
 * Canonical repository IDs the allowlist currently names, in typing order.
 * Entries that do not match the channel's repository shape are left out: the
 * save path rejects them, and a row for a half-typed repository would only
 * flicker.
 *
 * 日本語
 * 許可リストが現在挙げている正規形のリポジトリ ID を、入力順で返す。チャネルのリポジトリ形式に合わない
 * 項目は除外する: 保存時に拒否されるうえ、入力途中のリポジトリの行を出してもちらつくだけだから。
 * 【補足】ChannelEditorDialog.tsx でリポジトリごとの上書き設定の行を並べるのに使われる。
 */
export function repositoryAllowlistIds(value: string, type: unknown): string[] {
  const pattern = repositoryIdPattern(type);
  return [...new Set(toList(value.toLowerCase()))].filter((id) =>
    pattern.test(id),
  );
}

/** Whether the repository event filter processes a list at all. （リポジトリのイベントフィルターがリストを使うモードかどうか） */
export function isRepoFilterActive(mode: unknown): boolean {
  return mode === 'allowlist' || mode === 'blocklist';
}

// 【補足】GitHub の Web URL（https://<host>/<owner>/<repo>[.git][/...|?...|#...]）から owner と repo を取り出す。
// `+?` は最短一致で、末尾の `.git` を repo 名に含めないため。
const GITHUB_REPOSITORY_URL_RE =
  /^https?:\/\/[^/]+\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:[/?#].*)?$/;

/**
 * GitHub areas whose two-segment URLs look like `owner/repo` but are not
 * repositories. Shortening one would silently filter a nonexistent
 * repository — fatal under an allowlist — so these URLs pass through
 * unchanged and validation rejects them by name instead.
 *
 * Best-effort by construction: a denylist of GitHub's top-level paths cannot
 * be complete, and a future GitHub area can reintroduce the hazard until it
 * is added here. The enumerated test over this set keeps every listed root
 * rejected; the residual risk is documented in the design doc.
 *
 * Exported so the test can enumerate every member instead of sampling a few.
 *
 * 日本語
 * 2 セグメントの URL が `owner/repo` のように見えるが、リポジトリではない GitHub の領域。これを短縮すると
 * 存在しないリポジトリで黙ってフィルターすることになり — 許可リストでは致命的 — なので、これらの URL は
 * 変換せずに素通しし、検証で名指しして拒否する。
 *
 * 本質的にベストエフォート: GitHub のトップレベルパスの拒否リストは完全にはなりえず、将来 GitHub に新しい領域が
 * できれば、ここに追加されるまで同じ危険が再発しうる。この集合を列挙するテストで、記載したルートがすべて拒否される
 * ことを保っている。残るリスクは設計ドキュメントに記載されている。
 *
 * テストで数個を抜き取るのではなく全メンバーを列挙できるよう export している。
 */
export const GITHUB_RESERVED_URL_PATHS = new Set([
  'about',
  'account',
  'accounts',
  'advisories',
  'apps',
  'codespaces',
  'collections',
  'contact',
  'copilot',
  'customer-stories',
  'discussions',
  'enterprise',
  'enterprises',
  'events',
  'explore',
  'features',
  'followers',
  'following',
  'issues',
  'join',
  'login',
  'logout',
  'marketplace',
  'mobile',
  'new',
  'notifications',
  'orgs',
  'organizations',
  'password_reset',
  'premium-support',
  'pricing',
  'pulls',
  'readme',
  'search',
  'security',
  'sessions',
  'settings',
  'signup',
  'site',
  'sponsors',
  'stars',
  'team',
  'topics',
  'trending',
  'users',
  'watching',
]);

/**
 * The hosts whose two-segment paths may be repository URLs: github.com, plus
 * the channel's own GitHub Enterprise WEB host derived from baseUrl. Only the
 * web host qualifies: an `api.`-prefixed baseUrl host denotes the deployment's
 * API, so the stripped form is added and the raw API host is NOT (pasting a
 * REST URL like https://api.github.com/repos/octo/repo must not shorten to
 * `repos/octo`). The baseUrl's own API path prefix (e.g. /api/v3) is returned
 * alongside so REST-shaped paths on a shared web+API host are excluded too.
 * Any other host — gist.github.com, gitlab.com, an arbitrary site — passes
 * through unchanged for validation to reject.
 *
 * 日本語
 * 2 セグメントのパスがリポジトリ URL でありうるホスト: github.com と、baseUrl から導いたこのチャネル自身の
 * GitHub Enterprise の Web ホスト。対象は Web ホストのみ: `api.` で始まる baseUrl のホストはデプロイの API を
 * 指すので、`api.` を除いた形を追加し、生の API ホストは追加しない（https://api.github.com/repos/octo/repo の
 * ような REST URL を貼ったときに `repos/octo` に短縮してはならない）。baseUrl 自身の API パス接頭辞
 * （例: /api/v3）も併せて返し、Web と API が同居するホスト上の REST 形のパスも除外できるようにする。
 * それ以外のホスト — gist.github.com、gitlab.com、任意のサイト — は変換されずに素通しされ、検証で拒否される。
 */
function repositoryUrlContext(baseUrl: string): {
  hosts: Set<string>;
  apiPath: string;
} {
  const hosts = new Set(['github.com', 'www.github.com']);
  let apiPath = '';
  const trimmed = baseUrl.trim();
  if (trimmed) {
    try {
      const url = new URL(trimmed);
      const host = url.hostname.toLowerCase();
      hosts.add(host.startsWith('api.') ? host.slice(4) : host);
      const path = url.pathname.replace(/\/+$/, '').toLowerCase();
      if (path) apiPath = path;
    } catch {
      // A malformed baseUrl is its own field's validation error; only
      // github.com remains shortenable here.
      // 不正な baseUrl はそのフィールド自身の検証エラーになる。ここでは github.com だけが短縮対象として残る。
    }
  }
  return { hosts, apiPath };
}

/**
 * Canonicalize the repository filter input: lowercase, deduplicate, strip
 * trailing sentence punctuation a paste can carry (`.`, `)`, …), and shorten
 * GitHub web URLs (repository, PR, or issue pages, with an optional `.git`,
 * trailing path, query, or fragment) to `owner/repo` — only when the URL's
 * host is the channel's own GitHub web host and its path is not the baseUrl's
 * API prefix. Entries that are not repository URLs on that host pass through
 * unchanged so validation can name them. Shared by the validator and the save
 * path so the two cannot disagree.
 *
 * 日本語
 * リポジトリフィルターの入力を正規化する: 小文字化、重複除去、貼り付けで付きがちな文末の句読点（`.`、`)` など）の
 * 除去、そして GitHub の Web URL（リポジトリ・PR・Issue のページ。任意で `.git`、後続パス、クエリ、フラグメント付き）
 * を `owner/repo` に短縮する — ただし URL のホストがこのチャネル自身の GitHub Web ホストで、パスが baseUrl の
 * API 接頭辞でない場合に限る。そのホスト上のリポジトリ URL でない項目は、検証で名指しできるよう変換せずに素通しする。
 * 検証と保存の両方で共用し、両者の判断が食い違わないようにしている。
 * 【補足】例: "https://github.com/Octo/Repo/pull/1." → "octo/repo"。戻り値はカンマ + 空白区切りの文字列。
 */
export function normalizeRepositoryFilterInput(
  value: string,
  baseUrl = '',
): string {
  const { hosts, apiPath } = repositoryUrlContext(baseUrl);
  const entries = toList(value)
    .map((raw) => raw.replace(/[.,;:!?)\]]+$/, ''))
    .filter(Boolean)
    .map((entry) => {
      const match = GITHUB_REPOSITORY_URL_RE.exec(entry);
      let url: URL | undefined;
      if (match) {
        try {
          url = new URL(entry);
        } catch {
          url = undefined;
        }
      }
      const onApiPath =
        url !== undefined &&
        apiPath !== '' &&
        url.pathname.toLowerCase().startsWith(`${apiPath}/`);
      const shortened =
        match &&
        url !== undefined &&
        hosts.has(url.hostname.toLowerCase()) &&
        !onApiPath &&
        !GITHUB_RESERVED_URL_PATHS.has(match[1].toLowerCase())
          ? `${match[1]}/${match[2]}`
          : entry;
      return shortened.toLowerCase();
    });
  return [...new Set(entries)].join(', ');
}

// 【補足】カンマ区切りの入力文字列を、前後の空白を除いた空でない要素の配列に分割する。
export function toList(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * The one record rule, shared by validation, the save path, and the editor's
 * visibility/auto-open predicates: a JSON record holding at least one
 * non-empty string value. Returns the filtered record so the save path and
 * the boolean readers cannot drift apart.
 *
 * 日本語
 * 唯一のレコード判定ルール。検証・保存・エディターの表示／自動展開の判定で共有する: 空でない文字列値を少なくとも
 * 1 つ持つ JSON レコード（オブジェクト）であること。フィルター後のレコードを返すので、保存処理と真偽値で読む側の
 * 判断がずれることがない。
 * 【補足】JSON として不正・オブジェクトでない・有効な値が 0 件、のいずれでも undefined を返す。
 */
export function parseRouteRecord(
  value: string,
): Record<string, string> | undefined {
  if (!value.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isRecord(parsed)) return undefined;
    const filtered = Object.fromEntries(
      Object.entries(parsed).filter(
        ([, entry]) => typeof entry === 'string' && entry.trim(),
      ),
    );
    return Object.keys(filtered).length > 0
      ? (filtered as Record<string, string>)
      : undefined;
  } catch {
    return undefined;
  }
}

// 【補足】以下は小さな判定・読み取りヘルパー。
// - recordHasRoute: レコード型フィールドに有効なルートが 1 つ以上あるか
// - hasDescriptorPrivatePolicy / hasDescriptorGroupPolicy: チャネル種別の記述子自身が DM / グループのポリシー
//   フィールドを宣言しているか（宣言していればフォーム共通の補助入力ではなく、その記述子フィールドを使う）
// - isRecord: 配列・null を除くプレーンオブジェクトかを判定する型ガード
// - configuredGroupIds / wildcardGroup / configuredGroupSenders / configuredGroupAllowedUsers:
//   既存設定の `groups`（キー '*' はワイルドカード＝全グループ共通設定）から下書き用の値を読み出す
export function recordHasRoute(value: string): boolean {
  return parseRouteRecord(value) !== undefined;
}

export function hasDescriptorPrivatePolicy(
  descriptor: DaemonChannelTypeDescriptor,
): boolean {
  return descriptor.fields.some((f) => f.key === 'privatePolicy');
}

export function hasDescriptorGroupPolicy(
  descriptor: DaemonChannelTypeDescriptor,
): boolean {
  return descriptor.fields.some((f) => f.key === 'groupPolicy');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function configuredGroupIds(instance?: DaemonChannelInstanceSnapshot): string {
  const groups = instance?.config['groups'];
  if (!isRecord(groups)) return '';
  return Object.keys(groups)
    .filter((groupId) => groupId !== '*')
    .join(', ');
}

function wildcardGroup(
  instance?: DaemonChannelInstanceSnapshot,
): Record<string, unknown> {
  const groups = instance?.config['groups'];
  return isRecord(groups) && isRecord(groups['*']) ? groups['*'] : {};
}

function configuredGroupSenders(
  instance?: DaemonChannelInstanceSnapshot,
): ChannelGroupSenders {
  const senders = wildcardGroup(instance)['senders'];
  return senders === 'open' || senders === 'allowlist' ? senders : '';
}

function configuredGroupAllowedUsers(
  instance?: DaemonChannelInstanceSnapshot,
): string {
  const users = wildcardGroup(instance)['allowedUsers'];
  return Array.isArray(users)
    ? users.filter((user) => typeof user === 'string').join(', ')
    : '';
}

export function defaultGroupSenders(): Exclude<ChannelGroupSenders, ''> {
  return 'open';
}

// 【補足】既存設定の DM ポリシーを読む。新しい privatePolicy キーが無ければ、旧形式の設定キーから導出する
// （dmPolicy が 'disabled' なら disabled、それ以外は senderPolicy、さらに無ければ 'allowlist'）。後方互換のため。
export function configuredPrivatePolicy(
  instance?: DaemonChannelInstanceSnapshot,
): string {
  return String(
    instance?.config['privatePolicy'] ??
      (instance?.config['dmPolicy'] === 'disabled'
        ? 'disabled'
        : (instance?.config['senderPolicy'] ?? 'allowlist')),
  );
}

// 【補足】フィールド 1 つの初期値（下書きに入れる値）を、フィールド種別（kind）ごとに既存設定から作る。
// boolean はそのまま、number / string-list / record は入力欄用の文字列に変換する。enum は種別・キーごとの
// 既定値の扱いが複雑（下のコメント参照）。既存インスタンスがある場合と新規作成の場合で既定値が異なる点に注意。
function initialFieldValue(
  field: DaemonChannelConfigFieldDescriptor,
  instance?: DaemonChannelInstanceSnapshot,
): string | boolean {
  const value = instance?.config[field.key];
  if (field.kind === 'boolean') {
    // Honour the declared default when the key is absent so a default-on field
    // (prCommentWatch) is not silently saved as false by every UI edit. An
    // explicit stored boolean — including false — is preserved verbatim.
    // キーが無いときは宣言された既定値に従う。そうしないと既定 ON のフィールド（prCommentWatch）が UI での編集のたびに
    // 黙って false で保存されてしまう。明示的に保存された boolean は — false も含めて — そのまま維持する。
    return typeof value === 'boolean' ? value : field.default === 'true';
  }
  if (field.kind === 'number') {
    return typeof value === 'number' ? String(value) : '';
  }
  if (field.kind === 'string-list') {
    return Array.isArray(value) ? value.join(', ') : '';
  }
  if (field.kind === 'record') {
    if (isRecord(value)) {
      return JSON.stringify(value);
    }
    return '';
  }
  if (field.kind === 'enum') {
    if (typeof value === 'string' && value) return value;
    // A multiSession channel only supports scope 'user' (the store resolves it
    // the same way when the field is absent). Pre-filling the plugin's
    // non-user default here would submit that default verbatim and the store
    // would reject every save of an existing multiSession instance.
    // multiSession のチャネルはスコープ 'user' しかサポートしない（フィールドが無い場合ストアも同様に解決する）。
    // ここでプラグインの user 以外の既定値を事前入力すると、それがそのまま送信され、既存の multiSession
    // インスタンスの保存がすべてストアに拒否されてしまう。
    if (
      field.key === 'sessionScope' &&
      instance?.config['multiSession'] === true
    ) {
      return 'user';
    }
    // 【補足】既存インスタンスで値が未保存の enum は、記述子の既定値ではなく「ランタイムが実際に使っている値」を
    // 表示する（例: groupPolicy 未設定 = disabled）。新規作成時のみ記述子の既定値を使う。
    if (instance) {
      if (field.key === 'privatePolicy')
        return configuredPrivatePolicy(instance);
      if (field.key === 'groupPolicy') return 'disabled';
      if (field.key === 'repoFilterMode') return 'off';
      if (field.key === 'outputMode') return field.default ?? '';
      if (field.key === 'dmPolicy') return 'open';
      if (field.key !== 'sessionScope') return '';
    }
    // 【補足】sessionScope の既定が 'thread' の場合、新規作成では 'chat_thread'（無ければ thread 以外の最初の選択肢）
    // を優先して提示する。既存インスタンスでは保存時の既定どおり 'thread' を表示する。
    if (field.key === 'sessionScope' && field.default === 'thread') {
      if (instance) return 'thread';
      return (
        field.options?.find((option) => option.value === 'chat_thread')
          ?.value ??
        field.options?.find((option) => option.value !== 'thread')?.value ??
        field.default
      );
    }
    return field.default ?? field.options?.[0]?.value ?? '';
  }
  return typeof value === 'string' ? value : '';
}

/**
 * Read one repository's overrides. Shared by the draft seed and the save path:
 * the save compares against this same reading, so a field the operator never
 * touched keeps its stored key verbatim — including shapes the form cannot
 * express, such as an empty allowlist or a list with no policy beside it.
 *
 * 日本語
 * リポジトリ 1 つ分の上書き設定を読む。下書きの初期化と保存処理で共用する: 保存時はこの同じ読み取り結果と比較する
 * ので、操作者が触っていないフィールドは保存済みのキーがそのまま維持される — 空の許可リストや、ポリシー無しの
 * リストのように、フォームでは表現できない形も含めて。
 */
function readGroupOverride(
  group: Record<string, unknown>,
): ChannelGroupOverrideDraft {
  const requireMention = group['requireMention'];
  const senders = group['senders'];
  const users = group['allowedUsers'];
  return {
    requireMention:
      typeof requireMention === 'boolean'
        ? requireMention
          ? 'true'
          : 'false'
        : '',
    senders: senders === 'open' || senders === 'allowlist' ? senders : '',
    allowedUsers: Array.isArray(users)
      ? users
          .filter((user): user is string => typeof user === 'string')
          .join(', ')
      : '',
  };
}

function configuredGroupOverrides(
  instance?: DaemonChannelInstanceSnapshot,
): Record<string, ChannelGroupOverrideDraft> {
  const groups = instance?.config['groups'];
  if (!isRecord(groups)) return {};
  // fromEntries defines own properties, so a hand-written `__proto__` group key
  // in settings.json becomes an ordinary entry instead of reassigning the
  // prototype of the map every row is looked up in.
  // fromEntries は自身のプロパティとして定義するので、settings.json に手書きされた `__proto__` というグループキーも
  // 普通の項目になり、各行の参照先マップのプロトタイプを差し替えてしまうことはない。
  return Object.fromEntries(
    Object.entries(groups)
      .filter(
        (entry): entry is [string, Record<string, unknown>] =>
          entry[0] !== '*' && isRecord(entry[1]),
      )
      .map(([groupId, group]) => [
        groupId.toLowerCase(),
        readGroupOverride(group),
      ]),
  );
}

// 【補足】編集ダイアログを開いたときの下書きを作る（instance が undefined なら新規作成）。
// 1. 記述子の各フィールドについて初期値を作る（object 種別は対象外、DM 専用チャネルではグループ専用フィールドを除外）。
//    シークレットは保存済みなら preserve、未保存なら空の replace。
// 2. GitHub / GitLab で useLocalGh（ローカルの gh CLI 認証）が選ばれているのにトークンが保存済みなら、clear にする。
// 3. DM ポリシー・グループ設定・リポジトリごとの上書きを既存設定から読み出して組み立てる。
// ChannelEditorDialog.tsx から呼ばれる。
export function createChannelEditorDraft(
  descriptor: DaemonChannelTypeDescriptor,
  instance?: DaemonChannelInstanceSnapshot,
): ChannelEditorDraft {
  const values: Record<string, string | boolean> = {};
  const secrets: Record<string, ChannelSecretDraft> = {};
  const privateOnly = isPrivateOnlyChannelType(descriptor.type);
  for (const field of descriptor.fields) {
    if (field.kind === 'object') continue;
    if (privateOnly && GROUP_ONLY_FIELD_KEYS.has(field.key)) continue;
    if (field.kind === 'secret') {
      secrets[field.key] = instance?.secrets[field.key]?.present
        ? { operation: 'preserve' }
        : { operation: 'replace', value: '' };
      continue;
    }
    values[field.key] = initialFieldValue(field, instance);
  }
  const hasDescriptorPolicy = hasDescriptorPrivatePolicy(descriptor);
  const configuredPolicy = instance
    ? configuredPrivatePolicy(instance)
    : 'pairing';
  const repositoryOnly = isRepositoryOnlyChannelType(descriptor.type);
  if (
    repositoryOnly &&
    values['useLocalGh'] === true &&
    instance?.secrets['token']?.present
  ) {
    // A stored token outranks local gh auth, so keeping it would silently
    // defeat the authentication method this channel has selected.
    // 保存済みトークンはローカルの gh 認証より優先されるので、残しておくとこのチャネルが選んだ認証方式を
    // 黙って無効にしてしまう。
    secrets['token'] = { operation: 'clear' };
  }
  const configuredGroups = configuredGroupIds(instance);
  return {
    name: instance?.name ?? '',
    values,
    secrets,
    privatePolicy:
      descriptor.outboundOnly || hasDescriptorPolicy
        ? ''
        : ['disabled', 'allowlist', 'pairing', 'open'].includes(
              configuredPolicy,
            )
          ? (configuredPolicy as ChannelPrivatePolicy)
          : '',
    // Show repository IDs in the canonical lower-case form the editor writes,
    // so re-saving an older mixed-case allowlist migrates it instead of
    // rewriting the same spelling back.
    // リポジトリ ID はエディターが書き込む正規形（小文字）で表示する。こうすると、古い大文字小文字混在の許可リストを
    // 再保存したときに、同じ綴りを書き戻すのではなく正規形へ移行される。
    allowedGroupIds: repositoryOnly
      ? [...new Set(toList(configuredGroups.toLowerCase()))].join(', ')
      : configuredGroups,
    groupSenders: configuredGroupSenders(instance),
    groupAllowedUsers: configuredGroupAllowedUsers(instance),
    groupOverrides: repositoryOnly ? configuredGroupOverrides(instance) : {},
  };
}

// 【補足】必須チェック用: フィールドが「未入力」とみなされるか。シークレットは preserve なら入力済み、clear なら未入力、
// replace なら値の有無で判定。record は有効なルートの有無、文字列は空白除去後の長さで判定する。
function isMissingField(
  field: DaemonChannelConfigFieldDescriptor,
  draft: ChannelEditorDraft,
): boolean {
  if (field.kind === 'secret') {
    const secret = draft.secrets[field.key];
    if (secret?.operation === 'preserve') return false;
    if (secret?.operation === 'clear') return true;
    return !secret?.value?.trim();
  }
  const value = draft.values[field.key];
  if (field.kind === 'record') {
    return typeof value !== 'string' || !recordHasRoute(value);
  }
  return typeof value === 'string' ? value.trim().length === 0 : false;
}

// 【補足】下書きの検証。戻り値はフィールドキー → エラーコードのマップで、空オブジェクトなら保存可能。
// 主な検証項目:
// 1. チャネル名（必須・予約語 'all' や危険なキーの禁止・既存名との重複）
// 2. 各フィールドの必須・数値範囲・選択肢（string-list の options）
// 3. GitHub 固有: 認証手段（トークンかローカル gh）、bound 配信との依存関係、リポジトリフィルター
// 4. DM ポリシーの必須、グループ ID の安全性、GitHub / GitLab のリポジトリ ID 形式と別綴りの衝突
// デーモン側（ストア）の検証と同じ判断をするよう「Mirror ...」と書かれた箇所で揃えている。
// existingNames は他チャネルの名前一覧（readonly 配列）。instance は編集中の既存設定（新規なら undefined）。
export function validateChannelEditorDraft(
  descriptor: DaemonChannelTypeDescriptor,
  draft: ChannelEditorDraft,
  existingNames: readonly string[],
  instance?: DaemonChannelInstanceSnapshot,
): ChannelEditorValidationErrors {
  const errors: ChannelEditorValidationErrors = {};
  const name = draft.name.trim();
  if (!name) {
    errors['name'] = 'required';
  } else if (name === 'all' || UNSAFE_OBJECT_KEYS.includes(name)) {
    errors['name'] = 'invalid';
  } else if (existingNames.includes(name)) {
    errors['name'] = 'duplicate';
  }
  const privateOnly = isPrivateOnlyChannelType(descriptor.type);
  for (const field of descriptor.fields) {
    if (field.kind === 'object') continue;
    // The draft deliberately omits these, so the required-field check must not
    // ask the operator to fill in a control the editor never renders.
    // 下書きはこれらを意図的に省いているので、必須チェックで、エディターが描画すらしない入力欄の入力を
    // 操作者に求めてはならない。
    if (privateOnly && GROUP_ONLY_FIELD_KEYS.has(field.key)) continue;
    const draftValue = draft.values[field.key];
    if (field.required && isMissingField(field, draft)) {
      errors[field.key] = 'required';
    } else if (
      field.kind === 'number' &&
      typeof draftValue === 'string' &&
      draftValue.trim() !== ''
    ) {
      const parsed = Number(draftValue);
      // A stored value the runtime already tolerates must not block an
      // unrelated edit. The editor re-sends it verbatim and the store applies
      // the same unchanged-value tolerance, so rejecting it here would strand
      // the operator on a field they never touched.
      // ランタイムがすでに許容している保存済みの値で、無関係な編集を妨げてはならない。エディターはその値をそのまま
      // 再送し、ストアも同じ「値が変わっていなければ許容」のルールを適用するので、ここで拒否すると操作者は
      // 触ってもいないフィールドで足止めされてしまう。
      const unchanged =
        instance !== undefined &&
        typeof instance.config[field.key] === 'number' &&
        instance.config[field.key] === parsed;
      if (!Number.isFinite(parsed)) {
        errors[field.key] = 'number';
      } else if (
        !unchanged &&
        ((field.exclusiveMinimum !== undefined &&
          parsed <= field.exclusiveMinimum) ||
          (field.minimum !== undefined && parsed < field.minimum) ||
          (field.maximum !== undefined && parsed > field.maximum))
      ) {
        errors[field.key] = 'outOfRange';
      }
    } else if (field.kind === 'string-list' && field.options) {
      // prWatchEvents is deprecated: the daemon accepts any value and warns at
      // connect, so the editor must not block a save the daemon will take.
      // prWatchEvents は非推奨: デーモンは任意の値を受け付け、接続時に警告するだけなので、デーモンが受け入れる
      // 保存をエディターが妨げてはならない。
      if (field.key !== 'prWatchEvents' && typeof draftValue === 'string') {
        const allowed = new Set(field.options.map((option) => option.value));
        const invalid = draftValue
          .split(',')
          .map((token) => token.trim().toLowerCase())
          .filter((token) => token.length > 0)
          .some((token) => !allowed.has(token));
        if (invalid) {
          errors[field.key] = 'invalidOption';
        }
      }
    }
  }
  if (descriptor.type === 'github') {
    const tokenField = descriptor.fields.find((f) => f.key === 'token');
    const hasToken = tokenField ? !isMissingField(tokenField, draft) : false;
    if (!hasToken && draft.values['useLocalGh'] !== true) {
      errors['token'] = 'credential';
    }
    // Mirror validateBoundSessionConfig's remaining dependency. prWatchEvents
    // is deprecated and accepted without bound delivery, so it has no check.
    // validateBoundSessionConfig（デーモン側）に残っている依存関係を写す。prWatchEvents は非推奨で、bound 配信
    // （deliverToBoundSessions）無しでも受け付けられるので、チェックしない。
    if (
      draft.values['requireBoundWatch'] === true &&
      draft.values['deliverToBoundSessions'] !== true
    ) {
      // Own code: the copy names the watch gate, not the watch events, so a
      // shared message would point at a control this operator never touched.
      // 専用のエラーコードにする: 文言は watch イベントではなく watch ゲートを名指しするもので、共通メッセージに
      // すると操作者が触っていない設定を指してしまう。
      errors['requireBoundWatch'] = 'requiresBoundDeliveryForWatchGate';
    }
    // Mirror validateRepoFilterConfig: an active mode needs a non-empty list
    // of owner/repo entries. While the mode is off the list is ignored (and
    // hidden), matching the runtime's ignore-while-off rule, so a parked list
    // never strands a save on a field the operator cannot see.
    // validateRepoFilterConfig（デーモン側）を写す: 有効なモードでは owner/repo 形式の項目が 1 件以上必要。
    // モードが off の間はリストを無視し（非表示にもする）、ランタイムの「off の間は無視」ルールに合わせる。
    // これにより、退避中のリストが見えないフィールドで保存を妨げることはない。
    if (isRepoFilterActive(draft.values['repoFilterMode'])) {
      const normalized = normalizeRepositoryFilterInput(
        String(draft.values['repoFilter'] ?? ''),
        String(draft.values['baseUrl'] ?? ''),
      );
      if (!normalized) {
        errors['repoFilter'] = 'repoFilterRequired';
      } else if (
        toList(normalized).some((id) => !REPOSITORY_FULL_NAME_RE.test(id))
      ) {
        errors['repoFilter'] = 'invalidRepoId';
      }
    }
  }
  // 【補足】受信するチャネル（送信専用でない）で、リポジトリ専用でもなく、記述子が自前の DM ポリシー欄も
  // 持たないなら、フォーム共通の DM ポリシー選択が必須。
  if (
    !descriptor.outboundOnly &&
    !isRepositoryOnlyChannelType(descriptor.type) &&
    !draft.privatePolicy &&
    !hasDescriptorPrivatePolicy(descriptor)
  ) {
    errors['privatePolicy'] = 'policy';
  }
  if (
    String(draft.values['groupPolicy'] ?? '') === 'allowlist' &&
    splitList(draft.allowedGroupIds).some((groupId) =>
      UNSAFE_OBJECT_KEYS.includes(groupId),
    )
  ) {
    errors['allowedGroupIds'] = 'invalidGroupId';
  }
  if (
    isRepositoryOnlyChannelType(descriptor.type) &&
    String(draft.values['groupPolicy'] ?? '') === 'allowlist'
  ) {
    const pattern = repositoryIdPattern(descriptor.type);
    // A stored entry the runtime already tolerates must not block an unrelated
    // edit (same convention as the number-field branch above). This applies
    // only to GitLab, the newly admitted platform whose pre-existing allowlist
    // was never validated against the shape; GitHub keeps its strict check so
    // its behavior is unchanged. The draft lower-cases repository ids, so
    // compare against the stored keys case-insensitively.
    // ランタイムがすでに許容している保存済みの項目で、無関係な編集を妨げてはならない（上の数値フィールドの分岐と
    // 同じ約束事）。これは GitLab にだけ適用する。GitLab は新たに受け入れたプラットフォームで、既存の許可リストが
    // 形式に照らして検証されたことが無いため。GitHub は従来どおり厳密なチェックを保ち、挙動を変えない。
    // 下書きはリポジトリ ID を小文字化しているので、保存済みのキーとは大文字小文字を無視して比較する。
    const storedGroups = instance?.config['groups'];
    const storedIds = new Set(
      (isRecord(storedGroups) ? Object.keys(storedGroups) : [])
        .filter((id) => id !== '*')
        .map((id) => id.toLowerCase()),
    );
    if (
      splitList(draft.allowedGroupIds).some(
        (groupId) =>
          !pattern.test(groupId) &&
          !(
            descriptor.type === 'gitlab' && storedIds.has(groupId.toLowerCase())
          ),
      )
    ) {
      errors['allowedGroupIds'] = 'invalidRepoId';
    }
    if (hasConflictingRepositoryAliases(instance)) {
      // Collapsing these keys would keep only one of two different sender
      // policies, and the runtime prefers an exact key — so a no-op save could
      // widen access. Make the operator resolve it instead of choosing for them.
      // これらのキーを 1 つにまとめると、異なる 2 つの送信者ポリシーの片方しか残らず、しかもランタイムは完全一致の
      // キーを優先するので、何も変えない保存でもアクセスが広がりうる。勝手に選ばず、操作者に解決させる。
      errors['allowedGroupIds'] = 'conflictingRepoAliases';
    }
  }
  if (
    isRepositoryOnlyChannelType(descriptor.type) &&
    String(draft.values['groupPolicy'] ?? '') !== 'allowlist'
  ) {
    // Away from Allowlist the rows are hidden and the save path leaves an
    // ambiguous alias exactly as stored, so an edit made before switching would
    // be discarded while the dialog reports success and closes. Refuse it on the
    // policy field, which stays visible under every policy. An untouched switch
    // still saves: preserving both spellings is what the runtime resolved before.
    // 許可リスト（Allowlist）以外のポリシーではリポジトリの行は非表示で、保存処理は曖昧な別綴りを保存時のまま
    // 残す。そのため切り替え前に行った編集は、ダイアログが成功を報告して閉じる裏で捨てられてしまう。そこで、
    // どのポリシーでも表示されるポリシー欄でそれを拒否する。触っていない状態での切り替えは保存できる: 両方の綴りを
    // 残すのは、ランタイムがこれまで解決していたとおりの状態だからである。
    const groups = instance?.config['groups'];
    if (isRecord(groups)) {
      const initial = configuredGroupOverrides(instance);
      for (const id of conflictingRepositoryAliases(groups)) {
        const before = initial[id];
        const after = draft.groupOverrides[id];
        if (!before || !after) continue;
        if (
          before.requireMention !== after.requireMention ||
          before.senders !== after.senders ||
          before.allowedUsers !== after.allowedUsers
        ) {
          errors['groupPolicy'] = 'conflictingRepoAliases';
          break;
        }
      }
    }
  }
  if (isRepositoryOnlyChannelType(descriptor.type)) {
    if (invalidRepositoryGroupEntries(instance).length > 0) {
      // The store refuses a non-record group entry on every save, unchanged or
      // not, and no row in the form can represent it. Deleting it on the way
      // past would remove the exact key the runtime matches first and hand the
      // repository to a case-insensitive fallback, so refuse here with the
      // entry named instead of letting the daemon answer with a generic error.
      // ストアはオブジェクトでないグループ項目を、変更の有無に関わらず毎回の保存で拒否し、フォームのどの行も
      // それを表現できない。ついでに削除すると、ランタイムが最初に照合する完全一致のキーが消え、そのリポジトリが
      // 大文字小文字を無視するフォールバックに回されてしまう。そこで、デーモンに汎用エラーを返させるのではなく、
      // ここで項目を名指しして拒否する。
      errors['groupPolicy'] = 'invalidGroupEntry';
    }
  }
  return errors;
}

/**
 * Stored repository entries whose value is not an object. The form has no row
 * for them and the store rejects them on every save, so they have to be named
 * rather than silently dropped or passed through to a generic refusal.
 *
 * 日本語
 * 値がオブジェクトでない保存済みリポジトリ項目（のキー一覧）。フォームにはその行が無く、ストアは毎回の保存で
 * 拒否するので、黙って落としたり汎用的な拒否に回したりせず、名指しする必要がある。
 */
export function invalidRepositoryGroupEntries(
  instance?: DaemonChannelInstanceSnapshot,
): string[] {
  const groups = instance?.config['groups'];
  if (!isRecord(groups)) return [];
  return Object.entries(groups)
    .filter(([groupId, group]) => groupId !== '*' && !isRecord(group))
    .map(([groupId]) => groupId);
}

/**
 * Whether the stored allowlist holds two spellings of one repository that
 * carry different settings. GitHub treats them as the same repository, but
 * the runtime resolves an exact key first, so they are not interchangeable.
 *
 * 日本語
 * 保存済みの許可リストに、同じリポジトリの 2 つの綴り（大文字小文字違い）があり、それぞれ異なる設定を持っているか。
 * GitHub はそれらを同じリポジトリとして扱うが、ランタイムは完全一致のキーを先に解決するので、交換可能ではない。
 */
function hasConflictingRepositoryAliases(
  instance?: DaemonChannelInstanceSnapshot,
): boolean {
  const groups = instance?.config['groups'];
  if (!isRecord(groups)) return false;
  return conflictingRepositoryAliases(groups).size > 0;
}

/**
 * The lower-cased ids whose stored spellings disagree about settings. The draft
 * holds one entry per id, so it cannot say which spelling an edit was meant
 * for. Validation and the non-Allowlist save path consult this same set: the
 * first refuses the save, the second leaves both spellings alone.
 *
 * 日本語
 * 保存済みの綴り同士で設定が食い違っている、小文字化した ID の集合。下書きは ID ごとに 1 項目しか持たないので、
 * 編集がどちらの綴り向けだったかを表せない。検証と、許可リスト以外のポリシーでの保存処理がこの同じ集合を参照する:
 * 前者は保存を拒否し、後者は両方の綴りに手を付けない。
 * 【補足】実装: 小文字化したキーごとに canonicalGroupShape() の結果を Set に集め、2 種類以上あるキーを返す。
 */
function conflictingRepositoryAliases(
  groups: Record<string, unknown>,
): Set<string> {
  const shapes = new Map<string, Set<string>>();
  for (const [groupId, group] of Object.entries(groups)) {
    if (groupId === '*') continue;
    const key = groupId.toLowerCase();
    const shape = canonicalGroupShape(group);
    shapes.set(key, (shapes.get(key) ?? new Set<string>()).add(shape));
  }
  return new Set(
    [...shapes].filter(([, variants]) => variants.size > 1).map(([key]) => key),
  );
}

/**
 * Compare group settings by meaning, not by JSON text: key order carries no
 * meaning, and the only list a group holds is an allowlist, whose order does
 * not matter either. Comparing the raw text would report two identical
 * entries written in a different order as a conflict and block an unrelated
 * save.
 *
 * 日本語
 * グループ設定は JSON の文字列ではなく意味で比較する: キーの順序に意味は無く、グループが持つ唯一のリストは
 * 許可リストで、その順序も意味を持たない。生の文字列で比較すると、順序違いで書かれた同一の 2 項目を衝突と報告し、
 * 無関係な保存を妨げてしまう。
 * 【補足】キーをソートし、配列要素もソートしたうえで再帰的に JSON 化した「正規形」の文字列を返す。
 */
function canonicalGroupShape(value: unknown): string {
  if (Array.isArray(value)) {
    return JSON.stringify(value.map(canonicalGroupShape).sort());
  }
  if (isRecord(value)) {
    return JSON.stringify(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalGroupShape(value[key])]),
    );
  }
  return JSON.stringify(value ?? null);
}

// 【補足】下書きの 1 フィールドの値を、保存用の config オブジェクトへ型変換して書き込む（config を直接変更する）。
// boolean → true/false、number → Number、string-list → 配列、record → parseRouteRecord の結果、その他 → 文字列。
// 空入力はキーを削除（未設定に戻す）するが、明示的な空リスト `[]` は維持する（下のコメント参照）。
function assignField(
  config: Record<string, unknown>,
  field: DaemonChannelConfigFieldDescriptor,
  rawValue: string | boolean | undefined,
): void {
  if (field.kind === 'boolean') {
    config[field.key] = rawValue === true;
    return;
  }
  const value = typeof rawValue === 'string' ? rawValue.trim() : '';
  if (!value) {
    // An explicitly empty list can mean "nobody" (`operators: []`), which an
    // empty input cannot express; keep it rather than widen to "unset".
    // 明示的な空リストは「誰もいない」（`operators: []`）を意味しうるが、空の入力欄ではそれを表現できない。
    // 「未設定」に広げてしまわないよう、そのまま残す。
    const previous = config[field.key];
    if (
      field.kind === 'string-list' &&
      Array.isArray(previous) &&
      previous.length === 0
    ) {
      return;
    }
    delete config[field.key];
    return;
  }
  if (field.kind === 'number') {
    config[field.key] = Number(value);
  } else if (field.kind === 'string-list') {
    config[field.key] = value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  } else if (field.kind === 'record') {
    const filtered = parseRouteRecord(value);
    if (filtered) {
      config[field.key] = filtered;
    } else {
      delete config[field.key];
    }
  } else {
    config[field.key] = value;
  }
}

// 【補足】toList に重複除去を加えたもの。
function splitList(value: string): string[] {
  return [...new Set(toList(value))];
}

/**
 * Apply one repository's draft over its stored settings. Only a field that
 * differs from the stored reading is written, so an untouched repository keeps
 * every key it had — including ones this form does not model.
 *
 * Exported because the row's helper text must describe what this projection
 * writes, not what the draft happens to hold: deriving the copy from the draft
 * policy alone tells two deliberately-preserved stored shapes the opposite of
 * what the runtime does.
 *
 * 日本語
 * リポジトリ 1 つ分の下書きを、その保存済み設定の上に適用する。保存済みの読み取り結果と異なるフィールドだけを
 * 書き込むので、触っていないリポジトリは持っていたキーをすべて維持する — このフォームがモデル化していないキーも含めて。
 *
 * export しているのは、行の補足テキストが「下書きがたまたま持っている値」ではなく「この射影（projection）が
 * 書き込む内容」を説明しなければならないから: 下書きのポリシーだけから文言を導くと、意図的に維持された 2 つの
 * 保存済みの形について、ランタイムの実際の挙動と正反対のことを伝えてしまう。
 */
export function projectRepositoryGroup(
  stored: Record<string, unknown>,
  override: ChannelGroupOverrideDraft,
): Record<string, unknown> {
  const initial = readGroupOverride(stored);
  const group = { ...stored };
  if (override.requireMention !== initial.requireMention) {
    if (override.requireMention === '') delete group['requireMention'];
    else group['requireMention'] = override.requireMention === 'true';
  }
  const policyChanged = override.senders !== initial.senders;
  if (policyChanged) {
    if (override.senders === '') delete group['senders'];
    else group['senders'] = override.senders;
  }
  const users = splitList(override.allowedUsers);
  if (override.allowedUsers !== initial.allowedUsers) {
    // An explicit allowlist owns its list: empty means nobody, not "inherit".
    // 明示的な許可リストは自分のリストを持つ: 空は「継承」ではなく「誰もいない」を意味する。
    if (users.length > 0 || group['senders'] === 'allowlist') {
      group['allowedUsers'] = users;
    } else {
      delete group['allowedUsers'];
    }
  } else if (policyChanged) {
    // The policy moved while the text did not — the default state both of a
    // freshly added row and of a row being returned to inheritance. Both
    // directions have to write, or the row's copy describes something the save
    // did not do. Scoped to a changed policy: a row that already stored the
    // policy keeps its members, so an untouched save stays a no-op.
    // テキストは変わらずポリシーだけが動いた — 新しく追加した行の初期状態でもあり、継承に戻そうとしている行の
    // 状態でもある。どちらの方向でも書き込まなければ、行の説明文が保存の実際と食い違う。対象はポリシーが変わった
    // 場合に限る: 既にそのポリシーを保存している行はメンバーを保つので、触っていない保存は何もしないままになる。
    if (group['senders'] === 'allowlist') {
      // Without the key the runtime's `??` hands the channel-wide list back,
      // so "empty means nobody" would silently keep the wider audience.
      // キーが無いとランタイムの `??` がチャネル全体のリストを返してしまうので、「空は誰もいない」のつもりが
      // 黙ってより広い対象を維持することになる。
      if (!Array.isArray(group['allowedUsers'])) group['allowedUsers'] = [];
    } else if (users.length === 0) {
      // `[]` is not nullish, so a list left behind keeps denying everyone
      // while the row reads "Inherit" and promises the channel-wide list.
      // `[]` は nullish ではないので、リストが残っていると、行には「継承」と表示されチャネル全体のリストを約束して
      // いるのに、全員を拒否し続けてしまう。
      delete group['allowedUsers'];
    }
  }
  return group;
}

// 【補足】保存用 config の `groups`（グループ／リポジトリごとの設定）を組み立てる。
// allowedGroupIds の各 ID について保存済み設定を引き継ぎ（normalizeKeys なら小文字キーで照合）、
// overrides があればリポジトリごとの上書きを projectRepositoryGroup() で適用する。
function assignGroups(
  config: Record<string, unknown>,
  allowedGroupIds: string,
  instance?: DaemonChannelInstanceSnapshot,
  normalizeKeys = false,
  overrides?: Record<string, ChannelGroupOverrideDraft>,
): void {
  const previous = instance?.config['groups'];
  const storedGroups = isRecord(previous) ? previous : {};
  // Repository IDs are case-insensitive. Store the canonical lower-case key
  // and look the previous per-repository settings up under it, so retyping the
  // case does not silently drop that repository's sender policy.
  // リポジトリ ID は大文字小文字を区別しない。正規形の小文字キーで保存し、以前のリポジトリごとの設定もそのキーで
  // 引くことで、大文字小文字を打ち直したときにそのリポジトリの送信者ポリシーが黙って失われないようにする。
  const previousGroups = normalizeKeys
    ? Object.fromEntries(
        Object.entries(storedGroups).map(([key, value]) => [
          key.toLowerCase(),
          value,
        ]),
      )
    : storedGroups;
  // 【補足】ワイルドカード '*'（全グループ共通設定）は保存済みのものを引き継ぐ。許可リストに無い ID の項目は
  // ここで落ちる（= 許可リストから外れる）。
  const groups: Record<string, unknown> = {};
  if (isRecord(previousGroups['*'])) {
    groups['*'] = previousGroups['*'];
  }
  for (const groupId of splitList(allowedGroupIds)) {
    const key = normalizeKeys ? groupId.toLowerCase() : groupId;
    if (key === '*') continue;
    const stored = isRecord(previousGroups[key]) ? previousGroups[key] : {};
    const override = overrides?.[key];
    groups[key] = override ? projectRepositoryGroup(stored, override) : stored;
  }
  if (Object.keys(groups).length > 0) {
    config['groups'] = groups;
  } else {
    delete config['groups'];
  }
}

/** Write the group speaker default once the editor has chosen one. （エディターで選ばれていれば、グループの発言者（senders）の既定値を書き込む） */
// 【補足】groups["*"].senders と、allowlist の場合は groups["*"].allowedUsers を設定する。
// スプレッド構文 `{ ...obj }` で浅いコピーを作り、元のオブジェクト（保存済み設定）を直接変更しないようにしている。
function assignGroupSenders(
  config: Record<string, unknown>,
  draft: ChannelEditorDraft,
): void {
  if (!draft.groupSenders) return;
  const groups = isRecord(config['groups']) ? { ...config['groups'] } : {};
  const wildcard = isRecord(groups['*']) ? { ...groups['*'] } : {};
  wildcard['senders'] = draft.groupSenders;
  if (draft.groupSenders === 'allowlist') {
    wildcard['allowedUsers'] = splitList(draft.groupAllowedUsers);
  }
  groups['*'] = wildcard;
  config['groups'] = groups;
}

// 【補足】グループポリシーが許可リスト（allowlist）以外のときの `groups` の組み立て。許可リストのメンバーであることを
// 示すだけの空項目を整理しつつ、リポジトリごとの設定（上書き）は維持・反映する。
// 手順:
// 1. 保存済みの groups に、この訪問中に入力されたリポジトリ（下書きのみに存在）を空項目として加える
// 2. 別綴りが衝突している ID（ambiguous）は保存時のまま残す
// 3. 各項目に下書きの上書きを projectRepositoryGroup() で適用
// 4. フィルター: フォームで表現できない非オブジェクト項目は残す／空項目は条件付きで削除する
function removeGroupAllowlistMembership(
  config: Record<string, unknown>,
  instance: DaemonChannelInstanceSnapshot | undefined,
  type: unknown,
  overrides?: Record<string, ChannelGroupOverrideDraft>,
  allowedGroupIds = '',
): void {
  const previous = instance?.config['groups'];
  const previousGroups = isRecord(previous) ? previous : {};
  // The rows are hidden once the policy leaves Allowlist, but the draft still
  // holds whatever the operator edited before switching, and the runtime keeps
  // resolving these entries under open/pairing. Project the edits here too, or
  // the save reports success while silently restoring the stored value.
  // ポリシーが許可リストから外れると行は非表示になるが、下書きは切り替え前に操作者が編集した内容を保持したままで、
  // ランタイムも open / pairing の下でこれらの項目を解決し続ける。ここでも編集を反映しないと、保存は成功を
  // 報告しながら黙って保存済みの値に戻してしまう。
  const entries = new Map<string, unknown>(Object.entries(previousGroups));
  if (overrides) {
    // A repository typed while the policy was Allowlist has a draft but no
    // stored entry. Iterating storage alone drops it, and the repository falls
    // back to the channel-wide policy it was just narrowed against. Match on
    // the canonical id so a mixed-case stored spelling is not duplicated.
    // ポリシーが許可リストだった間に入力されたリポジトリは、下書きはあるが保存済み項目が無い。保存済みだけを
    // 走査すると落ちてしまい、そのリポジトリは、まさに絞り込んだ対象であるチャネル全体のポリシーに戻ってしまう。
    // 大文字小文字混在の保存済みの綴りと重複しないよう、正規形の ID で照合する。
    const storedIds = new Set(
      [...entries.keys()].map((id) => id.toLowerCase()),
    );
    for (const groupId of repositoryAllowlistIds(allowedGroupIds, type)) {
      if (!storedIds.has(groupId)) entries.set(groupId, {});
    }
  }
  // One lower-cased draft cannot speak for two spellings that disagree:
  // projecting it onto both hands the last alias's settings to the first and
  // widens a repository nobody edited. Leave those entries as stored — the
  // Allowlist path already refuses the save until the operator resolves them.
  // 小文字化した 1 つの下書きは、食い違う 2 つの綴りを代弁できない: 両方に反映すると最後の別綴りの設定が最初の
  // 方に渡り、誰も編集していないリポジトリのアクセスを広げてしまう。それらの項目は保存時のまま残す — 許可リスト
  // 側の経路は、操作者が解決するまで保存をすでに拒否している。
  const ambiguous = conflictingRepositoryAliases(previousGroups);
  // A channel that never had an allowlist is not leaving one, so its stored
  // entries are not membership markers this save is entitled to clean up.
  // 許可リストを一度も持たなかったチャネルは許可リストから「離れる」わけではないので、その保存済み項目は、
  // この保存が片付けてよいメンバーシップの目印ではない。
  const leavingAllowlist = instance?.config['groupPolicy'] === 'allowlist';
  const groups = Object.fromEntries(
    [...entries]
      .map(([groupId, stored]) => {
        const ambiguousAlias =
          groupId !== '*' && ambiguous.has(groupId.toLowerCase());
        const override =
          groupId === '*' || ambiguousAlias
            ? undefined
            : overrides?.[groupId.toLowerCase()];
        const projected =
          override && isRecord(stored)
            ? projectRepositoryGroup(stored, override)
            : stored;
        return { groupId, projected, ambiguousAlias };
      })
      .filter(({ groupId, projected, ambiguousAlias }) => {
        // An ambiguous alias is kept verbatim: one lower-cased draft cannot say
        // which spelling an edit was meant for, and an empty entry is what makes
        // the runtime's exact match inherit "*" instead of falling through to a
        // wider alias.
        // 曖昧な別綴りはそのまま残す: 小文字化した 1 つの下書きでは、編集がどちらの綴り向けかを言えない。また空の
        // 項目があるからこそ、ランタイムの完全一致が、より広い別綴りに流れずに "*" を継承する。
        if (ambiguousAlias) return true;
        // "Stored" has to mean present in the file, not present in the merged
        // map: a repository typed during this visit is seeded with a `{}`
        // placeholder that must not be mistaken for a stored empty entry.
        // 「保存済み」とはマージ後のマップではなくファイルに存在することを意味しなければならない: この訪問中に入力
        // されたリポジトリには `{}` の仮項目が入っており、保存済みの空項目と取り違えてはならない。
        // 【補足】Object.hasOwn は「プロトタイプ経由でない自身のプロパティか」の判定（Java の Map#containsKey に近い）。
        const wasStored = Object.hasOwn(previousGroups, groupId);
        const stored = wasStored ? previousGroups[groupId] : undefined;
        // An entry the form cannot represent is never deleted here. A non-record
        // value is refused by validation with a message that names it, because
        // the store rejects it on every save; deleting it would remove the exact
        // key the runtime matches first, a rewrite nobody asked for whether or
        // not another spelling exists to fall through to.
        // フォームで表現できない項目はここでは決して削除しない。非オブジェクトの値は、ストアが毎回の保存で拒否するため、
        // 検証がそれを名指しするメッセージで拒否する。削除するとランタイムが最初に照合する完全一致のキーが消えてしまい、
        // フォールバック先の別綴りがあるかどうかに関係なく、誰も頼んでいない書き換えになる。
        if (groupId !== '*' && wasStored && !isRecord(stored)) return true;
        if (!isRecord(projected)) return false;
        if (groupId === '*' || Object.keys(projected).length > 0) return true;
        // Drop an empty entry when it is the stub a row leaves behind on being
        // returned to inherit, or when the channel is leaving the allowlist
        // whose membership the entry expressed. Keep one that was already
        // empty in a channel that never had an allowlist: an unrelated edit
        // must not silently rewrite the stored file.
        // 空項目は、行を継承に戻したときに残る切れ端である場合か、その項目が表していた許可リストからチャネルが離れる
        // 場合に削除する。許可リストを持ったことの無いチャネルで元から空だった項目は残す: 無関係な編集で保存済みの
        // ファイルを黙って書き換えてはならない。
        const wasStoredEmpty =
          isRecord(stored) && Object.keys(stored).length === 0;
        return wasStoredEmpty && !leavingAllowlist;
      })
      .map(({ groupId, projected }) => [groupId, projected]),
  );
  if (Object.keys(groups).length > 0) {
    config['groups'] = groups;
  } else {
    delete config['groups'];
  }
}

// 【補足】下書きからデーモンの保存（upsert）リクエストを組み立てる。
// - config は既存設定をスプレッド構文でコピーした上に上書きする（フォームが扱わないキーを保持するため）。
// - expectedRevision は楽観ロック用のリビジョン。保存時に他所で更新されていればデーモンが拒否する。
// - secrets は各シークレットの操作（preserve / replace / clear）。任意項目の空 replace は clear に変換する。
// 手順: フィールドの書き込み → GitHub の repoFilter 正規化 → DM ポリシー → グループ（allowlist なら assignGroups、
// それ以外なら removeGroupAllowlistMembership）→ groups["*"] の senders。
// ChannelEditorDialog.tsx の保存処理と、下の retainedRepositorySettings() から呼ばれる。
export function buildChannelUpsertRequest(
  descriptor: DaemonChannelTypeDescriptor,
  draft: ChannelEditorDraft,
  expectedRevision: string,
  instance?: DaemonChannelInstanceSnapshot,
): DaemonChannelUpsertRequest {
  const config: Record<string, unknown> & { type: string } = {
    ...(instance?.config ?? {}),
    type: descriptor.type,
  };
  const repositoryOnly = isRepositoryOnlyChannelType(descriptor.type);
  const privateOnly = isPrivateOnlyChannelType(descriptor.type);
  const secrets: Record<string, DaemonChannelSecretUpdate> = {};
  for (const field of descriptor.fields) {
    if (field.kind === 'object') continue;
    if (repositoryOnly && PRIVATE_ONLY_FIELD_KEYS.has(field.key)) continue;
    // Skipping here as well as in the draft is what preserves a stored value:
    // assignField() reads an absent draft key as empty and deletes the key.
    // 下書きだけでなくここでもスキップすることで、保存済みの値が維持される: assignField() は下書きに無いキーを
    // 空とみなしてキーを削除してしまうため。
    if (privateOnly && GROUP_ONLY_FIELD_KEYS.has(field.key)) continue;
    if (field.kind === 'secret') {
      const secret = draft.secrets[field.key] ?? { operation: 'preserve' };
      secrets[field.key] =
        secret.operation === 'replace'
          ? !field.required && !secret.value?.trim()
            ? { operation: 'clear' }
            : { operation: 'replace', value: secret.value ?? '' }
          : { operation: secret.operation };
      continue;
    }
    assignField(config, field, draft.values[field.key]);
  }
  if (
    descriptor.type === 'github' &&
    isRepoFilterActive(config['repoFilterMode']) &&
    Array.isArray(config['repoFilter'])
  ) {
    // Same canonicalization the validator applied, so pasted URLs reach the
    // daemon as owner/repo. Gated on the active mode: a parked list stays
    // exactly as stored on an unrelated save. Gated on GitHub (not the wider
    // repository-only set) to match the validator: another repository-only
    // channel may carry a preserved repoFilter it does not manage, and
    // rewriting it here would make the daemon reject every save.
    // 検証時と同じ正規化を行い、貼り付けた URL が owner/repo としてデーモンに届くようにする。有効なモードのときだけ
    // 行う: 退避中のリストは無関係な保存では保存時のまま残る。また（リポジトリ専用チャネル全体ではなく）GitHub に
    // 限定して検証側と揃える: 他のリポジトリ専用チャネルは自分が管理しない repoFilter を保持していることがあり、
    // ここで書き換えるとデーモンが毎回の保存を拒否してしまう。
    const normalized = normalizeRepositoryFilterInput(
      config['repoFilter']
        .filter((entry): entry is string => typeof entry === 'string')
        .join(', '),
      typeof config['baseUrl'] === 'string' ? config['baseUrl'] : '',
    );
    config['repoFilter'] = normalized ? normalized.split(', ') : [];
  }
  if (repositoryOnly) {
    // The editor used to persist the injected private-access defaults here
    // even though these channels never read them, and the pairing panel would
    // then present the stale user list as an authoritative allowlist. Drop the
    // whole set on the next save; the effective list lives under `groups`.
    // 以前のエディターは、これらのチャネルが一切読まないにもかかわらず、注入された DM 用アクセスの既定値をここに
    // 保存しており、ペアリングパネルがその古いユーザー一覧を正式な許可リストとして表示していた。次の保存でまとめて
    // 削除する。実際に有効なリストは `groups` の下にある。
    for (const key of PRIVATE_ONLY_FIELD_KEYS) delete config[key];
  } else if (
    !descriptor.outboundOnly &&
    !hasDescriptorPrivatePolicy(descriptor)
  ) {
    config['privatePolicy'] = draft.privatePolicy;
  }
  if (!privateOnly && hasDescriptorGroupPolicy(descriptor)) {
    if (config['groupPolicy'] === 'allowlist') {
      assignGroups(
        config,
        draft.allowedGroupIds,
        instance,
        repositoryOnly,
        repositoryOnly ? draft.groupOverrides : undefined,
      );
    } else if (
      repositoryOnly ||
      instance?.config['groupPolicy'] === 'allowlist'
    ) {
      // Repository rows are reachable from any policy: the operator can switch
      // to Allowlist, narrow a repository, and switch back before saving. Gating
      // this on the STORED policy would drop those edits on a channel that was
      // already Open, while the alert promises they are kept.
      // リポジトリの行はどのポリシーからでも操作できる: 操作者は許可リストに切り替え、リポジトリを絞り込み、保存前に
      // 元に戻せる。これを「保存済みの」ポリシーで条件分けすると、元から Open だったチャネルではアラートが維持すると
      // 約束しているのに、それらの編集が落ちてしまう。
      removeGroupAllowlistMembership(
        config,
        instance,
        descriptor.type,
        repositoryOnly ? draft.groupOverrides : undefined,
        draft.allowedGroupIds,
      );
    }
    assignGroupSenders(config, draft);
  }
  return { expectedRevision, config, secrets };
}

// 【補足】保存後も残るリポジトリごとの設定 1 件（ダイアログでの通知表示用）。
export interface RetainedRepositorySetting {
  repositoryId: string;
  /** Whether the entry can still change who is admitted or what is processed. （その項目が、誰を受け入れるか・何を処理するかをまだ変えうるか） */
  applies: boolean;
}

/**
 * The repositories whose settings this save keeps, read back from the request
 * the save actually builds rather than from storage: a repository the operator
 * typed during this visit exists only in the draft, and enumerating stored
 * groups would let the dialog report success without naming it.
 *
 * `applies` follows the runtime, not the shape of the entry. `senderGateFor`
 * builds an allowlist only when the resolved senders policy is `allowlist`, so
 * an `allowedUsers` array beside an inherited `open` policy restricts nobody;
 * and a `requireMention` equal to the inherited value changes nothing either.
 *
 * 日本語
 * この保存が設定を維持するリポジトリの一覧。保存済みデータからではなく、保存処理が実際に組み立てるリクエストから
 * 読み戻す: この訪問中に操作者が入力したリポジトリは下書きにしか存在せず、保存済みのグループを列挙するだけでは、
 * それを名指しせずにダイアログが成功を報告してしまうから。
 *
 * `applies` は項目の形ではなくランタイムの挙動に従う。`senderGateFor` は解決後の送信者ポリシーが `allowlist` の
 * ときだけ許可リストを組み立てるので、継承した `open` ポリシーの横にある `allowedUsers` 配列は誰も制限しない。
 * 継承値と等しい `requireMention` も同様に何も変えない。
 * 【補足】buildChannelUpsertRequest() を expectedRevision='' で呼んで、保存されるはずの config を得ている。
 */
export function retainedRepositorySettings(
  descriptor: DaemonChannelTypeDescriptor,
  draft: ChannelEditorDraft,
  instance?: DaemonChannelInstanceSnapshot,
): RetainedRepositorySetting[] {
  const { config } = buildChannelUpsertRequest(descriptor, draft, '', instance);
  const groups = isRecord(config['groups']) ? config['groups'] : {};
  const wildcard = isRecord(groups['*']) ? groups['*'] : {};
  const inheritedSenders =
    wildcard['senders'] === 'allowlist' ? 'allowlist' : 'open';
  const inheritedMention =
    typeof wildcard['requireMention'] === 'boolean'
      ? wildcard['requireMention']
      : true;
  return Object.entries(groups)
    .filter(
      ([groupId, group]) =>
        groupId !== '*' && isRecord(group) && Object.keys(group).length > 0,
    )
    .map(([groupId, group]) => {
      const entry = group as Record<string, unknown>;
      const senders = entry['senders'] ?? inheritedSenders;
      const mention = entry['requireMention'];
      return {
        repositoryId: groupId,
        applies:
          senders === 'allowlist' ||
          (typeof mention === 'boolean' && mention !== inheritedMention),
      };
    });
}
