/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能が qwen-extension.json の `settings` で宣言した設定値
// （API キーなどを環境変数として拡張機能へ渡すもの）の入力・保存・読み出しを担う。
// - 非機密（sensitive でない）設定: 拡張機能ディレクトリの `.env` ファイルに平文で保存する。
// - 機密（sensitive）設定: OS のキーチェーン（keychain）または暗号化ファイルに保存する
//   （HybridTokenStorage / KeychainTokenStorage / FileTokenStorage。MCP の OAuth トークン保存と共通の仕組み）。
// - さらに v2 形式として、機密設定一式を 1 つの JSON「バンドル」としてランダムなキーで保存し、
//   そのキーを `.qwen-extension-settings.json`（selector ファイル）に記録する。これによりインストール/更新を
//   ステージング → commit/discard の 2 段階で安全に切り替えられる。
// 主な呼び出し元: packages/core/src/extension/extensionManager.ts のインストール/更新処理
// （maybePromptForSettings, getEnvContents）、packages/cli/src/commands/extensions/settings.ts
// （updateSetting, getScopedEnvContents）、packages/cli/src/acp-integration/acpAgent.ts。

import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as dotenv from 'dotenv';
import * as path from 'node:path';
import { ExtensionStorage } from './storage.js';
import type { ExtensionConfig } from './extensionManager.js';
import prompts from 'prompts';
import { EXTENSION_SETTINGS_FILENAME } from './variables.js';
import { HybridTokenStorage } from '../mcp/token-storage/hybrid-token-storage.js';
import { FileTokenStorage } from '../mcp/token-storage/file-token-storage.js';
import { KeychainTokenStorage } from '../mcp/token-storage/keychain-token-storage.js';
import {
  TokenStorageType,
  type SecretStorage,
} from '../mcp/token-storage/types.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { atomicWriteFile, atomicWriteJSON } from '../utils/atomicFileWrite.js';

const debugLogger = createDebugLogger('EXT_SETTINGS');

// 【補足】拡張機能のマニフェスト（qwen-extension.json）の `settings` 配列の 1 要素。
// name/description はユーザーへの入力プロンプトに表示され、入力値は envVar という名前の環境変数として
// 拡張機能（MCP サーバーなど）に渡される。sensitive が true なら機密扱い（キーチェーン保存・入力時マスク）。
// 【補足】同名の interface がこのファイルの下の方でもう一度宣言されている。TypeScript では同名 interface は
// 「宣言のマージ（declaration merging）」で 1 つに統合されるため、エラーにはならない（Java とは異なる）。
export interface ExtensionSetting {
  name: string;
  description: string;
  envVar: string;
  sensitive?: boolean;
}

// 【補足】envVar として許される環境変数名（英字または _ で始まり、英数字と _ のみ）。
const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
// 【補足】機密設定バンドルの保存先を指す selector ファイル名（拡張機能ディレクトリ直下に置く）。
const SETTINGS_SELECTOR_FILENAME = '.qwen-extension-settings.json';
// 【補足】機密設定バンドルのキーの接頭辞。後ろに UUID を付けて一意のキーにする。
const SETTINGS_BUNDLE_PREFIX = '$qwen:extension-settings:v2:';

// 【補足】selector ファイルの中身。どのバックエンド（キーチェーン or ファイル）の、どのキーに
// 機密設定バンドルが保存されているかを示す。
interface ExtensionSettingsSelector {
  version: 1;
  backend: TokenStorageType;
  bundleKey: string;
}

// 【補足】selector ファイルのパスを返す。envFilePathOverride（ステージング中の `.env` のパス）が
// 指定されていればその隣、無ければインストール済み拡張機能ディレクトリ直下になる。
function getSettingsSelectorPath(
  extensionName: string,
  envFilePathOverride?: string,
): string {
  return path.join(
    envFilePathOverride
      ? path.dirname(envFilePathOverride)
      : new ExtensionStorage(extensionName).getExtensionDir(),
    SETTINGS_SELECTOR_FILENAME,
  );
}

