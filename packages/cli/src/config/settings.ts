/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { homedir } from 'node:os';
import process from 'node:process';
import {
  FatalConfigError,
  getErrorMessage,
  isValidAdvisorMaxUses,
  Storage,
  createDebugLogger,
  stripRuntimeSnapshotPrefix,
} from '@qwen-code/qwen-code-core';
import type {
  MCPServerConfig,
  McpServerScope,
} from '@qwen-code/qwen-code-core';
import stripJsonComments from 'strip-json-comments';
import {
  parseExecutionSandboxSettings,
  readBareModeOperatorSettings,
  readOperatorSandboxSettings,
  selectOperatorCatalogRefresh,
  selectOperatorExecutionSandbox,
  stripUtf8Bom,
} from './execution-sandbox-settings.js';
import { isWorkspaceTrusted } from './trustedFolders.js';
import { hasOwnModelProviders } from './modelProvidersScope.js';
import {
  type Settings,
  type MemoryImportFormat,
  type SettingsSchema,
  type SettingDefinition,
  getSettingsSchema,
} from './settingsSchema.js';
import { applyVerifyPrCoordinateEnv } from './verify-pr-coordinates.js';
import { resolveEnvVarsInObject } from '@qwen-code/qwen-code-core/envVarResolver';
import {
  deleteNestedPropertySafe,
  setNestedPropertySafe,
  WORKSPACE_NON_OVERRIDING_SETTINGS,
  WORKSPACE_RESTRICTED_ROOT_SETTINGS,
  WORKSPACE_RESTRICTED_SETTINGS,
  WORKSPACE_TIGHTEN_ONLY_SETTINGS,
} from './settingsUtils.js';
import { customDeepMerge, type MergeStrategy } from '../utils/deepMerge.js';
import { updateSettingsFilePreservingFormat } from '../utils/jsonc-editor.js';
import { runMigrations, needsMigration } from './migration/index.js';
import {
  V1_TO_V2_MIGRATION_MAP,
  V2_CONTAINER_KEYS,
} from './migration/versions/v1-to-v2-shared.js';
import {
  ENV_CORRUPTED_PATH,
  ENV_WAS_RECOVERED,
  SETTINGS_DIRECTORY_NAME,
  getHomeEnvFallbackVars,
  loadEnvironment,
  preResolveHomeEnvOverrides,
} from './environment.js';
import {
  DEFAULT_DARK_THEME_NAME,
  DEFAULT_LIGHT_THEME_NAME,
} from './default-theme-names.js';
import {
  getGlobalQwenDirLite,
  getSystemDefaultsPath,
  getSystemSettingsPath,
  spawnedEnvironmentView,
} from './storage-paths-lite.js';
import { readConfigFile } from './read-config-file.js';

export {
  DEFAULT_EXCLUDED_ENV_VARS,
  ENV_CORRUPTED_PATH,
  ENV_WAS_RECOVERED,
  getHomeEnvFallbackVars,
  loadEnvironment,
  preResolveHomeEnvOverrides,
  reloadEnvironment,
  resetEnvironmentTrackingForTesting,
  resetHomeEnvBootstrapForTesting,
  setUpCloudShellEnvironment,
  SETTINGS_DIRECTORY_NAME,
} from './environment.js';
export { getSystemDefaultsPath, getSystemSettingsPath };
export type { EnvReloadResult } from './environment.js';

const debugLogger = createDebugLogger('SETTINGS');

function getMergeStrategyForPath(path: string[]): MergeStrategy | undefined {
  let current: SettingDefinition | undefined = undefined;
  let currentSchema: SettingsSchema | undefined = getSettingsSchema();

  for (const key of path) {
    if (!currentSchema || !currentSchema[key]) {
      return undefined;
    }
    current = currentSchema[key];
    currentSchema = current.properties;
  }

  return current?.mergeStrategy;
}

export type { Settings, MemoryImportFormat };

// Lazy getters: must NOT be top-level consts. `QWEN_HOME` may be resolved
// from `~/.env` or `~/.qwen/.env` by `preResolveHomeEnvOverrides()` in
// `loadSettings()`, which runs after this module is imported. A const
// captured here would freeze the pre-bootstrap value and split state across
// callers.
//
// 日本語
// 必要時に値を求めるゲッターにし、トップレベルの const にはしない。`QWEN_HOME` は
// `~/.env` や `~/.qwen/.env` から `preResolveHomeEnvOverrides()` で解決される場合がある。
// それを実行する `loadSettings()` は、このモジュールのインポートより後に動く。
// ここで const に固定すると初期化前の値が残り、呼び出し元の間で
// 参照する状態が分かれる。
export function getUserSettingsPath(): string {
  return Storage.getGlobalSettingsPath();
}
export function getUserSettingsDir(): string {
  return path.dirname(getUserSettingsPath());
}

// Settings version to track migration state
//
// 日本語
// 移行の進み具合を記録する設定バージョン。
export const SETTINGS_VERSION = 4;
export const SETTINGS_VERSION_KEY = '$version';

/**
 * Migrate legacy tool permission settings (tools.core / tools.allowed / tools.exclude)
 * to the new permissions.allow / permissions.ask / permissions.deny format.
 *
 * Conversion rules:
 *   tools.allowed  → permissions.allow (bypass confirmation)
 *   tools.exclude  → permissions.deny  (block tools)
 *   tools.core     → permissions.allow (only listed tools enabled)
 *                    + permissions.deny with a wildcard deny-all if needed
 *
 * DELIBERATELY UNWIRED — nothing calls this, and settings.md documents the
 * legacy keys as "not automatically migrated; still honoured at startup".
 * Do not wire it up as written: the `tools.core` → `permissions.allow` arm
 * below encodes exactly the conflation #10075 was reported for and #10098
 * removed. `permissions.allow` is pure auto-approval and cannot restrict
 * registration, so that arm would delete a user's `tools.core` allowlist
 * and silently replace it with a no-op. A real migration maps `tools.core`
 * to `tools.eager` (defer unlisted tools) or `permissions.deny` (remove
 * them) — see the migration table in
 * docs/users/configuration/settings.md.
 *
 * Returns the updated settings object, or null if no migration is needed.
 *
 * 日本語
 * 旧ツール権限設定（tools.core、tools.allowed、tools.exclude）を、新形式（permissions.allow、permissions.ask、permissions.deny）に移行する。
 * tools.allowed は確認を省く permissions.allow、tools.exclude はツールを拒否する permissions.deny に対応する。tools.core では一覧にあるツールだけを有効にするため、permissions.allow と必要に応じてワイルドカードで全拒否する permissions.deny を使う、という規則になっている。
 * この関数は意図的にどこからも呼び出していない。settings.md にあるとおり、旧キーは自動移行せず起動時に引き続き適用する。この実装をそのまま使うと、tools.core を permissions.allow に変える分岐が、#10075 で報告され #10098 で取り除かれた混同を持ち込む。permissions.allow は自動承認に限られ、登録を制限できないため、ユーザーの tools.core の許可リストが実質的に無効になる。実際に移行するなら、一覧外のツールの登録を遅らせる tools.eager か、一覧外のツールを除く permissions.deny に対応させる。docs/users/configuration/settings.md の移行表を参照。
 * 更新済みの設定オブジェクトを返す。移行が不要なら null を返す。
 */
export function migrateLegacyPermissions(
  settings: Record<string, unknown>,
): Record<string, unknown> | null {
  const tools = settings['tools'] as Record<string, unknown> | undefined;
  if (!tools) return null;

  const hasLegacy =
    Array.isArray(tools['core']) ||
    Array.isArray(tools['allowed']) ||
    Array.isArray(tools['exclude']);

  if (!hasLegacy) return null;

  const result = structuredClone(settings) as Record<string, unknown>;
  const resultTools = result['tools'] as Record<string, unknown>;
  const permissions = (result['permissions'] as Record<string, unknown>) ?? {};
  result['permissions'] = permissions;

  const mergeInto = (key: string, items: string[]) => {
    const existing = Array.isArray(permissions[key])
      ? (permissions[key] as string[])
      : [];
    const merged = Array.from(new Set([...existing, ...items]));
    permissions[key] = merged;
  };

  // tools.allowed → permissions.allow
  //
  // 日本語
  // tools.allowed を permissions.allow に移す。
  if (Array.isArray(resultTools['allowed'])) {
    mergeInto('allow', resultTools['allowed'] as string[]);
    delete resultTools['allowed'];
  }

  // tools.exclude → permissions.deny
  //
  // 日本語
  // tools.exclude を permissions.deny に移す。
  if (Array.isArray(resultTools['exclude'])) {
    mergeInto('deny', resultTools['exclude'] as string[]);
    delete resultTools['exclude'];
  }

  // tools.core → permissions.allow (explicit enables)
  // IMPORTANT: tools.core has whitelist semantics: "only these tools can run".
  // To preserve this, we also add deny rules for all tools NOT in the list.
  // A wildcard deny-all followed by specific allows achieves this because
  // allow rules take precedence over the catch-all deny in the evaluation order:
  //   deny = [everything not listed], allow = [listed tools]
  // However, since our priority is deny > allow, we cannot use a blanket deny.
  // Instead we just migrate to allow (auto-approve) and let the coreTools
  // semantics continue to work through the Config.getCoreTools() path until
  // the old API is fully removed.
  //
  // 日本語
  // 明示的に有効にする tools.core を permissions.allow に移す。
  // tools.core は、一覧にあるツールだけを実行できる許可リストである。
  // その意味を維持するため、一覧にないすべてのツールを拒否するルールも加える。
  // ワイルドカードで全拒否した後に個別の許可を置く構成は、
  // 評価時に個別の許可が包括的な拒否より優先される場合に成立する。
  // deny は一覧外のすべて、allow は一覧にあるツール。
  // ただし実際には拒否が許可より優先されるので、包括的な拒否は使えない。
  // ここでは allow（自動承認）だけに移行し、旧 API を完全に廃止するまでは
  // Config.getCoreTools() を経由して coreTools の
  // 従来の動作を維持する。
  if (Array.isArray(resultTools['core'])) {
    mergeInto('allow', resultTools['core'] as string[]);
    delete resultTools['core'];
  }

  return result;
}

