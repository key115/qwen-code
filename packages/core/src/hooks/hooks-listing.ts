/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 現在のセッションで「設定されているフック」と「それが今実行されるか
// （されないならその理由）」を表示用の行（HooksListingRow）に平坦化して一覧化する。
// フックを登録・実行することは一切なく、読み取り専用。
// 呼び出し元: packages/cli/src/ui/opentui/dialogs-hooks.tsx（/hooks ダイアログ）、
// packages/cli/src/acp-integration/acpAgent.ts（ACP クライアント向けのフック一覧応答）。
// データ源: HookSystem のレジストリ（settings・拡張機能・サブエージェント）、
// 承認待ち/信頼待ちで保留されたプロジェクトフック、SessionHooksManager のセッションフック。
// 【補足】無効化の理由は外側のゲートから順に判定する（bareMode > safeMode > disableAllHooks >
// フォルダー信頼 > 承認 > 個別スイッチ）。

import type { Config } from '../config/config.js';
import type { HookConfig } from './types.js';
import {
  hasUnsupportedCommandHookArgs,
  hookRegistryIdentity,
} from './hookRegistry.js';
import { HookEventName, HookType, HooksConfigSource } from './types.js';

/**
 * Where a listed hook lives. `registry` rows come from settings files and
 * extensions, plus the hooks a subagent attaches while it runs; `session`
 * rows are hooks registered for the current session by skills or the SDK.
 * `source` alone cannot tell the two apart, because a subagent's hooks sit in
 * the registry with the source `session`.
 *
 * 日本語
 * 一覧に載るフックの所在。`registry` 行は設定ファイルと拡張機能から来るもの、および
 * サブエージェントが実行中に付与するフック。`session` 行は、スキルや SDK によって現在の
 * セッション用に登録されたフック。サブエージェントのフックはソース `session` でレジストリに
 * 置かれるため、`source` だけでは両者を区別できない。
 */
export type HooksListingOrigin = 'registry' | 'session';

/**
 * Why a listed hook will not run. Checked outermost-first: the inner toggles
 * are unobservable once an outer gate is closed, so a row reports the gate the
 * user has to open first.
 *
 * 日本語
 * 一覧のフックが実行されない理由。外側から順に判定する: 外側のゲートが閉じている間は
 * 内側のスイッチの状態は観測できないので、行にはユーザーが最初に開けるべきゲートを報告する。
 * 【補足】文字列リテラルのユニオン型。Java の enum 相当だが、値はそのまま文字列として JSON に載る。
 */
export type HooksListingDisabledReason =
  | 'bareMode'
  | 'safeMode'
  | 'allHooksDisabled'
  | 'untrusted'
  | 'pendingApproval'
  | 'rejected'
  | 'registryDisabled';

