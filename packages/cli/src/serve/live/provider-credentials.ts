/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Live Voice（DashScope Realtime API を使ったリアルタイム音声会話）の
// 設定読み取りと、上流接続に使う資格情報（WebSocket エンドポイント・モデル・声・API キー）の解決を担う。
// - settings.experimental.liveVoice の読み取り（readLiveVoiceConfiguration）
// - modelProviders 中の `realtimeOnly` ルートの列挙・照合（listLiveRealtimeRoutes / findLiveRealtimeRoute）
// - エンドポイント URL の正規化と許可リスト（DashScope の wss のみ）検証
// - 最終的な資格情報の解決（resolveLiveProviderCredential）
// 主な呼び出し元: packages/cli/src/serve/server.ts（起動時の設定読み取りと readiness 判定）、
// packages/cli/src/serve/live/live-setup-controller.ts（設定画面からの保存・検証）。
// 【補足】セキュリティ上の要点: マイク音声を外部へ送る経路なので、エンドポイントを DashScope の
// ホストに限定し、URL に埋め込まれた資格情報を拒否し、API キーは列挙不可プロパティで返す。

import type { Settings } from '../../config/settings.js';
import { deriveWebSocketBase } from '../../ui/voice/voice-stream-session.js';

// 【補足】設定が未指定のときに使う既定値（モデル名・エンドポイント・声・ショートカット）。
// REALTIME_PATH は DashScope Realtime API の WebSocket パスで、baseUrl からの変換時に付け足す。
export const DEFAULT_LIVE_VOICE_MODEL = 'qwen3.5-omni-plus-realtime';
export const DEFAULT_LIVE_ENDPOINT =
  'wss://dashscope.aliyuncs.com/api-ws/v1/realtime';
const REALTIME_PATH = '/api-ws/v1/realtime';
export const DEFAULT_LIVE_VOICE = 'Tina';
export const DEFAULT_LIVE_SHORTCUT = 'Command+E';

// 【補足】settings.experimental.liveVoice を検証・既定値補完した後の形。
// enabled は明示的に true のときだけ true になる。
export interface LiveVoiceConfiguration {
  enabled: boolean;
  model: string;
  endpoint: string;
  voice: string;
  shortcut: string;
}

/** A `modelProviders` entry that Live Voice may use as its upstream. （Live Voice が上流として使える `modelProviders` のエントリ） */
export interface LiveRealtimeRoute {
  /** The `modelProviders` key the entry lives under. （このエントリが属する `modelProviders` のキー＝プロバイダー名） */
  provider: string;
  id: string;
  name?: string;
  baseUrl?: string;
  envKey?: string;
}

// 【補足】resolveLiveProviderCredential() の戻り値。上流 Realtime セッション確立に必要な情報一式。
export interface LiveProviderCredential {
  endpoint: string;
  realtimeModel: string;
  voice: string;
  /** Non-enumerable so routine JSON/log serialization cannot expose it. （列挙不可（non-enumerable）にして、通常の JSON 化やログ出力で漏れないようにする） */
  apiKey: string;
}

// 【補足】Live Voice のプロバイダー設定に問題があるときに投げる専用エラー。
// `as const` により code の型は string ではなくリテラル型 'live_provider_config' になり、
// 呼び出し側で判別に使える（Java の enum 定数に近い使い方）。
export class LiveProviderConfigError extends Error {
  readonly code = 'live_provider_config' as const;

  constructor(
    message: string,
    /**
     * `env_key_missing`: the route's `envKey` is simply unset — a state the
     * user remediates, not a route configuration defect.
     *
     * 日本語
     * `env_key_missing`: ルートの `envKey` が単に未設定なだけ — ルート設定の欠陥ではなく、
     * ユーザーが（環境変数を設定して）解消できる状態であることを示す。
     * 【補足】コンストラクタ引数に `readonly` を付けると、そのままクラスのプロパティになる
     * （TypeScript のパラメータプロパティ構文。Java でフィールド宣言＋代入を省略した形）。
     */
    readonly reason?: 'env_key_missing',
  ) {
    super(message);
    this.name = 'LiveProviderConfigError';
  }
}

// 【補足】文字列かつ空白以外を含む場合のみ trim した値を、そうでなければ既定値を返す。
function readNonEmpty(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : fallback;
}

