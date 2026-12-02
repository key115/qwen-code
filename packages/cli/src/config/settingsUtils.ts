/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import type { Settings, SettingScope, LoadedSettings } from './settings.js';
import type {
  SettingDefinition,
  SettingsSchema,
  SettingsValue,
} from './settingsSchema.js';
import { getSettingsSchema } from './settingsSchema.js';
import { t } from '../i18n/index.js';
import { isAutoLanguage } from '../i18n/languageUtils.js';

// The schema is now nested, but many parts of the UI and logic work better
// with a flattened structure and dot-notation keys. This section flattens the
// schema into a map for easier lookups.
//
// 日本語
// スキーマは入れ子になっているが、UI やロジックの多くでは、
// 平坦な構造とドット区切りのキーの方が扱いやすい。
// ここでは検索しやすいように、スキーマを平坦なマップに変換する。

type FlattenedSchema = Record<string, SettingDefinition & { key: string }>;

function flattenSchema(schema: SettingsSchema, prefix = ''): FlattenedSchema {
  let result: FlattenedSchema = {};
  for (const key in schema) {
    const newKey = prefix ? `${prefix}.${key}` : key;
    const definition = schema[key];
    result[newKey] = { ...definition, key: newKey };
    if (definition.properties) {
      result = { ...result, ...flattenSchema(definition.properties, newKey) };
    }
  }
  return result;
}

let _FLATTENED_SCHEMA: FlattenedSchema | undefined;

/** Returns a flattened schema, the first call is memoized for future requests. （平坦化したスキーマを返す。初回呼び出しの結果を以降のために記憶する。） */
export function getFlattenedSchema() {
  return (
    _FLATTENED_SCHEMA ??
    (_FLATTENED_SCHEMA = flattenSchema(getSettingsSchema()))
  );
}

function clearFlattenedSchema() {
  _FLATTENED_SCHEMA = undefined;
}

/**
 * Get a setting definition by key
 *
 * 日本語
 * キーで設定の定義を取得する。
 */
export function getSettingDefinition(
  key: string,
): (SettingDefinition & { key: string }) | undefined {
  return getFlattenedSchema()[key];
}

/**
 * Check if a setting requires restart
 *
 * 日本語
 * 設定の反映に再起動が必要か調べる。
 */
export function requiresRestart(key: string): boolean {
  return getFlattenedSchema()[key]?.requiresRestart ?? false;
}

/**
 * Get the default value for a setting
 *
 * 日本語
 * 設定の既定値を取得する。
 */
export function getDefaultValue(key: string): SettingsValue {
  return getFlattenedSchema()[key]?.default;
}

/**
 * Get all setting keys that require restart
 *
 * 日本語
 * 再起動が必要な設定のキーをすべて取得する。
 */
export function getRestartRequiredSettings(): string[] {
  return Object.values(getFlattenedSchema())
    .filter((definition) => definition.requiresRestart)
    .map((definition) => definition.key);
}

/**
 * Recursively gets a value from a nested object using a key path array.
 *
 * 日本語
 * キーパスの配列を使い、入れ子のオブジェクトを再帰的にたどって値を取り出す。
 */
export function getNestedValue(
  obj: Record<string, unknown>,
  path: string[],
): unknown {
  const [first, ...rest] = path;
  if (!first || !(first in obj)) {
    return undefined;
  }
  const value = obj[first];
  if (rest.length === 0) {
    return value;
  }
  if (value && typeof value === 'object' && value !== null) {
    return getNestedValue(value as Record<string, unknown>, rest);
  }
  return undefined;
}

export function getNestedProperty(
  obj: Record<string, unknown>,
  path: string,
): unknown {
  return getNestedValue(obj, path.split('.'));
}

/**
 * Get the effective value for a setting, considering inheritance from higher scopes
 * Returns the value if set, falling back to the default from the schema.
 * Returns undefined when the key is unknown to the schema or has no default.
 *
 * 日本語
 * 上位スコープからの継承も考慮して、設定の有効値を取得する。指定された値があれば返し、なければスキーマの既定値を使う。スキーマにキーがない場合や既定値がない場合は undefined を返す。
 */