/** One configured hook, flattened for display. （設定済みフック 1 件を表示用に平坦化したもの） */
export interface HooksListingRow {
  eventName: HookEventName;
  /** The matcher as configured; omitted when the entry has none. （設定どおりのマッチャー。エントリに無ければ省略） */
  matcher?: string;
  sequential?: boolean;
  source: HooksConfigSource;
  origin: HooksListingOrigin;
  /** Whether this hook would run now, with every gate below applied. （以下のすべてのゲートを適用した上で、このフックが今実行されるかどうか） */
  enabled: boolean;
  /** Set exactly when `enabled` is false. （`enabled` が false のときに限り設定される） */
  disabledReason?: HooksListingDisabledReason;
  /**
   * Registered from repository-controlled configuration (a project skill's
   * frontmatter) and therefore run only while the folder is trusted.
   *
   * 日本語
   * リポジトリが制御する設定（プロジェクトスキルのフロントマター）から登録されたもので、
   * そのためフォルダーが信頼されている間だけ実行される。
   */
  trustGated?: boolean;
  /**
   * The subagent that attached this entry while it runs. Present only on
   * ephemeral per-agent registry entries; a consumer must not present these as
   * the user's own session hooks.
   *
   * 日本語
   * 実行中にこのエントリを付与したサブエージェント。エージェントごとの一時的なレジストリエントリに
   * だけ存在する。利用側はこれをユーザー自身のセッションフックとして表示してはならない。
   */
  agentScope?: string;
  hookType: HookType;
  /** One-line identity, the text the ink /hooks handler list shows. （1 行の識別表示。ink 版 /hooks のハンドラー一覧が表示するテキスト） */
  displayText: string;
  /** The literal command, URL or prompt, when the hook type has one. （フック種別が持つ場合の、コマンド・URL・プロンプトそのもの） */
  commandText?: string;
  name?: string;
  description?: string;
  timeout?: number;
  statusMessage?: string;
  /** HTTP hooks: `once`. （HTTP フックの `once`） */
  runsOnce?: boolean;
  /** Command hooks: `async`. （コマンドフックの `async`） */
  runsInBackground?: boolean;
  /** HTTP hooks: `if`. （HTTP フックの `if`） */
  condition?: string;
  /** Session rows: the id the session hooks manager assigned. （セッション行: セッションフックマネージャーが割り当てた ID） */
  hookId?: string;
  /** Session rows registered by a skill: the skill's root directory. （スキルが登録したセッション行: スキルのルートディレクトリ） */
  skillRoot?: string;
  /**
   * The hook configuration itself, for in-process consumers that need a
   * field this row does not flatten. It can carry `env` and HTTP `headers`,
   * which may hold secrets, so serialize it field by field, never whole.
   *
   * 日本語
   * フック設定そのもの。この行が平坦化していないフィールドを必要とするプロセス内の利用側向け。
   * `env` や HTTP の `headers` を含むことがあり、そこには秘密情報が入り得るので、シリアライズ
   * するときはフィールドごとに行い、決して丸ごと出力しないこと。
   */
  config: HookConfig;
}

/**
 * Under `disableAllHooks` there is no hook system, so rows come from the
 * settings the session was built with and all of them are disabled. Safe and
 * bare mode load no hook settings at all, so their listing has no rows: a
 * consumer must use `safeMode` / `bareMode` to say that no hooks are loaded in
 * that mode, never that zero hooks are configured.
 *
 * 日本語
 * `disableAllHooks` のもとではフックシステムが存在しないので、行はセッション構築時の設定から作られ、
 * すべて無効として表示される。セーフモードとベアモードはフック設定を一切読み込まないので、
 * その一覧には行が無い: 利用側は `safeMode` / `bareMode` を使って「このモードではフックが
 * 読み込まれていない」と伝えるべきで、「設定されたフックが 0 件」と伝えてはならない。
 */
export interface HooksListing {
  rows: HooksListingRow[];
  /**
   * `config.getDisableAllHooks()`: true under `disableAllHooks`, safe mode
   * and bare mode alike.
   *
   * 日本語
   * `config.getDisableAllHooks()` の値: `disableAllHooks`、セーフモード、ベアモードのいずれでも true。
   */
  allDisabled: boolean;
  safeMode: boolean;
  bareMode: boolean;
}

// 【補足】Pick<Config, ...> は Config から指定メソッドだけを抜き出した型。この関数が必要とする
// 最小限のインターフェースだけに依存させ、テストで軽量なモックを渡しやすくしている
// （Java でいえば必要なメソッドだけの interface を切り出すのに相当）。Partial<...> の
// 2 メソッドは任意（実装していない Config 互換オブジェクトも許容）。
export type HooksListingConfig = Pick<
  Config,
  | 'getHookSystem'
  | 'getDisableAllHooks'
  | 'isSafeMode'
  | 'getBareMode'
  | 'getSessionId'
  | 'isTrustedFolder'
  | 'isExplicitlyTrustedFolder'
  | 'getSystemHooks'
  | 'getUserHooks'
  | 'getProjectHooks'
  | 'getTrustWithheldProjectHooks'
  | 'getExtensions'