export type { DnsResolutionOrder } from './settingsSchema.js';

export enum SettingScope {
  User = 'User',
  Workspace = 'Workspace',
  System = 'System',
  SystemDefaults = 'SystemDefaults',
}

function mergeTrustCheckSettings(
  systemDefaults: Settings,
  user: Settings,
  system: Settings,
): Settings {
  return customDeepMerge(
    getMergeStrategyForPath,
    {},
    systemDefaults,
    user,
    system,
  ) as Settings;
}

export function getOperatorTrustSettings(
  settings: Pick<LoadedSettings, 'forScope'>,
): Settings {
  return mergeTrustCheckSettings(
    settings.forScope(SettingScope.SystemDefaults).settings,
    settings.forScope(SettingScope.User).settings,
    settings.forScope(SettingScope.System).settings,
  );
}

export interface CheckpointingSettings {
  enabled?: boolean;
}

export interface AccessibilitySettings {
  enableLoadingPhrases?: boolean;
  screenReader?: boolean;
}

export interface SettingsError {
  message: string;
  path: string;
}

export interface SettingsFile {
  settings: Settings;
  originalSettings: Settings;
  path: string;
  rawJson?: string;
}

const REMOVED_MODEL_SETTINGS = ['loopProtection', 'skipLoopDetection'];