// 【補足】インストール済み拡張機能の selector ファイルを読み、形式を検証して返す。ファイルが無ければ
// undefined（= v2 バンドル未使用。旧形式で envVar ごとに個別保存されている）。形式不正なら例外。
// 検証では `'version' in parsed` のような in 演算子による型の絞り込み（narrowing）を使っている。
async function readSettingsSelector(
  extensionName: string,
): Promise<ExtensionSettingsSelector | undefined> {
  const selectorPath = getSettingsSelectorPath(extensionName);
  if (!fsSync.existsSync(selectorPath)) return undefined;
  const parsed: unknown = JSON.parse(await fs.readFile(selectorPath, 'utf8'));
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !('version' in parsed) ||
    parsed.version !== 1 ||
    !('backend' in parsed) ||
    !Object.values(TokenStorageType).includes(
      parsed.backend as TokenStorageType,
    ) ||
    !('bundleKey' in parsed) ||
    typeof parsed.bundleKey !== 'string' ||
    !parsed.bundleKey.startsWith(SETTINGS_BUNDLE_PREFIX)
  ) {
    throw new Error('Stored extension settings selector is invalid.');
  }
  return parsed as ExtensionSettingsSelector;
}

// 【補足】selector に記録されたバックエンドに対応するストレージを直接生成する。HybridTokenStorage
// （キーチェーンが使えなければファイルへフォールバック）だと環境次第で保存先が変わりうるので、
// 保存時に実際に使われたバックエンドを固定して読み書きするために使う。
function createSelectedStorage(
  serviceName: string,
  backend: TokenStorageType,
): SecretStorage {
  return backend === TokenStorageType.KEYCHAIN
    ? new KeychainTokenStorage(serviceName)
    : new FileTokenStorage(serviceName);
}

// 【補足】selector が指す機密設定バンドル（スナップショット）と、それに紐づく個別上書き値
// （`<bundleKey>:override:<envVar>`。updateSetting() が書く）をすべて削除する。
async function deleteSettingsSnapshot(
  selector: ExtensionSettingsSelector,
  serviceName: string,
): Promise<void> {
  const storage = createSelectedStorage(serviceName, selector.backend);
  if ((await storage.getSecret(selector.bundleKey)) !== null) {
    await storage.deleteSecret(selector.bundleKey);
  }
  const keys = await storage.listSecrets();
  for (const key of keys) {
    if (key.startsWith(`${selector.bundleKey}:override:`)) {
      await storage.deleteSecret(key);
    }
  }
}

// 【補足】機密設定バンドル（JSON 文字列）をパースし、「envVar → 値」の文字列マップであることを検証する。
function parseSensitiveSettingsBundle(content: string): Record<string, string> {
  const parsed: unknown = JSON.parse(content);
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    Object.values(parsed).some((value) => typeof value !== 'string')
  ) {
    throw new Error('Stored extension settings bundle is invalid.');
  }
  return parsed as Record<string, string>;
}

// 【補足】settings の envVar がすべて正しい環境変数名かを検証し、不正なら例外を投げる。
// 不正な名前を .env に書くと他の行を壊したり注入に使われたりしうるための防御【推測】。
// extensionManager.ts のマニフェスト読み込み時と、maybePromptForSettings() の冒頭で呼ばれる。
// `readonly ExtensionSetting[]` は読み取り専用配列型（呼び出し側の配列を変更しないことを型で保証）。
export function validateExtensionSettingEnvVars(
  settings: readonly ExtensionSetting[] | undefined,
): void {
  if (settings?.some((setting) => !ENV_VAR_NAME_PATTERN.test(setting.envVar))) {
    throw new Error(
      'Extension setting "envVar" must be a valid environment variable name.',
    );
  }
}

// 【補足】値まで解決済みの設定 1 件（UI 表示用などに使う型）。
export interface ResolvedExtensionSetting {
  name: string;
  envVar: string;
  value: string;
  sensitive: boolean;
}

// 【補足】設定の保存スコープ。USER はユーザー全体（拡張機能ディレクトリ）、WORKSPACE は
// カレントディレクトリ（process.cwd()）単位。値の読み出し時は WORKSPACE が USER を上書きする（getEnvContents 参照）。
export enum ExtensionSettingScope {
  USER = 'user',
  WORKSPACE = 'workspace',
}