> &
  Partial<Pick<Config, 'getWithheldProjectHooks' | 'isProjectHooksRejected'>>;

const PROMPT_DISPLAY_LIMIT = 50;

/**
 * One-line identity for a hook. A port of `describeHook` in
 * packages/cli/src/ui/components/hooks/HandlerListBody.tsx: keep the two in
 * step until the ink dialog reads this listing too.
 *
 * 日本語
 * フックの 1 行の識別表示。packages/cli/src/ui/components/hooks/HandlerListBody.tsx の
 * `describeHook` を移植したもの: ink のダイアログもこの一覧を読むようになるまで、両者を同期させておくこと。
 * 【補足】default 節の `const exhaustive: never = config` は網羅性チェック。HookType に新しい種別が
 * 増えて case を書き忘れると、ここでコンパイルエラーになる（Java の sealed + switch パターンに近い）。
 */
export function describeHookConfig(config: HookConfig): string {
  switch (config.type) {
    case HookType.Command:
      return config.command || '';
    case HookType.Http:
      return config.name || config.url || '';
    case HookType.Function:
      return config.name || config.id || 'function-hook';
    case HookType.Prompt: {
      if (config.name) return config.name;
      const prompt = config.prompt || '';
      return prompt.length > PROMPT_DISPLAY_LIMIT
        ? `${prompt.slice(0, PROMPT_DISPLAY_LIMIT)}...`
        : prompt;
    }
    default: {
      const exhaustive: never = config;
      void exhaustive;
      return '';
    }
  }
}

// 【補足】フック種別ごとの「本体」文字列（コマンド・URL・プロンプト）を返す。関数フックには無い。
function commandTextFor(config: HookConfig): string | undefined {
  switch (config.type) {
    case HookType.Command:
      return config.command;
    case HookType.Http:
      return config.url;
    case HookType.Prompt:
      return config.prompt;
    default:
      return undefined;
  }
}

// 【補足】行を作るための配置情報（どのイベント・ソースに属し、どのゲートの影響を受けるか）。
interface RowPlacement {
  eventName: HookEventName;
  matcher?: string;
  sequential?: boolean;
  source: HooksConfigSource;
  origin: HooksListingOrigin;
  /** The entry's own switch; `true` for entries that have none. （エントリ自身のスイッチ。スイッチを持たないエントリは `true`） */
  entryEnabled: boolean;
  trustGated?: boolean;
  /** A project hook the approval gate keeps out of the registry. （承認ゲートによってレジストリから除外されているプロジェクトフック） */
  pendingApproval?: boolean | 'rejected';
  agentScope?: string;
  hookId?: string;
  skillRoot?: string;
}

/** The session-wide switches a row's enabled state depends on. （行の有効状態が依存する、セッション全体のスイッチ） */
export interface HooksListingGates {
  bareMode: boolean;
  safeMode: boolean;
  allDisabled: boolean;
  trustedFolder: boolean;
}

/**
 * Whether a hook with this placement would run, and if not, the outermost
 * reason: bare mode, then safe mode, then `disableAllHooks`, then folder trust
 * for trust-gated entries, then project hooks approval, then the entry's own
 * switch.
 *
 * 日本語
 * この配置のフックが実行されるかどうか、されないなら最も外側の理由を返す: ベアモード、
 * 次にセーフモード、次に `disableAllHooks`、次に信頼ゲート付きエントリのフォルダー信頼、
 * 次にプロジェクトフックの承認、最後にエントリ自身のスイッチ。
 * 【補足】戻り値型 `{ enabled: true } | { enabled: false; reason: ... }` は判別可能ユニオン
 * （discriminated union）。enabled を確認すると TypeScript が reason の有無を自動で絞り込む。
 */
