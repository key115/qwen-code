/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Resolution of the operator's `serve.sessionPrWatch` setting and its two
 * environment overrides (master design §6). Pure: no I/O, no clock.
 *
 * Loaded through the same dynamic import as the watch deps so it stays out of
 * the serve fast path's pre-listen closure.
 *
 * 日本語
 * オペレーターの `serve.sessionPrWatch` 設定と、それを上書きする 2 つの環境変数を解決する
 * （マスター設計 §6）。純粋（pure）: I/O も時計（現在時刻）も使わない。
 *
 * ウォッチの依存（deps）と同じ動的 import で読み込まれるため、serve 高速経路（fast path）の
 * listen 前に読み込むモジュール群（closure）には含まれない。
 *
 * 【補足】このファイルの役割: 「セッション PR ウォッチ」（daemon がセッションに紐付いた GitHub PR を
 * 監視し、CI 失敗・マージコンフリクト・head 変更・状態変更などの遷移（transition）を検知して
 * セッションへプロンプトとして届ける機能）の購読設定を決める。
 * - resolveSessionPrWatchConfig(): 設定値＋環境変数から SessionPrWatchConfig を作る
 *   （packages/cli/src/serve/run-qwen-serve.ts の起動処理から呼ばれる）。
 * - resolvePrWatchSubscription(): 明示設定が無ければ、非推奨（deprecated）の GitHub チャネル設定
 *   （prWatchEvents / boundSessionActions）を「エイリアス」としてホスト単位で読み、実効購読を作る。
 * - prWatchChannelsSignature(): チャネル設定の変更検知用シグネチャ。
 * 「actions」はイベント種別やロール（review/verify/fix）ごとのプロンプトテンプレートの対応表。
 */

import {
  boundActionTemplateEntries,
  resolveBoundActionTemplate,
  validateBoundActionEntries,
  PR_BINDING_ROLES,
  type BoundActionKeyVocabulary,
} from '@qwen-code/channel-base';
import {
  PR_TRANSITION_TYPES,
  type PrTransitionType,
} from './pr-watch-store.js';

// 【補足】設定を上書きする環境変数名。EVENTS はカンマ区切りの遷移種別、WAKE_DORMANT は真偽値。
export const SESSION_PR_WATCH_EVENTS_ENV = 'QWEN_SESSION_PR_WATCH_EVENTS';
export const SESSION_PR_WATCH_WAKE_DORMANT_ENV =
  'QWEN_SESSION_PR_WATCH_WAKE_DORMANT';

/** The four transition types as the template-key vocabulary. （4 種類の遷移種別を、テンプレートキーの語彙として定義したもの） */
// 【補足】channel-base の validateBoundActionEntries() が、actions のキーが既知のイベント種別かを判定するのに使う。
const ACTION_VOCABULARY: BoundActionKeyVocabulary = {
  isEventClass: (event) => PR_TRANSITION_TYPES.has(event as PrTransitionType),
  eventClassDescription: `a transition type (${[...PR_TRANSITION_TYPES].join(', ')})`,
};

/**
 * A template map the operator must fix before the daemon starts. The resolver
 * runs outside the settings try/catch, so the throw reaches the serve entry
 * point, which prints the message and exits non-zero; no catch site
 * discriminates on the class. A typo therefore refuses startup instead of
 * silently disabling delivery.
 *
 * 日本語
 * daemon 起動前にオペレーターが修正しなければならないテンプレートマップ（の誤り）を表す。
 * リゾルバーは設定読み込みの try/catch の外で動くので、この throw は serve のエントリーポイントまで届き、
 * そこでメッセージを表示して非 0 で終了する。このクラスで分岐する catch 箇所は無い。
 * したがってタイプミスがあると、配信が黙って無効化されるのではなく起動自体が拒否される。
 * 【補足】`override readonly name` は Error.name を上書きする宣言（TypeScript の override 修飾子は
 * Java の @Override に相当し、親に同名メンバーが無ければコンパイルエラーになる）。
 */
export class InvalidSessionPrWatchConfigError extends Error {
  override readonly name = 'InvalidSessionPrWatchConfigError';
}