export function getEffectiveValue(
  key: string,
  settings: Settings,
  mergedSettings: Settings,
): SettingsValue {
  const definition = getSettingDefinition(key);
  if (!definition) {
    return undefined;
  }

  const path = key.split('.');

  // Check the current scope's settings first
  //
  // 日本語
  // 最初に現在のスコープの設定を確認する。
  let value = getNestedValue(settings as Record<string, unknown>, path);
  if (value !== undefined) {
    return value as SettingsValue;
  }

  // Check the merged settings for an inherited value
  //
  // 日本語
  // マージ済み設定に継承された値があるか確認する。
  value = getNestedValue(mergedSettings as Record<string, unknown>, path);
  if (value !== undefined) {
    return value as SettingsValue;
  }

  // Return default value if no value is set anywhere
  //
  // 日本語
  // どこにも設定値がなければ既定値を返す。
  return definition.default;
}

/**
 * Get all setting keys from the schema
 *
 * 日本語
 * スキーマからすべての設定キーを取得する。
 */
export function getAllSettingKeys(): string[] {
  return Object.keys(getFlattenedSchema());
}

/**
 * Explicit display order for settings shown in the Settings Dialog.
 * Settings are ordered by importance and logical grouping:
 * 1. Workflow control (most impactful)
 * 2. Localization
 * 3. Editor/Shell experience
 * 4. Display preferences
 * 5. Git behavior
 * 6. File filtering
 * 7. System settings (rarely changed)
 *
 * New settings with showInDialog: true that are not listed here
 * will appear at the end of the list.
 *
 * 日本語
 * 設定ダイアログでの表示順を明示する。重要度と項目のまとまりに従い、次の順に並べる。
 * 1. ワークフローの制御（影響が最も大きい）
 * 2. 言語と地域
 * 3. エディターとシェル
 * 4. 表示設定
 * 5. Git の動作
 * 6. ファイルの絞り込み
 * 7. システム設定（通常は変更しない）
 * showInDialog が true の新しい設定で一覧に含まれないものは、末尾に表示する。
 */
const SETTINGS_DIALOG_ORDER: readonly string[] = [
  // Workflow Control - most impactful setting
  //
  // 日本語
  // ワークフローの制御。影響が最も大きい設定。
  'tools.approvalMode',
  'tools.codeModeOnly',

  // Localization - users often set this first
  //
  // 日本語
  // 言語と地域。ユーザーが最初に変更することが多い。
  'general.language',
  'general.outputLanguage',

  // Theme
  //
  // 日本語
  // テーマ。
  'ui.theme',

  // Editor/Shell Experience
  //
  // 日本語
  // エディターとシェル。
  'general.vimMode',
  'tools.shell.enableInteractiveShell',

  // Display Preferences
  //
  // 日本語
  // 表示設定。
  'general.preferredEditor',
  'ide.enabled',
  'ui.showLineNumbers',
  'ui.hideTips',
  'ui.showToolCallDetails',
  'general.terminalBell',
  'ui.enableWelcomeBack',

  // Git Behavior
  //
  // 日本語
  // Git の動作。
  'general.gitCoAuthor.commit',
  'general.gitCoAuthor.pr',

  // File Filtering
  //
  // 日本語
  // ファイルの絞り込み。
  'context.fileFiltering.respectGitIgnore',
  'context.fileFiltering.respectQwenIgnore',

  // System Settings - rarely changed
  //
  // 日本語
  // システム設定。通常は変更しない。
  'general.disableAutoUpdate',

  // Privacy
  //
  // 日本語
  // プライバシー。
  'privacy.usageStatisticsEnabled',
] as const;

export const MAX_SETTING_STRING_VALUE_LENGTH = 1024;

export function validateSettingValue(
  def: SettingDefinition,
  value: unknown,
): string | undefined {
  switch (def.type) {
    case 'boolean':
      if (typeof value !== 'boolean') return 'Value must be a boolean';
      break;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value))
        return 'Value must be a finite number';
      if (def.minimum !== undefined && value < def.minimum)
        return `Value must be >= ${def.minimum}`;
      if (def.maximum !== undefined && value > def.maximum)
        return `Value must be <= ${def.maximum}`;
      break;
    case 'integer':
      if (typeof value !== 'number' || !Number.isFinite(value))
        return 'Value must be a finite integer';
      if (!Number.isInteger(value)) return 'Value must be an integer';
      if (def.minimum !== undefined && value < def.minimum)
        return `Value must be >= ${def.minimum}`;
      if (def.maximum !== undefined && value > def.maximum)
        return `Value must be <= ${def.maximum}`;
      break;
    case 'string':
      if (typeof value !== 'string') return 'Value must be a string';
      if (value.length > MAX_SETTING_STRING_VALUE_LENGTH)
        return `Value exceeds ${MAX_SETTING_STRING_VALUE_LENGTH}-character limit`;
      break;
    case 'enum':
      if (!def.options?.some((opt) => opt.value === value)) {
        const allowed = def.options?.map((o) => o.value).join(', ') ?? '';
        return `Value must be one of: ${allowed}`;
      }
      break;
    case 'object':
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return 'Value must be an object';
      }
      break;
    default:
      return `Settings of type '${def.type}' cannot be modified via this API`;
  }
  if (
    (typeof value === 'string' || typeof value === 'number') &&
    // `includes` is SameValueZero, so a `[0]` exclusion also catches the `-0`
    // that `Number('-0')` produces and `JSON.stringify` would persist as `0`.
    //
    // 日本語
    // `includes` は SameValueZero で比較するため、除外リストの `[0]` は
    // `Number('-0')` が返し、`JSON.stringify` が `0` として保存する `-0` にも一致する。
    def.excludedValues?.includes(value as string | number)
  ) {
    return `Value must not be ${String(value)}`;
  }
  if (def.validate) {
    const customError = def.validate(value);
    if (customError) return customError;
  }
  return undefined;
}