function getSettingsFileKeyWarnings(
  settings: Record<string, unknown>,
  settingsFilePath: string,
): string[] {
  const version = settings[SETTINGS_VERSION_KEY];
  if (typeof version !== 'number' || version < SETTINGS_VERSION) {
    return [];
  }

  const warnings: string[] = [];
  const ignoredLegacyKeys = new Set<string>();

  // Ignored legacy keys (V1 top-level keys that moved to a nested V2 path).
  //
  // 日本語
  // 無視する旧キー。入れ子になった V2 のパスへ移った V1 のトップレベルキーが該当する。
  for (const [oldKey, newPath] of Object.entries(V1_TO_V2_MIGRATION_MAP)) {
    if (oldKey === newPath) {
      continue;
    }
    if (!(oldKey in settings)) {
      continue;
    }

    const oldValue = settings[oldKey];

    // If this key is a V2 container (like 'model') and it's already an object,
    // it's likely already in V2 format. Don't warn.
    //
    // 日本語
    // キーが 'model' のような V2 のコンテナで、値がすでにオブジェクトなら、
    // V2 形式と考えられるため、警告しない。
    if (
      V2_CONTAINER_KEYS.has(oldKey) &&
      typeof oldValue === 'object' &&
      oldValue !== null &&
      !Array.isArray(oldValue)
    ) {
      continue;
    }

    ignoredLegacyKeys.add(oldKey);
    warnings.push(
      REMOVED_MODEL_SETTINGS.some((key) => newPath === `model.${key}`)
        ? `Warning: Legacy setting '${oldKey}' was removed (loop detection no longer exists) and will be ignored in ${settingsFilePath}.`
        : `Warning: Legacy setting '${oldKey}' will be ignored in ${settingsFilePath}. Please use '${newPath}' instead.`,
    );
  }

  const model = settings['model'];
  for (const key of REMOVED_MODEL_SETTINGS) {
    if (isPlainObject(model) && model[key] !== undefined) {
      warnings.push(
        `Warning: Setting 'model.${key}' was removed (loop detection no longer exists) and will be ignored in ${settingsFilePath}.`,
      );
    }
  }

  // Unknown top-level keys — log silently to debug output.
  //
  // 日本語
  // 未知のトップレベルキーはデバッグログだけに記録する。
  const schemaKeys = new Set(Object.keys(getSettingsSchema()));
  for (const key of Object.keys(settings)) {
    if (key === SETTINGS_VERSION_KEY) {
      continue;
    }
    if (ignoredLegacyKeys.has(key)) {
      continue;
    }
    if (schemaKeys.has(key)) {
      continue;
    }

    debugLogger.warn(
      `Unknown setting '${key}' will be ignored in ${settingsFilePath}.`,
    );
  }

  return warnings;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasAnyProviderEntries(modelProviders: unknown): boolean {
  if (!isPlainObject(modelProviders)) {
    return false;
  }

  return Object.values(modelProviders).some(
    (providerModels) =>
      Array.isArray(providerModels) && providerModels.length > 0,
  );
}

function getModelProvidersOverrideWarnings(
  loadedSettings: LoadedSettings,
): string[] {
  // Untrusted workspaces are ignored in merge, so they cannot shadow user modelProviders.
  //
  // 日本語
  // 信頼されていないワークスペースはマージから除外されるため、ユーザーの modelProviders を上書きできない。
  if (!loadedSettings.isTrusted) {
    return [];
  }

  const userOriginal = loadedSettings.user
    .originalSettings as unknown as Record<string, unknown>;
  const workspaceOriginal = loadedSettings.workspace
    .originalSettings as unknown as Record<string, unknown>;

  if (
    !hasOwnModelProviders(userOriginal) ||
    !hasOwnModelProviders(workspaceOriginal)
  ) {
    return [];
  }

  const userModelProviders = userOriginal['modelProviders'];
  const workspaceModelProviders = workspaceOriginal['modelProviders'];
  const workspaceIsEmptyModelProviders =
    isPlainObject(workspaceModelProviders) &&
    Object.keys(workspaceModelProviders).length === 0;

  if (
    !workspaceIsEmptyModelProviders ||
    !hasAnyProviderEntries(userModelProviders)
  ) {
    return [];
  }

  return [
    `Warning: '${loadedSettings.workspace.path}' defines an empty 'modelProviders' object. ` +
      `This has no effect with current merge behavior, but may indicate a configuration error. ` +
      `If REPLACE semantics are introduced for 'modelProviders' in the future, this would override user-level model providers in '${loadedSettings.user.path}'.`,
  ];
}

/**
 * Collects warnings for ignored legacy and unknown settings keys,
 * as well as migration warnings.
 *
 * For `$version: 2` settings files, we do not apply implicit migrations.
 * Instead, we surface actionable, de-duplicated warnings in the terminal UI.
 *
 * 日本語
 * 無視した旧キーや不明キーに関する警告と、移行時の警告を収集する。
 * `$version: 2` の設定ファイルは暗黙には移行しない。ターミナル UI に重複を取り除いた警告を表示し、対処方法を伝える。
 */
export function getSettingsWarnings(loadedSettings: LoadedSettings): string[] {
  const warningSet = new Set<string>();

  // Add migration warnings first
  //
  // 日本語
  // 最初に移行警告を加える。
  for (const warning of loadedSettings.migrationWarnings) {
    warningSet.add(`Warning: ${warning}`);
  }

  for (const scope of [SettingScope.User, SettingScope.Workspace]) {
    const settingsFile = loadedSettings.forScope(scope);
    if (settingsFile.rawJson === undefined) {
      continue;
      // File not present / not loaded.
      //
      // 日本語
      // ファイルが存在しないか、読み込まれていない。
    }
    const settingsObject = settingsFile.originalSettings as unknown as Record<
      string,
      unknown
    >;

    for (const warning of getSettingsFileKeyWarnings(
      settingsObject,
      settingsFile.path,
    )) {
      warningSet.add(warning);
    }
  }

  for (const warning of getModelProvidersOverrideWarnings(loadedSettings)) {
    warningSet.add(warning);
  }

  // Settings restricted to trusted scopes are stripped from Workspace during
  // the merge; warn so the user knows their workspace setting has no effect.
  // Driven by WORKSPACE_RESTRICTED_SETTINGS so the warning cannot drift from
  // the strip that produces it.
  //
  // 日本語
  // 信頼済みスコープに限る設定はマージ時に Workspace から除く。
  // ワークスペースの設定が無効であることを警告で知らせる。
  // WORKSPACE_RESTRICTED_SETTINGS を参照するため、
  // 値の除去と警告の対象が食い違わない。
  const workspaceFile = loadedSettings.forScope(SettingScope.Workspace);
  if (workspaceFile.rawJson !== undefined) {
    for (const key of WORKSPACE_RESTRICTED_ROOT_SETTINGS) {
      if (workspaceFile.originalSettings[key] === undefined) continue;
      warningSet.add(
        `Warning: ${key} in workspace settings (${workspaceFile.path}) is ignored. This setting is only honored from User, System, or SystemDefaults scope settings.`,
      );
    }
    for (const { section, key } of WORKSPACE_RESTRICTED_SETTINGS) {
      const sectionValue = workspaceFile.originalSettings[section] as
        | Record<string, unknown>
        | undefined;
      if (sectionValue?.[key] === undefined) continue;
      warningSet.add(
        `Warning: ${section}.${key} in workspace settings (${workspaceFile.path}) is ignored. This setting is only honored from User, System, or SystemDefaults scope settings.`,
      );
    }
    for (const ref of WORKSPACE_NON_OVERRIDING_SETTINGS) {
      if (!isSettingDefined(workspaceFile.originalSettings, ref)) continue;
      const definingScope = [
        SettingScope.System,
        SettingScope.User,
        SettingScope.SystemDefaults,
      ].find((scope) =>
        isSettingDefined(loadedSettings.forScope(scope).originalSettings, ref),
      );
      if (definingScope === undefined) continue;
      warningSet.add(
        `Warning: ${ref.section}.${ref.key} in workspace settings (${workspaceFile.path}) is ignored because ${definingScope} scope settings also set it. A workspace value is honored only when no User, System, or SystemDefaults scope sets this setting.`,
      );
    }
    // Tighten-only keys: the same verdict the merge applied, so the
    // warning and the strip cannot disagree about a value. A value that
    // merely repeats what is already in force is dropped without a
    // warning — it lost nothing.
    //
    // 日本語
    // 制限の強化だけを許すキーには、マージ時と同じ判定を使う。
    // これにより、ある値を除去するかどうかと警告が食い違わない。
    // すでに有効な値を繰り返す設定は除いても効果が変わらないため、
    // 警告を出さない。
    for (const entry of WORKSPACE_TIGHTEN_ONLY_SETTINGS) {
      const verdict = tightenOnlyVerdict(entry, workspaceFile.settings, {
        system: loadedSettings.system.settings,
        systemDefaults: loadedSettings.systemDefaults.settings,
        user: loadedSettings.user.settings,
      });
      if (verdict === undefined || verdict.kept) continue;
      const key = `${entry.section}.${entry.key}`;
      if (verdict.reason === 'system-sets') {
        warningSet.add(
          `Warning: ${key} in workspace settings (${workspaceFile.path}) is ignored because System scope settings also set it.`,
        );
      } else if (verdict.reason === 'looser') {
        warningSet.add(
          `Warning: ${key} in workspace settings (${workspaceFile.path}) is ignored because it would loosen the ${verdict.against} value. A workspace may only make this setting stricter.`,
        );
      }
    }
  }
  // Core falls back to unlimited for an invalid value instead of refusing to
  // start; say so, since the user asked for a limit.
  //
  // 日本語
  // コアは不正な値で起動を拒否せず、無制限に戻す。
  // ユーザーは上限を設定しようとしていたので、その結果を知らせる。
  const advisorMaxUses: unknown = loadedSettings.merged.advisorMaxUses;
  if (
    advisorMaxUses !== undefined &&
    advisorMaxUses !== null &&
    !isValidAdvisorMaxUses(advisorMaxUses)
  ) {
    warningSet.add(
      `Warning: advisorMaxUses must be a non-negative integer (0 means unlimited); ignoring ${JSON.stringify(advisorMaxUses)}. Advisor consultations are not limited in this session.`,
    );
  }
  return [...warningSet];
}

/**
 * Stamp every MCP server in a scope's settings with its provenance `scope`
 * BEFORE the merge, so the winning entry of the shallow `mcpServers` merge
 * carries the scope it actually came from. This drives both the approval gate
 * (`'workspace'` is gated) and precedence (`'workspace'`/`'system'` outrank a
 * `.mcp.json` server). User/default scopes are left unstamped (trusted, lower
 * precedence than `.mcp.json`). Returns a shallow copy — never mutates input.
 * See issue #4615.
 *
 * 日本語
 * マージする前に、各スコープの設定に含まれる MCP サーバーすべてに、出自を示す `scope` を付ける。こうして `mcpServers` の浅いマージで選ばれた要素に、実際のスコープが付く。この値は承認判定（`'workspace'` は要確認）と優先順位（`'workspace'` と `'system'` は `.mcp.json` より優先）の両方に使う。User と既定のスコープはマークしない。これらは信頼済みで、優先度は `.mcp.json` より低い。浅いコピーを返し、入力は変更しない。#4615 を参照。
 */
function tagMcpServerScope(
  settings: Settings,
  scope: McpServerScope,
): Settings {
  const servers = settings.mcpServers;
  if (!servers || Object.keys(servers).length === 0) {
    return settings;
  }
  const tagged: Record<string, MCPServerConfig> = {};
  for (const [name, config] of Object.entries(servers)) {
    tagged[name] = { ...config, scope };
  }
  return { ...settings, mcpServers: tagged };
}

type SettingKeyRef = {
  readonly section: keyof Settings;
  readonly key: string;
};

function isSettingDefined(
  settings: Settings,
  { section, key }: SettingKeyRef,
): boolean {
  const sectionValue = settings[section] as Record<string, unknown> | undefined;
  return sectionValue?.[key] !== undefined;
}

/**
 * Return `settings` without the given keys. Returns a shallow copy, and the
 * input unchanged when it carries none of them.
 *
 * 日本語
 * 指定されたキーを除いた `settings` の浅いコピーを返す。該当するキーが一つもなければ、入力をそのまま返す。
 */
function stripSettingKeys(
  settings: Settings,
  keys: Iterable<SettingKeyRef>,
): Settings {
  let stripped: Settings | undefined;
  for (const { section, key } of keys) {
    const source = (stripped ?? settings)[section] as
      | Record<string, unknown>
      | undefined;
    if (source?.[key] === undefined) continue;
    const { [key]: _removed, ...rest } = source;
    stripped = { ...(stripped ?? settings), [section]: rest } as Settings;
  }
  return stripped ?? settings;
}

/**
 * Strip the workspace-restricted settings before merging so a repository
 * cannot opt the user into those capabilities.
 *
 * 日本語
 * ワークスペースで指定できない設定をマージ前に除去する。リポジトリからユーザーにその機能を有効化させないため。
 */
function stripWorkspaceRestrictedSettings(settings: Settings): Settings {
  let stripped = settings;
  for (const key of WORKSPACE_RESTRICTED_ROOT_SETTINGS) {
    if (stripped[key] === undefined) continue;
    const { [key]: _restricted, ...rest } = stripped;
    stripped = rest as Settings;
  }
  return stripSettingKeys(stripped, WORKSPACE_RESTRICTED_SETTINGS);
}

/**
 * Drop the workspace's WORKSPACE_NON_OVERRIDING_SETTINGS values that a
 * higher scope also defines. A repository may narrow where its own HTTP
 * hooks send data, but it must never replace a whitelist the user or
 * platform configured: an empty whitelist means "allow all", so a replaced
 * list is a widened one.
 *
 * 日本語
 * 上位スコープでも指定されている WORKSPACE_NON_OVERRIDING_SETTINGS の値を、ワークスペース側から除く。リポジトリは自身の HTTP フックの送信先を絞れるが、ユーザーやプラットフォームが指定した許可リストの置き換えはできない。空のリストはすべて許可する意味なので、置き換えで許可範囲が広がり得る。
 */
function stripWorkspaceOverrides(
  workspace: Settings,
  higherScopes: readonly Settings[],
): Settings {
  return stripSettingKeys(
    workspace,
    WORKSPACE_NON_OVERRIDING_SETTINGS.filter((ref) =>
      higherScopes.some((scope) => isSettingDefined(scope, ref)),
    ),
  );
}

type TightenOnlyEntry = (typeof WORKSPACE_TIGHTEN_ONLY_SETTINGS)[number];

type TightenOnlyVerdict =
  | { kept: true }
  | { kept: false; reason: 'system-sets' }
  | {
      kept: false;
      reason: 'looser';
      against: 'User' | 'SystemDefaults' | 'default';
    }
  | { kept: false; reason: 'same' };

/**
 * Decide one tighten-only key for a workspace, or `undefined` when the
 * workspace does not set it.
 *
 * System wins outright, as it does for every setting. Otherwise the
 * workspace value is compared against the value that would be in force
 * without it — User's when User sets the key, since User overrides
 * SystemDefaults in the merge, else SystemDefaults', else the feature's
 * default. Strictly stricter is kept; equal is dropped silently; looser is
 * dropped with a warning. Comparing against the stricter of User and
 * SystemDefaults instead would call a workspace value "equal" to a
 * SystemDefaults value that User already loosened, and drop the one
 * tightening that would have taken effect.
 *
 * 日本語
 * 制限の強化だけを許すキーについて、ワークスペースの値を判定する。ワークスペースが未設定なら `undefined` を返す。
 * ほかの設定と同様、System があれば必ず優先する。それ以外は、ワークスペースの設定がなければ有効になる値と比べる。マージ時に User が SystemDefaults を上書きするので、User の値、SystemDefaults の値、機能の既定値の順に使う。この基準より厳しい値を残し、同じ値は警告なしで、緩い値は警告付きで除く。単に User と SystemDefaults の厳しい方を基準にすると、User が SystemDefaults より緩めた場合に、制限を実際に強めるワークスペースの値を「同じ」と判定して除いてしまう。
 */
function tightenOnlyVerdict(
  entry: TightenOnlyEntry,
  workspace: Settings,
  scopes: { system: Settings; systemDefaults: Settings; user: Settings },
): TightenOnlyVerdict | undefined {
  const read = (settings: Settings): unknown =>
    (settings[entry.section] as Record<string, unknown> | undefined)?.[
      entry.key
    ];
  const candidate = read(workspace);
  if (candidate === undefined) return undefined;
  if (read(scopes.system) !== undefined) {
    return { kept: false, reason: 'system-sets' };
  }
  const userValue = read(scopes.user);
  const systemDefaultsValue = read(scopes.systemDefaults);
  const against: 'User' | 'SystemDefaults' | 'default' =
    userValue !== undefined
      ? 'User'
      : systemDefaultsValue !== undefined
        ? 'SystemDefaults'
        : 'default';
  const baseline = entry.strictness(
    userValue !== undefined ? userValue : systemDefaultsValue,
  );
  const rank = entry.strictness(candidate);
  if (rank > baseline) return { kept: true };
  if (rank === baseline) return { kept: false, reason: 'same' };
  return { kept: false, reason: 'looser', against };
}

/**
 * Drop the workspace's tighten-only values that would not make the
 * setting stricter than the operator scopes already have it.
 *
 * 日本語
 * 制限を強める場合だけ許可するキーについて、運用者スコープの有効値より厳しくならないワークスペースの値を除く。
 */
function stripWorkspaceLoosenings(
  workspace: Settings,
  scopes: { system: Settings; systemDefaults: Settings; user: Settings },
): Settings {
  return stripSettingKeys(
    workspace,
    WORKSPACE_TIGHTEN_ONLY_SETTINGS.filter((entry) => {
      const verdict = tightenOnlyVerdict(entry, workspace, scopes);
      return verdict !== undefined && !verdict.kept;
    }),
  );
}

function mergeSettings(
  system: Settings,
  systemDefaults: Settings,
  user: Settings,
  workspace: Settings,
  isTrusted: boolean,
): Settings {
  const safeWorkspace = isTrusted
    ? tagMcpServerScope(
        stripWorkspaceLoosenings(
          stripWorkspaceOverrides(stripWorkspaceRestrictedSettings(workspace), [
            systemDefaults,
            user,
            system,
          ]),
          { system, systemDefaults, user },
        ),
        'workspace',
      )
    : ({} as Settings);

  // Settings are merged with the following precedence (last one wins for
  // single values):
  // 1. System Defaults
  // 2. User Settings
  // 3. Workspace Settings
  // 4. System Settings (as overrides)
  //
  // 日本語
  // 以下の順に設定をマージする。単一の値では、
  // 後のスコープが優先される。
  // 1. システムの既定設定
  // 2. ユーザー設定
  // 3. ワークスペース設定
  // 4. システム設定による上書き
  const merged = customDeepMerge(
    getMergeStrategyForPath,
    {}, // Start with an empty object（空のオブジェクトから始める。）
    systemDefaults,
    user,
    safeWorkspace,
    tagMcpServerScope(system, 'system'),
  ) as Settings;
  const operatorMem0 = [systemDefaults, user, system].reduce<
    NonNullable<Settings['memory']>['mem0'] | null
  >(
    (selected, scope) =>
      scope.memory === null
        ? null
        : scope.memory?.mem0 !== undefined
          ? scope.memory.mem0
          : selected,
    undefined,
  );
  if (operatorMem0 === null) {
    if (merged.memory && typeof merged.memory === 'object') {
      delete merged.memory.mem0;
    }
  } else if (operatorMem0 !== undefined) {
    const memory = merged.memory;
    const operatorMemory = customDeepMerge(
      getMergeStrategyForPath,
      ...[systemDefaults, user, system]
        .filter((scope) => scope.memory !== undefined)
        .map((scope) => ({ memory: scope.memory })),
    )['memory'] as Settings['memory'];
    merged.memory = {
      ...(operatorMemory && typeof operatorMemory === 'object'
        ? operatorMemory
        : {}),
      ...(memory && typeof memory === 'object' && !Array.isArray(memory)
        ? memory
        : {}),
      mem0: operatorMem0,
    };
    const operatorExternalContext =
      tagMcpServerScope(system, 'system').mcpServers?.['external-context'] ??
      user.mcpServers?.['external-context'] ??
      systemDefaults.mcpServers?.['external-context'];
    if (operatorExternalContext) {
      merged.mcpServers = {
        ...merged.mcpServers,
        'external-context': operatorExternalContext,
      };
    }
  }
  const executionSandbox = selectOperatorExecutionSandbox(
    systemDefaults,
    user,
    system,
  );
  const legacySandbox = [systemDefaults, user, system].reduce<
    NonNullable<Settings['tools']>['sandbox']
  >((current, scope) => scope.tools?.sandbox ?? current, undefined);
  // Restore the complete operator object even if a project replaced `tools`
  // with null, a scalar, or an array during the ordinary settings merge.
  //
  // 日本語
  // 通常の設定マージで、プロジェクトから `tools` を
  // null、スカラー、配列に置き換えられても、運用者のオブジェクト全体を復元する。
  if (executionSandbox) {
    const tools = merged.tools;
    merged.tools = {
      ...(tools && typeof tools === 'object' && !Array.isArray(tools)
        ? tools
        : {}),
      executionSandbox,
    };
    if (legacySandbox === undefined) {
      delete merged.tools.sandbox;
    } else {
      merged.tools.sandbox = legacySandbox;
    }
  } else if (merged.tools && typeof merged.tools === 'object') {
    delete merged.tools.executionSandbox;
  }
  const operatorCatalogRefresh = selectOperatorCatalogRefresh(
    systemDefaults,
    user,
    system,
  );
  // Same shape as the executionSandbox restore: a project that replaces the
  // whole `model` section cannot reset the operator's refresh opt-out.
  //
  // 日本語
  // executionSandbox の復元と同様に扱う。プロジェクトで
  // `model` 全体を置き換えても、運用者が更新を無効にした設定は解除できない。
  if (operatorCatalogRefresh !== undefined) {
    const model = merged.model;
    merged.model = {
      ...(model && typeof model === 'object' && !Array.isArray(model)
        ? model
        : {}),
      catalogRefresh: operatorCatalogRefresh,
    } as Settings['model'];
  }
  return merged;
}

export class LoadedSettings {
  constructor(
    system: SettingsFile,
    systemDefaults: SettingsFile,
    user: SettingsFile,
    workspace: SettingsFile,
    isTrusted: boolean,
    migratedInMemoryScopes: Set<SettingScope>,
    migrationWarnings: string[] = [],
    corruptedPath: string | undefined = undefined,
    wasRecovered: boolean = false,
    workspaceSettingsActive: boolean = true,
  ) {
    this.system = system;
    this.systemDefaults = systemDefaults;
    this.user = user;
    this.workspace = workspace;
    this.isTrusted = isTrusted;
    this.migratedInMemoryScopes = migratedInMemoryScopes;
    this.migrationWarnings = migrationWarnings;
    this.corruptedPath = corruptedPath;
    this.wasRecovered = wasRecovered;
    this.workspaceSettingsActive = workspaceSettingsActive;
    this._merged = this.computeMergedSettings();
  }

  readonly system: SettingsFile;
  readonly systemDefaults: SettingsFile;
  readonly user: SettingsFile;
  readonly workspace: SettingsFile;
  readonly isTrusted: boolean;
  readonly migratedInMemoryScopes: Set<SettingScope>;
  readonly migrationWarnings: string[];
  readonly corruptedPath: string | undefined;
  readonly wasRecovered: boolean;
  readonly workspaceSettingsActive: boolean;
  corruptionDialogDismissed: boolean = false;

  private _merged: Settings;

  get merged(): Settings {
    return this._merged;
  }

  private computeMergedSettings(): Settings {
    return mergeSettings(
      this.system.settings,
      this.systemDefaults.settings,
      this.user.settings,
      this.workspace.settings,
      this.isTrusted,
    );
  }

  forScope(scope: SettingScope): SettingsFile {
    switch (scope) {
      case SettingScope.User:
        return this.user;
      case SettingScope.Workspace:
        return this.workspace;
      case SettingScope.System:
        return this.system;
      case SettingScope.SystemDefaults:
        return this.systemDefaults;
      default:
        throw new Error(`Invalid scope: ${scope}`);
    }
  }

  setValue(
    scope: SettingScope,
    key: string | readonly string[],
    value: unknown,
    assertCanCommit?: () => void,
    opts: { throwOnWriteFailure?: boolean } = {},
  ): void {
    // Never persist a runtime snapshot ID to model.name (it re-wraps on restart).
    //
    // 日本語
    // ランタイムのスナップショット ID は model.name に保存しない。再起動時にさらにラップされるため。
    if (key === 'model.name' && typeof value === 'string') {
      value = stripRuntimeSnapshotPrefix(value);
    }
    assertCanCommit?.();
    const settingsFile = this.forScope(scope);
    const replacePath = key === 'mcpServers' ? key.split('.') : [];
    if (opts.throwOnWriteFailure) {
      saveSettings(
        settingsFile,
        createSettingsUpdate(key, value),
        replacePath,
        {
          throwOnWriteFailure: true,
        },
      );
    }
    if (typeof key !== 'string' && value === undefined) {
      deleteNestedPropertySafe(settingsFile.settings, key);
      deleteNestedPropertySafe(settingsFile.originalSettings, key);
    } else {
      setNestedPropertySafe(settingsFile.settings, key, value);
      setNestedPropertySafe(settingsFile.originalSettings, key, value);
    }
    this._merged = this.computeMergedSettings();
    if (!opts.throwOnWriteFailure) {
      saveSettings(settingsFile, createSettingsUpdate(key, value), replacePath);
    }
  }

  setTopLevelValues(scope: SettingScope, values: Partial<Settings>): void {
    const settingsFile = this.forScope(scope);
    saveSettings(settingsFile, values, [], { throwOnWriteFailure: true });
    for (const [key, value] of Object.entries(values)) {
      setNestedPropertySafe(settingsFile.settings, key, value);
      setNestedPropertySafe(settingsFile.originalSettings, key, value);
    }
    this._merged = this.computeMergedSettings();
  }

  setValues(
    writes: ReadonlyArray<{
      scope: SettingScope;
      key: string;
      value: unknown;
    }>,
    onScopeCommitted?: (scope: SettingScope) => void,
    assertCanCommit?: () => void,
  ): void {
    const scopes = new Set<SettingScope>();
    for (const write of writes) {
      const value =
        write.key === 'model.name' && typeof write.value === 'string'
          ? stripRuntimeSnapshotPrefix(write.value)
          : write.value;
      const settingsFile = this.forScope(write.scope);
      setNestedPropertySafe(settingsFile.settings, write.key, value);
      setNestedPropertySafe(settingsFile.originalSettings, write.key, value);
      scopes.add(write.scope);
    }
    this._merged = this.computeMergedSettings();
    const scopeList = Array.from(scopes);
    for (let i = 0; i < scopeList.length; i++) {
      const scope = scopeList[i]!;
      try {
        assertCanCommit?.();
        const replacePath = writes.some(
          (write) => write.scope === scope && write.key === 'model.preferences',
        )
          ? ['model', 'preferences']
          : undefined;
        saveSettings(this.forScope(scope), undefined, replacePath, {
          throwOnWriteFailure: true,
        });
      } catch (err) {
        for (const uncommittedScope of scopeList.slice(i)) {
          this.reloadScopeFromDisk(uncommittedScope);
        }
        throw err;
      }
      onScopeCommitted?.(scope);
    }
  }

  recomputeMerged(): void {
    this._merged = this.computeMergedSettings();
  }

  reloadScopeFromDisk(scope: SettingScope): boolean {
    const file = this.forScope(scope);
    if (scope === SettingScope.Workspace && !this.workspaceSettingsActive) {
      file.settings = {};
      file.originalSettings = {};
      file.rawJson = undefined;
      this._merged = this.computeMergedSettings();
      return true;
    }
    let reloaded = false;
    try {
      if (!fs.existsSync(file.path)) {
        file.settings = {};
        file.originalSettings = {};
        file.rawJson = undefined;
        this._merged = this.computeMergedSettings();
        return true;
      }

      const content = fs.readFileSync(file.path, 'utf-8');
      const parsed = JSON.parse(stripJsonComments(stripUtf8Bom(content)));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (scope !== SettingScope.Workspace) {
          parseExecutionSandboxSettings(parsed.tools?.executionSandbox);
        }
        const resolved = resolveEnvVarsInObject(
          parsed as Settings,
          getHomeEnvFallbackVars((message) => debugLogger.warn(message)),
        );
        file.settings = resolved;
        file.originalSettings = structuredClone(parsed) as Settings;
        file.rawJson = content;
        reloaded = true;
      } else {
        debugLogger.warn(
          `reloadScopeFromDisk(${scope}): settings file is not a JSON object, keeping previous settings`,
        );
      }
    } catch (err) {
      debugLogger.warn(
        `reloadScopeFromDisk(${scope}): ${getErrorMessage(err)}`,
      );
    }
    this._merged = this.computeMergedSettings();
    return reloaded;
  }

  reloadScopesFromDiskAtomically(scopes: readonly SettingScope[]): boolean {
    const snapshots = scopes.map((scope) => {
      const file = this.forScope(scope);
      return {
        file,
        settings: structuredClone(file.settings),
        originalSettings: structuredClone(file.originalSettings),
        rawJson: file.rawJson,
      };
    });
    const reloaded = scopes.map((scope) => this.reloadScopeFromDisk(scope));
    if (reloaded.every(Boolean)) return true;

    for (const snapshot of snapshots) {
      snapshot.file.settings = snapshot.settings;
      snapshot.file.originalSettings = snapshot.originalSettings;
      snapshot.file.rawJson = snapshot.rawJson;
    }
    this._merged = this.computeMergedSettings();
    return false;
  }

  /**
   * Get system-scope hooks: the SystemDefaults and System settings files,
   * merged with the same strategy as the full merge (each `hooks.<Event>` list
   * is concatenated), SystemDefaults first. Administrator configuration is not
   * gated by folder trust, exactly like user hooks. Returns undefined, not an
   * empty object, when neither file configures hooks, so callers can tell a
   * scope with no data apart from one with data.
   *
   * 日本語
   * システムスコープのフックを取得する。SystemDefaults と System の設定ファイルを、全体のマージと同じ戦略で、SystemDefaults を先にしてマージする。`hooks.<Event>` のリストはイベントごとに連結する。ユーザーのフックと同様に、管理者の設定はフォルダーの信頼判定の対象外。どちらのファイルにもフックがなければ `undefined` を返し、呼び出し元がデータのないスコープを区別できるようにする。
   */
  getSystemHooks(): Record<string, unknown> | undefined {
    const merged = customDeepMerge(
      getMergeStrategyForPath,
      {},
      { hooks: this.systemDefaults.settings.hooks ?? {} },
      { hooks: this.system.settings.hooks ?? {} },
    ) as Settings;
    const hooks = merged.hooks;
    return hooks && Object.keys(hooks).length > 0 ? hooks : undefined;
  }

  /**
   * Get user-level hooks from user settings (not merged with workspace).
   * These hooks should always be loaded regardless of folder trust.
   *
   * 日本語
   * ユーザー設定から、ワークスペースとのマージ前のフックを取得する。フォルダーの信頼状態にかかわらず読み込む。
   */
  getUserHooks(): Record<string, unknown> | undefined {
    return this.user.settings.hooks;
  }

  /**
   * Get project-level hooks from workspace settings (not merged).
   * Returns undefined if workspace is not trusted (hooks filtered out).
   *
   * 日本語
   * ワークスペース設定から、マージ前のプロジェクトフックを取得する。信頼されていない場合はフックを除外し、undefined を返す。
   */
  getProjectHooks(): Record<string, unknown> | undefined {
    // Only return project hooks if workspace is trusted
    //
    // 日本語
    // ワークスペースが信頼されている場合だけ、プロジェクトのフックを返す。
    if (!this.isTrusted) {
      return undefined;
    }
    return this.workspace.settings.hooks;
  }
}