// 【補足】解決済みの PR ウォッチ設定。resolveSessionPrWatchConfig() の戻り値。
export interface SessionPrWatchConfig {
  /** Empty means the watch is off: no view, no delivery, no ownership claim. （空ならウォッチは無効: 表示も配信も所有権の主張もしない） */
  events: ReadonlySet<PrTransitionType>;
  /**
   * True when the operator configured the subscription themselves: the
   * setting key is present, or the events environment override is non-blank.
   * The deprecated channel alias applies only when this is false, so an
   * explicit setting always wins, including one that subscribes nothing.
   *
   * 日本語
   * オペレーター自身が購読を設定した場合に true: 設定キーが存在するか、events の環境変数上書きが空でない。
   * 非推奨のチャネルエイリアスはこれが false のときだけ適用されるので、明示設定は
   * — 何も購読しない設定であっても — 常に優先される。
   */
  explicit: boolean;
  // 【補足】休眠中（dormant: アクティブでない）のセッションを遷移検知時に起こすかどうか。既定 true。
  wakeDormant: boolean;
  /** Absent keeps delivery on the legacy single winner with the generic prompt. （未指定なら、従来どおり汎用プロンプトで単一の勝者（single winner）セッションに配信する） */
  actions: ReadonlyMap<string, string> | undefined;
}

/** One GitHub channel this daemon hosts, as the deprecated alias reads it. （この daemon がホストする GitHub チャネル 1 つ分。非推奨エイリアスが読む形） */
export interface HostedGithubChannel {
  name: string;
  /** Normalised watch host (bare hostname, no port) of the channel's PRs. （チャネルが扱う PR の正規化済みウォッチホスト。ポート無しのホスト名） */
  host: string;
  prWatchEvents?: unknown;
  boundSessionActions?: unknown;
  deliverToBoundSessions?: unknown;
}

/**
 * The effective subscription after the explicit setting and, when the
 * operator set none, the deprecated per-host channel alias.
 *
 * 日本語
 * 明示設定、またはオペレーターが何も設定していない場合は非推奨のホスト単位チャネルエイリアスを
 * 反映した、実効的な購読内容。
 * 【補足】ドレイン処理（pr-watch-drain.ts）がこのインターフェース経由で「どの遷移を、どのテンプレートで
 * 配信するか」を問い合わせる。
 */
export interface PrWatchSubscription {
  /** The effective event set for a normalised watch host. （正規化済みウォッチホストに対する実効イベント集合） */
  eventsForHost(host: string): ReadonlySet<PrTransitionType>;
  /**
   * The templates for one transition type on one host. `undefined` keeps the
   * legacy single winner; a map — possibly empty — selects role-aware
   * delivery. An empty map means no role subscribed that type, which is how a
   * role-aware channel with no matching key receives nothing.
   *
   * 日本語
   * あるホスト上の、ある遷移種別に対するテンプレート群。`undefined` は従来の単一勝者方式を維持し、
   * マップ（空の場合もある）はロール対応（role-aware）配信を選ぶ。空のマップは、その種別を
   * 購読しているロールが無いことを意味し、キーが一致しないロール対応チャネルが何も受け取らない
   * 仕組みはこれによる。
   */
  actionsForEvent(
    type: PrTransitionType,
    host: string,
  ): ReadonlyMap<string, string> | undefined;
  /** Whether any host subscribes any event. （いずれかのホストが何らかのイベントを購読しているか） */
  anyEvents: boolean;
}

// 【補足】共有の空集合・空マップ。毎回 new しないための定数（Readonly 型なので変更されない前提）。
const NO_EVENTS: ReadonlySet<PrTransitionType> = new Set();
const NO_ACTIONS: ReadonlyMap<string, string> = new Map();

/** The shape `serve.sessionPrWatch` takes in settings, before validation. （検証前の、設定内での `serve.sessionPrWatch` の形） */
export interface SessionPrWatchSetting {
  events?: unknown;
  wakeDormant?: unknown;
  actions?: unknown;
}