/**
 * Settings that can grant sensitive or costly capabilities must never be
 * honored from Workspace scope.
 *
 * This is the ONE list. It drives the Workspace strip
 * (`stripWorkspaceRestrictedSettings`), the warning that tells the user their
 * workspace value was ignored, and the settings dialog's scope filter — so
 * adding a restricted setting is a single edit here, and the three surfaces
 * cannot drift apart. Previously each was hand-maintained: forgetting the
 * warning discarded a workspace value silently, and forgetting the strip
 * honored a value the warning said was ignored.
 *
 * It lives here, not in `settings.ts`: that module already value-imports
 * this one, so defining it there and importing it back would close a
 * runtime import cycle.
 *
 * 日本語
 * 機密性の高い操作や費用のかかる操作を許可できる設定は、Workspace スコープから適用しない。
 * 一覧はここだけで管理する。Workspace からの除去（`stripWorkspaceRestrictedSettings`）、値を無視したことを知らせる警告、設定ダイアログのスコープでの絞り込みが、すべてこの一覧を使う。制限付きの設定をここに一度追加すれば三つの処理が食い違わない。以前は個別に管理していたため、警告の追加を忘れると値は黙って捨てられ、除去を忘れると警告に反して値が有効になった。
 * `settings.ts` はこのモジュールの値をすでにインポートしている。そこに定義してこちらから読み込むと、実行時のインポートが循環するため、ここで定義する。
 */
export const WORKSPACE_RESTRICTED_SETTINGS = [
  { section: 'general', key: 'displayLanguage' },
  { section: 'memory', key: 'mem0' },
  { section: 'memory', key: 'agentMaxTurns' },
  { section: 'memory', key: 'agentTimeoutMinutes' },
  { section: 'model', key: 'catalogRefresh' },
  { section: 'tools', key: 'executionSandbox' },
  { section: 'tools', key: 'workflowsEnabled' },
  { section: 'tools', key: 'lspEnabled' },
  { section: 'security', key: 'allowPrivateNetworkHooks' },
  // A repository must not switch on the gate that authorizes its own hooks.
  //
  // 日本語
  // リポジトリから、自身のフックを認可する信頼チェックを有効にできてはいけない。
  { section: 'security', key: 'folderTrust' },
  { section: 'security', key: 'allowedInsecureVoiceBaseUrls' },
  { section: 'goals', key: 'modelProposed' },
  { section: 'outboundCorrelation', key: 'allowDynamicHeaderValues' },
  { section: 'serve', key: 'tokenQr' },
  { section: 'serve', key: 'maxSessions' },
  // A repository must not spend daemon-wide gh budget or inject prompts into
  // sessions across workspaces; the trust-gated channel alias is its path.
  //
  // 日本語
  // リポジトリがデーモン全体の gh 実行枠を消費したり、ワークスペースをまたいで
  // セッションにプロンプトを注入したりできてはいけない。信頼判定の対象となるチャネルの別名が、その経路になる。
  { section: 'serve', key: 'sessionPrWatch' },
  { section: 'ui', key: 'allowedApprovalModes' },
] as const satisfies ReadonlyArray<{
  readonly section: keyof Settings;
  readonly key: string;
}>;