export function resolveRowEnabled(
  placement: {
    entryEnabled: boolean;
    trustGated?: boolean;
    pendingApproval?: boolean | 'rejected';
  },
  gates: HooksListingGates,
): { enabled: true } | { enabled: false; reason: HooksListingDisabledReason } {
  if (gates.bareMode) return { enabled: false, reason: 'bareMode' };
  if (gates.safeMode) return { enabled: false, reason: 'safeMode' };
  if (gates.allDisabled) return { enabled: false, reason: 'allHooksDisabled' };
  if (placement.trustGated === true && !gates.trustedFolder) {
    return { enabled: false, reason: 'untrusted' };
  }
  if (placement.pendingApproval === 'rejected') {
    return { enabled: false, reason: 'rejected' };
  }
  if (placement.pendingApproval === true) {
    return { enabled: false, reason: 'pendingApproval' };
  }
  if (!placement.entryEnabled) {
    return { enabled: false, reason: 'registryDisabled' };
  }
  return { enabled: true };
}

// 【補足】フック設定と配置情報から表示用の行を作る。`...(cond ? { key } : {})` の条件付き
// スプレッドを多用し、値が無いフィールドはキー自体を出力しない（undefined を含めない）。
function toRow(
  config: HookConfig,
  placement: RowPlacement,
  gates: HooksListingGates,
): HooksListingRow {
  const state = resolveRowEnabled(placement, gates);
  const commandText = commandTextFor(config);
  const runsInBackground =
    config.type === HookType.Command && config.async === true;
  const runsOnce = config.type === HookType.Http && config.once === true;
  const condition = config.type === HookType.Http ? config.if : undefined;
  return {
    eventName: placement.eventName,
    ...(placement.matcher ? { matcher: placement.matcher } : {}),
    ...(placement.sequential !== undefined
      ? { sequential: placement.sequential }
      : {}),
    source: placement.source,
    origin: placement.origin,
    enabled: state.enabled,
    ...(state.enabled ? {} : { disabledReason: state.reason }),
    ...(placement.trustGated === true ? { trustGated: true } : {}),
    ...(placement.agentScope !== undefined
      ? { agentScope: placement.agentScope }
      : {}),
    hookType: config.type,
    displayText: describeHookConfig(config),
    ...(commandText !== undefined ? { commandText } : {}),
    ...(config.name !== undefined ? { name: config.name } : {}),
    ...(config.description !== undefined
      ? { description: config.description }
      : {}),
    ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
    ...(config.statusMessage !== undefined
      ? { statusMessage: config.statusMessage }
      : {}),
    ...(runsOnce ? { runsOnce } : {}),
    ...(runsInBackground ? { runsInBackground } : {}),
    ...(condition !== undefined ? { condition } : {}),
    ...(placement.hookId !== undefined ? { hookId: placement.hookId } : {}),
    ...(placement.skillRoot !== undefined
      ? { skillRoot: placement.skillRoot }
      : {}),
    config,
  };
}

const HOOK_EVENT_NAMES: readonly string[] = Object.values(HookEventName);

/** The field each settings hook type must carry, as the registry requires. （レジストリの要求どおり、settings のフック種別ごとに必須のフィールド） */
const LITERAL_FIELD: Readonly<Record<string, string>> = {
  [HookType.Command]: 'command',
  [HookType.Http]: 'url',
  [HookType.Prompt]: 'prompt',
};

// 【補足】戻り値型 `value is ...` はユーザー定義の型ガード。true を返した後の呼び出し側では
// value が Record<string, unknown>（プレーンなオブジェクト）として扱える。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A display-safe copy of one hook read straight from settings, or undefined
 * when the registry would not have accepted it. Function hooks cannot come
 * from settings JSON. Nothing validated these values, so every one that
 * reaches display text is coerced to a string.
 *
 * 日本語
 * settings から直接読んだフック 1 件の、表示しても安全なコピー。レジストリが受け付けなかったで
 * あろうものには undefined を返す。関数フックは settings の JSON からは来ない。これらの値は
 * 何も検証されていないので、表示テキストに到達するものはすべて文字列へ強制変換する。
 * 【補足】`as unknown as HookConfig` は二段キャスト。直接変換できない型同士を、一度 unknown を
 * 経由して強制的に変換する（型安全性を自分で保証する場面で使う）。
 */