// 【補足】maybePromptForSettings() が返す「準備済みの設定変更」。インストール/更新が成功したら commit()
// （遅延していたキーチェーン操作を適用し、旧スナップショットを削除）、失敗したら discard()
// （新しく作ったスナップショットを削除）を呼ぶ。extensionManager.ts のインストール処理が使う。
export interface PreparedExtensionSettingsMutation {
  commit(): Promise<void>;
  discard(): Promise<void>;
}

export interface ExtensionSetting {
  name: string;
  description: string;
  envVar: string;
  // NOTE: If no value is set, this setting will be considered NOT sensitive.
  // 注意: 値が設定されていない場合、この設定は機密ではない（NOT sensitive）とみなされる。
  sensitive?: boolean;
}

// 【補足】キーチェーン上のサービス名を作る。拡張機能名 + ID で区別し、WORKSPACE スコープなら
// さらにカレントディレクトリのパスを付けてワークスペースごとに別のエントリにする。
const getKeychainStorageName = (
  extensionName: string,
  extensionId: string,
  scope: ExtensionSettingScope,
): string => {
  const base = `Qwen Code Extensions ${extensionName} ${extensionId}`;
  if (scope === ExtensionSettingScope.WORKSPACE) {
    return `${base} ${process.cwd()}`;
  }
  return base;
};

// 【補足】非機密設定を保存する `.env` ファイルのパス。WORKSPACE ならカレントディレクトリ直下、
// USER なら `<ユーザー拡張機能ディレクトリ>/<拡張機能名>/.env`。
const getEnvFilePath = (
  extensionName: string,
  scope: ExtensionSettingScope,
): string => {
  if (scope === ExtensionSettingScope.WORKSPACE) {
    return path.join(process.cwd(), EXTENSION_SETTINGS_FILENAME);
  }
  return new ExtensionStorage(extensionName).getEnvFilePath();
};

