/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import { getConfigHomeDir, homedir } from '../utils/paths.js';
import { runLogger } from '../utils/runLogger.js';
import { sanitizePluginId } from './pluginIdentifier.js';
import {
  ENV_PLUGIN_CACHE_DIR,
} from '../config/brand.js';

// 【補足】このファイルの役割: プラグイン関連のファイル/ディレクトリの置き場所を一元的に決める。
// ディレクトリ構成（既定ではグローバル設定ディレクトリ配下の plugins/）:
//   plugins/
//     cache/<marketplace>/<plugin>/<version>/   … インストールされたプラグイン本体（バージョンごと）
//     marketplaces/                             … クローン/キャッシュしたマーケットプレイス
//     data/<pluginId>/                          … プラグインの永続データ（更新しても消えない）
//     installed_plugins.json                    … 旧形式（IDE 製品と共有、CLI は読むだけ）
//     installed_plugins_v2.json                 … CLI 専用のインストール状態
//     known_marketplaces.json                   … 登録済みマーケットプレイス一覧
// インストール・ロード・アンインストール処理（management/*、pluginLoader.ts など）から広く呼ばれる。

/**
 * Get the full path to the plugins directory.
 *
 * Priority:
 * 1. ENV_PLUGIN_CACHE_DIR env var (explicit override)
 * 2. Default: <global config dir>/plugins
 *
 * 日本語
 * plugins ディレクトリのフルパスを返す。
 *
 * 優先順位:
 * 1. 環境変数 ENV_PLUGIN_CACHE_DIR（明示的な上書き）
 * 2. 既定値: <グローバル設定ディレクトリ>/plugins
 */
export function getPluginsDirectory(): string {
  const envOverride = process.env[ENV_PLUGIN_CACHE_DIR];
  if (envOverride) {
    // Handle tilde expansion for env vars set outside of shell
    // シェルを介さずに設定された環境変数ではチルダ（~）が展開されないので、ここで展開する
    if (envOverride.startsWith('~')) {
      return join(homedir(), envOverride.slice(1));
    }
    return envOverride;
  }
  return join(getConfigHomeDir(), 'plugins');
}

/**
 * Get the path to the plugin cache directory.
 * Structure: {pluginsDir}/cache/{marketplace}/{plugin}/{version}/
 * （プラグインキャッシュディレクトリのパスを返す。構成: {pluginsDir}/cache/{marketplace}/{plugin}/{version}/）
 */
export function getPluginCachePath(): string {
  return join(getPluginsDirectory(), 'cache');
}

/**
 * Get the path to the marketplaces directory.
 * Stores cloned/cached marketplace manifests.
 * （marketplaces ディレクトリのパスを返す。クローン/キャッシュしたマーケットプレイスのマニフェストを置く）
 */
export function getMarketplacesDirectory(): string {
  return join(getPluginsDirectory(), 'marketplaces');
}

/**
 * Get the path to the installed_plugins.json file.
 *
 * **Read-only as of the V2 split**. This is the legacy / shared file that the
 * sibling IDE product still writes to in V1 `plugins[id] = object` shape.
 * CLI must NOT write to this file — see `getInstalledPluginsV2Path()`.
 *
 * 日本語
 * installed_plugins.json のパスを返す。
 *
 * **V2 分割以降は読み取り専用**。これは旧来の共有ファイルで、兄弟製品の IDE は今も V1 形式
 * （`plugins[id] = オブジェクト`）で書き込んでいる。CLI はこのファイルに書き込んではならない
 * — `getInstalledPluginsV2Path()` を参照。
 */
export function getInstalledPluginsPath(): string {
  return join(getPluginsDirectory(), 'installed_plugins.json');
}

/**
 * Get the path to the CLI-owned V2 installed plugins file.
 *
 * Cross-product co-existence protocol: the sibling IDE product writes V1
 * (`plugins[id] = object`) into the shared `installed_plugins.json`. If CLI
 * keeps writing the same file in V2 (`plugins[id] = entry[]`), IDE entries
 * would either be overwritten or break IDE's parser. So CLI moves all of its
 * read/write into this separate V2 file; the legacy file is read once for a
 * one-way migration of any already-V2-shaped entries the CLI itself wrote in
 * an earlier session, then left alone.
 *
 * 日本語
 * CLI 専用の V2 形式インストール状態ファイルのパスを返す。
 *
 * 製品間の共存ルール: 兄弟製品の IDE は共有の `installed_plugins.json` に V1 形式
 * （`plugins[id] = オブジェクト`）で書く。CLI が同じファイルに V2 形式（`plugins[id] = エントリ配列`）で
 * 書き続けると、IDE のエントリを上書きするか IDE 側のパーサーを壊してしまう。そこで CLI は読み書きを
 * すべてこの別ファイルに移す。旧ファイルは、CLI 自身が以前のセッションで書いた V2 形式のエントリを
 * 一方向に移行するために一度だけ読み、その後は触らない。
 *
 * 【補足】V2 で配列になっているのは、同じプラグインを user / project / local など複数スコープに
 * 同時にインストールできるため（management/pluginRuntimeState.ts の shadowed 判定を参照）。
 */
