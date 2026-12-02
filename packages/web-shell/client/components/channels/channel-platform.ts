/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell のチャネル管理 UI で使う「プラットフォーム（連携先サービス）」の
// 静的な対応表と判定関数をまとめたモジュール。
// - CHANNEL_METHOD_PLATFORMS / PLATFORM_MARKS / isChannelPlatformAvailable は
//   ./ChannelsManagerPage.tsx のプラットフォーム一覧（カード表示・グルーピング）で使われる。
// - isRepositoryOnlyChannelType / isPrivateOnlyChannelType は ./channel-editor-state.ts と
//   ./ChannelEditorDialog.tsx でアクセス制御（DM ポリシー / グループゲート）の表示・検証を切り替えるのに使われる。
// - githubEventNumber / githubEventWebUrl は ./ChannelEventsPage.tsx のイベント一覧で GitHub へのリンク生成に使われる。
// 実際のチャネル実装（アダプター）はデーモン側（packages/channels/*）にあり、ここは UI 用の薄い知識だけを持つ。
import type { DaemonChannelTypeDescriptor } from '@qwen-code/sdk/daemon';

// 【補足】同じサービスに「アプリ（ボット）接続」と「Webhook 接続」の 2 つの方式（method）がある場合、
// UI では 1 つのプラットフォームカードにまとめて表示する。そのための共通の表示情報。
const DINGTALK_PLATFORM = { type: 'dingtalk', displayName: 'DingTalk' };
const FEISHU_PLATFORM = { type: 'feishu', displayName: 'Feishu' };
const WECOM_PLATFORM = { type: 'wecom', displayName: 'WeCom' };

// 【補足】チャネル種別（descriptor.type）→ まとめ先プラットフォームの対応表。
// 例: 'dingtalk' と 'dingtalk-webhook' はどちらも DingTalk カードの「接続方式」として並ぶ。
// ここに無い種別は undefined となり、ChannelsManagerPage 側で `?? descriptor`（Null 合体演算子）により
// 種別そのものが単独のプラットフォームとして扱われる。
// Record<K, V> は Java の Map<K, V> に近い「キー→値」のオブジェクト型。
export const CHANNEL_METHOD_PLATFORMS: Record<
  string,
  { type: string; displayName: string } | undefined
> = {
  dingtalk: DINGTALK_PLATFORM,
  'dingtalk-webhook': DINGTALK_PLATFORM,
  feishu: FEISHU_PLATFORM,
  'feishu-webhook': FEISHU_PLATFORM,
  wecom: WECOM_PLATFORM,
  'wecom-webhook': WECOM_PLATFORM,
};

// 【補足】アイコン代わりに表示する短い略号（バッジ文字）。未登録の種別は呼び出し側でフォールバック表示する。
export const PLATFORM_MARKS: Record<string, string> = {
  dingtalk: 'D',
  'dingtalk-webhook': 'D',
  dws: 'DWS',
  weixin: 'WX',
  wecom: 'W',
  'wecom-webhook': 'W',
  'wecom-callback': 'WC',
  feishu: 'F',
  'feishu-webhook': 'F',
  'generic-webhook': 'WH',
  github: 'GH',
  gitlab: 'GL',
  email: 'E',
  qq: 'QQ',
};

// 【補足】この Web UI が編集フォームを提供できるチャネル種別の許可リスト。
// デーモンがこれ以外の種別を返しても（新しいアダプター等）、UI 側では作成・編集対象にしない。
const SUPPORTED_CHANNEL_TYPES = new Set([
  'dingtalk',
  'dingtalk-webhook',
  'dws',
  'weixin',
  'wecom',
  'wecom-webhook',
  'wecom-callback',
  'feishu',
  'feishu-webhook',
  'generic-webhook',
  'github',
  'gitlab',
  'email',
  'qq',
]);