// 【補足】インストール/更新時に、拡張機能が宣言した設定値をユーザーに尋ねて保存する。
// extensionManager.ts のインストール処理から、envFilePathOverride = ステージングディレクトリの `.env`、
// deferKeychainMutations = true で呼ばれる。処理の流れ:
//  1. 新旧どちらにも settings が無ければ終了（envFilePathOverride 指定時のみ、その隣の selector を削除）。
//  2. 新しい settings が空（旧にはあった）なら `.env` を空にし、キーチェーンの全消去を（遅延）登録。
//  3. getSettingsChanges() で新旧の差分を求め、削除された設定を消し、新規/変更された設定だけ
//     requestSetting でプロンプトする（変わっていない設定は previousSettings の値を引き継ぐ）。
//  4. 非機密は `.env` に書き、機密は envVar ごとの個別保存（旧形式。遅延可）と、
//     UUID キーのバンドル保存 + selector ファイル書き込み（v2 形式。即時）の両方を行う。
//  5. applyOrDeferKeychainMutations() で commit/discard を持つオブジェクトを返す。
// 戻り値が undefined のときは後始末が不要であることを意味する。
export async function maybePromptForSettings(
  extensionConfig: ExtensionConfig,
  extensionId: string,
  requestSetting: (setting: ExtensionSetting) => Promise<string>,
  previousExtensionConfig?: ExtensionConfig,
  previousSettings?: Record<string, string>,
  envFilePathOverride?: string,
  deferKeychainMutations = false,
): Promise<PreparedExtensionSettingsMutation | undefined> {
  const { name: extensionName, settings } = extensionConfig;
  validateExtensionSettingEnvVars(settings);
  validateExtensionSettingEnvVars(previousExtensionConfig?.settings);
  if (
    (!settings || settings.length === 0) &&
    (!previousExtensionConfig?.settings ||
      previousExtensionConfig.settings.length === 0)
  ) {
    if (envFilePathOverride) {
      await fs.rm(getSettingsSelectorPath(extensionName, envFilePathOverride), {
        force: true,
      });
    }
    return;
  }
  // We assume user scope here because we don't have a way to ask the user for scope during the initial setup.
  // The user can change the scope later using the `settings set` command.
  // 初期セットアップ中にユーザーへスコープを尋ねる手段がないため、ここではユーザースコープを前提とする。
  // ユーザーは後から `settings set` コマンドでスコープを変更できる。
  const scope = ExtensionSettingScope.USER;
  const envFilePath =
    envFilePathOverride ?? getEnvFilePath(extensionName, scope);
  const selectorPath = getSettingsSelectorPath(
    extensionName,
    envFilePathOverride,
  );
  const keychain = new HybridTokenStorage(
    getKeychainStorageName(extensionName, extensionId, scope),
  );
  const serviceName = getKeychainStorageName(extensionName, extensionId, scope);
  // 【補足】previousSelector は「現在インストール済み」の拡張機能ディレクトリから読む（override を渡していない）。
  // 更新成功時（commit）に、この旧バンドルを削除する。
  const previousSelector = await readSettingsSelector(extensionName);
  // 【補足】キーチェーンへの変更は即実行せず関数（クロージャ）として溜めておき、deferKeychainMutations が
  // true なら commit() 時まで実行を遅らせる。インストールが途中で失敗しても旧設定を壊さないため。
  const keychainMutations: Array<() => Promise<void>> = [];
  let newSelector: ExtensionSettingsSelector | undefined;

  if (!settings || settings.length === 0) {
    if (fsSync.existsSync(envFilePath)) {
      await atomicWriteFile(envFilePath, '', { noFollow: true });
    }
    await fs.rm(selectorPath, { force: true });
    keychainMutations.push(async () => await clearKeychainSettings(keychain));
    return await applyOrDeferKeychainMutations(
      keychainMutations,
      deferKeychainMutations,
      previousSelector,
      undefined,
      serviceName,
    );
  }

  const settingsChanges = getSettingsChanges(
    settings,
    previousExtensionConfig?.settings ?? [],
  );

  // 【補足】スプレッド構文 `{ ...obj }` による浅いコピー。旧設定値を出発点に、差分だけを反映していく。
  const allSettings: Record<string, string> = { ...previousSettings };

  for (const removedEnvSetting of settingsChanges.removeEnv) {
    delete allSettings[removedEnvSetting.envVar];
  }

  for (const removedSensitiveSetting of settingsChanges.removeSensitive) {
    keychainMutations.push(
      async () => await keychain.deleteSecret(removedSensitiveSetting.envVar),
    );
  }

  for (const setting of settingsChanges.promptForSensitive.concat(
    settingsChanges.promptForEnv,
  )) {
    const answer = await requestSetting(setting);
    allSettings[setting.envVar] = answer;
  }

  const nonSensitiveSettings: Record<string, string> = {};
  const sensitiveSettings: Record<string, string> = {};
  for (const setting of settings) {
    const value = allSettings[setting.envVar];
    if (value === undefined) {
      continue;
    }
    if (setting.sensitive) {
      sensitiveSettings[setting.envVar] = value;
      keychainMutations.push(
        async () => await keychain.setSecret(setting.envVar, value),
      );
    } else {
      nonSensitiveSettings[setting.envVar] = value;
    }
  }

  const envContent = formatEnvContent(nonSensitiveSettings);

  // 【補足】noFollow: true は書き込み先パス自体がシンボリックリンクでも辿らず、リンク自体を通常ファイルで置き換える指定
  // （utils/atomicFileWrite.ts 参照）。事前に置かれたシンボリックリンク経由で別のファイルへ書かされるのを防ぐ。
  await atomicWriteFile(envFilePath, envContent, { noFollow: true });
  // 【補足】機密設定がある場合は、全機密値を 1 つの JSON にまとめた新しいバンドルを UUID キーで保存し、
  // そのキーとバックエンド種別を selector ファイル（パーミッション 0600）に書く。selector の書き込みに
  // 失敗したらバンドルを削除して巻き戻す。巻き戻しも失敗したら両方のエラーを AggregateError にまとめて投げる。
  if (Object.keys(sensitiveSettings).length > 0) {
    const bundleKey = `${SETTINGS_BUNDLE_PREFIX}${randomUUID()}`;
    await keychain.setSecret(bundleKey, JSON.stringify(sensitiveSettings));
    newSelector = {
      version: 1,
      backend: await keychain.getStorageType(),
      bundleKey,
    };
    try {
      await atomicWriteJSON(selectorPath, newSelector, {
        mode: 0o600,
        forceMode: true,
        noFollow: true,
      });
    } catch (error) {
      try {
        await keychain.deleteSecret(bundleKey);
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          'Failed to stage extension settings and clean its secret snapshot.',
          { cause: error },
        );
      }
      throw error;
    }
  } else {
    await fs.rm(selectorPath, { force: true });
  }
  return await applyOrDeferKeychainMutations(
    keychainMutations,
    deferKeychainMutations,
    previousSelector,
    newSelector,
    serviceName,
  );
}