/**
 * Creates a minimal LoadedSettings instance with empty settings.
 * Used in stream-json mode where settings are ignored.
 *
 * 日本語
 * 設定が空の最小限の LoadedSettings を作成する。設定を無視する stream-json モードで使用する。
 */
export function createMinimalSettings(): LoadedSettings {
  const operator = readBareModeOperatorSettings();
  const executionSandbox = parseExecutionSandboxSettings(
    operator.tools?.executionSandbox,
  );
  const legacy = operator.tools?.sandbox;
  const operatorSettings: Settings = {
    ...(executionSandbox || legacy === 'bwrap'
      ? {
          tools: {
            executionSandbox,
            sandbox: legacy as boolean | string | undefined,
          },
        }
      : {}),
    ...(operator.privacy ? { privacy: operator.privacy } : {}),
    ...(operator.model ? { model: operator.model } : {}),
  };
  const emptySettingsFile: SettingsFile = {
    path: '',
    settings: {},
    originalSettings: {},
    rawJson: '{}',
  };
  return new LoadedSettings(
    {
      ...emptySettingsFile,
      settings: operatorSettings,
      originalSettings: operatorSettings,
    },
    emptySettingsFile,
    emptySettingsFile,
    emptySettingsFile,
    false,
    new Set(),
    [],
    undefined,
    false,
  );
}