// 【補足】ショートカット文字列の読み取り。非文字列なら既定値、128 文字を超える異常値も既定値に戻す。
// （空文字は許容される点に注意: ショートカットを無効化する意図と思われる【推測】）
function readShortcut(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_LIVE_SHORTCUT;
  const shortcut = value.trim();
  return shortcut.length <= 128 ? shortcut : DEFAULT_LIVE_SHORTCUT;
}

// 【補足】settings.experimental.liveVoice を読み、型と既定値を整えた LiveVoiceConfiguration を返す。
// `?.`（オプショナルチェーン）は途中が undefined/null なら undefined を返すので、
// 設定セクションが無くても例外にならない。
export function readLiveVoiceConfiguration(
  settings: Settings,
): LiveVoiceConfiguration {
  const raw = settings.experimental?.liveVoice;
  return {
    enabled: raw?.enabled === true,
    model: readNonEmpty(raw?.model, DEFAULT_LIVE_VOICE_MODEL),
    endpoint: readNonEmpty(raw?.endpoint, DEFAULT_LIVE_ENDPOINT),
    voice: readNonEmpty(raw?.voice, DEFAULT_LIVE_VOICE),
    shortcut: readShortcut(raw?.shortcut),
  };
}

// 【補足】マイク音声の送信先を DashScope（Alibaba Cloud）の既知ホストとそのサブドメインに限定する許可リスト。
// 任意ホストを許すと、設定改ざんで音声と API キーを第三者へ送らせる攻撃が可能になるため。
function isDashScopeHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'dashscope.aliyuncs.com' ||
    host === 'dashscope-intl.aliyuncs.com' ||
    host === 'dashscope-us.aliyuncs.com' ||
    host.endsWith('.dashscope.aliyuncs.com') ||
    host.endsWith('.dashscope-intl.aliyuncs.com') ||
    host.endsWith('.dashscope-us.aliyuncs.com') ||
    host === 'maas.aliyuncs.com' ||
    host.endsWith('.maas.aliyuncs.com')
  );
}

// 【補足】URL のクエリパラメータ名に api key / authorization / token らしきものがあるか判定する。
// 資格情報を URL に埋め込むとログ等に漏れやすいので、そうした URL は拒否する。
function hasCredentialQuery(url: URL): boolean {
  for (const name of url.searchParams.keys()) {
    if (/api.?key|authorization|token/i.test(name)) return true;
  }
  return false;
}

// 【補足】Realtime エンドポイント URL を検証して正規化した文字列を返す。
// 条件: wss スキーム、userinfo（user:pass@）なし、資格情報クエリなし、DashScope ホスト。
// 通過した URL はフラグメント（#…）と末尾スラッシュを除去して返す。違反時は LiveProviderConfigError。
function validateRealtimeEndpoint(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new LiveProviderConfigError(
      'experimental.liveVoice.endpoint is invalid.',
    );
  }
  if (
    parsed.protocol !== 'wss:' ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    hasCredentialQuery(parsed) ||
    !isDashScopeHost(parsed.hostname)
  ) {
    throw new LiveProviderConfigError(
      'experimental.liveVoice.endpoint must be a supported secure DashScope WebSocket endpoint.',
    );
  }
  parsed.hash = '';
  return parsed.toString().replace(/\/$/, '');
}

/**
 * Accept what a user has at hand: the Realtime WebSocket URL itself, or the
 * OpenAI-compatible HTTPS base URL (`https://…/compatible-mode/v1`), which is
 * converted the same way a `realtimeOnly` route's `baseUrl` is. The result
 * passes the same allow-list as a hand-written endpoint.
 *
 * 日本語
 * ユーザーが手元に持っている形式をそのまま受け付ける: Realtime の WebSocket URL そのもの、
 * または OpenAI 互換の HTTPS ベース URL（`https://…/compatible-mode/v1`）。後者は
 * `realtimeOnly` ルートの `baseUrl` と同じ方法で変換される。結果は手書きのエンドポイントと
 * 同じ許可リスト検証を通る。
 * 【補足】処理の流れ:
 * 1. https 以外（wss など）はそのまま validateRealtimeEndpoint で検証。
 * 2. https で userinfo や資格情報クエリを含むものは拒否。
 * 3. パスが既に `/api-ws/v1/realtime` で終わるならスキームだけ wss に変える。
 * 4. それ以外は deriveWebSocketBase()（ui/voice/voice-stream-session.ts）で
 *    `/compatible-mode/v1` 等を取り除いた WebSocket ベースに REALTIME_PATH を付ける。
 */