// 【補足】溜めたキーチェーン操作を即時適用（defer=false）するか、commit() まで遅延（defer=true）し、
// PreparedExtensionSettingsMutation を返す。
// - commit(): 未適用の操作を適用し、旧バンドル（previousSelector）を削除する。
// - discard(): 今回作った新バンドル（newSelector）を削除する。
// applied / previousDiscarded / newDiscarded フラグで、複数回呼ばれても二重実行しない（冪等）。
// 何もすることがなければ undefined を返す。
async function applyOrDeferKeychainMutations(
  mutations: ReadonlyArray<() => Promise<void>>,
  defer: boolean,
  previousSelector: ExtensionSettingsSelector | undefined,
  newSelector: ExtensionSettingsSelector | undefined,
  serviceName: string,
): Promise<PreparedExtensionSettingsMutation | undefined> {
  if (mutations.length === 0 && !previousSelector && !newSelector) {
    return undefined;
  }
  let applied = false;
  const apply = async () => {
    if (applied) return;
    for (const mutation of mutations) await mutation();
    applied = true;
  };
  if (!defer) await apply();
  let previousDiscarded = false;
  let newDiscarded = false;
  return {
    commit: async () => {
      await apply();
      if (previousSelector && !previousDiscarded) {
        await deleteSettingsSnapshot(previousSelector, serviceName);
        previousDiscarded = true;
      }
    },
    discard: async () => {
      if (newSelector && !newDiscarded) {
        await deleteSettingsSnapshot(newSelector, serviceName);
        newDiscarded = true;
      }
    },
  };
}

// 【補足】「KEY=VALUE」形式の .env テキストを生成する。値に半角スペースを含むときだけダブルクォートで囲む
// （タブ・改行・引用符はエスケープも引用もしない点に注意）。
function formatEnvContent(settings: Record<string, string>): string {
  let envContent = '';
  for (const [key, value] of Object.entries(settings)) {
    const formattedValue = value.includes(' ') ? `"${value}"` : value;
    envContent += `${key}=${formattedValue}\n`;
  }
  return envContent;
}

// 【補足】ターミナルで設定値を 1 件対話入力させる既定の実装（prompts ライブラリを使用）。
// 機密設定は 'password' 型で入力文字を伏せる。ExtensionManager に requestSetting が
// 渡されていない場合のフォールバックとして使われるほか、CLI の `qwen extensions settings set`
// （packages/cli/src/commands/extensions/settings.ts）が updateSetting() に直接渡している。
export async function promptForSetting(
  setting: ExtensionSetting,
): Promise<string> {
  const response = await prompts({
    type: setting.sensitive ? 'password' : 'text',
    name: 'value',
    message: `${setting.name}\n${setting.description}`,
  });
  return response.value;
}