function displayableSettingsHook(raw: unknown): HookConfig | undefined {
  if (!isRecord(raw) || hasUnsupportedCommandHookArgs(raw)) return undefined;
  const literalField = LITERAL_FIELD[String(raw['type'])];
  const literal = literalField === undefined ? undefined : raw[literalField];
  if (typeof literal !== 'string' || literal === '') return undefined;
  const copy: Record<string, unknown> = { ...raw };
  for (const field of ['name', 'description', 'statusMessage', 'if']) {
    if (copy[field] === undefined || copy[field] === null) delete copy[field];
    else copy[field] = String(copy[field]);
  }
  if (typeof raw['timeout'] !== 'number') delete copy['timeout'];
  if (typeof raw['async'] !== 'boolean') delete copy['async'];
  if (typeof raw['once'] !== 'boolean') delete copy['once'];
  return copy as unknown as HookConfig;
}

/**
 * Rows for hooks configured in settings and extensions, read without a hook
 * system. Nothing here registers or runs anything: a malformed definition is
 * skipped for display only.
 *
 * 日本語
 * フックシステム無しで読み取った、settings と拡張機能に設定されたフックの行。ここでは何も登録・
 * 実行しない: 不正な定義は表示上でスキップされるだけである。
 */
function rowsFromSettings(
  config: HooksListingConfig,
  gates: HooksListingGates,
): HooksListingRow[] {
  const scopes: Array<[unknown, HooksConfigSource]> = [
    [config.getSystemHooks(), HooksConfigSource.System],
    [config.getUserHooks(), HooksConfigSource.User],
    // The gates withhold the block from the execution accessor; the listing
    // still shows what is configured (allDisabled outranks the other reasons).
    // Approval decision first, matching the registry path's reason priority.
    //
    // 日本語
    // ゲートは実行用のアクセサーからこのブロックを差し止めるが、一覧には設定されている内容を
    // 引き続き表示する（allDisabled は他の理由より優先される）。レジストリ経路の理由の優先順位に
    // 合わせ、承認の判断を最初に見る。
    // 【補足】`?.()` はメソッドが存在しなければ呼ばずに undefined を返す（オプショナル呼び出し）。
    [
      config.getWithheldProjectHooks?.() ??
        config.getTrustWithheldProjectHooks?.() ??
        config.getProjectHooks(),
      HooksConfigSource.Project,
    ],
  ];
  for (const extension of config.getExtensions()) {
    if (extension.isActive && extension.hooks) {
      scopes.push([extension.hooks, HooksConfigSource.Extensions]);
    }
  }
  return settingsRows(scopes, gates);
}