// 【補足】events 設定（または環境変数を split したもの）を遷移種別の集合に変換する。
// 配列でない・文字列以外の要素がある → 警告して空集合（全体を無効扱い）。
// 未知の種別 → その要素だけ警告して無視（ウォッチを狭めるだけ）。空要素 → 黙って無視。
function parseEvents(
  raw: unknown,
  source: string,
  onWarning: (message: string) => void,
): ReadonlySet<PrTransitionType> {
  if (raw === undefined) return new Set();
  // Only a list is accepted here. The environment's comma-separated form is
  // split by the caller, so a settings value written as a string stays the
  // type error the schema declares it to be.
  // ここで受け付けるのはリストだけ。環境変数のカンマ区切り形式は呼び出し側が分割するので、
  // 文字列で書かれた設定値は、スキーマが宣言しているとおり型エラーのまま扱われる。
  if (!Array.isArray(raw)) {
    onWarning(
      `qwen serve: ignoring invalid ${source} (expected a list of transition types)`,
    );
    return new Set();
  }
  const events = new Set<PrTransitionType>();
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      onWarning(
        `qwen serve: ignoring invalid ${source} (every entry must be a transition type)`,
      );
      return new Set();
    }
    // Fold case the same way the channel alias does: the two spellings of
    // one event must not behave differently when an operator migrates a
    // value from prWatchEvents into this setting (or its env form).
    // チャネルエイリアスと同じ方法で大文字小文字を畳み込む: オペレーターが prWatchEvents の値を
    // この設定（またはその環境変数形式）へ移行したとき、同じイベントの 2 通りの綴りが
    // 異なる挙動をしてはならない。
    const name = entry.trim().toLowerCase();
    // A blank member comes from a trailing comma in the env form; it names no
    // event, so it is ignored rather than invalidating the whole list.
    // 空の要素は環境変数形式の末尾カンマから生じる。イベントを指していないので、
    // リスト全体を無効にするのではなく無視する。
    if (name === '') continue;
    if (!PR_TRANSITION_TYPES.has(name as PrTransitionType)) {
      // A bad member narrows the watch, as the design states; emptying the
      // whole list would instead silence it while `explicit` still suppresses
      // the alias.
      // 不正な要素は、設計どおりウォッチを狭めるだけにする。リスト全体を空にすると、
      // `explicit` が依然としてエイリアスを抑止したまま、ウォッチが沈黙してしまう。
      onWarning(
        `qwen serve: ignoring unrecognized transition type ${entry.trim()} in ${source}`,
      );
      continue;
    }
    events.add(name as PrTransitionType);
  }
  return events;
}

// 【補足】wakeDormant を真偽値に変換する。未指定 → true（既定）。boolean はそのまま、
// 文字列は '1'/'true' → true、'0'/'false' → false。それ以外は警告して既定値 true。
function parseWakeDormant(
  raw: unknown,
  source: string,
  onWarning: (message: string) => void,
): boolean {
  if (raw === undefined) return true;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const value = raw.trim().toLowerCase();
    if (value === '1' || value === 'true') return true;
    if (value === '0' || value === 'false') return false;
  }
  onWarning(
    `qwen serve: ignoring invalid ${source} (expected a boolean); keeping the default`,
  );
  return true;
}

/**
 * Resolve the effective configuration. `actions` validation throws, so a
 * template typo refuses the boot rather than silently disabling delivery;
 * an unrecognized `events` member or a bad `wakeDormant` value warns and
 * narrows the watch, because neither can disable a delivery the operator
 * asked for.
 *
 * 日本語
 * 実効設定を解決する。`actions` の検証は例外を投げるので、テンプレートのタイプミスは配信を
 * 黙って無効化するのではなく起動を拒否する。一方、未知の `events` 要素や不正な `wakeDormant` の値は
 * 警告してウォッチを狭める。どちらもオペレーターが求めた配信を無効化しうるものではないため。
 *
 * 【補足】手順:
 *   1. rawSetting がオブジェクトか確認（違えば警告して未設定扱い）。未知のサブキーも警告。
 *   2. events: 環境変数 QWEN_SESSION_PR_WATCH_EVENTS が空でなければそれを優先、無ければ設定値。
 *   3. wakeDormant: 同様に環境変数 QWEN_SESSION_PR_WATCH_WAKE_DORMANT を優先。
 *   4. actions: channel-base の boundActionTemplateEntries / validateBoundActionEntries で検証。
 *      失敗したら InvalidSessionPrWatchConfigError に包んで再 throw（起動失敗）。
 *   5. explicit は「設定キーがある」または「events の環境変数が空でない」で true。
 * onWarning の既定値 `() => {}` は何もしない関数（警告を捨てる）。
 */
