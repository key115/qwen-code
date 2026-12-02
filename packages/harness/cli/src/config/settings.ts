/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Settings,
  type MergedSettings,
  LoadedSettings,
  invalidateSettingsFileSources,
  type SettingsService,
  type UserSettingsSource,
  SettingScope,
  type LoadableSettingScope,
  type LoadedSettingsError,
  type LoadedSettingsFile,
  type SettingsFileSources,
  type SettingsDefinition,
  type SettingsFieldDefinition,
  type ResolveSettingsOptions,
} from '@qwen-code/resource';

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as dotenv from 'dotenv';
import process from 'node:process';
import {
  FatalConfigError,
  CONFIG_DIR,
  getErrorMessage,
  getFsErrorMessage,
  Storage,
  coreEvents,
  stripBOM,
  ENV_SHELL_PREFIX,
  ENV_SHELL_PREFIX_COMPAT,
  ENV_GIT_BASH_PATH,
  ENV_BASH_PATH,
  ENV_AGENT_SDK_ENTRYPOINT,
  normalizePath,
  runLogger,
} from '@qwen-code/core';

import stripJsonComments from 'strip-json-comments';
import { DefaultLight } from '../ui/themes/builtin/light/default-light.js';
import { DefaultDark } from '../ui/themes/builtin/dark/default-dark.js';
import { isWorkspaceTrusted } from './trustedFolders.js';
import {
  type MemoryImportFormat,
  type MergeStrategy,
  type SettingsSchema,
  type SettingDefinition,
  getSettingsSchema,
} from './settingsSchema.js';

export { LoadedSettings };
export type {
  Settings,
  MergedSettings,
  LoadedSettingsSnapshot,
} from '@qwen-code/resource';

export {
  type MemoryImportFormat,
  type MergeStrategy,
  type SettingsSchema,
  type SettingDefinition,
  getSettingsSchema,
};

import { resolveEnvVarsInObject } from '../utils/envVarResolver.js';
import { customDeepMerge } from '../utils/deepMerge.js';
import type { CommentJsonPath } from '../utils/commentJson.js';
import { logInfrastructureFailure } from './settingsPersistence.js';
import {
  getSettingsZodSchema,
  formatValidationError,
  requireSettingsDefinition,
} from './settings-validation.js';
import {
  normalizeLegacySettingsShape,
  sanitizeRecoverableSettingsValidationIssues,
  skipInvalidMcpServerConfigs,
} from './settingsCompatibility.js';

export function getMergeStrategyForPath(
  path: string[],
  schema: SettingsDefinition['schema'] = getSettingsSchema(),
): SettingsFieldDefinition['mergeStrategy'] {
  let current: SettingsFieldDefinition | undefined = undefined;
  let currentSchema: SettingsDefinition['schema'] | undefined = schema;
  let parent: SettingsFieldDefinition | undefined = undefined;

  for (const key of path) {
    if (!currentSchema || !currentSchema[key]) {
      // Key not found in schema - check if parent has additionalProperties
      // スキーマにキーがなければ、親に additionalProperties があるかを調べる。
      if (parent?.additionalProperties?.mergeStrategy) {
        return parent.additionalProperties.mergeStrategy;
      }
      return undefined;
    }
    parent = current;
    current = currentSchema[key];
    currentSchema = current.properties;
  }

  return current?.mergeStrategy;
}

export const USER_SETTINGS_PATH = Storage.getGlobalSettingsPath();
export const USER_SETTINGS_DIR = path.dirname(USER_SETTINGS_PATH);
// Capture the user-controlled root before the first project .env is loaded.
// Environment loading can run more than once during startup, and a project
// file may itself set the CLI home or config directory override. Re-reading
// those overrides here would let the same project file masquerade as a
// user-global source on a later pass.
// 最初のプロジェクト .env を読む前に、ユーザーが管理するルートを保存する。
// 起動中に環境変数を複数回読む場合がある。プロジェクトファイル自体に
// も CLI のホームや設定ディレクトリの上書きを書けるため、
// それらをここで読み直すと、次の処理で同じプロジェクトファイルを
// ユーザー全体の設定と誤認しかねない。
const USER_CONFIG_ENV_PATH = path.resolve(USER_SETTINGS_DIR, '.env');
const NORMALIZED_USER_CONFIG_ENV_PATH = normalizePath(USER_CONFIG_ENV_PATH);