/**
 * Surfaces a one-shot warning when QWEN_HOME has been redirected but the
 * user hasn't migrated their existing global state. Auto-copying OAuth
 * tokens / settings / memory is intentionally skipped, but silently starting
 * fresh is a footgun. Returns null when there's nothing to warn about.
 *
 * 日本語
 * QWEN_HOME が変更されたものの、既存のグローバル状態が移行されていない場合に一度だけ警告する。OAuth トークン、設定、メモリを自動でコピーすることは避けるが、何も知らせず初期状態で始めると混乱を招く。警告の必要がなければ null を返す。
 */
function detectQwenHomeRedirectWithoutMigration(
  activeUserSettingsPath: string,
): string | null {
  if (!process.env['QWEN_HOME']) {
    return null;
  }
  // Compute the legacy path by briefly unsetting QWEN_HOME so Storage uses
  // its homedir-based default — same homedir resolution as the rest of the
  // storage layer. try/finally restores the env on any throw.
  //
  // 日本語
  // QWEN_HOME を一時的に解除し、Storage にホームディレクトリ基準の
  // 既定値を使わせて旧パスを求める。ホームの解決はほかのストレージ処理と同じ。
  // 例外が出ても try/finally で環境変数を元に戻す。
  const activeQwenDir = Storage.getGlobalQwenDir();
  const savedQwenHome = process.env['QWEN_HOME'];
  delete process.env['QWEN_HOME'];
  let legacyQwenDir: string;
  try {
    legacyQwenDir = Storage.getGlobalQwenDir();
  } finally {
    process.env['QWEN_HOME'] = savedQwenHome;
  }
  if (path.resolve(activeQwenDir) === path.resolve(legacyQwenDir)) {
    return null;
  }
  if (fs.existsSync(activeUserSettingsPath)) {
    return null;
  }
  const legacyUserSettings = path.join(legacyQwenDir, 'settings.json');
  if (!fs.existsSync(legacyUserSettings)) {
    return null;
  }
  return (
    `QWEN_HOME points to "${activeQwenDir}" but no settings.json was found there. ` +
    `Existing config remains at "${legacyQwenDir}" — OAuth tokens, settings, memory, ` +
    `extensions, and skills are not auto-migrated. Copy them manually if you want them ` +
    `to apply at the new location.`
  );
}

export const CORRUPTED_SUFFIX = '.corrupted';