export function resolveSessionPrWatchConfig(
  rawSetting: unknown,
  env: Readonly<Record<string, string | undefined>>,
  onWarning: (message: string) => void = () => {},
): SessionPrWatchConfig {
  // The fast-path summary carries serve sub-keys untyped, so this consumer
  // narrows and validates rather than trusting a cast at the call site — the
  // same shape `maxSessionsFromSettings` uses.
  // 高速経路の設定サマリーは serve のサブキーを型無しで運ぶので、このコンシューマーは呼び出し側の
  // キャストを信用せず、自分で型を絞り込んで検証する — `maxSessionsFromSettings` と同じやり方。
  const setting: SessionPrWatchSetting | undefined =
    rawSetting !== null &&
    typeof rawSetting === 'object' &&
    !Array.isArray(rawSetting)
      ? (rawSetting as SessionPrWatchSetting)
      : undefined;
  if (rawSetting !== undefined && setting === undefined) {
    onWarning(
      'qwen serve: ignoring invalid serve.sessionPrWatch (expected an object)',
    );
  }
  if (setting !== undefined) {
    for (const key of Object.keys(setting)) {
      if (key !== 'events' && key !== 'wakeDormant' && key !== 'actions') {
        // A mistyped sub-key would otherwise make the config explicit with no
        // events — silently suppressing the deprecated per-host alias.
        // サブキーをタイプミスすると、イベント無しの明示設定扱いになってしまい、
        // 非推奨のホスト単位エイリアスを黙って抑止することになる（だから警告する）。
        onWarning(`qwen serve: ignoring unknown serve.sessionPrWatch.${key}`);
      }
    }
  }
  const envEvents = env[SESSION_PR_WATCH_EVENTS_ENV];
  const events =
    envEvents === undefined || envEvents.trim() === ''
      ? parseEvents(setting?.events, 'serve.sessionPrWatch.events', onWarning)
      : parseEvents(
          envEvents.split(','),
          SESSION_PR_WATCH_EVENTS_ENV,
          onWarning,
        );

  const envWake = env[SESSION_PR_WATCH_WAKE_DORMANT_ENV];
  const wakeDormant =
    envWake === undefined || envWake.trim() === ''
      ? parseWakeDormant(
          setting?.wakeDormant,
          'serve.sessionPrWatch.wakeDormant',
          onWarning,
        )
      : parseWakeDormant(envWake, SESSION_PR_WATCH_WAKE_DORMANT_ENV, onWarning);

  const source = {
    settingName: 'serve.sessionPrWatch.actions',
    ownerLabel: 'for the daemon',
  };
  let actions: ReadonlyMap<string, string> | undefined;
  try {
    const entries = boundActionTemplateEntries(setting?.actions, source);
    actions =
      entries === undefined
        ? undefined
        : validateBoundActionEntries(entries, source, ACTION_VOCABULARY);
  } catch (error) {
    throw new InvalidSessionPrWatchConfigError(
      error instanceof Error ? error.message : String(error),
    );
  }

  return {
    events,
    explicit:
      rawSetting !== undefined ||
      (envEvents !== undefined && envEvents.trim() !== ''),
    wakeDormant,
    actions,
  };
}

// 【補足】エイリアス解決の中間表現。チャネル 1 つ分の解析結果。
interface ParsedAliasChannel {
  name: string;
  host: string;
  events: ReadonlySet<PrTransitionType>;
  /** Undefined keeps the legacy single winner for this channel. （undefined ならこのチャネルは従来の単一勝者方式） */
  templates: ReadonlyMap<string, string> | undefined;
  /** The keys that can resolve each type, following the template chain. （テンプレートの解決チェーンをたどって、各種別を解決しうるキー群） */
  actionsByType: ReadonlyMap<PrTransitionType, ReadonlyMap<string, string>>;
}