const USER_GLOBAL_EXECUTION_OVERRIDE_ENV_VARS = new Set([
  ENV_SHELL_PREFIX,
  ENV_SHELL_PREFIX_COMPAT,
  ENV_GIT_BASH_PATH,
]);

const WINDOWS_UNTRUSTED_PROJECT_DISCOVERY_ENV_VARS = new Set([
  ENV_BASH_PATH,
  'BASH_PATH',
  'GIT_BASH',
  'GIT_HOME',
  'PATH',
  'SYSTEMROOT',
]);

function matchesExecutionEnvVar(
  variables: ReadonlySet<string>,
  key: string,
): boolean {
  // Windows environment keys are case-insensitive. POSIX keys are not, so a
  // differently-cased name there must retain the existing dotenv semantics.
  // Windows の環境変数名は大文字小文字を区別しない。POSIX では区別する
  // ので、文字の大小だけが異なる名前も従来の dotenv の動作に従わせる。
  return variables.has(process.platform === 'win32' ? key.toUpperCase() : key);
}

/**
 * Sanitizes an environment variable value to prevent shell injection.
 * Restricts values to a safe character set: alphanumeric, -, _, ., /
 */
// シェルインジェクションを防ぐため、環境変数の値を無害化する。
// 値を英数字と -、_、.、/ の安全な文字に制限する。
export function sanitizeEnvVar(value: string): string {
  return value.replace(/[^a-zA-Z0-9\-_./]/g, '');
}

export type { DnsResolutionOrder } from './settingsSchema.js';

export { SettingScope, type LoadableSettingScope };

/**
 * The actual values of the loadable settings scopes.
 */
// 読み込める設定スコープの実際の値。
const _loadableSettingScopes: LoadableSettingScope[] = [
  SettingScope.User,
  SettingScope.Project,
  SettingScope.Local,
];

/** Enumerate the persistable settings scopes. */
// 永続化できる設定スコープを列挙する。
export function getLoadableSettingScopes(): readonly LoadableSettingScope[] {
  return [..._loadableSettingScopes];
}

/**
 * A type guard function that checks if `scope` is a loadable settings scope,
 * and allows promotion to the `LoadableSettingsScope` type based on the result.
 */
// `scope` が読み込める設定スコープかどうかを判定し、該当する場合に
// 型を `LoadableSettingsScope` に絞る型ガード。
export function isLoadableSettingScope(
  scope: SettingScope,
): scope is LoadableSettingScope {
  return _loadableSettingScopes.some((candidate) => candidate === scope);
}

export interface SummarizeToolOutputSettings {
  tokenBudget?: number;
}

export type LoadingPhrasesMode = 'tips' | 'witty' | 'all' | 'off';

export interface AccessibilitySettings {
  /** @deprecated Use ui.loadingPhrases instead. */
  // 非推奨：代わりに ui.loadingPhrases を使う。
  enableLoadingPhrases?: boolean;
  screenReader?: boolean;
}

export type { SessionRetentionSettings } from '@qwen-code/resource';

export type SettingsError = LoadedSettingsError;
export type SettingsFile = LoadedSettingsFile;

export type SettingsPath = CommentJsonPath;

export type SettingsMutationEditor =
  import('@qwen-code/resource').SettingsMutationEditor;

export function getDefaultsFromSchema(
  schema: SettingsDefinition['schema'] = getSettingsSchema(),
): Settings {
  const defaults: Record<string, unknown> = {};
  for (const key in schema) {
    const definition = schema[key];
    if (definition.properties) {
      defaults[key] = getDefaultsFromSchema(definition.properties);
    } else if (definition.default !== undefined) {
      defaults[key] = definition.default;
    }
  }
  return defaults as Settings;
}