/**
 * Load and merge settings from all scopes:
 * System Defaults → User (~/.qwen/settings.json) → Workspace → System.
 *
 * 日本語
 * すべてのスコープから設定を読み込み、システムの既定設定、ユーザー（~/.qwen/settings.json）、ワークスペース、システムの順にマージする。
 */
export interface LoadSettingsOptions {
  consumeCorruptionEnvVars?: boolean;
  skipLoadEnvironment?: boolean;
  skipWorkspaceSettings?: boolean;
  workspaceTrusted?: boolean;
  /**
   * Throw on invalid workspace-scope JSON instead of recovering it. Recovery
   * rewrites the file to `{}`, which a caller polling a setting would read as
   * the user having turned it off — and the rewrite makes that permanent.
   *
   * 日本語
   * ワークスペーススコープの JSON が不正なら、復旧せず例外を投げる。復旧はファイルを `{}` に書き換えるため、監視中の呼び出し元が、ユーザーが設定をオフにしたと受け取る。その書き換えによって変更が永続化される。
   */
  preserveInvalidWorkspaceSettings?: boolean;
}

export function loadSettings(
  workspaceDir: string = process.cwd(),
  consumeCorruptionEnvVars: boolean | LoadSettingsOptions = true,
): LoadedSettings {
  const opts: LoadSettingsOptions =
    typeof consumeCorruptionEnvVars === 'object'
      ? consumeCorruptionEnvVars
      : { consumeCorruptionEnvVars };
  return readSettingsLayers(workspaceDir, opts);
}

/**
 * Reads every settings layer with the merge, migration, trust and variable
 * rules of `loadSettings`, but writes nothing: no migration, version
 * normalization, backup, corruption recovery or environment change. A layer
 * that cannot be read whole, is not a JSON object or carries a version this
 * build cannot migrate throws, where `loadSettings` repairs, skips or accepts
 * some of these. `environment` locates the user and system files and is the
 * only source for `${VAR}` placeholders; without one, nothing is read. It is
 * read as a spawned session host receives it, and one that the host would not
 * receive as it is throws.
 *
 * 日本語
 * 全スコープを `loadSettings` と同じマージ、移行、信頼、変数展開の規則で読み取るが、何も書き込まない。設定の移行やバージョンの正規化、バックアップ、破損からの復旧、環境の変更は行わない。スコープ全体を読み取れない場合、JSON オブジェクトでない場合、このビルドで移行できないバージョンの場合には例外を投げる。`loadSettings` はそれらの一部を修復、無視、または受理する。`environment` はユーザーとシステムのファイルを特定し、`${VAR}` の展開値を提供する唯一の情報源である。指定がなければ読み込みを行わない。起動されたセッションホストが受け取る状態で読み、ホストにそのまま渡せない場合は例外になる。
 */
export function readSettingsSnapshot(
  workspaceDir: string,
  options: {
    environment: Readonly<NodeJS.ProcessEnv>;
    workspaceTrusted: boolean;
  },
): LoadedSettings {
  const { environment } = options;
  if (typeof environment !== 'object' || environment === null) {
    throw new TypeError('A settings snapshot needs an environment.');
  }
  return readSettingsLayers(
    workspaceDir,
    {
      consumeCorruptionEnvVars: false,
      skipLoadEnvironment: true,
      skipWorkspaceSettings: !options.workspaceTrusted,
      workspaceTrusted: options.workspaceTrusted,
    },
    { environment },
  );
}

/**
 * The real path of the home directory, as settings loading resolves it to tell
 * whether the workspace is the home directory. Throws when it cannot be
 * resolved, for example because it does not exist.
 *
 * 日本語
 * 設定の読み込みが、ワークスペースとホームが同じか判定するために求める、ホームディレクトリの実パス。ディレクトリが存在しないなど、解決できない場合は例外を投げる。
 */
export function resolveHomeDirectory(home: string = homedir()): string {
  return fs.realpathSync(path.resolve(home));
}

