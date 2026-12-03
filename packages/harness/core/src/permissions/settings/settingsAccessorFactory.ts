/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Factory for creating a SettingsAccessor from Config's storage paths.
 *
 * Bridges the permission loading layer with the filesystem settings
 * infrastructure. Reads settings JSON files at the standard paths
 * (user, project, local) and makes their `permissions` field available
 * to the permission pipeline.
 *
 * 日本語
 * Config のストレージパスから SettingsAccessor を作るファクトリ。
 *
 * 権限ルールの読み込み層とファイルシステム上の設定基盤をつなぐ。標準パス（user, project, local）
 * にある設定 JSON ファイルを読み、その `permissions` フィールドを権限パイプラインに提供する。
 */

// 【補足】このファイルの役割: permissionsLoader.ts が要求する SettingsAccessor インターフェースの
// 「本物の」実装（ファイルシステムから読む版）を作る。テストではこれの代わりにモックを渡す。
// 呼び出し元: packages/harness/core/src/config/config.ts（フォルダが信頼済みになったときに
// プロジェクト/ローカルのルールを読み直す処理）。
// 注意: 毎回ファイルを同期的に読み直す（キャッシュしない）ので、常に最新の内容が返る。

import * as fs from 'node:fs';
import type {
  SettingsAccessor,
  PermissionsSettingsJson,
} from './permissionsLoader.js';
import type { PermissionRuleSource } from '../manager/decision/index.js';
import { Storage } from '../../config/storage.js';

/**
 * Options for creating a SettingsAccessor.
 *
 * 日本語
 * SettingsAccessor を作るときのオプション。
 */
export interface SettingsAccessorOptions {
  /** Storage instance for resolving settings file paths. （設定ファイルのパスを解決するための Storage インスタンス） */
  readonly storage: Storage;

  /**
   * Additional enabled sources beyond the default three.
   * The default sources are: userSettings, projectSettings, localSettings.
   * Provide this to include e.g. 'policySettings' or 'flagSettings'.
   *
   * 日本語
   * 既定の 3 つ以外に有効にするソース。既定は userSettings, projectSettings, localSettings。
   * 例えば 'policySettings' や 'flagSettings' を含めたい場合に指定する。
   */
  readonly additionalSources?: PermissionRuleSource[];

  /**
   * Explicit file path for the --settings flag.
   * When provided, 'flagSettings' is automatically added to enabled sources
   * and this path is used when reading that source.
   *
   * 日本語
   * --settings フラグで指定されたファイルパス。指定すると 'flagSettings' が自動的に
   * 有効なソースに追加され、そのソースを読むときにこのパスが使われる。
   */
  readonly flagSettingsPath?: string;

  /**
   * Explicit file path for organizational policy settings.
   * When provided, 'policySettings' is automatically added to enabled sources
   * and this path is used when reading that source.
   *
   * 日本語
   * 組織のポリシー設定ファイルのパス。指定すると 'policySettings' が自動的に
   * 有効なソースに追加され、そのソースを読むときにこのパスが使われる。
   */
  readonly policySettingsPath?: string;
}

/**
 * Reads a settings JSON file from disk, returning null on error.
 *
 * 日本語
 * ディスクから設定 JSON ファイルを読む。エラー時（存在しない・JSON が壊れている等）は null を返す。
 * 【補足】`as PermissionsSettingsJson` は型アサーションで、実行時の検証は行わない
 * （Java のキャストと違い、型が合わなくても例外は出ない）。
 */
function readSettingsFile(filePath: string): PermissionsSettingsJson | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const content = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(content) as PermissionsSettingsJson;
  } catch {
    return null;
  }
}

/**
 * Resolves the filesystem path for a given permission rule source.
 * Returns null for sources that don't have a fixed file path
 * (e.g. 'session', 'cliArg', 'command').
 *
 * 日本語
 * 権限ルールのソースに対応するファイルパスを解決する。
 * 固定のファイルパスを持たないソース（例: 'session', 'cliArg', 'command'）には null を返す。
 */
function getSourceFilePath(
  source: PermissionRuleSource,
  storage: Storage,
): string | null {
  switch (source) {
    case 'userSettings':
      return Storage.getGlobalSettingsPath();
    case 'projectSettings':
      return storage.getWorkspaceSettingsPath();
    case 'localSettings':
      return storage.getWorkspaceLocalSettingsPath();
    default:
      // Sources like 'session', 'cliArg', 'command', 'policySettings',
      // 'flagSettings' are either transient or handled separately.
      // 'session' 'cliArg' 'command' 'policySettings' 'flagSettings' などのソースは、
      // 一時的なものか、別途（extraPaths で）扱われる。
      return null;
  }
}

/**
 * Default enabled sources in load order.
 * User settings are loaded first (broadest), then project (more specific),
 * then local (most specific / user-private overrides).
 *
 * 日本語
 * 既定で有効なソース（読み込み順）。まずユーザー設定（最も広い範囲）、次にプロジェクト
 * （より限定的）、最後にローカル（最も限定的・ユーザー個人の上書き）を読む。
 */
const DEFAULT_SOURCES: PermissionRuleSource[] = [
  'userSettings',
  'projectSettings',
  'localSettings',
];

/**
 * Creates a filesystem-backed SettingsAccessor.
 *
 * Reads permission rules from user, project, local, flag and policy settings;
 * paths resolve to the standard config locations.
 *
 * 日本語
 * ファイルシステムに基づく SettingsAccessor を作る。
 * user, project, local, flag, policy の各設定から権限ルールを読み、パスは標準の設定場所に解決される。
 * 【補足】戻り値はメソッドを持つオブジェクトリテラル。クロージャ（closure）で options を
 * 捕捉しているので、Java の匿名クラスでインターフェースを実装するのに近い。
 */
export function createSettingsAccessor(
  options: SettingsAccessorOptions,
): SettingsAccessor {
  const {
    storage,
    additionalSources = [],
    flagSettingsPath,
    policySettingsPath,
  } = options;

  // Build the enabled sources list, auto-adding flagSettings / policySettings
  // when their paths are provided.
  // 有効ソース一覧を組み立てる。パスが渡されていれば flagSettings / policySettings を自動追加する。
  const enabledSources = [...DEFAULT_SOURCES, ...additionalSources];
  if (flagSettingsPath && !enabledSources.includes('flagSettings')) {
    enabledSources.push('flagSettings');
  }
  if (policySettingsPath && !enabledSources.includes('policySettings')) {
    enabledSources.push('policySettings');
  }

  // Build a path lookup that extends the static resolver with explicit paths.
  // 固定のパス解決（getSourceFilePath）を、明示的に渡されたパスで拡張する検索表を作る。
  const extraPaths: Partial<Record<PermissionRuleSource, string>> = {};
  if (flagSettingsPath) extraPaths.flagSettings = flagSettingsPath;
  if (policySettingsPath) extraPaths.policySettings = policySettingsPath;

  return {
    getSettingsForSource(
      source: PermissionRuleSource,
    ): PermissionsSettingsJson | null {
      // Check explicit paths first (flagSettings, policySettings)
      // まず明示パス（flagSettings, policySettings）を確認する
      const explicitPath = extraPaths[source];
      if (explicitPath) return readSettingsFile(explicitPath);

      // Then try standard source → file path resolution
      // 次に標準のソース → ファイルパス解決を試す
      const filePath = getSourceFilePath(source, storage);
      if (!filePath) return null;
      return readSettingsFile(filePath);
    },

    getEnabledSources(): PermissionRuleSource[] {
      return enabledSources;
    },
  };
}