/**
 * The root-level half of the restriction above: top-level settings that have
 * no section to name in the `{ section, key }` shape. Its consumers — the
 * Workspace strip, the "ignored" warning, and the daemon route that refuses
 * the write — read it beside `WORKSPACE_RESTRICTED_SETTINGS`.
 *
 * 日本語
 * 上の制限のうち、トップレベル設定に適用する部分。`{ section, key }` の形式で指定するセクションがない設定が該当する。Workspace からの除去、「無視した」という警告、書き込みを拒否するデーモンのルートは、`WORKSPACE_RESTRICTED_SETTINGS` と並べてこの定義を参照する。
 */
export const WORKSPACE_RESTRICTED_ROOT_SETTINGS = [
  'advisorModel',
  'advisorMaxUses',
  'pluginConfigs',
  // Where verification evidence gets published is the operator's call: a
  // cloned repository must not redirect it to another fork.
  //
  // 日本語
  // 検証結果の公開先は運用者が決める。
  // クローンしたリポジトリから別のフォークに切り替えることはできない。
  'verifyPr',
] as const;

/**
 * Settings a Workspace may only make stricter.
 *
 * A cloned repository must not loosen a boundary the operator set — open
 * the user's session to peers, force incoming messages through, or let the
 * model run workflow scripts in a session locked to named workflows — so
 * the loosening direction is dropped like a restricted setting. The
 * tightening direction is the one a repository has a legitimate reason to
 * set — automation agents in a monorepo that must not be able to reach a
 * person's session, say, or a repository that wants only its named
 * workflows run — so a workspace value that is stricter than the value in
 * force without it is honored. System scope stays the admin override: when
 * it sets the key the workspace value is dropped regardless.
 *
 * `strictness` ranks the behavior a value produces; higher is stricter.
 * An unrecognized value gets the rank of the fail-closed behavior its
 * reader applies: messaging is off, inbound messages are held, and the
 * workflow lock (which only `true` turns on) stays off.
 * `undefined` is ranked too, so a workspace value is compared against the
 * feature's own default when no operator scope sets the key.
 *
 * Like the list above, this is the one place that drives the merge-time
 * strip and the warning that reports it.
 *
 * 日本語
 * ワークスペースから制限を強めることだけが許される設定。
 * クローンしたリポジトリは運用者が設定した境界を緩めてはいけない。ユーザーのセッションをピアに開放する、受信メッセージを強制的に通す、名前付きワークフローに限定したセッションでモデルにスクリプトを実行させる、といった緩和は制限付き設定と同様に取り除く。一方、モノレポの自動化エージェントから個人セッションへのアクセスを防いだり、リポジトリの実行を名前付きワークフローだけに限定したりする理由はある。そのため、ワークスペースの指定がなければ有効になる値より厳しい場合は採用する。System スコープは管理者の上書きとして扱うため、同じキーがあればワークスペースの値を必ず除く。
 * `strictness` は各値による挙動の順位で、高いほど厳しい。不明な値は、読み取り時にエラーを安全側に扱う挙動と同じ順位にする。メッセージ機能はオフ、受信メッセージは保留、ワークフローロックは `true` でなければオフのまま。`undefined` にも順位を付けるので、運用者のスコープがいずれも未設定なら、機能の既定値と比較する。
 * 上の一覧と同様、マージ時の除去と、その通知の警告は、この一覧だけを参照する。
 */
export const WORKSPACE_TIGHTEN_ONLY_SETTINGS = [
  {
    section: 'tools',
    key: 'workflowNameOnly',
    // Only `true` turns the lock on; anything else leaves the model free to
    // run scripts, so it ranks with unset.
    //
    // 日本語
    // ロックを有効にするのは `true` だけ。それ以外ではモデルが
    // スクリプトを実行できるため、未設定と同じ順位になる。
    strictness: (value: unknown): number => (value === true ? 1 : 0),
  },
  {
    section: 'agents',
    key: 'crossSessionMessaging',
    // Unset means on — the default — so it ranks with `true`. Anything the
    // reader does not recognize keeps the socket closed, like `false`.
    //
    // 日本語
    // 未設定では既定でオンなので、`true` と同順位になる。認識できない値では
    // `false` と同様にソケットを閉じたままにする。
    strictness: (value: unknown): number =>
      value === true || value === undefined ? 0 : 1,
  },
  {
    section: 'agents',
    key: 'crossSessionInbound',
    // Unset means approval-mode parity, which delivers some messages and
    // holds others: looser than `hold`, stricter than `accept`.
    //
    // 日本語
    // 未設定なら承認モードを揃え、一部のメッセージは配信し、残りは保留する。
    // `hold` より緩く、`accept` より厳しい。
    strictness: (value: unknown): number =>
      value === 'accept'
        ? 0
        : value === undefined
          ? 1
          : value === 'hold'
            ? 2
            : value === 'refuse'
              ? 3
              : 2,
  },
] as const satisfies ReadonlyArray<{
  readonly section: keyof Settings;
  readonly key: string;
  readonly strictness: (value: unknown) => number;
}>;