function readSettingsLayers(
  workspaceDir: string,
  opts: LoadSettingsOptions,
  snapshotOf?: { readonly environment: Readonly<NodeJS.ProcessEnv> },
): LoadedSettings {
  // A snapshot reads through the given environment and writes nothing. Every
  // step below that writes a file or `process.env` must be skipped when
  // `snapshot` is set; the snapshot tests compare the whole tree to hold it.
  //
  // 日本語
  // スナップショット取得は指定された環境を通じて読み込み、何も書き込まない。
  // `snapshot` が指定されたら、以下のファイルまたは `process.env` への
  // 書き込みをすべてスキップする。テストではファイルツリー全体を比較して確かめる。
  const snapshot = snapshotOf !== undefined;
  const snapshotEnvironment = snapshotOf?.environment;
  // Apply any QWEN_HOME / QWEN_RUNTIME_DIR set in user-level `.env` files
  // BEFORE any code reads a path derived from them. After this call, the
  // lazy `getUserSettingsPath()` / `Storage.getGlobalQwenDir()` getters
  // return the post-bootstrap value.
  //
  // 日本語
  // ユーザーの `.env` ファイルに QWEN_HOME や QWEN_RUNTIME_DIR があれば、
  // それらから組み立てるパスを参照する前に適用する。この呼び出し後、
  // 必要になってからパスを解決する `getUserSettingsPath()` と
  // `Storage.getGlobalQwenDir()` は初期化後の値を返す。
  if (!snapshot) preResolveHomeEnvOverrides();
  // A malformed operator file cannot silently reset a confinement policy.
  // Validate literals before environment substitution and corruption recovery.
  //
  // 日本語
  // 運用者の設定ファイルが不正でも、制限ポリシーを黙ってリセットしてはいけない。
  // 環境変数の展開や破損からの復旧に先立って、リテラル値を検証する。
  const operatorSandbox = snapshot
    ? undefined
    : readOperatorSandboxSettings().tools?.executionSandbox;
  const userSettingsPath = snapshot
    ? path.join(getGlobalQwenDirLite(snapshotEnvironment), 'settings.json')
    : getUserSettingsPath();
  const qwenHomeRedirectWarning = snapshot
    ? null
    : detectQwenHomeRedirectWithoutMigration(userSettingsPath);

  let systemSettings: Settings = {};
  let systemDefaultSettings: Settings = {};
  let userSettings: Settings = {};
  let workspaceSettings: Settings = {};
  const settingsErrors: SettingsError[] = [];
  const systemSettingsPath = getSystemSettingsPath(snapshotEnvironment);
  const systemDefaultsPath = getSystemDefaultsPath(snapshotEnvironment);
  const migratedInMemoryScopes = new Set<SettingScope>();

  // Resolve paths to their canonical representation to handle symlinks
  //
  // 日本語
  // シンボリックリンクを扱うためにパスを正規化する。
  const resolvedWorkspaceDir = path.resolve(workspaceDir);

  let realWorkspaceDir = resolvedWorkspaceDir;
  try {
    // fs.realpathSync gets the "true" path, resolving any symlinks
    //
    // 日本語
    // fs.realpathSync はシンボリックリンクを解決し、実際のパスを返す。
    realWorkspaceDir = fs.realpathSync(resolvedWorkspaceDir);
  } catch (_e) {
    // This is okay. The path might not exist yet, and that's a valid state.
    //
    // 日本語
    // パスがまだ存在しなくても正常な状態として扱う。
  }

  // The home directory may not exist (e.g. a container user created without
  // `-m`); like the workspace path above, that's a valid state. Fall back to
  // the unresolved path so the home-vs-workspace comparison still works.
  //
  // 日本語
  // `-m` なしで作成されたコンテナのユーザーなど、ホームディレクトリが存在しない場合がある。
  // 上記のワークスペースパスと同様に、これも正常な状態として扱う。
  // ホームとワークスペースを引き続き比較できるよう、解決前のパスを使う。
  let realHomeDir = path.resolve(homedir());
  try {
    realHomeDir = resolveHomeDirectory();
  } catch (_e) {
    // This is okay. The path might not exist yet, and that's a valid state.
    //
    // 日本語
    // パスがまだ存在しなくても正常な状態として扱う。
  }

  const workspaceSettingsPath = new Storage(
    workspaceDir,
  ).getWorkspaceSettingsPath();

  const loadAndMigrate = (
    filePath: string,
    scope: SettingScope,
  ): {
    settings: Settings;
    rawJson?: string;
    migrationWarnings?: string[];
    corruptedPath?: string;
    wasRecovered?: boolean;
  } => {
    try {
      const content = snapshot
        ? readConfigFile(filePath)
        : fs.existsSync(filePath)
          ? fs.readFileSync(filePath, 'utf-8')
          : undefined;
      if (content !== undefined) {
        let rawSettings: unknown;
        // Carry corruption state through to the final return so it
        // can be attached after the migration pipeline runs.
        //
        // 日本語
        // 破損状態を最終的な戻り値まで引き継ぎ、
        // 移行処理を実行した後に付加できるようにする。
        const corruptedPath = `${filePath}${CORRUPTED_SUFFIX}`;
        let corruptedSaved = false;
        let recoveredFromEnvVar: boolean | null = null;

        try {
          rawSettings = JSON.parse(stripJsonComments(stripUtf8Bom(content)));
        } catch (parseError: unknown) {
          if (
            snapshot ||
            scope !== SettingScope.Workspace ||
            operatorSandbox ||
            opts.preserveInvalidWorkspaceSettings
          )
            throw parseError;
          // Workspace-only recovery preserves a copy for the existing dialog.
          //
          // 日本語
          // ワークスペースのみを復旧する場合、既存のダイアログ用にコピーを保存する。
          debugLogger.warn(
            `Workspace settings ${filePath} have invalid JSON (${getErrorMessage(parseError)}).`,
          );
          let original: fs.Stats;
          try {
            if (
              fs.existsSync(corruptedPath) &&
              fs.realpathSync(filePath) === fs.realpathSync(corruptedPath)
            )
              throw new Error(
                'The corruption copy resolves to the original settings file.',
              );
            original = fs.lstatSync(filePath);
            if (
              !original.isFile() ||
              original.nlink !== 1 ||
              fs.realpathSync(filePath) !==
                path.join(
                  realWorkspaceDir,
                  SETTINGS_DIRECTORY_NAME,
                  'settings.json',
                )
            )
              throw new Error(
                'Linked Workspace settings cannot be recovered automatically; repair the original file.',
              );
            const source = fs.openSync(
              filePath,
              fs.constants.O_RDONLY |
                fs.constants.O_NOFOLLOW |
                fs.constants.O_NONBLOCK,
            );
            try {
              const opened = fs.fstatSync(source);
              if (
                !opened.isFile() ||
                opened.nlink !== 1 ||
                opened.dev !== original.dev ||
                opened.ino !== original.ino
              )
                throw new Error(
                  'Workspace settings changed before preservation.',
                );
              const bytes = fs.readFileSync(source);
              fs.rmSync(corruptedPath, { force: true });
              const copy = fs.openSync(
                corruptedPath,
                'wx',
                original.mode & 0o777,
              );
              try {
                fs.fchmodSync(copy, original.mode & 0o777);
                fs.writeFileSync(copy, bytes);
              } finally {
                fs.closeSync(copy);
              }
            } finally {
              fs.closeSync(source);
            }
          } catch (copyError) {
            throw new Error(
              `Cannot preserve malformed workspace settings ${filePath}: ${getErrorMessage(copyError)}`,
            );
          }
          try {
            const target = fs.openSync(
              filePath,
              fs.constants.O_WRONLY |
                fs.constants.O_NOFOLLOW |
                fs.constants.O_NONBLOCK,
            );
            try {
              const opened = fs.fstatSync(target);
              if (
                !opened.isFile() ||
                opened.nlink !== 1 ||
                opened.dev !== original.dev ||
                opened.ino !== original.ino
              )
                throw new Error('Workspace settings changed before reset.');
              fs.ftruncateSync(target, 0);
              fs.writeFileSync(target, '{}', 'utf-8');
            } finally {
              fs.closeSync(target);
            }
          } catch (writeError) {
            debugLogger.warn(
              `Could not reset malformed workspace settings ${filePath}: ${getErrorMessage(writeError)}. Using empty Workspace settings; the preserved copy is ${corruptedPath}.`,
            );
          }
          return {
            settings: {},
            migrationWarnings: [],
            corruptedPath,
            wasRecovered: false,
          };
        }

        // Propagate corruption state from parent process via env vars.
        // relaunchAppInChildProcess() spawns a child that re-reads
        // settings.json (already valid after parent recovered it). The
        // env vars preserve the corruption marker across the boundary.
        // Operator settings never enter this flow; only the matching Workspace
        // backup can be offered for restoration.
        // Clear env vars after reading so subsequent loadSettings calls
        // don't re-trigger this path.
        //
        // 日本語
        // 親プロセスの破損状態を環境変数で引き継ぐ。
        // relaunchAppInChildProcess() は子プロセスを起動して
        // settings.json を読み直す。親プロセスが復旧した後なので有効な JSON になっている。
        // 環境変数により、プロセスをまたいで破損マーカーを保持する。
        // 運用者の設定はこの処理に入らない。復元対象として提示できるのは
        // 対応するワークスペースのバックアップだけである。
        // 読み終えたら環境変数を消し、それ以降の loadSettings で
        // 同じ処理が再度動かないようにする。
        const envCorruptedPath = process.env[ENV_CORRUPTED_PATH];
        if (
          (opts.consumeCorruptionEnvVars ?? true) &&
          envCorruptedPath &&
          envCorruptedPath === corruptedPath &&
          scope === SettingScope.Workspace &&
          !snapshot &&
          !operatorSandbox &&
          !opts.preserveInvalidWorkspaceSettings &&
          fs.existsSync(corruptedPath)
        ) {
          corruptedSaved = true;
          recoveredFromEnvVar = process.env[ENV_WAS_RECOVERED] === '1';
          delete process.env[ENV_CORRUPTED_PATH];
          delete process.env[ENV_WAS_RECOVERED];
        }

        if (
          typeof rawSettings !== 'object' ||
          rawSettings === null ||
          Array.isArray(rawSettings)
        ) {
          settingsErrors.push({
            message: 'Settings file is not a valid JSON object.',
            path: filePath,
          });
          return { settings: {} };
        }

        if (scope !== SettingScope.Workspace) {
          parseExecutionSandboxSettings(
            (rawSettings as Settings).tools?.executionSandbox,
          );
        }
        let settingsObject = rawSettings as Record<string, unknown>;
        const hasVersionKey = SETTINGS_VERSION_KEY in settingsObject;
        const versionValue = settingsObject[SETTINGS_VERSION_KEY];
        const hasInvalidVersion =
          hasVersionKey && typeof versionValue !== 'number';
        const hasLegacyNumericVersion =
          typeof versionValue === 'number' && versionValue < SETTINGS_VERSION;
        if (
          snapshot &&
          hasVersionKey &&
          !(Number.isInteger(versionValue) && (versionValue as number) >= 1)
        ) {
          throw new Error(
            `Settings file has an unsupported ${SETTINGS_VERSION_KEY}.`,
          );
        }
        let migrationWarnings: string[] | undefined;

        const persistSettingsObject = (warningPrefix: string) => {
          if (snapshot) return;
          if (operatorSandbox && scope === SettingScope.Workspace) return;
          try {
            // Use sync mode to remove deprecated keys (zombie key prevention)
            // while preserving comments and formatting from the original file.
            // updateSettingsFilePreservingFormat handles atomicity internally
            // via temp-file + rename writes.
            //
            // 日本語
            // sync モードを使って非推奨のキーを削除し、設定に残らないようにする。
            // 元のファイルのコメントと書式は保持する。
            // updateSettingsFilePreservingFormat は内部で一時ファイルに書いてから
            // 名前を変更し、更新の原子性を確保する。
            const written = updateSettingsFilePreservingFormat(
              filePath,
              settingsObject,
              true,
            );
            if (!written) {
              debugLogger.error(
                `${warningPrefix}: updateSettingsFilePreservingFormat returned false for ${filePath}`,
              );
            }
          } catch (e) {
            debugLogger.error(`${warningPrefix}: ${getErrorMessage(e)}`);
          }
        };

        // Execute migrations even on recovered settings — the migrated data
        // must persist. The disk-write branches below (version normalization)
        // are guarded by !corruptedSaved to avoid creating recovery copies
        // of freshly-reset settings.
        //
        // 日本語
        // 復旧後の設定も移行する。移行結果は永続化する必要がある。
        // 以下のバージョン正規化でディスクに書き込む分岐は、設定をリセットした直後に
        // 復旧用コピーが作られないように、
        // !corruptedSaved で制御する。
        if (needsMigration(settingsObject)) {
          const migrationResult = runMigrations(settingsObject, scope);
          if (migrationResult.executedMigrations.length > 0) {
            settingsObject = migrationResult.settings as Record<
              string,
              unknown
            >;
            migrationWarnings = migrationResult.warnings;
            persistSettingsObject('Error migrating settings file on disk');
          } else if (
            (hasLegacyNumericVersion || hasInvalidVersion) &&
            !corruptedSaved
          ) {
            // Migration was deemed needed but nothing executed. Normalize version metadata
            // to avoid repeated no-op checks on startup.
            //
            // 日本語
            // 移行が必要と判定されたものの何も実行しなかった場合は、バージョンのメタデータを正規化する。
            // 起動するたびに結果の変わらないチェックを繰り返さないようにするため。
            settingsObject[SETTINGS_VERSION_KEY] = SETTINGS_VERSION;
            debugLogger.warn(
              `Settings version metadata in ${filePath} could not be migrated by any registered migration. Normalizing ${SETTINGS_VERSION_KEY} to ${SETTINGS_VERSION}.`,
            );
            persistSettingsObject('Error normalizing settings version on disk');
          }
        } else if (
          (!hasVersionKey || hasInvalidVersion || hasLegacyNumericVersion) &&
          !corruptedSaved
        ) {
          // No migration needed/executable, but version metadata is missing or invalid.
          // Normalize it to current version to avoid repeated startup work.
          // Skip if we just recovered from corruption — the next startup will
          // handle normalization, avoiding an unnecessary writeWithBackupSync
          // that would back up the freshly reset settings.
          //
          // 日本語
          // 移行が不要か実行できず、バージョンのメタデータがないか不正な場合。
          // 現行バージョンに正規化して、起動のたびに同じ処理をしないようにする。
          // 破損から復旧した直後は行わない。次回起動時に正規化を行い、
          // リセットした直後の設定を writeWithBackupSync で
          // 不要にバックアップするのを避ける。
          settingsObject[SETTINGS_VERSION_KEY] = SETTINGS_VERSION;
          persistSettingsObject('Error normalizing settings version on disk');
        }
        if (
          snapshot &&
          settingsObject[SETTINGS_VERSION_KEY] !== SETTINGS_VERSION
        ) {
          throw new Error(
            `Settings file has an unsupported ${SETTINGS_VERSION_KEY}.`,
          );
        }

        // Attach corruption state propagated from the parent via env vars.
        //
        // 日本語
        // 親プロセスから環境変数で引き継いだ破損状態を付加する。
        const result: ReturnType<typeof loadAndMigrate> = {
          settings: settingsObject as Settings,
          rawJson: content,
          migrationWarnings: migrationWarnings ?? [],
        };
        if (corruptedSaved) {
          result.corruptedPath = corruptedPath;
          result.wasRecovered = recoveredFromEnvVar ?? false;
        }
        return result;
      }
    } catch (error: unknown) {
      settingsErrors.push({
        message: getErrorMessage(error),
        path: filePath,
      });
    }
    return { settings: {} };
  };

  const systemResult = loadAndMigrate(systemSettingsPath, SettingScope.System);
  const systemDefaultsResult = loadAndMigrate(
    systemDefaultsPath,
    SettingScope.SystemDefaults,
  );
  const userResult = loadAndMigrate(userSettingsPath, SettingScope.User);

  let workspaceResult: ReturnType<typeof loadAndMigrate> = {
    settings: {} as Settings,
    rawJson: undefined,
  };
  const workspaceSettingsActive =
    !opts.skipWorkspaceSettings && realWorkspaceDir !== realHomeDir;
  if (workspaceSettingsActive) {
    workspaceResult = loadAndMigrate(
      workspaceSettingsPath,
      SettingScope.Workspace,
    );
  }

  const systemOriginalSettings = structuredClone(systemResult.settings);
  const systemDefaultsOriginalSettings = structuredClone(
    systemDefaultsResult.settings,
  );
  const userOriginalSettings = structuredClone(userResult.settings);
  const workspaceOriginalSettings = structuredClone(workspaceResult.settings);

  // Resolve ${VAR} placeholders in settings using home .env as fallback.
  // getHomeEnvFallbackVars() excludes keys already in process.env, so
  // effective precedence is: process.env > home .env > unresolved placeholder.
  // The resolver checks customEnv before process.env, but since customEnv
  // never contains a process.env key, process.env always wins.
  // A snapshot environment is the environment of the session hosts it
  // describes and carries the user-level `.env` values its runtime applied, so
  // it is the only source, read as a host spawned with it sees it.
  //
  // 日本語
  // 設定の ${VAR} プレースホルダーは、フォールバックとしてホームの .env を使って解決する。
  // getHomeEnvFallbackVars() はすでに process.env にあるキーを除外するため、
  // 有効な優先順は process.env、ホームの .env、未解決のプレースホルダーになる。
  // リゾルバーは process.env より先に customEnv を確認するが、
  // customEnv には process.env のキーが入らないため、常に process.env が優先される。
  // スナップショットに渡す環境は、対象のセッションホストが使う環境であり、
  // 対象ランタイムが適用したユーザーレベルの `.env` の値を含む。
  // それを唯一の情報源とし、その環境で起動したホストから見える形で読み取る。
  const homeEnvFallback = snapshotOf
    ? spawnedEnvironmentView(snapshotOf.environment)
    : getHomeEnvFallbackVars((message) => debugLogger.warn(message));
  const resolveOptions = { processEnvFallback: !snapshot };
  systemSettings = resolveEnvVarsInObject(
    systemResult.settings,
    homeEnvFallback,
    resolveOptions,
  );
  systemDefaultSettings = resolveEnvVarsInObject(
    systemDefaultsResult.settings,
    homeEnvFallback,
    resolveOptions,
  );
  userSettings = resolveEnvVarsInObject(
    userResult.settings,
    homeEnvFallback,
    resolveOptions,
  );
  workspaceSettings = resolveEnvVarsInObject(
    workspaceResult.settings,
    homeEnvFallback,
    resolveOptions,
  );

  // Support legacy theme names
  //
  // 日本語
  // 旧テーマ名にも対応する。
  if (userSettings.ui?.theme === 'VS') {
    userSettings.ui.theme = DEFAULT_LIGHT_THEME_NAME;
  } else if (userSettings.ui?.theme === 'VS2015') {
    userSettings.ui.theme = DEFAULT_DARK_THEME_NAME;
  }
  if (workspaceSettings.ui?.theme === 'VS') {
    workspaceSettings.ui.theme = DEFAULT_LIGHT_THEME_NAME;
  } else if (workspaceSettings.ui?.theme === 'VS2015') {
    workspaceSettings.ui.theme = DEFAULT_DARK_THEME_NAME;
  }

  // For the initial trust check we can only use the scopes that do not need
  // the decision being computed. `system-defaults` participates so an operator
  // enabling `security.folderTrust` there reaches the same "trust enabled"
  // answer the final merged settings (and `loadCliConfig`'s `trustedFolder`)
  // use; the workspace scope stays out, since a workspace file that only a
  // trusted workspace may contribute cannot decide its own trust.
  //
  // 日本語
  // 最初の信頼判定には、求めようとしている判定に依存しないスコープだけを使える。
  // `system-defaults` も含めることで、運用者がそこで
  // `security.folderTrust` を有効にしたとき、最終マージ済み設定と
  // `loadCliConfig` の `trustedFolder` と同じく、信頼判定が有効になる。
  // ワークスペースの設定は信頼済みの場合にしか反映できず、
  // 自らの信頼状態を決めることはできないので、ここでは除外する。
  const initialTrustCheckSettings = mergeTrustCheckSettings(
    systemDefaultSettings,
    userSettings,
    systemSettings,
  );
  const isTrusted =
    opts.workspaceTrusted ??
    isWorkspaceTrusted(initialTrustCheckSettings, undefined, realWorkspaceDir)
      .isTrusted ??
    false;

  // Create a temporary merged settings object to pass to loadEnvironment.
  //
  // 日本語
  // loadEnvironment に渡すため、一時的にマージした設定オブジェクトを作る。
  const tempMergedSettings = mergeSettings(
    systemSettings,
    systemDefaultSettings,
    userSettings,
    workspaceSettings,
    isTrusted,
  );

  // loadEnvironment depends on settings so we have to create a temp version of
  // the settings to avoid a cycle
  //
  // 日本語
  // loadEnvironment は設定に依存するため、循環を避けるために
  // 一時的な設定を用意する。
  if (!opts.skipLoadEnvironment) {
    loadEnvironment(tempMergedSettings, workspaceDir);
    // `verifyPr` is a workspace-restricted root, so the merged value already
    // excludes a cloned repository's choice of publishing target.
    //
    // 日本語
    // `verifyPr` はワークスペースで指定できないトップレベル設定なので、
    // マージ後の値にはクローンしたリポジトリが指定する公開先が含まれない。
    applyVerifyPrCoordinateEnv(tempMergedSettings.verifyPr);
  }

  // Create LoadedSettings first
  //
  // 日本語
  // 先に LoadedSettings を作る。

  if (settingsErrors.length > 0) {
    const errorMessages = settingsErrors.map(
      (error) => `Error in ${error.path}: ${error.message}`,
    );
    throw new FatalConfigError(
      `${errorMessages.join('\n')}\nPlease fix the configuration file(s) and try again.`,
    );
  }

  // Collect all migration warnings from all scopes
  //
  // 日本語
  // すべてのスコープから移行警告を集める。
  const allMigrationWarnings: string[] = [
    ...(qwenHomeRedirectWarning ? [qwenHomeRedirectWarning] : []),
    ...(systemResult.migrationWarnings ?? []),
    ...(systemDefaultsResult.migrationWarnings ?? []),
    ...(userResult.migrationWarnings ?? []),
    ...(workspaceResult.migrationWarnings ?? []),
  ];

  return new LoadedSettings(
    {
      path: systemSettingsPath,
      settings: systemSettings,
      originalSettings: systemOriginalSettings,
      rawJson: systemResult.rawJson,
    },
    {
      path: systemDefaultsPath,
      settings: systemDefaultSettings,
      originalSettings: systemDefaultsOriginalSettings,
      rawJson: systemDefaultsResult.rawJson,
    },
    {
      path: userSettingsPath,
      settings: userSettings,
      originalSettings: userOriginalSettings,
      rawJson: userResult.rawJson,
    },
    {
      path: workspaceSettingsPath,
      settings: workspaceSettings,
      originalSettings: workspaceOriginalSettings,
      rawJson: workspaceResult.rawJson,
    },
    isTrusted,
    migratedInMemoryScopes,
    allMigrationWarnings,
    workspaceResult.corruptedPath,
    workspaceResult.wasRecovered ?? false,
    workspaceSettingsActive,
  );
}

function createSettingsUpdate(
  key: string | readonly string[],
  value: unknown,
): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  setNestedPropertySafe(root, key, value);
  return root;
}

export function saveSettings(
  settingsFile: SettingsFile,
  updates: Record<string, unknown> = settingsFile.originalSettings as Record<
    string,
    unknown
  >,
  replacePath: readonly string[] = [],
  opts: { throwOnWriteFailure?: boolean } = {},
): void {
  try {
    // Ensure the directory exists
    //
    // 日本語
    // ディレクトリが存在することを確認する。
    const dirPath = path.dirname(settingsFile.path);
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }

    // Use the format-preserving update function
    //
    // 日本語
    // 書式を保持する更新関数を使う。
    const written = updateSettingsFilePreservingFormat(
      settingsFile.path,
      updates,
      false,
      replacePath,
    );
    if (!written) {
      const message = `saveSettings: updateSettingsFilePreservingFormat returned false for ${settingsFile.path}`;
      if (opts.throwOnWriteFailure) {
        throw new Error(message);
      }
      debugLogger.error(message);
    }
  } catch (error) {
    debugLogger.error('Error saving user settings file.');
    debugLogger.error(error instanceof Error ? error.message : String(error));
    throw error;
  }
}