// 【補足】(フック設定ブロック, ソース) の組の列から行を生成する。pendingApproval / trustGated は
// 保留中のプロジェクトフックを表示するときに指定する。
function settingsRows(
  scopes: ReadonlyArray<[unknown, HooksConfigSource]>,
  gates: HooksListingGates,
  pendingApproval: boolean | 'rejected' = false,
  trustGated = false,
): HooksListingRow[] {
  const rows: HooksListingRow[] = [];
  // The registry drops a hook whose source, event, identity, matcher and
  // `sequential` all equal an earlier entry's, comparing the raw values with
  // `===`. Mirror that so this listing shows the rows the registry would keep.
  // A value `===` cannot match (an object or array) never collapses.
  //
  // 日本語
  // レジストリは、ソース・イベント・識別子・マッチャー・`sequential` がすべて先行エントリと等しい
  // フックを、生の値を `===` で比較して捨てる。この一覧もそれに倣い、レジストリが残すであろう行を表示する。
  // `===` で一致し得ない値（オブジェクトや配列）は決して重複扱いにならない。
  // 【補足】keyPart はプリミティブ値だけを "型:値" 文字列にし、オブジェクトなら undefined を返して
  // 重複判定を諦める。
  const seen = new Set<string>();
  const keyPart = (value: unknown): string | undefined =>
    value === null || typeof value !== 'object'
      ? `${typeof value}:${String(value)}`
      : undefined;
  const isDuplicate = (
    eventName: string,
    source: HooksConfigSource,
    raw: unknown,
    definition: Record<string, unknown>,
  ): boolean => {
    const parts = [
      keyPart(hookRegistryIdentity(raw as HookConfig)),
      keyPart(definition['matcher']),
      keyPart(definition['sequential']),
    ];
    if (parts.some((part) => part === undefined)) return false;
    const key = JSON.stringify([eventName, source, ...parts]);
    if (seen.has(key)) return true;
    seen.add(key);
    return false;
  };
  const addScope = (hooks: unknown, source: HooksConfigSource) => {
    if (!isRecord(hooks)) return;
    for (const [eventName, definitions] of Object.entries(hooks)) {
      // Also skips the non-event keys `enabled`, `disabled`, `notifications`.
      // イベント名でないキー `enabled`、`disabled`、`notifications` もスキップする。
      if (!HOOK_EVENT_NAMES.includes(eventName)) continue;
      if (!Array.isArray(definitions)) continue;
      for (const definition of definitions as unknown[]) {
        if (!isRecord(definition) || !Array.isArray(definition['hooks'])) {
          continue;
        }
        const matcher =
          typeof definition['matcher'] === 'string'
            ? definition['matcher']
            : undefined;
        const sequential =
          typeof definition['sequential'] === 'boolean'
            ? definition['sequential']
            : undefined;
        for (const raw of definition['hooks'] as unknown[]) {
          const hookConfig = displayableSettingsHook(raw);
          if (!hookConfig) continue;
          if (isDuplicate(eventName, source, raw, definition)) continue;
          rows.push(
            toRow(
              hookConfig,
              {
                eventName: eventName as HookEventName,
                matcher,
                sequential,
                source,
                origin: 'registry',
                entryEnabled: true,
                ...(pendingApproval ? { pendingApproval } : {}),
                ...(trustGated ? { trustGated: true } : {}),
              },
              gates,
            ),
          );
        }
      }
    }
  };

  for (const [hooks, source] of scopes) addScope(hooks, source);
  return rows;
}

/**
 * Lists every hook the session can run: the registry's entries, followed by
 * the hooks registered for the current session. Each row says whether the hook
 * would run now and, when it would not, why. Rows are not dropped when hooks
 * are disabled, so a caller can show what is configured but switched off.
 *
 * 日本語
 * セッションが実行し得るすべてのフックを列挙する: レジストリのエントリに続けて、現在のセッション用に
 * 登録されたフック。各行は、そのフックが今実行されるか、されないならその理由を示す。フックが無効でも
 * 行は削らないので、呼び出し側は「設定されているがオフになっているもの」を表示できる。
 * 【補足】処理の流れ:
 *   1. ゲート（bare/safe/allDisabled/フォルダー信頼）を集める。
 *   2. HookSystem が無ければ（disableAllHooks の場合のみ）settings から直接行を作って返す。
 *   3. レジストリの全エントリを行にする（エントリ固有の信頼判定があればそれを使う）。
 *   4. 承認待ち、または信頼待ちで保留されたプロジェクトフックを行にする。
 *   5. 現在のセッションのセッションフックを行にする。
 */