export function mergeSettings(
  user: Settings,
  project: Settings,
  isTrusted: boolean,
  local?: Settings,
  flag?: Settings,
  schema: SettingsDefinition['schema'] = getSettingsSchema(),
): MergedSettings {
  const safeProject = isTrusted ? project : ({} as Settings);
  const safeLocal = isTrusted ? (local ?? ({} as Settings)) : ({} as Settings);
  // Flag-provided settings are always applied regardless of trust — the user
  // explicitly opted in by passing --settings on the command line.
  // --settings はユーザーがコマンドラインで明示した指定なので、
  // フラグで渡された設定は信頼状態に関係なく適用する。
  const safeFlag = flag ?? ({} as Settings);
  const schemaDefaults = getDefaultsFromSchema(schema);

  // Settings are merged with the following precedence (last one wins for
  // single values):
  // 1. Schema Defaults (Built-in)
  // 2. User Settings
  // 3. Project Settings
  // 4. Local Settings (personal project overrides, not checked in)
  // 5. Flag Settings (--settings CLI flag — highest precedence)
  // 設定は次の順でマージする。単一の値は後のものを
  // 優先する。
  // 1. スキーマの既定値（組み込み）
  // 2. ユーザー設定
  // 3. プロジェクト設定
  // 4. ローカル設定（バージョン管理しない、プロジェクトごとの個人設定）
  // 5. フラグ層の設定（CLI の --settings。優先順位は最上位）

  return customDeepMerge(
    (path) => getMergeStrategyForPath(path, schema),
    schemaDefaults,
    user,
    safeProject,
    safeLocal,
    safeFlag,
  ) as MergedSettings;
}

/**
 * Creates a fully populated MergedSettings object for testing purposes.
 * It merges the provided overrides with the default settings from the schema.
 *
 * @param overrides Partial settings to override the defaults.
 * @returns A complete MergedSettings object.
 */
// テスト用にすべての値を埋めた MergedSettings オブジェクトを作る。
// 指定された上書き値をスキーマの既定値とマージする。
// 引数：overrides：既定値を上書きする部分設定。
// 戻り値：すべての値を持つ MergedSettings オブジェクト。
export function createTestMergedSettings(
  overrides: Partial<Settings> = {},
): MergedSettings {
  return customDeepMerge(
    getMergeStrategyForPath,
    getDefaultsFromSchema(),
    overrides,
  ) as MergedSettings;
}

/** Assemble product rules around the Resource-owned settings instance. */
// Resource が所有する設定インスタンスに製品の規則を組み込む。
export function createLoadedSettings(
  user: SettingsFile,
  project: SettingsFile,
  local: SettingsFile,
  isTrusted: boolean,
  errors: SettingsError[] = [],
  flag?: SettingsFile,
  userSettingsLoadRejected = false,
  fileSources?: SettingsFileSources,
  settingsService?: SettingsService,
  initialMerged?: MergedSettings,
): LoadedSettings {
  let boundService = settingsService;
  const getDefinition = () =>
    boundService ? requireSettingsDefinition(boundService) : undefined;
  const getValidation = () =>
    getDefinition()?.validation ?? getSettingsZodSchema();
  const validate = (data: unknown) => getValidation().safeParse(data);
  return new LoadedSettings(
    {
      merge: (userValues, projectValues, trusted, localValues, flagValues) =>
        mergeSettings(
          userValues,
          projectValues,
          trusted,
          localValues,
          flagValues,
          getDefinition()?.schema,
        ),
      onServiceAttached: (service) => {
        const { schema } = requireSettingsDefinition(service);
        boundService = service;
        return schema !== getSettingsSchema();
      },
      runtimeValues: (original) => {
        const runtime = structuredClone(original) as Record<string, unknown>;
        normalizeLegacySettingsShape(runtime);
        skipInvalidMcpServerConfigs(runtime, validate);
        sanitizeRecoverableSettingsValidationIssues(runtime, validate);
        return resolveSettingsEnv(runtime as Settings);
      },
      normalizeOriginal: normalizeLegacySettingsShape,
      resolveEnvironment: resolveSettingsEnv,
      normalizeDisplaySettings: normalizeLegacyThemeNames,
      readFile: (filePath, errors, source) => {
        const result = loadSettingsFile(
          filePath,
          errors,
          { ...PERSISTABLE_DISK_LOAD_OPTIONS, validation: getValidation() },
          source,
        );
        return { ...result, loadRejected: result.rejected };
      },
      onChanged: () => coreEvents.emitSettingsChanged(),
      onPersisted: clearSettingsCache,
      onReload: clearSettingsCache,
      onWriteError: (operation, error) =>
        coreEvents.emitFeedback(
          'error',
          `Failed to ${operation} settings: ${getFsErrorMessage(error)}`,
          error,
        ),
      onWarning: (message) => runLogger.warn(message),
      onError: (message) => runLogger.error(message),
      onInfrastructureError: logInfrastructureFailure,
    },
    user,
    project,
    local,
    isTrusted,
    errors,
    flag,
    userSettingsLoadRejected,
    fileSources,
    settingsService,
    initialMerged,
  );
}
/**
 * Read an explicitly configured loading-phrase mode using the same precedence
 * as {@link mergeSettings}. The merged view cannot distinguish an explicit
 * `off` from the schema default, which matters for features that are on by
 * default but still use `ui.loadingPhrases` as their opt-out.
 */
