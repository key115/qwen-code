/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isWorkspaceTrusted } from './trustedFolders.js';
import { join, relative } from 'node:path';
import {
  Storage,
  FatalConfigError,
  homedir,
  isHeadlessMode,
  coreEvents,
  runLogger,
  getFsErrorMessage,
} from '@qwen-code/core';
import { SettingsService } from '@qwen-code/resource';
import { SETTINGS_DEFAULTS } from './settingsSchema.js';
import { getSettingsZodSchema } from './settings-validation.js';
import {
  clearSettingsCache,
  mergeSettings,
  normalizeLegacyThemeNames,
  loadEnvironment,
  migrateDeprecatedSettings,
} from './settings.js';
import { logInfrastructureFailure } from './settingsPersistence.js';

// 【補足】このファイルの役割: CLI 用に設定サービス（@qwen-code/resource の SettingsService）を
// 構成・初期化する入口。user / project / local / flag / policy（managed-settings.json）の各層を
// 読み込み、マージ・信頼判定・.env 読み込み・エラー通知などのフックを CLI 固有の実装で差し込む。
// 主な呼び出し元: qwen.tsx（TUI 起動）、config/config.ts、commands/index.ts、
// thread-manager/threadManager.ts、各サブコマンド（plugins / skills / agents など）。
// resolveCommandSettings() は「セッションを起動しない単発コマンド」向けの簡易版。

// 【補足】サービスごとに適用済みの方針（policy）を記録する。WeakMap はキーのオブジェクトが
// 他から参照されなくなると自動的にエントリーも回収される Map で、メモリリークを防げる。
// 同じサービスを異なる方針で再構成しようとした場合の検出に使う。
const cliServicePolicies = new WeakMap<SettingsService, string>();

export type SettingsServiceFactory = () => SettingsService;
// 【補足】ファクトリーの差し替えを積み重ねる連結リスト。previous で 1 つ前の設定に戻れる。
// active が false になった要素は、解除時にスタックの先頭から取り除かれる。
interface FactoryBinding {
  create: SettingsServiceFactory;
  previous?: FactoryBinding;
  active: boolean;
}
let settingsServiceFactory: FactoryBinding = {
  create: () => new SettingsService(),
  active: true,
};

/** Override future CLI service creation; schema reads never consume the factory. */
// 以降に CLI サービスを作成する方法を差し替える。スキーマの読み取りにはこのファクトリーを使わない。
export function setCliSettingsServiceFactory(
  create: SettingsServiceFactory,
): () => void {
  const binding: FactoryBinding = {
    create,
    previous: settingsServiceFactory,
    active: true,
  };
  settingsServiceFactory = binding;
  // 【補足】戻り値は「差し替えを解除する関数」。自分を非アクティブにした上で、先頭から
  // 非アクティブな要素を取り除く。これにより、解除の順序が登録の逆順でなくても正しく戻る。
  // 主な呼び出し元は framework/appFramework.ts（製品ごとの SettingsService を差し込む）。
  return () => {
    binding.active = false;
    while (!settingsServiceFactory.active && settingsServiceFactory.previous) {
      settingsServiceFactory = settingsServiceFactory.previous;
    }
  };
}

/** Create an independent service through the currently selected product factory.
 * Environment policy stays explicit: command readers filter project .env by
 * source/trust; sessions retain CLI injection/restoration and protected keys.
 */