export function normalizeLiveRealtimeEndpoint(value: string): string {
  const trimmed = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new LiveProviderConfigError(
      'experimental.liveVoice.endpoint is invalid.',
    );
  }
  if (parsed.protocol !== 'https:') return validateRealtimeEndpoint(trimmed);
  // The conversion drops the query and userinfo, so refuse them here rather
  // than silently discard a credential pasted into the URL.
  // 変換処理はクエリと userinfo を捨ててしまうので、URL に貼り付けられた資格情報を
  // 黙って捨てるのではなく、ここで明示的に拒否する。
  if (
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    hasCredentialQuery(parsed)
  ) {
    throw new LiveProviderConfigError(
      'experimental.liveVoice.endpoint must be a supported secure DashScope WebSocket endpoint.',
    );
  }
  if (parsed.pathname.replace(/\/+$/, '').endsWith(REALTIME_PATH)) {
    parsed.protocol = 'wss:';
    return validateRealtimeEndpoint(parsed.toString());
  }
  return validateRealtimeEndpoint(
    `${deriveWebSocketBase(trimmed)}${REALTIME_PATH}`,
  );
}

/**
 * `modelProviders` entries flagged `realtimeOnly`. Callers pass settings
 * loaded WITHOUT workspace scope: a repository must not be able to add a
 * route and redirect microphone audio.
 *
 * 日本語
 * `realtimeOnly` フラグが付いた `modelProviders` のエントリを列挙する。呼び出し側は
 * ワークスペーススコープを含めずに読み込んだ設定を渡すこと: リポジトリ（の .qwen/settings.json）が
 * ルートを追加してマイク音声の送信先を差し替えられてはならないため。
 * 【補足】modelProviders は `{ [provider]: ModelEntry[] }` の形。型が不正なエントリは黙って読み飛ばし、
 * id・baseUrl・envKey は trim して返す。`...(cond ? {k: v} : {})` はキーを条件付きで含める
 * スプレッド構文のイディオム（undefined の値を持つキーを作らないため）。
 */
export function listLiveRealtimeRoutes(
  settings: Settings,
): LiveRealtimeRoute[] {
  const providers = settings.modelProviders as
    | Record<string, unknown>
    | undefined;
  if (!providers || typeof providers !== 'object') return [];
  const routes: LiveRealtimeRoute[] = [];
  for (const [provider, models] of Object.entries(providers)) {
    if (!Array.isArray(models)) continue;
    for (const model of models) {
      if (!model || typeof model !== 'object') continue;
      const entry = model as Record<string, unknown>;
      if (entry['realtimeOnly'] !== true) continue;
      if (typeof entry['id'] !== 'string' || !entry['id'].trim()) continue;
      routes.push({
        provider,
        id: entry['id'].trim(),
        ...(typeof entry['name'] === 'string' ? { name: entry['name'] } : {}),
        ...(typeof entry['baseUrl'] === 'string'
          ? { baseUrl: entry['baseUrl'].trim() }
          : {}),
        ...(typeof entry['envKey'] === 'string'
          ? { envKey: entry['envKey'].trim() }
          : {}),
      });
    }
  }
  return routes;
}

/**
 * Match `experimental.liveVoice.model` (`modelId` or `provider:modelId`)
 * against the realtime routes. `undefined` means "no route": the caller falls
 * back to the free-standing `liveVoice.endpoint` / `liveVoice.apiKey` fields.
 *
 * Only a bare id may fall back. A selector qualified with a configured
 * provider is an explicit request for a route, so a miss (route deleted, flag
 * dropped, typo) is an error: falling back would silently pair a stored
 * clear-text key with a possibly different region's endpoint and send the
 * whole `provider:modelId` string upstream as the model id.
 *
 * 日本語
 * `experimental.liveVoice.model`（`modelId` または `provider:modelId`）を realtime ルートと照合する。
 * `undefined` は「ルートなし」を意味し、呼び出し側は単独の `liveVoice.endpoint` /
 * `liveVoice.apiKey` フィールドにフォールバックする。
 *
 * フォールバックしてよいのは修飾なしの id のみ。設定済みプロバイダー名で修飾されたセレクターは
 * ルートを明示的に要求しているので、一致しない場合（ルート削除、フラグ外し、タイプミス）はエラーにする。
 * フォールバックすると、保存済みの平文キーを別リージョンかもしれないエンドポイントと黙って組み合わせ、
 * さらに `provider:modelId` 文字列全体をモデル id として上流に送ってしまうため。
 * 【補足】複数ルートに一致した場合も曖昧さを避けるためエラーにする。
 */