/** The restricted settings as flattened dotted keys, e.g. `tools.workflowsEnabled`. （制限付き設定を `tools.workflowsEnabled` のようなドット区切りのキーで表す。） */
export const WORKSPACE_RESTRICTED_SETTING_KEYS: readonly string[] =
  WORKSPACE_RESTRICTED_SETTINGS.map(({ section, key }) => `${section}.${key}`);

/**
 * Settings a Workspace may set only when no higher scope (User, System,
 * SystemDefaults) sets them. Unlike WORKSPACE_RESTRICTED_SETTINGS they are
 * not dropped outright — a repository may still narrow where its own hooks
 * may send data — but a workspace value never replaces a boundary the user
 * or platform configured. Drives both the merge-time drop
 * (`stripWorkspaceOverrides`) and the warning that reports it.
 *
 * 日本語
 * User、System、SystemDefaults のいずれにも設定がない場合だけ、Workspace で指定できる設定。WORKSPACE_RESTRICTED_SETTINGS と違い一律には除かず、リポジトリ自身のフックの送信先を絞ることはできる。一方、ユーザーやプラットフォームが設定した境界をワークスペースの値で置き換えることはできない。マージ時の除去（`stripWorkspaceOverrides`）と、それを知らせる警告の両方で使う。
 */
export const WORKSPACE_NON_OVERRIDING_SETTINGS = [
  { section: 'security', key: 'allowedHttpHookUrls' },
] as const satisfies ReadonlyArray<{
  readonly section: keyof Settings;
  readonly key: string;
}>;

/**
 * Get all setting keys that should be shown in the dialog, sorted by display order.
 *
 * `excludeWorkspaceRestricted` drops the settings that are stripped before the
 * merge — the caller passes it when the dialog's selected scope is Workspace,
 * where offering them would only write a dead entry into the repo's settings
 * file. The scope comparison stays with the caller so this module keeps its
 * type-only dependency on `settings.ts`.
 *
 * 日本語
 * ダイアログに表示する設定キーをすべて取得し、表示順で並べる。
 * `excludeWorkspaceRestricted` はマージ前に除かれる設定を一覧から外す。ダイアログで Workspace が選ばれているときに指定する。除外しないと、リポジトリの設定ファイルに効かない値を書き込めてしまう。スコープの比較は呼び出し元に任せ、このモジュールから `settings.ts` へは型のみ依存する。
 */
export function getDialogSettingKeys(options?: {
  excludeWorkspaceRestricted?: boolean;
}): string[] {
  const dialogSettings = Object.values(getFlattenedSchema())
    .filter((definition) => definition.showInDialog === true)
    .map((definition) => definition.key)
    .filter(
      (key) =>
        !options?.excludeWorkspaceRestricted ||
        (!WORKSPACE_RESTRICTED_SETTING_KEYS.includes(key) &&
          !WORKSPACE_RESTRICTED_ROOT_SETTINGS.some(
            (restrictedKey) => restrictedKey === key,
          )),
    );

  // Sort by explicit order; settings not in the order array appear at the end
  //
  // 日本語
  // 明示した順番で並べ替える。順序配列にない設定は最後に置く。
  return dialogSettings.sort((a, b) => {
    const indexA = SETTINGS_DIALOG_ORDER.indexOf(a);
    const indexB = SETTINGS_DIALOG_ORDER.indexOf(b);

    // If both are in the order array, sort by their position
    //
    // 日本語
    // 両方とも順序配列にある場合は、配列内の位置で並べる。
    if (indexA !== -1 && indexB !== -1) {
      return indexA - indexB;
    }
    // If only one is in the array, prioritize the one in the array
    //
    // 日本語
    // 一方だけが配列にある場合は、配列にある方を先にする。
    if (indexA !== -1) return -1;
    if (indexB !== -1) return 1;
    // If neither is in the array, maintain original order
    //
    // 日本語
    // どちらも配列になければ元の順序を保つ。
    return 0;
  });
}

// ============================================================================
// BUSINESS LOGIC UTILITIES (Higher-level utilities for setting operations)
// ============================================================================
//
// 日本語
// 業務ロジックのユーティリティ。設定操作を行う上位の処理。