// mergeSettings と同じ優先順位で、
// 明示された待機メッセージのモードを読む。マージ済みのビューでは、明示した `off` と
// スキーマの既定値を区別できない。既定で有効だが `ui.loadingPhrases` で
// 無効にできる機能には、この区別が必要。
export function getExplicitLoadingPhrasesMode(
  loadedSettings: LoadedSettings,
): LoadingPhrasesMode | undefined {
  const scopes = [
    loadedSettings.flag.settings,
    loadedSettings.isTrusted ? loadedSettings.local.settings : undefined,
    loadedSettings.project.settings,
    loadedSettings.user.settings,
  ];

  for (const scope of scopes) {
    const mode = scope?.ui?.loadingPhrases;
    if (
      mode === 'tips' ||
      mode === 'witty' ||
      mode === 'all' ||
      mode === 'off'
    ) {
      return mode;
    }
  }

  return undefined;
}

function findEnvFile(workspaceDir: string): string | null {
  // Project environment belongs to the exact workspace config directory.
  // Do not traverse ancestors or load ordinary .env files: those files belong
  // to the user's application and must not silently reconfigure itself.
  // プロジェクトの環境設定は、そのワークスペースの設定ディレクトリに限定する。
  // 祖先ディレクトリをたどったり、一般の .env ファイルを読んだりしない。
  // そうしたファイルはユーザーのアプリに属し、CLI の設定まで意図せず変えるべきではない。
  const projectEnvPath = path.join(
    path.resolve(workspaceDir),
    CONFIG_DIR,
    '.env',
  );
  if (fs.existsSync(projectEnvPath)) {
    return projectEnvPath;
  }

  // User-global environment is the only fallback.
  // 代替として使えるのはユーザー全体の環境設定だけ。
  return fs.existsSync(USER_CONFIG_ENV_PATH) ? USER_CONFIG_ENV_PATH : null;
}

const loadedEnvironment = new Map<
  string,
  { previous: string | undefined; injected: string }
>();
let environmentOwner = process.env;
let productProcessOnlyEnvironmentVariables: ReadonlySet<string> = new Set();

/** Installed by the application owner before settings or .env are loaded. */
// 設定や .env を読み込む前に、アプリケーションの所有者が登録する。
export function setProcessOnlyEnvironmentVariables(
  keys: readonly string[],
): () => void {
  const variables = new Set(keys);
  productProcessOnlyEnvironmentVariables = variables;
  return () => {
    if (productProcessOnlyEnvironmentVariables === variables) {
      productProcessOnlyEnvironmentVariables = new Set();
    }
  };
}

function injectEnvironment(key: string, value: string): void {
  if (environmentOwner !== process.env) {
    loadedEnvironment.clear();
    environmentOwner = process.env;
  }
  const previous = loadedEnvironment.get(key);
  loadedEnvironment.set(key, {
    previous:
      previous && process.env[key] === previous.injected
        ? previous.previous
        : process.env[key],
    injected: value,
  });
  process.env[key] = value;
}