// 【補足】指定スコープの設定値をすべて読み出し「envVar → 値」のマップで返す。
//  1. `.env` を dotenv でパースして非機密値を得る。
//  2. USER スコープで selector があれば v2 バンドルを読み、無ければ旧形式（envVar ごとの個別保存）を読む。
//  3. 各機密設定の値を決める。selector がある場合は override（updateSetting で後から変更された値）を優先し、
//     無ければバンドル内の値を使う。selector が無い場合は旧形式（envVar 名のキー）から読む。
// selector があるのにバンドルが見つからない場合は不整合として例外を投げる。
export async function getScopedEnvContents(
  extensionConfig: ExtensionConfig,
  extensionId: string,
  scope: ExtensionSettingScope,
): Promise<Record<string, string>> {
  const { name: extensionName } = extensionConfig;
  const keychain = new HybridTokenStorage(
    getKeychainStorageName(extensionName, extensionId, scope),
  );
  const selector =
    scope === ExtensionSettingScope.USER
      ? await readSettingsSelector(extensionName)
      : undefined;
  const settingsStorage = selector
    ? createSelectedStorage(
        getKeychainStorageName(extensionName, extensionId, scope),
        selector.backend,
      )
    : keychain;
  const envFilePath = getEnvFilePath(extensionName, scope);
  let customEnv: Record<string, string> = {};
  if (fsSync.existsSync(envFilePath)) {
    const envFile = fsSync.readFileSync(envFilePath, 'utf-8');
    customEnv = dotenv.parse(envFile);
  }

  if (extensionConfig.settings) {
    const bundleContent = selector
      ? await settingsStorage.getSecret(selector.bundleKey)
      : null;
    if (selector && bundleContent === null) {
      throw new Error('Stored extension settings bundle is missing.');
    }
    const bundle = bundleContent
      ? parseSensitiveSettingsBundle(bundleContent)
      : undefined;
    for (const setting of extensionConfig.settings) {
      if (!setting.sensitive) continue;
      const override = selector
        ? await settingsStorage.getSecret(
            `${selector.bundleKey}:override:${setting.envVar}`,
          )
        : null;
      const secret =
        override ??
        (selector
          ? bundle?.[setting.envVar]
          : await settingsStorage.getSecret(setting.envVar));
      if (secret) {
        customEnv[setting.envVar] = secret;
      }
    }
  }
  return customEnv;
}

// 【補足】USER と WORKSPACE の両スコープの設定値をマージして返す（同じキーは WORKSPACE が優先）。
// extensionManager.ts のインストール/更新処理で、更新時に旧設定値（previousSettings）を読み出すのに使われる。
export async function getEnvContents(
  extensionConfig: ExtensionConfig,
  extensionId: string,
): Promise<Record<string, string>> {
  if (!extensionConfig.settings || extensionConfig.settings.length === 0) {
    return Promise.resolve({});
  }

  const userSettings = await getScopedEnvContents(
    extensionConfig,
    extensionId,
    ExtensionSettingScope.USER,
  );
  const workspaceSettings = await getScopedEnvContents(
    extensionConfig,
    extensionId,
    ExtensionSettingScope.WORKSPACE,
  );

  return { ...userSettings, ...workspaceSettings };
}