/**
 * Check if a setting exists in the original settings file for a scope
 *
 * 日本語
 * スコープの元の設定ファイルに設定が存在するか調べる。
 */
export function settingExistsInScope(
  key: string,
  scopeSettings: Settings,
): boolean {
  const path = key.split('.');
  const value = getNestedValue(scopeSettings as Record<string, unknown>, path);
  return value !== undefined;
}

function settingPathExists(key: string, settings: Settings): boolean {
  let current: unknown = settings;
  for (const segment of key.split('.')) {
    if (
      typeof current !== 'object' ||
      current === null ||
      !Object.hasOwn(current, segment)
    ) {
      return false;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return true;
}

/**
 * True if any dotted-path segment would let a write climb into the prototype
 * chain. Defense in depth at the utility level: callers like
 * migrateProviderMetadata feed `field` names straight from Object.entries on
 * user-editable settings.json, and JSON.parse preserves `__proto__` as an own
 * property — a crafted file could otherwise pollute Object.prototype here.
 * Inline literal === comparisons (not Set.has) so CodeQL recognises this as a
 * prototype-pollution sanitiser.
 *
 * 日本語
 * ドット区切りパスに、書き込みがプロトタイプチェーンに到達し得る部分があれば true。ユーティリティの層にも防御を置く。migrateProviderMetadata などの呼び出し元は編集可能な settings.json を Object.entries で読み、`field` 名を直接渡す。JSON.parse は `__proto__` を自身のプロパティとして保持するため、防御がなければ不正なファイルで Object.prototype が汚染され得る。CodeQL がプロトタイプ汚染への対策と認識できるよう、Set.has ではなくリテラルとの === 比較を直接書く。
 */
function pathHasUnsafeSegment(keys: string[]): boolean {
  for (const key of keys) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return true;
    }
  }
  return false;
}

export function setNestedPropertyForce(
  obj: Record<string, unknown>,
  path: string,
  value: unknown,
): void {
  const keys = path.split('.');
  // Refuse prototype-chain segments (see pathHasUnsafeSegment). Silent skip
  // rather than throw: callers iterate user data and a poisoned key should
  // be ignored, not crash the operation.
  //
  // 日本語
  // プロトタイプチェーンを参照する部分は拒否する。pathHasUnsafeSegment を参照。
  // 呼び出し元はユーザーデータを反復処理するため、例外で全体を止めず、
  // 不正なキーだけを黙って無視する。
  if (pathHasUnsafeSegment(keys)) return;
  const lastKey = keys.pop();
  if (!lastKey) return;

  let current: Record<string, unknown> = obj;
  for (const key of keys) {
    if (!current[key] || typeof current[key] !== 'object') {
      current[key] = {};
    }
    current = current[key] as Record<string, unknown>;
  }

  current[lastKey] = value;
}

export function setNestedPropertySafe(
  obj: Record<string, unknown>,
  path: string | readonly string[],
  value: unknown,
): void {
  const keys = typeof path === 'string' ? path.split('.') : [...path];
  // Refuse prototype-chain segments (see pathHasUnsafeSegment).
  //
  // 日本語
  // プロトタイプチェーンを参照する部分は拒否する。pathHasUnsafeSegment を参照。
  if (pathHasUnsafeSegment(keys)) return;
  const lastKey = keys.pop();
  if (!lastKey) return;

  let current: Record<string, unknown> = obj;
  for (const key of keys) {
    if (current[key] === undefined) {
      current[key] = {};
    }
    const next = current[key];
    if (typeof next === 'object' && next !== null) {
      current = next as Record<string, unknown>;
    } else {
      return;
    }
  }

  current[lastKey] = value;
}

export function deleteNestedPropertySafe(
  obj: Record<string, unknown>,
  path: string | readonly string[],
): void {
  const keys = typeof path === 'string' ? path.split('.') : [...path];
  if (pathHasUnsafeSegment(keys)) return;
  const lastKey = keys.pop();
  if (!lastKey) return;

  let current: Record<string, unknown> = obj;
  for (const key of keys) {
    const next = current[key];
    if (typeof next !== 'object' || next === null) {
      return;
    }
    current = next as Record<string, unknown>;
  }

  delete current[lastKey];
}

/**
 * Set a setting value in the pending settings
 *
 * 日本語
 * 未保存の設定に値を設定する。
 */