// 【補足】`type is 'dingtalk' | ...` は TypeScript の「型ガード（type predicate）」。
// true を返した分岐では、引数 type がこの文字列リテラルのユニオン型に絞り込まれる
// （Java の instanceof パターンマッチに近いが、実行時チェックの中身は自分で書く必要がある）。
export function isSupportedChannelType(
  type: unknown,
): type is
  | 'dingtalk'
  | 'dingtalk-webhook'
  | 'dws'
  | 'weixin'
  | 'wecom'
  | 'wecom-webhook'
  | 'wecom-callback'
  | 'feishu'
  | 'feishu-webhook'
  | 'generic-webhook'
  | 'github'
  | 'gitlab'
  | 'email'
  | 'qq' {
  return typeof type === 'string' && SUPPORTED_CHANNEL_TYPES.has(type);
}

// 【補足】プラットフォーム一覧に出すかどうか。デーモンが「管理可能（manageable）」と申告し、かつ
// この UI がサポートする種別である場合のみ true。ChannelsManagerPage の catalog.filter() で使われる。
export function isChannelPlatformAvailable(
  descriptor: DaemonChannelTypeDescriptor,
): boolean {
  return descriptor.manageable && isSupportedChannelType(descriptor.type);
}

/**
 * Channels whose traffic is always repository-scoped group traffic. Both the
 * GitHub and GitLab adapters build every envelope with `isGroup: true`, so the
 * direct-message policy never gates them. Their group IDs are repository paths
 * — GitHub `owner/repo`, GitLab `group[/subgroup…]/project`.
 *
 * 日本語
 * トラフィックが常に「リポジトリ単位のグループ通信」になるチャネル。GitHub / GitLab の
 * アダプターはどちらも全エンベロープ（受信メッセージの包み）を `isGroup: true` で組み立てるため、
 * ダイレクトメッセージ（DM）ポリシーで弾かれることは無い。グループ ID はリポジトリのパス
 * — GitHub なら `owner/repo`、GitLab なら `group[/subgroup…]/project`。
 * 【補足】そのため編集画面では DM 関連の設定を出さず、グループ ID 欄をリポジトリ指定として扱う
 * （channel-editor-state.ts / ChannelEditorDialog.tsx で参照）。
 */
const REPOSITORY_ONLY_CHANNEL_TYPES = new Set(['github', 'gitlab']);

export function isRepositoryOnlyChannelType(type: unknown): boolean {
  return typeof type === 'string' && REPOSITORY_ONLY_CHANNEL_TYPES.has(type);
}

/**
 * The mirror of repository-only: channels whose traffic is always a direct
 * conversation. Email builds every envelope with `isGroup: false`, so no group
 * gate is ever consulted and the injected group controls cannot do anything.
 *
 * 日本語
 * リポジトリ専用の逆で、トラフィックが常に「1 対 1 の会話」になるチャネル。Email は全エンベロープを
 * `isGroup: false` で組み立てるため、グループのゲート（許可判定）は一度も参照されず、
 * フォームに注入されるグループ関連の設定は何の効果も持たない。
 * 【補足】そのため UI ではグループ設定を隠す／検証対象外にする。
 */
const PRIVATE_ONLY_CHANNEL_TYPES = new Set(['email']);

export function isPrivateOnlyChannelType(type: unknown): boolean {
  return typeof type === 'string' && PRIVATE_ONLY_CHANNEL_TYPES.has(type);
}

// 【補足】`owner/repo` 形式のみ許可する。URL に連結する前の検証で、`../` や余分なスラッシュを含む
// 値から意図しないリンクが作られるのを防ぐ。
const GITHUB_REPOSITORY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

// 【補足】チャネルのイベントジャーナル（受信履歴）1 件のうち、GitHub リンク生成に必要な項目だけを抜き出した形。
// `?:` はオプショナルプロパティ（存在しない可能性がある）で、Java の nullable フィールドに近い。
export interface GithubEventRef {
  repository?: string;
  number?: number;
  thread?: string;
}