/** 项目运行环境退出后，仅恢复 CLI 仍持有的注入值，不覆盖其他来源的更新。 */
export function restoreLoadedEnvironment(): void {
  if (environmentOwner === process.env) {
    for (const [key, { previous, injected }] of loadedEnvironment) {
      if (process.env[key] !== injected) continue;
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }
  loadedEnvironment.clear();
  environmentOwner = process.env;
}

export function loadEnvironment(
  settings: Settings,
  workspaceDir: string,
  isWorkspaceTrustedFn = isWorkspaceTrusted,
): void {
  const envFilePath = findEnvFile(workspaceDir);
  const trustResult = isWorkspaceTrustedFn(settings, workspaceDir);

  const isTrusted = trustResult.isTrusted ?? false;

  if (envFilePath) {
    // Parse explicitly so values already supplied by the host or shell keep precedence.
    // 明示的に変数を解析し、ホストやシェルが渡した既存の値を優先する。
    try {
      const envFileContent = fs.readFileSync(envFilePath, 'utf-8');
      const parsedEnv = dotenv.parse(envFileContent);

      const resolvedEnvFilePath = normalizePath(envFilePath);
      const isProjectExecutionEnvFile =
        resolvedEnvFilePath !== NORMALIZED_USER_CONFIG_ENV_PATH;

      for (const key in parsedEnv) {
        if (Object.hasOwn(parsedEnv, key)) {
          // Host identity and product-declared process-only variables must
          // never be supplied by project or user .env files.
          // ホストの識別情報や、製品がプロセス専用と宣言した環境変数は、
          // プロジェクトやユーザーの .env から設定できないようにする。
          const processOnlyKey =
            process.platform === 'win32' ? key.toUpperCase() : key;
          if (
            processOnlyKey === ENV_AGENT_SDK_ENTRYPOINT ||
            productProcessOnlyEnvironmentVariables.has(processOnlyKey)
          ) {
            continue;
          }
          const value = parsedEnv[key];
          const isProtectedExecutionEnvVar =
            matchesExecutionEnvVar(
              USER_GLOBAL_EXECUTION_OVERRIDE_ENV_VARS,
              key,
            ) ||
            (process.platform === 'win32' &&
              matchesExecutionEnvVar(
                WINDOWS_UNTRUSTED_PROJECT_DISCOVERY_ENV_VARS,
                key,
              ));
          // A project-controlled env file must not be able to prepend an
          // unreviewed executable, replace the Windows Bash executable, or
          // redirect its executable discovery on Windows in an untrusted
          // workspace. Parent-process and user-global values remain trusted.
          // 未信頼のワークスペースでは、プロジェクトの環境設定から
          // 未確認の実行ファイルを優先したり、Windows の Bash
          // 実行ファイルやその検索先を変更したりできないようにする。
          // 親プロセスとユーザー全体から受け取った値は引き続き信頼する。
          if (
            !isTrusted &&
            isProjectExecutionEnvFile &&
            isProtectedExecutionEnvVar
          ) {
            continue;
          }

          // Load variable only if it's not already set in the environment.
          // 環境内にまだ値がない変数だけを読み込む。
          if (!Object.hasOwn(process.env, key)) {
            injectEnvironment(key, value);
          }
        }
      }
    } catch {
      // Errors are ignored to match the behavior of `dotenv.config({ quiet: true })`.
      // `dotenv.config({ quiet: true })` と同じく、エラーは無視する。
    }
  }
}

export type SettingSource = 'user' | 'project' | 'local';

const ALL_SETTING_SOURCES: readonly SettingSource[] = [
  'user',
  'project',
  'local',
];

let defaultSettingSourcesForProcess: readonly SettingSource[] | undefined;

function normalizeSettingSources(
  sources: readonly SettingSource[] | undefined,
): readonly SettingSource[] {
  if (sources === undefined) {
    return ALL_SETTING_SOURCES;
  }
  const requested = new Set(sources);
  return ALL_SETTING_SOURCES.filter((source) => requested.has(source));
}

/**
 * Sets the source selection used by resolutions without explicit sources in the
 * current CLI process. This keeps hot reloads and command callbacks aligned
 * with the startup `--setting-sources` flag.
 * @internal
 */
// この CLI プロセス内で個別の読み込み元を明示しなかった場合の選択を設定する。
// ホットリロードやコマンドのコールバックでも、起動時の `--setting-sources` と
// 同じ読み込み元を使える。
export function setDefaultSettingSourcesForProcess(
  sources: readonly SettingSource[] | undefined,
): void {
  defaultSettingSourcesForProcess =
    sources === undefined ? undefined : normalizeSettingSources(sources);
}

/**
 * Clears the settings cache so that the next resolution
 * re-reads all settings files from disk. Used by the settings-change
 * hot-reload path to ensure freshly-written files are not masked by
 * the TTL-based cache.
 */
// 設定のキャッシュを消去し、次の解決ですべての
// 設定ファイルをディスクから読み直す。ホットリロード時に、
// 保存直後の変更が TTL 付きのキャッシュで
// 隠れないようにする。
export function clearSettingsCache(): void {
  invalidateSettingsFileSources();
}

/**
 * Resets the settings cache. Used exclusively for test isolation.
 * @internal
 */
// 設定のキャッシュを初期化する。テスト間の分離専用。
export function resetSettingsCacheForTesting() {
  clearSettingsCache();
}

export type FlagSettingsInput = NonNullable<ResolveSettingsOptions['flagSettings']>;

// The startup invocation registers its flag layer before the first resolution.
// 起動した呼び出しが、最初の設定解決より前にフラグ層を登録する。
let flagSettingsInput: FlagSettingsInput | undefined;

export function setFlagSettingsInput(input: FlagSettingsInput | undefined): void {
  flagSettingsInput = input;
}

export function getFlagSettingsInput(): FlagSettingsInput | undefined {
  return flagSettingsInput;
}

/**
 * Sets the path to the flag-provided settings file (from --settings CLI flag).
 * Callers must invoke this before any resolution to avoid serving
 * stale cached results.
 */
// CLI の --settings フラグで指定した設定ファイルのパスを登録する。
// 古いキャッシュを返さないよう、設定を解決する前に
// 呼ぶ必要がある。
export function setFlagSettingsPath(p: string | undefined): void {
  setFlagSettingsInput(p);
}

/**
 * Returns the path supplied by a file-backed --settings invocation.
 */
// --settings でファイルを指定したときのパスを返す。
export function getFlagSettingsPath(): string | undefined {
  return typeof flagSettingsInput === 'string' ? flagSettingsInput : undefined;
}

/**
 * Resolve `${ENV_VAR}` placeholders in a settings object for runtime use.
 *
 * The `hooks` subtree is skipped so HTTP hook header placeholders like
 * "${MY_SECRET}" survive for hookRunner.interpolateEnvVars() to resolve later
 * against its allowedEnvVars whitelist. Shared by the initial full load and
 * the disk-refresh path so both apply identical resolution.
 */
// 実行時に使う設定オブジェクトの `${ENV_VAR}` プレースホルダーを展開する。
// `hooks` 配下は読み飛ばす。HTTP フックのヘッダーにある "${
// MY_SECRET}" などを残し、後で hookRunner.interpolateEnvVars() が
// allowedEnvVars の許可リストに従って展開するため。
// 初回の全量読み込みとディスクからの更新が同じ展開規則を使えるよう、処理を共通化する。
function resolveSettingsEnv<T>(obj: T): T {
  return resolveEnvVarsInObject(obj, { rootSkipKeys: new Set(['hooks']) });
}

/** Migrate legacy theme names in-place. Shared by full load and reload. */
// 以前のテーマ名をその場で移行する。初回の全量読み込みと再読み込みで共用する。
export function normalizeLegacyThemeNames(settings: Settings): void {
  if (settings.ui?.theme === 'VS') {
    settings.ui.theme = DefaultLight.name;
  } else if (settings.ui?.theme === 'VS2015') {
    settings.ui.theme = DefaultDark.name;
  }
}

/** Result of parsing a single settings file from disk. */
// ディスク上の設定ファイル 1 つを解析した結果。
type SettingsFileLoadResult = {
  settings: Settings;
  originalSettings: Settings;
  rawJson?: string;
  rejected?: boolean;
};

/** Per-file load behavior (error severity + validation recovery). */
// ファイルごとの読み込み方針（エラーの重大度と検証失敗からの回復方法）。
type SettingsFileLoadOptions = {
  validation: SettingsDefinition['validation'];
  recoverValidationIssues?: boolean;
  fatalFileErrors?: boolean;
  fatalValidationErrors?: boolean;
  inlineJson?: string;
};

/**
 * Parse a single settings file from disk.
 *
 * Shared by the initial full load (`_doLoadSettings`) and the focused
 * disk-refresh (`LoadedSettings.reload`) so both paths
 * apply identical normalization, sanitization, and validation. Any file or
 * validation problems are appended to `errorsSink`; a fatal-severity entry is
 * the caller's signal to abort. Missing files return empty settings.
 */
// ディスク上の設定ファイルを 1 つ解析する。
// 初回の全量読み込み（`_doLoadSettings`）と、
// ディスクだけを読む更新（`LoadedSettings.reload`）が
// 同じ正規化、無害化、検証を行うための共通処理。
// ファイルや検証の問題は `errorsSink` に追加し、致命的な項目があれば
// 呼び出し元が中止する。ファイルが存在しない場合は空の設定を返す。
function loadSettingsFile(
  filePath: string,
  errorsSink: SettingsError[],
  options: SettingsFileLoadOptions,
  source?: UserSettingsSource,
): SettingsFileLoadResult {
  const { validation } = options;
  const validate = (data: unknown) => validation.safeParse(data);
  const fileErrorSeverity =
    options.fatalFileErrors === false ? 'warning' : 'error';
  const validationErrorSeverity =
    options.fatalValidationErrors === false ? 'warning' : 'error';

  try {
    const content =
      options.inlineJson ??
      (source
        ? source.read()
        : fs.existsSync(filePath)
          ? fs.readFileSync(filePath, 'utf-8')
          : undefined);
    if (content !== undefined) {
      const rawSettings: unknown = JSON.parse(
        stripJsonComments(stripBOM(content)),
      );

      if (
        typeof rawSettings !== 'object' ||
        rawSettings === null ||
        Array.isArray(rawSettings)
      ) {
        errorsSink.push({
          message: 'Settings file is not a valid JSON object.',
          path: filePath,
          severity: fileErrorSeverity,
        });
        return { settings: {}, originalSettings: {}, rejected: true };
      }

      const settingsObject = rawSettings as Record<string, unknown>;
      const originalSettingsObject = structuredClone(settingsObject);
      normalizeLegacySettingsShape(settingsObject);
      normalizeLegacySettingsShape(originalSettingsObject);
      // Invalid individual MCP servers are skipped so the rest of settings can
      // still load; the original file contents are preserved for persistence.
      // 不正な MCP サーバーだけを除外し、ほかの設定は読み込めるようにする。
      // 永続化に備えて元のファイル内容も保持する。
      if (options.recoverValidationIssues) {
        const skippedServers = skipInvalidMcpServerConfigs(
          settingsObject,
          validate,
        );
        for (const skipped of skippedServers) {
          errorsSink.push({
            message: skipped.reason,
            path: filePath,
            severity: 'warning',
          });
        }
      }

      const compatibilityValidation = options.recoverValidationIssues
        ? sanitizeRecoverableSettingsValidationIssues(settingsObject, validate)
        : {
            ignoredIssues: [],
            validationResult: validate(settingsObject),
          };
      for (const ignored of compatibilityValidation.ignoredIssues) {
        errorsSink.push({
          message: ignored.reason,
          path: filePath,
          severity: 'warning',
        });
      }

      const validationResult = compatibilityValidation.validationResult;
      if (!validationResult.success && validationResult.error) {
        const errorMessage = formatValidationError(
          validationResult.error,
          filePath,
          settingsObject,
        );
        errorsSink.push({
          message: errorMessage,
          path: filePath,
          severity: validationErrorSeverity,
        });
        if (validationErrorSeverity === 'warning') {
          return {
            settings: {} as Settings,
            originalSettings: originalSettingsObject as Settings,
            rawJson: content,
            rejected: true,
          };
        }
      }

      return {
        settings: settingsObject as Settings,
        originalSettings: originalSettingsObject as Settings,
        rawJson: content,
      };
    }
  } catch (error: unknown) {
    errorsSink.push({
      message: getErrorMessage(error),
      path: filePath,
      severity: fileErrorSeverity,
    });
    return {
      settings: {} as Settings,
      originalSettings: {} as Settings,
      rejected: true,
    };
  }
  return { settings: {}, originalSettings: {} };
}

/** Load options for the three persistable disk scopes (non-fatal recovery). */
// 永続化可能なディスク上の 3 スコープの読み込みオプション。致命的でない問題からは回復を試みる。
const PERSISTABLE_DISK_LOAD_OPTIONS = {
  recoverValidationIssues: true,
  fatalFileErrors: false,
  fatalValidationErrors: false,
};

/**
 * Loads settings from user and project directories.
 * Project settings override user settings.
 */
// ユーザーとプロジェクトのディレクトリから設定を読み込む。
// プロジェクトの設定はユーザーの設定より優先される。
/** CLI-owned defaults are resolved before crossing the Resource boundary. */
// Resource に渡す前に、CLI が管理する既定値を解決する。
export function getSettingsResolveOptions(
  projectPath: string,
  sources?: readonly SettingSource[],
  flagSettings?: FlagSettingsInput,
): ResolveSettingsOptions {
  return {
    projectPath: path.resolve(projectPath),
    sources: normalizeSettingSources(
      sources ?? defaultSettingSourcesForProcess,
  ),
    flagSettings: flagSettings ?? getFlagSettingsInput(),
  };
}

/** Flag overrides were requested explicitly, so unrecoverable errors are fatal. */
// フラグによる上書きは明示的な要求なので、回復できないエラーがあれば中止する。
const FLAG_LOAD_OPTIONS = {
  recoverValidationIssues: true,
  fatalFileErrors: true,
  fatalValidationErrors: true,
};

function throwIfFatalSettingsErrors(errors: readonly SettingsError[]): void {
  const fatalErrors = errors.filter((e) => e.severity === 'error');
  if (fatalErrors.length === 0) return;
  const errorMessages = fatalErrors.map(
    (error) => `Error in ${error.path}: ${error.message}`,
  );
  throw new FatalConfigError(
    `${errorMessages.join('\n')}\nPlease fix the configuration file(s) and try again.`,
  );
}

/**
 * Resolve a flag source on its own, for callers that replace only the
 * flag layer of an existing {@link LoadedSettings} (see `setFlagSettings`).
 */
// 既存の LoadedSettings のフラグ層だけを置き換える呼び出し
// 元のために、フラグ由来の設定を単独で解決する（`setFlagSettings` を参照）。
export function loadFlagSettings(
  input: FlagSettingsInput,
  validation: SettingsDefinition['validation'],
): {
  flag: SettingsFile;
  errors: SettingsError[];
} {
  const errors: SettingsError[] = [];
  let inlineJson: string | undefined;
  if (typeof input !== 'string') {
    // Keep the wire payload's JSON semantics when reusing the flag loader.
    // フラグのローダーを再利用する場合も、通信データの JSON としての意味を保つ。
    try {
      inlineJson = JSON.stringify(input, null, 2);
    } catch (error) {
      throw new Error(`Invalid settings payload: ${getErrorMessage(error)}`);
    }
    if (inlineJson === undefined) {
      throw new Error('Invalid settings payload: expected a JSON object');
    }
  }
  const flagPath = typeof input === 'string' ? input : '<flag>';
  const result = loadSettingsFile(flagPath, errors, {
    ...FLAG_LOAD_OPTIONS,
    validation,
    inlineJson,
  });
  throwIfFatalSettingsErrors(errors);
  return {
    flag: {
      path: flagPath,
      originalSettings: structuredClone(result.originalSettings),
      settings: resolveSettingsEnv(result.settings),
      rawJson: result.rawJson,
      readOnly: true,
    },
    errors,
  };
}

/**
 * Product-side deprecated-settings migration seam.
 *
 * The open-source CLI ships no migration; products install their migrator
 * through the Settings host context (`onResolved`) and delegate here, keeping
 * the startup side effect explicit at the call sites.
 *
 * @returns false when nothing was migrated.
 */
// 製品側で廃止済み設定の移行処理を組み込む箇所。
// オープンソースの CLI には移行処理を含めない。各製品が Settings の
// ホストコンテキスト（`onResolved`）を通じて自身の移行処理を登録し、ここから呼び出す。
// これにより、起動時の副作用が呼び出し箇所で明確になる。
// 戻り値：移行した項目がなければ false。
export function migrateDeprecatedSettings(
  _loadedSettings: Pick<
    LoadedSettings,
    'forScope' | 'isTrusted' | 'mutateScope'
  >,
  _removeDeprecated = true,
): boolean {
  return false;
}

export function saveModelChange(
  loadedSettings: LoadedSettings,
  model: string,
): boolean {
  try {
    return loadedSettings.setValue(SettingScope.User, 'model.name', model);
  } catch (error) {
    const detailedErrorMessage = getFsErrorMessage(error);
    coreEvents.emitFeedback(
      'error',
      `Failed to save preferred model: ${detailedErrorMessage}`,
      error,
    );
    return false;
  }
}