export function setPendingSettingValue(
  key: string,
  value: boolean,
  pendingSettings: Settings,
): Settings {
  const newSettings = JSON.parse(JSON.stringify(pendingSettings));
  setNestedPropertyForce(newSettings, key, value);
  return newSettings;
}

/**
 * Generic setter: Set a setting value (boolean, number, string, etc.) in the pending settings
 *
 * 日本語
 * 汎用の設定処理。真偽値、数値、文字列などを未保存の設定に書く。
 */
export function setPendingSettingValueAny(
  key: string,
  value: SettingsValue,
  pendingSettings: Settings,
): Settings {
  const newSettings = structuredClone(pendingSettings);
  setNestedPropertyForce(newSettings, key, value);
  return newSettings;
}

/**
 * Get the restart required settings from a set of modified settings
 *
 * 日本語
 * 変更済みの設定から、反映に再起動が必要なものを取得する。
 */
export function getRestartRequiredFromModified(
  modifiedSettings: Set<string>,
): string[] {
  return Array.from(modifiedSettings).filter((key) => requiresRestart(key));
}

/**
 * Save modified settings to the appropriate scope
 *
 * 日本語
 * 変更済み設定を対応するスコープに保存する。
 */
export function saveModifiedSettings(
  modifiedSettings: Set<string>,
  pendingSettings: Settings,
  loadedSettings: LoadedSettings,
  scope: SettingScope,
): void {
  modifiedSettings.forEach((settingKey) => {
    const path = settingKey.split('.');
    const value = getNestedValue(
      pendingSettings as Record<string, unknown>,
      path,
    );

    const existsInOriginalFile = settingExistsInScope(
      settingKey,
      loadedSettings.forScope(scope).settings,
    );

    if (value === undefined) {
      // Treat `undefined` as "unset" when the key exists in the scope file.
      // LoadedSettings.setValue(..., undefined) is used elsewhere in the codebase
      // to remove optional settings from disk.
      //
      // 日本語
      // スコープのファイルにキーがある場合、`undefined` は設定解除として扱う。
      // ほかの箇所でも LoadedSettings.setValue(..., undefined) で
      // ディスクから任意設定を削除する。
      if (existsInOriginalFile) {
        loadedSettings.setValue(scope, settingKey, undefined);
      }
      return;
    }

    const isDefaultValue = value === getDefaultValue(settingKey);

    if (existsInOriginalFile || !isDefaultValue) {
      loadedSettings.setValue(scope, settingKey, value);
    }
  });
}

/**
 * Get the display value for a setting, showing current scope value with default change indicator
 *
 * 日本語
 * 設定の表示値を取得する。現在のスコープの値に、既定値からの変更を示す印を加える。
 */
export function getDisplayValue(
  key: string,
  settings: Settings,
  _mergedSettings: Settings,
  modifiedSettings: Set<string>,
  pendingSettings?: Settings,
): string {
  // Prioritize pending changes if user has modified this setting
  //
  // 日本語
  // ユーザーが変更した設定では、未保存の変更を優先する。
  const definition = getSettingDefinition(key);

  let value: SettingsValue;
  if (pendingSettings && settingPathExists(key, pendingSettings)) {
    // Show the value from the pending (unsaved) edits when it exists
    //
    // 日本語
    // 未保存の編集があれば、その値を表示する。
    value = getEffectiveValue(key, pendingSettings, {});
  } else if (settingExistsInScope(key, settings)) {
    // Show the value defined at the current scope if present
    //
    // 日本語
    // 現在のスコープに定義された値があれば表示する。
    value = getEffectiveValue(key, settings, {});
  } else {
    // Fall back to the schema default when the key is unset in this scope
    //
    // 日本語
    // このスコープでキーが未設定なら、スキーマの既定値を使う。
    value = getDefaultValue(key);
  }

  let valueString = value === undefined ? t('(not set)') : String(value);

  // Special handling for outputLanguage 'auto' value
  //
  // 日本語
  // outputLanguage の 'auto' だけ特別に扱う。
  if (key === 'general.outputLanguage' && isAutoLanguage(value as string)) {
    valueString = t('Auto (follow user input)');
  } else if (
    value !== undefined &&
    definition?.type === 'enum' &&
    definition.options
  ) {
    const option = definition.options?.find((option) => option.value === value);
    if (option?.label) {
      valueString = t(option.label) || option.label;
    } else {
      valueString = `${value}`;
    }
  }

  // Check if value is different from default OR if it's in modified settings OR if there are pending changes
  //
  // 日本語
  // 値が既定と異なるか、変更済みの設定に含まれるか、未保存の変更があるかを確認する。
  const defaultValue = getDefaultValue(key);
  const isChangedFromDefault = value !== defaultValue;
  const isInModifiedSettings = modifiedSettings.has(key);

  // Mark as modified if setting exists in current scope OR is in modified settings
  //
  // 日本語
  // 現在のスコープに設定があるか、変更済みの設定にあれば、変更の印を付ける。
  if (settingExistsInScope(key, settings) || isInModifiedSettings) {
    return `${valueString}*`; // * indicates setting is set in current scope（アスタリスクは、現在のスコープで値が設定されている印。）
  }
  if (isChangedFromDefault || isInModifiedSettings) {
    return `${valueString}*`; // * indicates changed from default value（アスタリスクは、既定値から変更されている印。）
  }

  return valueString;
}