/**
 * The issue/PR number a journal event refers to: the explicit `number`
 * field, else the one carried by `thread` (`pr:42` / `issue:42`). The shared
 * inbound path journals without `number`, so display and URL must derive it
 * the same way or they would name different destinations.
 *
 * 日本語
 * ジャーナルのイベントが指す Issue / PR 番号。明示的な `number` フィールドがあればそれを、無ければ
 * `thread`（`pr:42` / `issue:42`）に含まれる番号を使う。共通の受信経路は `number` 無しで記録するため、
 * 表示と URL で同じ導出をしないと、別々の行き先を指してしまう。
 * 【補足】正の安全な整数（Number.isSafeInteger）でなければ undefined を返し、リンク化しない。
 */
export function githubEventNumber(event: GithubEventRef): number | undefined {
  const thread = /^(pr|issue):(\d+)$/.exec(event.thread ?? '');
  const number = event.number ?? (thread ? Number(thread[2]) : undefined);
  if (number === undefined || !Number.isSafeInteger(number) || number <= 0) {
    return undefined;
  }
  return number;
}

/**
 * Web URL for a GitHub channel journal event, or undefined when the event
 * cannot be linked. The daemon emits the resolved web origin
 * (`channelLinkMeta.webOrigin`, single owner: the channel package's
 * resolveGithubWebOrigin); this client only concatenates it. The baseUrl
 * derivation below is a compatibility fallback for daemons that predate the
 * emitted origin (including the scope-local listing, which never carries
 * one).
 *
 * 日本語
 * GitHub チャネルのジャーナルイベントに対する Web URL。リンクできない場合は undefined。
 * デーモンは解決済みの Web オリジン（`channelLinkMeta.webOrigin`。唯一の責任者はチャネルパッケージの
 * resolveGithubWebOrigin）を送ってくるので、このクライアントは連結するだけ。下の baseUrl からの導出は、
 * オリジンを送らない古いデーモン向けの互換フォールバック（スコープローカルな一覧も含む。こちらは常に送らない）。
 * 【補足】処理の流れ:
 * 1. config.type が 'github' でなければ対象外。
 * 2. repository を正規表現で検証し、番号を githubEventNumber() で求める。
 * 3. thread が `pr:` なら /pull、それ以外は /issues パス。
 * 4. webOrigin があればそれを使い、無ければ API の baseUrl を Web のオリジンに変換する
 *    （例: https://api.github.com → https://github.com、GHE の .../api/v3 → ホスト部のみ、
 *    api.<tenant>.ghe.com → <tenant>.ghe.com）。
 */
export function githubEventWebUrl(
  event: GithubEventRef,
  config:
    | { type?: unknown; baseUrl?: unknown; webOrigin?: unknown }
    | undefined,
): string | undefined {
  if (config?.['type'] !== 'github') return undefined;
  const repository = event.repository;
  if (!repository || !GITHUB_REPOSITORY_RE.test(repository)) return undefined;
  const number = githubEventNumber(event);
  if (number === undefined) return undefined;
  // Without a thread kind, /issues/<n> still works: GitHub redirects PR
  // numbers to /pull/<n>.
  // スレッド種別が無くても /issues/<n> で問題ない: GitHub は PR 番号を /pull/<n> にリダイレクトする。
  const path = event.thread?.startsWith('pr:') ? 'pull' : 'issues';
  const emittedOrigin = config['webOrigin'];
  if (typeof emittedOrigin === 'string' && emittedOrigin.trim()) {
    return `${emittedOrigin}/${repository}/${path}/${number}`;
  }
  const configuredBaseUrl = config['baseUrl'];
  const baseUrl =
    typeof configuredBaseUrl === 'string' && configuredBaseUrl.trim()
      ? configuredBaseUrl.trim()
      : 'https://api.github.com';
  const origin = baseUrl
    .replace(/\/api\/v3\/?$/, '')
    .replace(/^https:\/\/api\.github\.com/, 'https://github.com')
    .replace(/^https:\/\/api\.([^./]+\.ghe\.com)/i, 'https://$1')
    .replace(/\/+$/, '');
  return `${origin}/${repository}/${path}/${number}`;
}