export function findLiveRealtimeRoute(
  settings: Settings,
  selector: string,
): LiveRealtimeRoute | undefined {
  const routes = listLiveRealtimeRoutes(settings);
  // Model ids may themselves contain ':', so try the whole selector as an id
  // before reading a provider prefix out of it.
  // モデル id 自体に ':' が含まれることがあるので、プロバイダー接頭辞として解釈する前に
  // まずセレクター全体を id として試す。
  let matches = routes.filter((route) => route.id === selector);
  if (matches.length === 0) {
    const separator = selector.indexOf(':');
    if (separator > 0) {
      const provider = selector.slice(0, separator);
      const id = selector.slice(separator + 1);
      matches = routes.filter(
        (route) => route.provider === provider && route.id === id,
      );
      const providers = settings.modelProviders as
        | Record<string, unknown>
        | undefined;
      if (
        matches.length === 0 &&
        providers &&
        typeof providers === 'object' &&
        Object.hasOwn(providers, provider)
      ) {
        throw new LiveProviderConfigError(
          `experimental.liveVoice.model '${selector}' names no realtimeOnly route under modelProviders.${provider}.`,
        );
      }
    }
  }
  if (matches.length > 1) {
    throw new LiveProviderConfigError(
      `experimental.liveVoice.model '${selector}' matches more than one realtimeOnly route; qualify it as provider:modelId.`,
    );
  }
  return matches[0];
}

// 【補足】ルートの envKey が指す API キーを読む。優先順位: デーモンの環境変数 → settings.env。
// どちらも空なら undefined。
function readRouteApiKey(
  settings: Settings,
  envKey: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  // Object.hasOwn keeps an envKey naming an Object.prototype member (e.g.
  // "constructor") from being read as a value.
  // Object.hasOwn を使うことで、envKey が Object.prototype のメンバー名（例: "constructor"）の
  // 場合に、それを値として読んでしまうことを防ぐ。
  const fromEnv = Object.hasOwn(env, envKey) ? env[envKey] : undefined;
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim();
  const settingsEnv = settings.env as Record<string, unknown> | undefined;
  const fromSettings =
    settingsEnv && Object.hasOwn(settingsEnv, envKey)
      ? settingsEnv[envKey]
      : undefined;
  return typeof fromSettings === 'string' && fromSettings.trim()
    ? fromSettings.trim()
    : undefined;
}

/** The Realtime endpoint a `realtimeOnly` route derives from its `baseUrl`. （`realtimeOnly` ルートがその `baseUrl` から導出する Realtime エンドポイント） */
function resolveLiveRouteEndpoint(route: LiveRealtimeRoute): string {
  if (!route.baseUrl) {
    throw new LiveProviderConfigError(
      `Live Voice model '${route.id}' must declare baseUrl and envKey in modelProviders.`,
    );
  }
  let derived: string;
  try {
    derived = `${deriveWebSocketBase(route.baseUrl)}${REALTIME_PATH}`;
  } catch {
    throw new LiveProviderConfigError(
      `Live Voice model '${route.id}' has an invalid baseUrl.`,
    );
  }
  // Same allow-list as a hand-written endpoint: only DashScope over wss.
  // 手書きのエンドポイントと同じ許可リスト: wss 上の DashScope のみ。
  return validateRealtimeEndpoint(derived);
}

// 【補足】realtimeOnly ルートから { endpoint, apiKey } を解決する。baseUrl / envKey 未宣言は設定エラー、
// キー未設定は reason='env_key_missing' 付きのエラー（UI でユーザーに設定を促す区別に使われる）。
function resolveRouteCredential(
  settings: Settings,
  route: LiveRealtimeRoute,
  env: Readonly<Record<string, string | undefined>>,
): { endpoint: string; apiKey: string } {
  if (!route.baseUrl || !route.envKey) {
    throw new LiveProviderConfigError(
      `Live Voice model '${route.id}' must declare baseUrl and envKey in modelProviders.`,
    );
  }
  const endpoint = resolveLiveRouteEndpoint(route);
  const apiKey = readRouteApiKey(settings, route.envKey, env);
  if (!apiKey) {
    throw new LiveProviderConfigError(
      `Live Voice model '${route.id}' requires ${route.envKey}.`,
      'env_key_missing',
    );
  }
  return { endpoint, apiKey };
}