// 【補足】チャネル設定 prWatchEvents の解析。parseEvents と同様だが、ログ関数・メッセージがエイリアス用。
function parseAliasEvents(
  raw: unknown,
  channelName: string,
  log: (message: string) => void,
): ReadonlySet<PrTransitionType> {
  if (raw === undefined) return NO_EVENTS;
  if (!Array.isArray(raw)) {
    log(
      `PR watch: ignoring prWatchEvents for channel ${channelName} (expected a list)`,
    );
    return NO_EVENTS;
  }
  const events = new Set<PrTransitionType>();
  for (const value of raw) {
    if (typeof value !== 'string') {
      log(
        `PR watch: ignoring prWatchEvents for channel ${channelName} (every entry must be a transition type)`,
      );
      return NO_EVENTS;
    }
    const name = value.trim().toLowerCase();
    if (name === '') continue;
    if (!PR_TRANSITION_TYPES.has(name as PrTransitionType)) {
      // Drop only the unrecognized member: one stale value must not discard
      // the events the channel does subscribe to.
      // 未知の要素だけを捨てる: 古い値 1 つのために、チャネルが実際に購読しているイベントまで
      // 捨ててはならない。
      log(
        `PR watch: ignoring unrecognized transition type ${value.trim()} in prWatchEvents for channel ${channelName}`,
      );
      continue;
    }
    events.add(name as PrTransitionType);
  }
  return events;
}

/**
 * The channel's templates as strings. Keys this alias does not recognise —
 * notification reasons, for example — are kept in the map and simply never
 * match a transition type; the channel itself is the validator for them.
 *
 * 日本語
 * チャネルのテンプレートを文字列として取り出す。このエイリアスが認識しないキー（例えば
 * 通知理由（notification reason））もマップに残し、単に遷移種別と一致しないだけにする。
 * それらのキーの検証はチャネル自身が担う。
 * 【補足】空文字・非文字列の値は警告して捨てる。1 件も残らなければ undefined（＝単一勝者方式）。
 */
function parseAliasTemplates(
  raw: unknown,
  channelName: string,
  log: (message: string) => void,
): ReadonlyMap<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    log(
      `PR watch: ignoring boundSessionActions for channel ${channelName} (expected an object)`,
    );
    return undefined;
  }
  const templates = new Map<string, string>();
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'string' || value.trim() === '') {
      log(
        `PR watch: ignoring boundSessionActions["${key}"] for channel ${channelName} (expected a non-empty template)`,
      );
      continue;
    }
    templates.set(key, value.trim());
  }
  return templates.size > 0 ? templates : undefined;
}

/**
 * The subset of a role-aware channel's templates that resolves one type,
 * after stripping the channel's `watch:` prefix. `default` and `<role>:default`
 * are kept: the resolution chain falls back to them.
 *
 * 日本語
 * ロール対応チャネルのテンプレートのうち、ある 1 つの種別を解決するものだけを、チャネルの
 * `watch:` 接頭辞を取り除いて抜き出す。`default` と `<role>:default` は残す: 解決チェーンが
 * それらにフォールバックするため。
 * 【補足】例: type='ci_failure' のとき、
 *   'default' → 'default'、'watch:ci_failure' → 'ci_failure'、
 *   'fix:watch:ci_failure' → 'fix:ci_failure'、'review:default' → 'review:default'。
 *   'watch:merge_conflict' や未知ロールのキーは含めない。
 */
function aliasActionsForType(
  templates: ReadonlyMap<string, string>,
  type: PrTransitionType,
): ReadonlyMap<string, string> {
  const actions = new Map<string, string>();
  for (const [key, value] of templates) {
    if (key === 'default') {
      actions.set('default', value);
      continue;
    }
    if (key === `watch:${type}`) {
      actions.set(type, value);
      continue;
    }
    const colon = key.indexOf(':');
    if (colon === -1) continue;
    const role = key.slice(0, colon);
    if (!(PR_BINDING_ROLES as readonly string[]).includes(role)) continue;
    const event = key.slice(colon + 1);
    if (event === 'default') actions.set(`${role}:default`, value);
    else if (event === `watch:${type}`) actions.set(`${role}:${type}`, value);
  }
  return actions;
}