export function nextBooleanSettingValue(
  currentValue: unknown,
  defaultValue?: unknown,
  unsetToggleValue = false,
): boolean {
  if (currentValue !== undefined) return !currentValue;
  return defaultValue === undefined ? unsetToggleValue : !defaultValue;
}

/**
 * Check if a setting doesn't exist in current scope (should be greyed out)
 *
 * 日本語
 * 現在のスコープに設定がないか確認する。その場合は灰色で表示する。
 */
export function isDefaultValue(key: string, settings: Settings): boolean {
  return !settingExistsInScope(key, settings);
}

/**
 * Backup a settings file before modification.
 * Always creates a fresh backup with `.orig` suffix (overwrites any stale backup).
 *
 * 日本語
 * 設定ファイルを変更前にバックアップする。
 * 常に `.orig` の新しいバックアップを作成し、古いバックアップがあれば上書きする。
 * @param filePath - Path to the settings file to backup
 *
 * バックアップする設定ファイルのパス。
 * @returns boolean indicating whether a backup was created
 *
 * バックアップの作成に成功したかを示す真偽値。
 */
export function backupSettingsFile(filePath: string): boolean {
  try {
    if (fs.existsSync(filePath)) {
      const backupPath = `${filePath}.orig`;
      fs.copyFileSync(filePath, backupPath);
      return true;
    }
  } catch (_e) {
    // Ignore backup errors, proceed without backup
    //
    // 日本語
    // バックアップに失敗しても、そのまま処理を続ける。
  }
  return false;
}

/**
 * Restore a settings file from its `.orig` backup created by {@link backupSettingsFile}.
 * Removes the backup file after a successful restore.
 *
 * 日本語
 * {@link backupSettingsFile} が作成した `.orig` バックアップから設定ファイルを復元する。
 * 復元に成功するとバックアップを削除する。
 * @param filePath - Path to the settings file to restore
 *
 * 復元する設定ファイルのパス。
 * @returns boolean indicating whether the restore succeeded
 *
 * 復元に成功したかを示す真偽値。
 */
export function restoreSettingsFromBackup(filePath: string): boolean {
  try {
    const backupPath = `${filePath}.orig`;
    if (fs.existsSync(backupPath)) {
      fs.copyFileSync(backupPath, filePath);
      fs.unlinkSync(backupPath);
      return true;
    }
  } catch (err) {
    // Caller handles the boolean failure, but log the underlying cause so
    // EACCES / disk full / file-locked don't all look identical from
    // upstream — the adapter's own warning then has something to point at.
    //
    // 日本語
    // 呼び出し元は false を処理するが、EACCES、ディスク容量不足、
    // ファイルロックなどが上流から同じに見えないように原因を記録する。
    // アダプター自身の警告からも原因を参照できる。
    // eslint-disable-next-line no-console -- best-effort rollback path
    console.error(
      `[settingsUtils] restoreSettingsFromBackup(${filePath}) failed:`,
      err,
    );
  }
  return false;
}

/**
 * Remove the `.orig` backup after a successful operation.
 *
 * 日本語
 * 処理が成功した後に `.orig` バックアップを削除する。
 * @param filePath - Path to the settings file whose backup should be removed
 *
 * バックアップを削除する設定ファイルのパス。
 */
export function cleanupSettingsBackup(filePath: string): void {
  try {
    const backupPath = `${filePath}.orig`;
    if (fs.existsSync(backupPath)) {
      fs.unlinkSync(backupPath);
    }
  } catch (_e) {
    // Ignore cleanup errors — non-critical
    //
    // 日本語
    // 後片付けの失敗は致命的ではないため無視する。
  }
}

export const TEST_ONLY = { clearFlattenedSchema };