export function getInstalledPluginsV2Path(): string {
  return join(getPluginsDirectory(), 'installed_plugins_v2.json');
}

/**
 * Get the path to the known_marketplaces.json file.
 * （known_marketplaces.json ＝登録済みマーケットプレイス一覧ファイルのパスを返す）
 */
export function getKnownMarketplacesPath(): string {
  return join(getPluginsDirectory(), 'known_marketplaces.json');
}

/**
 * Get the versioned cache path for a specific plugin version.
 *
 * 日本語
 * 特定のプラグインバージョン用のキャッシュパスを返す。
 * 【補足】各要素はパスとして安全な文字に置き換える（バージョンは '.' も許可）。
 * 例: ("official", "lint", "1.2.0") → <plugins>/cache/official/lint/1.2.0
 *
 * @param marketplace Marketplace name (or '_default' for local) （マーケットプレイス名。ローカルなら '_default'）
 * @param pluginName Plugin name （プラグイン名）
 * @param version Version string (semver or git sha) （バージョン文字列。semver か git SHA）
 * @returns Absolute path to the versioned cache directory （バージョン別キャッシュディレクトリの絶対パス）
 */
export function getVersionedCachePath(
  marketplace: string,
  pluginName: string,
  version: string,
): string {
  const sanitizedVersion = version.replace(/[^a-zA-Z0-9\-_.]/g, '-');
  return join(
    getPluginCachePath(),
    sanitizePluginId(marketplace || '_default'),
    sanitizePluginId(pluginName),
    sanitizedVersion,
  );
}

/**
 * Pure path to a plugin's persistent data directory.
 * Does NOT create the directory — use getPluginDataDir() for that.
 * （プラグインの永続データディレクトリのパスを計算するだけの純粋関数。ディレクトリは作らない
 * — 作成も必要なら getPluginDataDir() を使う）
 */
export function pluginDataDirPath(pluginId: string): string {
  return join(getPluginsDirectory(), 'data', sanitizePluginId(pluginId));
}

/**
 * Get (and create) the persistent data directory for a plugin.
 *
 * Unlike the version-scoped install cache (which is orphaned and GC'd on
 * every update), this directory survives plugin updates — only removed on
 * last-scope uninstall.
 *
 * Sync because it may be called from sync String.replace() contexts.
 *
 * 日本語
 * プラグインの永続データディレクトリを返す（無ければ作成する）。
 *
 * バージョンごとのインストールキャッシュ（更新のたびに孤立してガベージコレクトされる）と違い、
 * このディレクトリはプラグインを更新しても残る。削除されるのは最後のスコープからアンインストールしたときだけ。
 *
 * 同期関数なのは、同期的な String.replace() のコールバック内から呼ばれることがあるため。
 * 【補足】例えばフックコマンド中のプラグインデータ用プレースホルダーをパスに置換する処理
 * （hooks/hookRunner.ts から呼ばれる）。replace のコールバックは await できないので mkdirSync を使っている。
 */
export function getPluginDataDir(pluginId: string): string {
  const dir = pluginDataDirPath(pluginId);
  mkdirSync(dir, { recursive: true });
  return dir;
}


/**
 * Best-effort cleanup of a plugin's data directory on last-scope uninstall.
 * （最後のスコープからアンインストールされたとき、プラグインのデータディレクトリをベストエフォートで削除する。
 * 失敗しても例外は投げず警告ログのみ）
 */
export async function deletePluginDataDir(pluginId: string): Promise<void> {
  const dir = pluginDataDirPath(pluginId);
  try {
    await rm(dir, { recursive: true, force: true });
  } catch (e) {
    runLogger.warn(
      `Failed to delete plugin data dir ${dir}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/**
 * Ensure the plugins directory and its subdirectories exist.
 * （plugins ディレクトリと、その配下の cache / marketplaces ディレクトリが存在することを保証する）
 */
export function ensurePluginsDirectoryExists(): void {
  mkdirSync(getPluginsDirectory(), { recursive: true });
  mkdirSync(getPluginCachePath(), { recursive: true });
  mkdirSync(getMarketplacesDirectory(), { recursive: true });
}