// 【補足】設定 1 件（name または envVar で指定）を再入力させて更新する。`qwen extensions settings set`
// （packages/cli/src/commands/extensions/settings.ts）や ACP 経由（acpAgent.ts）から呼ばれる。
// 機密設定で v2 selector がある場合は、バンドル本体は書き換えずに `<bundleKey>:override:<envVar>` に
// 上書き値を保存し、旧形式の個別キーにもベストエフォートで同期する。
export async function updateSetting(
  extensionConfig: ExtensionConfig,
  extensionId: string,
  settingKey: string,
  requestSetting: (setting: ExtensionSetting) => Promise<string>,
  scope: ExtensionSettingScope,
): Promise<void> {
  const { name: extensionName, settings } = extensionConfig;
  if (!settings || settings.length === 0) {
    debugLogger.debug(
      `updateSetting: Extension "${extensionName}" has no settings`,
    );
    return;
  }

  const settingToUpdate = settings.find(
    (s) => s.name === settingKey || s.envVar === settingKey,
  );

  if (!settingToUpdate) {
    debugLogger.debug(
      `updateSetting: Setting "${settingKey}" not found for extension "${extensionName}"`,
    );
    return;
  }

  const newValue = await requestSetting(settingToUpdate);
  const keychain = new HybridTokenStorage(
    getKeychainStorageName(extensionName, extensionId, scope),
  );

  if (settingToUpdate.sensitive) {
    const selector =
      scope === ExtensionSettingScope.USER
        ? await readSettingsSelector(extensionName)
        : undefined;
    const settingsStorage = selector
      ? createSelectedStorage(
          getKeychainStorageName(extensionName, extensionId, scope),
          selector.backend,
        )
      : keychain;
    if (selector) {
      await settingsStorage.setSecret(
        `${selector.bundleKey}:override:${settingToUpdate.envVar}`,
        newValue,
      );
      try {
        await keychain.setSecret(settingToUpdate.envVar, newValue);
      } catch (error) {
        debugLogger.warn(
          `Failed to synchronize legacy extension setting "${settingToUpdate.envVar}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else {
      await settingsStorage.setSecret(settingToUpdate.envVar, newValue);
    }
    return;
  }

  // For non-sensitive settings, we need to read the existing .env file,
  // update the value, and write it back, preserving any other values.
  // 非機密の設定では、既存の .env ファイルを読み、値を更新して書き戻す必要がある（他の値は保持する）。
  const envFilePath = getEnvFilePath(extensionName, scope);
  let envContent = '';
  if (fsSync.existsSync(envFilePath)) {
    envContent = await fs.readFile(envFilePath, 'utf-8');
  }

  const parsedEnv = dotenv.parse(envContent);
  parsedEnv[settingToUpdate.envVar] = newValue;

  // We only want to write back the variables that are not sensitive.
  // 書き戻すのは機密でない変数だけにしたい。
  const nonSensitiveSettings: Record<string, string> = {};
  const sensitiveEnvVars = new Set(
    settings.filter((s) => s.sensitive).map((s) => s.envVar),
  );
  for (const [key, value] of Object.entries(parsedEnv)) {
    if (!sensitiveEnvVars.has(key)) {
      nonSensitiveSettings[key] = value;
    }
  }

  const newEnvContent = formatEnvContent(nonSensitiveSettings);
  await atomicWriteFile(envFilePath, newEnvContent, { noFollow: true });
}

// 【補足】新旧 settings の差分。機密/非機密それぞれについて「プロンプトが必要（新規・変更）」と
// 「削除する」設定を持つ。envVar と sensitive の両方が一致すれば同じ設定とみなす
// （sensitive が変わった設定は、削除 + 新規として扱われ再入力になる）。
interface settingsChanges {
  promptForSensitive: ExtensionSetting[];
  removeSensitive: ExtensionSetting[];
  promptForEnv: ExtensionSetting[];
  removeEnv: ExtensionSetting[];
}
function getSettingsChanges(
  settings: ExtensionSetting[],
  oldSettings: ExtensionSetting[],
): settingsChanges {
  const isSameSetting = (a: ExtensionSetting, b: ExtensionSetting) =>
    a.envVar === b.envVar && (a.sensitive ?? false) === (b.sensitive ?? false);

  const sensitiveOld = oldSettings.filter((s) => s.sensitive ?? false);
  const sensitiveNew = settings.filter((s) => s.sensitive ?? false);
  const envOld = oldSettings.filter((s) => !(s.sensitive ?? false));
  const envNew = settings.filter((s) => !(s.sensitive ?? false));

  return {
    promptForSensitive: sensitiveNew.filter(
      (s) => !sensitiveOld.some((old) => isSameSetting(s, old)),
    ),
    removeSensitive: sensitiveOld.filter(
      (s) => !sensitiveNew.some((neu) => isSameSetting(s, neu)),
    ),
    promptForEnv: envNew.filter(
      (s) => !envOld.some((old) => isSameSetting(s, old)),
    ),
    removeEnv: envOld.filter(
      (s) => !envNew.some((neu) => isSameSetting(s, neu)),
    ),
  };
}

// 【補足】このサービス名のキーチェーンエントリをすべて削除する（拡張機能の settings が空になったとき）。
// キーチェーンが使えない環境では何もしない。
async function clearKeychainSettings(keychain: HybridTokenStorage) {
  if (!(await keychain.isAvailable())) {
    return;
  }
  const secrets = await keychain.listSecrets();
  for (const secret of secrets) {
    await keychain.deleteSecret(secret);
  }
  return;
}