export function buildHooksListing(config: HooksListingConfig): HooksListing {
  const listing: HooksListing = {
    rows: [],
    allDisabled: config.getDisableAllHooks(),
    safeMode: config.isSafeMode(),
    bareMode: config.getBareMode(),
  };
  const gates: HooksListingGates = {
    bareMode: listing.bareMode,
    safeMode: listing.safeMode,
    allDisabled: listing.allDisabled,
    trustedFolder: config.isTrustedFolder(),
  };
  const hookSystem = config.getHookSystem();
  if (!hookSystem) {
    // Hooks are off, so there is no registry to read. Under disableAllHooks
    // rows still come from the settings the session was built with, so a user
    // can see WHAT is switched off and why. Nothing here registers or runs
    // anything. Safe and bare mode load no hook settings, so they list
    // nothing, and a Config without a hook system for another reason (not
    // initialized yet, or a helper that skips hooks) lists nothing rather
    // than rows that claim to be enabled.
    //
    // 日本語
    // フックがオフなので、読むべきレジストリが無い。disableAllHooks のもとでも、行はセッション構築時の
    // 設定から作るので、ユーザーは「何が」オフになっていて「なぜ」なのかを見られる。ここでは何も
    // 登録・実行しない。セーフモードとベアモードはフック設定を読み込まないので何も列挙しない。
    // その他の理由（まだ初期化されていない、フックを省くヘルパーなど）でフックシステムを持たない
    // Config も、有効と称する行を出すより、何も列挙しない方を選ぶ。
    if (listing.allDisabled && !listing.safeMode && !listing.bareMode) {
      listing.rows.push(...rowsFromSettings(config, gates));
    }
    return listing;
  }

  for (const entry of hookSystem.getAllHooks()) {
    listing.rows.push(
      toRow(
        entry.config,
        {
          eventName: entry.eventName,
          matcher: entry.matcher,
          sequential: entry.sequential,
          source: entry.source,
          origin: 'registry',
          entryEnabled: entry.enabled,
          agentScope: entry.agentScope,
          trustGated: entry.isSourceTrusted !== undefined,
        },
        entry.isSourceTrusted
          ? { ...gates, trustedFolder: entry.isSourceTrusted() }
          : gates,
      ),
    );
  }
  // Withheld project hooks are not in the registry; list them once, with the
  // most specific reason: a pending/rejected approval decision outranks the
  // trust gate (the decision is the remedy the user can act on right now).
  //
  // 日本語
  // 保留されたプロジェクトフックはレジストリに無い。最も具体的な理由を付けて 1 回だけ列挙する:
  // 承認の保留/拒否の判断は信頼ゲートより優先する（その判断こそがユーザーが今すぐ取れる対処だから）。
  const withheld = config.getWithheldProjectHooks?.();
  if (withheld) {
    listing.rows.push(
      ...settingsRows(
        [[withheld, HooksConfigSource.Project]],
        gates,
        config.isProjectHooksRejected?.() ? 'rejected' : true,
      ),
    );
  } else {
    const trustWithheld = config.getTrustWithheldProjectHooks?.();
    if (trustWithheld) {
      listing.rows.push(
        ...settingsRows(
          [[trustWithheld, HooksConfigSource.Project]],
          { ...gates, trustedFolder: false },
          false,
          true,
        ),
      );
    }
  }

  const sessionId = config.getSessionId();
  if (sessionId) {
    const sessionHooks = hookSystem
      .getSessionHooksManager()
      .getAllSessionHooks(sessionId);
    for (const entry of sessionHooks) {
      listing.rows.push(
        toRow(
          entry.config,
          {
            eventName: entry.eventName,
            matcher: entry.matcher,
            sequential: entry.sequential,
            source: HooksConfigSource.Session,
            origin: 'session',
            // Session hooks have no switch of their own.
            // セッションフックは自前のスイッチを持たない。
            entryEnabled: true,
            trustGated: entry.trustGated,
            hookId: entry.hookId,
            skillRoot: entry.skillRoot,
          },
          // 【補足】信頼ゲート付きのセッションフックは、明示的な信頼（isExplicitlyTrustedFolder）で判定する。
          entry.trustGated
            ? { ...gates, trustedFolder: config.isExplicitlyTrustedFolder() }
            : gates,
        ),
      );
    }
  }

  return listing;
}