// 【補足】そのマップで、ロール無し、または review/verify/fix のいずれかのロールについて、
// 指定種別のテンプレートが 1 つでも解決できれば true（＝このチャネルは配信可能）。
function aliasCanDeliver(
  actions: ReadonlyMap<string, string>,
  type: PrTransitionType,
): boolean {
  if (actions.size === 0) return false;
  if (resolveBoundActionTemplate(actions, undefined, type) !== undefined) {
    return true;
  }
  return PR_BINDING_ROLES.some(
    (role) => resolveBoundActionTemplate(actions, role, type) !== undefined,
  );
}

/**
 * The deprecated per-host alias: each hosted GitHub channel contributes its
 * `prWatchEvents` and its `watch:*` actions for PRs on its web host. An
 * explicit setting never reaches here, so it wins by construction.
 *
 * 日本語
 * 非推奨のホスト単位エイリアス: ホストされている各 GitHub チャネルは、そのチャネルの Web ホスト上の
 * PR について、自身の `prWatchEvents` と `watch:*` アクションを提供する。明示設定はここに
 * 到達しないので、構造上明示設定が必ず優先される。
 *
 * 【補足】処理の流れ:
 *   1. deliverToBoundSessions が true のチャネルだけ対象に、イベントとテンプレートを解析。
 *   2. ホストごとにグループ化（同名チャネルは 1 つにまとめる）。
 *   3. ホストごとにイベントの和集合を作り、種別ごとに「名前順で最初の配信可能なチャネル」を選ぶ。
 *      配信可能なチャネルが複数あればログで通知する（競合）。
 *   4. eventsForHost / actionsForEvent をクロージャで返す。
 */
function resolveAlias(
  channels: readonly HostedGithubChannel[],
  log: (message: string) => void,
): PrWatchSubscription {
  const parsed: ParsedAliasChannel[] = [];
  for (const channel of channels) {
    // The channel requires this for prWatchEvents; a stale configuration that
    // violates it must contribute neither events nor actions.
    // チャネルは prWatchEvents にこの設定を必須としている。それに違反する古い設定は、
    // イベントもアクションも提供してはならない。
    if (channel.deliverToBoundSessions !== true) continue;
    const events = parseAliasEvents(channel.prWatchEvents, channel.name, log);
    if (events.size === 0) continue;
    const templates = parseAliasTemplates(
      channel.boundSessionActions,
      channel.name,
      log,
    );
    const actionsByType = new Map<
      PrTransitionType,
      ReadonlyMap<string, string>
    >();
    if (templates !== undefined) {
      for (const type of events) {
        actionsByType.set(type, aliasActionsForType(templates, type));
      }
    }
    parsed.push({
      name: channel.name,
      host: channel.host,
      events,
      templates,
      actionsByType,
    });
  }

  const byHost = new Map<string, ParsedAliasChannel[]>();
  for (const channel of parsed) {
    const list = byHost.get(channel.host) ?? [];
    // Two workspaces may carry the same channel name; the first by name is
    // the one the conflict rule selects, so one entry per name is enough.
    // 2 つのワークスペースが同じチャネル名を持つことがある。競合ルールが選ぶのは名前順で最初のものなので、
    // 名前ごとに 1 エントリで十分。
    if (!list.some((existing) => existing.name === channel.name)) {
      list.push(channel);
    }
    byHost.set(channel.host, list);
  }

  const eventsByHost = new Map<string, ReadonlySet<PrTransitionType>>();
  const actionsByHost = new Map<
    string,
    Map<PrTransitionType, ReadonlyMap<string, string> | undefined>
  >();
  const activeHosts: string[] = [];
  for (const [host, hostChannels] of byHost) {
    const events = new Set<PrTransitionType>();
    for (const channel of hostChannels) {
      for (const type of channel.events) events.add(type);
    }
    if (events.size === 0) continue;
    activeHosts.push(host);
    eventsByHost.set(host, events);
    const sorted = [...hostChannels].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    const selections = new Map<
      PrTransitionType,
      ReadonlyMap<string, string> | undefined
    >();
    for (const type of events) {
      const candidates = sorted.filter((channel) => channel.events.has(type));
      const deliverable = candidates.filter(
        (channel) =>
          channel.templates === undefined ||
          aliasCanDeliver(channel.actionsByType.get(type)!, type),
      );
      // A role-aware channel with no key for this type is still selected when
      // no channel can deliver: it stays role-aware, and the drain drops the
      // entry because no role subscribed it. Falling back to the single
      // winner would deliver to everyone instead.
      // どのチャネルも配信できない場合でも、この種別のキーを持たないロール対応チャネルは選ばれる:
      // ロール対応のままとなり、どのロールも購読していないのでドレインがそのエントリを捨てる。
      // 単一勝者にフォールバックすると、逆に全員へ配信してしまう。
      // 【補足】`!`（非 null アサーション）は「ここでは undefined にならない」とコンパイラーに伝える記法。
      const chosen = deliverable.length > 0 ? deliverable[0]! : candidates[0]!;
      selections.set(
        type,
        chosen.templates === undefined
          ? undefined
          : chosen.actionsByType.get(type)!,
      );
      if (deliverable.length > 1) {
        log(
          `PR watch: channels ${deliverable.map((c) => c.name).join(', ')} on ${host} all deliver ${type}; using ${chosen.name}`,
        );
      }
    }
    actionsByHost.set(host, selections);
  }

  if (activeHosts.length > 0) {
    log(
      `PR watch: reading the deprecated channel alias for ${activeHosts.join(', ')}`,
    );
  }

  return {
    eventsForHost: (host) => eventsByHost.get(host) ?? NO_EVENTS,
    // An unsubscribed type (or host) yields the empty map, not undefined: the
    // drain reads undefined as the legacy single-winner and would deliver a
    // pending entry for an event the operator just removed.
    // 購読されていない種別（またはホスト）には undefined ではなく空マップを返す: ドレインは
    // undefined を従来の単一勝者方式と解釈し、オペレーターが削除したばかりのイベントの
    // 保留エントリを配信してしまうため。
    actionsForEvent: (type, host) => {
      const byType = actionsByHost.get(host);
      if (!byType || !byType.has(type)) return NO_ACTIONS;
      return byType.get(type);
    },
    anyEvents: activeHosts.length > 0,
  };
}