/**
 * Resolve the Realtime credential. When `liveVoice.model` names a
 * `realtimeOnly` route, the endpoint is derived from that route's `baseUrl`
 * and the key is read through its `envKey`; otherwise the free-standing
 * `liveVoice.endpoint` / `liveVoice.apiKey` fields are used as before. Chat
 * routes are never consulted. The returned API key is deliberately
 * non-enumerable.
 *
 * 日本語
 * Realtime の資格情報を解決する。`liveVoice.model` が `realtimeOnly` ルートを指していれば、
 * エンドポイントはそのルートの `baseUrl` から導出し、キーはその `envKey` 経由で読む。
 * そうでなければ従来どおり単独の `liveVoice.endpoint` / `liveVoice.apiKey` フィールドを使う。
 * チャット用ルートは一切参照しない。返す API キーは意図的に列挙不可（non-enumerable）にしている。
 * 【補足】呼び出し元: serve/server.ts の resolveLiveCredential()（readiness 判定・セッション開始）、
 * live-setup-controller.ts（設定状態の表示・保存前の検証）。
 * options.apiKey は保存前のキー（live-setup-controller.ts の nextKey）を試すための上書き値で、
 * ルートを使わない単独設定パスでのみ参照される。
 * options.allowDisabled は Live が無効でも検証だけ行いたい場合に使う。
 */
export function resolveLiveProviderCredential(
  settings: Settings,
  options: {
    apiKey?: string;
    allowDisabled?: boolean;
    /**
     * Where a route's `envKey` is read from: the daemon's environment, passed
     * in by the caller. There is deliberately no `process.env` fallback (serve
     * code reads the process environment only through its documented seams),
     * so an omitted `env` resolves no key and fails closed.
     *
     * 日本語
     * ルートの `envKey` をどこから読むか: 呼び出し側が渡すデーモンの環境変数。
     * `process.env` へのフォールバックは意図的に用意していない（serve のコードはプロセス環境変数を
     * 文書化された入口からのみ読む）ため、`env` を省略するとキーは解決されず、安全側（失敗）に倒れる。
     */
    env?: Readonly<Record<string, string | undefined>>;
  } = {},
): LiveProviderCredential {
  const live = readLiveVoiceConfiguration(settings);
  if (!live.enabled && options.allowDisabled !== true) {
    throw new LiveProviderConfigError('Live Voice is disabled.');
  }
  const route = findLiveRealtimeRoute(settings, live.model);
  let endpoint: string;
  let apiKey: string;
  if (route) {
    ({ endpoint, apiKey } = resolveRouteCredential(
      settings,
      route,
      options.env ?? {},
    ));
  } else {
    const configuredKey = settings.experimental?.liveVoice?.apiKey;
    apiKey =
      options.apiKey?.trim() ||
      (typeof configuredKey === 'string' ? configuredKey.trim() : '');
    if (!apiKey) {
      throw new LiveProviderConfigError(
        `The DashScope Realtime API key is not configured. '${live.model}' matches no realtimeOnly route in modelProviders, so experimental.liveVoice.apiKey is required.`,
      );
    }
    // Stored as entered: an OpenAI-compatible base URL or a Realtime URL.
    // 入力されたまま保存されている: OpenAI 互換のベース URL か Realtime URL のどちらか。
    endpoint = normalizeLiveRealtimeEndpoint(live.endpoint);
  }
  // 【補足】apiKey 以外を先に作り、`as` で型を合わせてから Object.defineProperty で apiKey を
  // 列挙不可・書き換え不可・再定義不可として追加する。これにより JSON.stringify や
  // `{...credential}` のスプレッド、console.log の通常表示にキーが現れない。
  const credential = {
    endpoint,
    realtimeModel: route?.id ?? live.model,
    voice: live.voice,
  } as LiveProviderCredential;
  Object.defineProperty(credential, 'apiKey', {
    configurable: false,
    enumerable: false,
    writable: false,
    value: apiKey,
  });
  return credential;
}