// 選択中の製品のファクトリーを使って独立したサービスを作る。
// 環境変数を扱う方針は明示する。コマンドは読み込み元と信頼状態でプロジェクトの
// .env を絞り込む。セッションは CLI の環境変数の注入・復元とキーの保護を維持する。
export function createCliSettingsService(
  options: {
    service?: SettingsService;
    environmentPolicy?: 'command' | 'session';
    sessionProjection?: boolean;
    hideUntrustedProject?: boolean;
  } = {},
): SettingsService {
  // 【補足】options の意味:
  // - service: 既存のサービスを再利用する場合に渡す（無ければファクトリーで新規作成）。
  // - environmentPolicy: 'session' なら対話セッション用（.env 読み込み・致命的エラーの生成を有効化）。
  // - sessionProjection: セッションと同じ信頼判定・マージ・旧設定移行を行うか（既定は session と同じ）。
  // - hideUntrustedProject: 未信頼フォルダーの project 設定を見せないか（既定は sessionProjection と同じ）。
  const service = options.service ?? settingsServiceFactory.create();
  const session = options.environmentPolicy === 'session';
  const sessionProjection = options.sessionProjection ?? session;
  const policy = JSON.stringify([
    session,
    sessionProjection,
    options.hideUntrustedProject ?? sessionProjection,
  ]);
  const existingPolicy = cliServicePolicies.get(service);
  if (existingPolicy !== undefined && existingPolicy !== policy) {
    throw new Error(
      'SettingsService CLI policy is incompatible; inject a service created with the same session policy',
    );
  }
  // 【補足】configureDefaults() に、既定値・検証スキーマ（zod）と、各種フック関数を渡す。
  // `...(cond ? { ... } : {})` は条件が真のときだけプロパティ群を追加するスプレッド構文。
  const projectPath = process.cwd();
  service.configureDefaults(
    { defaults: SETTINGS_DEFAULTS, createValidation: getSettingsZodSchema },
    {
      headless: () => isHeadlessMode(),
      environment: process.env,
      homeDir: homedir(),
      refreshProjectSources: !session,
      recomputeTrust: !sessionProjection,
      hideUntrustedProject: options.hideUntrustedProject ?? sessionProjection,
      ...(sessionProjection
        ? {
            resolveTrust: (settings, cwd, headless) =>
              isWorkspaceTrusted(settings, cwd, undefined, undefined, headless)
                .isTrusted ?? false,
            mergeSettings: (user, project, trusted, local, flag) =>
              mergeSettings(
                user,
                project,
                trusted,
                local,
                flag,
                service.getDefinition()?.schema,
              ),
            normalizeDisplaySettings: normalizeLegacyThemeNames,
            onResolved: (settings) => {
              migrateDeprecatedSettings(settings);
            },
          }
        : {}),
      ...(session
        ? {
            loadEnvironment: (settings, cwd, trustedOverride) =>
              loadEnvironment(
                settings,
                cwd,
                trustedOverride === undefined
                  ? undefined
                  : () => ({ isTrusted: trustedOverride, source: undefined }),
              ),
            createFatalError: (message: string) =>
              new FatalConfigError(
                `${message}\nPlease fix the configuration file(s) and try again.`,
              ),
          }
        : {}),
      onWriteError: (operation, error) =>
        coreEvents.emitFeedback(
          'error',
          `Failed to ${operation} settings: ${getFsErrorMessage(error)}`,
          error,
        ),
      onSettingsChanged: () => coreEvents.emitSettingsChanged(),
      onSettingsPersisted: clearSettingsCache,
      onWarning: (message) => runLogger.warn(message),
      onError: (message) => runLogger.error(message),
      onInfrastructureError: logInfrastructureFailure,
    },
  );
  // 【補足】未初期化のときだけ設定ファイルの場所を決めて初期化する（同じサービスの再構成では二重初期化しない）。
  // policySettingsPath は管理者が配布する managed-settings.json（組織ポリシー）の場所。
  if (!service.isInitialized) {
    service.initialize({
      userConfigDir: Storage.getGlobalConfigDir(),
      userSettingsPath: service.peekUserSettingsSource()?.path,
      policySettingsPath: join(
        Storage.getGlobalConfigDir(),
        'managed-settings.json',
      ),
      projectConfigDirName: relative(
        projectPath,
        new Storage(projectPath).getConfigDir(),
      ),
    });
  }
  cliServicePolicies.set(service, policy);
  return service;
}

/** The scoped read/write surface shared by commands and legacy session settings. */
// コマンドと従来のセッション設定が共用する、スコープ別の読み書きインターフェース。
export type CommandSettings = Pick<
  import('./settings.js').LoadedSettings,
  | 'merged'
  | 'isTrusted'
  | 'forScope'
  | 'setValue'
  | 'deleteValue'
  | 'updateValue'
  | 'mutateScope'
>;

/** Resolve one standalone command's settings without creating a session. */
// セッションを作成せず、単体で実行するコマンドの設定を解決する。
export async function resolveCommandSettings(
  projectPath = process.cwd(),
): Promise<CommandSettings> {
  const {
    restoreLoadedEnvironment,
    getFlagSettingsInput,
    migrateDeprecatedSettings,
  } = await import('./settings.js');
  const { eagerParseSettingSourcesFlag } = await import('./flagSettings.js');
  // 【補足】手順: 1) 以前に注入した環境変数を元に戻す → 2) コマンド用の方針でサービスを作る
  // （未信頼フォルダーの project 設定は隠す）→ 3) `--setting-sources` と `--settings` を反映して解決 →
  // 4) 旧形式の設定を移行 → 5) 読み込みエラーは警告ログに出すだけで続行する。
  // なお createCliSettingsService() は同期関数なので、ここの await は実質的に不要（害はない）。
  restoreLoadedEnvironment();
  const service = await createCliSettingsService({
    hideUntrustedProject: true,
  });
  const settings = service.resolve({
    projectPath,
    sources: eagerParseSettingSourcesFlag(),
    flagSettings: getFlagSettingsInput(),
  });
  migrateDeprecatedSettings(settings);
  for (const error of settings.errors)
    runLogger.warn(`Error in ${error.path}: ${error.message}`);
  return settings;
}