/** The effective subscription: explicit setting first, deprecated alias else. （実効購読: 明示設定を優先し、無ければ非推奨エイリアス） */
// 【補足】packages/cli/src/serve/run-qwen-serve.ts で、チャネル設定が変わるたび（prWatchChannelsSignature の変化時）に呼ばれる。
export function resolvePrWatchSubscription(
  config: SessionPrWatchConfig,
  channels: readonly HostedGithubChannel[],
  log: (message: string) => void = () => {},
): PrWatchSubscription {
  if (config.explicit) {
    return {
      eventsForHost: () => config.events,
      // undefined keeps the legacy single winner; an explicitly configured
      // empty map stays empty so no role matches and pending entries drop.
      // undefined は従来の単一勝者方式を維持する。明示的に設定された空マップは空のままにし、
      // どのロールにも一致せず保留エントリが捨てられるようにする。
      actionsForEvent: () =>
        config.actions === undefined ? undefined : config.actions,
      anyEvents: config.events.size > 0,
    };
  }
  return resolveAlias(channels, log);
}

/** A stable identity for the alias inputs, so an edit rebuilds the deps. （エイリアス入力の安定した識別子。設定が編集されたら deps を作り直すために使う） */
// 【補足】各チャネルの関連フィールドを NUL（\u0000）区切りで連結し、ソートして \u0001 で結合する。
// ソートするのでチャネルの並び順が変わっただけではシグネチャは変わらない。
export function prWatchChannelsSignature(
  channels: readonly HostedGithubChannel[],
): string {
  return [...channels]
    .map(
      (channel) =>
        `${channel.host}\u0000${channel.name}\u0000${JSON.stringify(channel.prWatchEvents ?? null)}\u0000${JSON.stringify(channel.boundSessionActions ?? null)}\u0000${String(channel.deliverToBoundSessions ?? null)}`,
    )
    .sort()
    .join('\u0001');
}
