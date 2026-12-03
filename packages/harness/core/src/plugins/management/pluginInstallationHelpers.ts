/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, rename, rm } from 'node:fs/promises';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import { BRAND_TEMP_PATH_SLUG } from '../../config/brand.js';
import { runLogger } from '../../utils/runLogger.js';
import { getErrorMessage } from '../../utils/errors.js';
import {
  addPluginInstallation,
  type PluginInstallationEntry,
} from './installedPluginsManager.js';
import {
  getPluginById,
  getPluginByIdCacheOnly,
  type MarketplaceProgressFn,
} from './marketplaceManager.js';
import { loadPluginFromDirectory } from '../pluginLoader.js';
import {
  getVersionedCachePath,
  getPluginsDirectory,
} from '../pluginDirectories.js';
import { parsePluginIdentifier, buildPluginId } from '../pluginIdentifier.js';
import { isPluginBlockedByPolicy } from '../pluginPolicy.js';
import { calculatePluginVersion } from './pluginVersioning.js';
import {
  isPluginZipCacheEnabled,
  convertDirectoryToZipInPlace,
  getZipCachePluginsDir,
} from '../zipCache.js';
import type { PluginScope, PluginSource } from '../schemas.js';
import type { PluginError, PluginManifest } from '../types.js';
import { execPluginGit } from '../pluginGit.js';
import { copyPluginTree } from '../pluginTreeCopy.js';
import {
  fetchArchiveSource,
  isArchivePluginSource,
} from './pluginArchiveFetch.js';

// 【補足】このファイルの役割: プラグインの実ファイルを取得し、バージョン付きキャッシュディレクトリに配置して
// インストール記録（installed_plugins.json）に登録する「インストールの下回り」を担う。
// 取得元（source）は、ローカルパス・git（GitHub / 任意 URL / サブディレクトリ）・npm パッケージ・アーカイブなど。
// 全体の流れ: 一時ディレクトリに取得 → マニフェストを読み込んで検証 → バージョン計算 → キャッシュへ原子的に配置
// →（設定により ZIP 化）→ installed_plugins.json に登録。
// 主な呼び出し元: pluginOperations.ts（cacheAndRegisterPlugin）、pluginStartupCheck.ts（installResolvedPlugin）。

// ---------------------------------------------------------------------------
// Promisified exec
// （Promise 化した exec）
// ---------------------------------------------------------------------------

// 【補足】Node.js の execFile はコールバック形式なので、promisify で async/await で使える形に変換する。
// execFile はシェルを経由せずにコマンドを実行するため、引数に特殊文字があってもシェル注入が起きにくい。

const execAsync = promisify(execFileCb);

// ---------------------------------------------------------------------------
// Types
// （型定義）
// ---------------------------------------------------------------------------

// 【補足】いずれも `ok: true / false` で成功・失敗を判別するユニオン型の片割れ。
// Cache* は構造化エラー（PluginError）、InstallResolved* は文字列エラーを返す。
export interface CacheAndRegisterResult {
  ok: true;
  installPath: string;
  version: string;
}

export interface CacheAndRegisterError {
  ok: false;
  error: PluginError;
}

export interface InstallResolvedResult {
  ok: true;
  pluginId: string;
  installPath: string;
  version: string;
}

export interface InstallResolvedError {
  ok: false;
  pluginId: string;
  error: string;
}

// ---------------------------------------------------------------------------
// Temp directory helper
// （一時ディレクトリのヘルパー）
// ---------------------------------------------------------------------------

// 【補足】OS の一時ディレクトリ配下に、重複しない名前（UUID 付き）のパスを作って返す（ディレクトリ自体は作らない）。
// 並行インストールが同じ一時ディレクトリを使って衝突するのを防ぐため UUID を付けている。
function createPluginTempDir(label: string): string {
  return join(
    tmpdir(),
    `${BRAND_TEMP_PATH_SLUG}-plugin-${label}-${randomUUID()}`,
  );
}

// ---------------------------------------------------------------------------
// Shared finalization: version → cache → zip → register
// （共通の仕上げ処理: バージョン決定 → キャッシュ配置 → ZIP 化 → 登録）
// ---------------------------------------------------------------------------

/**
 * After plugin source is in tempDir and validated, commit it to the versioned
 * cache directory and register in installed_plugins.json.
 *
 * 日本語
 * プラグインのソースが tempDir に置かれ検証が済んだ後、それをバージョン付きのキャッシュディレクトリに確定し、
 * installed_plugins.json に登録する。
 * 【補足】キャッシュへの配置は「失敗しても既存のキャッシュを壊さない」ように次の手順で行う:
 *   1. 配置先と同じディレクトリに一時コピー（stagedPath）を作る
 *   2. 既存のキャッシュがあれば backupPath に退避する（rename）
 *   3. stagedPath を本来のパスへ rename する。失敗したら退避したバックアップを戻す（ロールバック）
 *   4. 成功したらバックアップを削除する
 * rename は同じファイルシステム上ならほぼ瞬時・原子的に行えるため、中途半端な状態が見える時間を最小にできる。
 */
async function commitToCache(
  tempDir: string,
  pluginId: string,
  marketplaceName: string,
  source: PluginSource,
  manifest: PluginManifest | undefined,
  scope: PluginScope,
  options?: {
    projectPath?: string;
    version?: string;
  },
): Promise<CacheAndRegisterResult | CacheAndRegisterError> {
  const { name } = parsePluginIdentifier(pluginId);

  const version =
    options?.version ??
    (await calculatePluginVersion(pluginId, source, manifest, tempDir));

  const cachePath = getVersionedCachePath(marketplaceName, name, version);
  await mkdir(dirname(cachePath), { recursive: true });
  // Stage beside the destination so publishing stays on the same filesystem.
  // 配置先の隣に一時コピーを置き、公開（rename）が同じファイルシステム内で完結するようにする。
  // 【補足】OS の一時ディレクトリは別ファイルシステムのことがあり、そこからの rename は失敗する（EXDEV）ため。
  const nonce = randomUUID();
  const stagedPath = `${cachePath}.tmp-${nonce}`;
  const backupPath = `${cachePath}.backup-${nonce}`;
  let movedExistingCache = false;
  try {
    await copyPluginTree(tempDir, stagedPath);
    try {
      await rename(cachePath, backupPath);
      movedExistingCache = true;
    } catch (error) {
      // 【補足】ENOENT（ファイルが存在しない）は「既存キャッシュがない」だけなので正常。それ以外は本当のエラー。
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      await rename(stagedPath, cachePath);
    } catch (error) {
      if (movedExistingCache) {
        await rename(backupPath, cachePath).catch((rollbackError) => {
          runLogger.warn(
            `[InstallHelper] Could not restore cache; backup retained at ${backupPath}: ${getErrorMessage(rollbackError)}`,
          );
        });
      }
      throw error;
    }
    if (movedExistingCache) {
      await rm(backupPath, { recursive: true, force: true }).catch((error) => {
        runLogger.warn(
          `[InstallHelper] Could not remove cache backup ${backupPath}: ${getErrorMessage(error)}`,
        );
      });
    }
  } finally {
    await rm(stagedPath, { recursive: true, force: true }).catch((error) => {
      runLogger.warn(
        `[InstallHelper] Could not remove staged cache ${stagedPath}: ${getErrorMessage(error)}`,
      );
    });
  }

  // 【補足】ZIP キャッシュが有効な設定なら、展開済みディレクトリを ZIP に変換してそちらを登録する。
  // 変換に失敗してもインストール自体は失敗させず、ディレクトリのまま使う（警告ログのみ）。
  let finalPath = cachePath;
  if (isPluginZipCacheEnabled()) {
    try {
      const zipDir = getZipCachePluginsDir();
      const zipPath = join(zipDir, marketplaceName, name, `${version}.zip`);
      await convertDirectoryToZipInPlace(cachePath, zipPath);
      finalPath = zipPath;
    } catch (e) {
      runLogger.warn(
        `[InstallHelper] Failed to convert to ZIP, using directory: ${e}`,
      );
    }
  }

  const installEntry: PluginInstallationEntry = {
    scope,
    installPath: finalPath,
    displayName: manifest?.displayName,
    version,
    installedAt: new Date().toISOString(),
    // Only project/local installs are scoped to a directory. Entry matching
    // ignores projectPath for the other scopes, so recording the installing
    // process's cwd there would just be misleading noise.
    //
    // 日本語
    // ディレクトリに紐づくのは project/local スコープのインストールだけ。それ以外のスコープでは
    // 照合時に projectPath を無視するので、インストールしたプロセスの cwd を記録しても誤解を招くノイズになるだけ。
    // 【補足】`...(条件 ? {...} : {})` は、条件が真のときだけプロパティを追加するスプレッド構文の定番パターン。
    ...(scope === 'project' || scope === 'local'
      ? { projectPath: options?.projectPath }
      : {}),
  };
  if (!addPluginInstallation(pluginId, installEntry)) {
    return {
      ok: false,
      error: {
        type: 'generic-error',
        source: 'cache',
        plugin: pluginId,
        error: `Cached "${pluginId}" but could not record the installation; the plugin state file is unreadable.`,
      },
    };
  }

  return { ok: true, installPath: finalPath, version };
}

// ---------------------------------------------------------------------------
// Cache and register
// （キャッシュと登録）
// ---------------------------------------------------------------------------

/**
 * Converts an unexpected throw during caching into the structured error the
 * caching entry points promise to return.
 *
 * Every step these functions drive — tree copy, manifest load, version
 * calculation, cache commit — can throw, while the signatures advertise
 * `CacheAndRegisterResult | CacheAndRegisterError`. An escaping throw reached
 * the install UI as a bare runtime message with no plugin id, no failing stage
 * and no stack anywhere in `qwen.log`, which is why a marketplace install
 * failure could only be diagnosed by disassembling the packaged binary. Keep
 * the throw inside the result contract, name the stage, and persist the stack.
 *
 * 日本語
 * キャッシュ処理中の予期しない例外を、キャッシュ処理の入口関数が返すと約束している構造化エラーに変換する。
 *
 * これらの関数が行う各ステップ（ツリーのコピー、マニフェスト読み込み、バージョン計算、キャッシュへの確定）は
 * どれも例外を投げうるが、関数のシグネチャは `CacheAndRegisterResult | CacheAndRegisterError` を返すと
 * 宣言している。以前は例外がそのまま外に漏れ、プラグイン ID も失敗した段階も分からず、`qwen.log` に
 * スタックトレースも残らないまま、ただの実行時メッセージとしてインストール UI に届いていた。そのため
 * マーケットプレイスからのインストール失敗は、パッケージ済みバイナリを逆アセンブルしなければ原因を調べられなかった。
 * 例外を結果の契約の内側に閉じ込め、段階（stage）を明記し、スタックトレースをログに残すこと。
 */
function toCacheStageError(
  pluginId: string,
  stage: string,
  error: unknown,
): CacheAndRegisterError {
  const message =
    error instanceof Error ? error.message : getErrorMessage(error);
  const details = error instanceof Error ? (error.stack ?? message) : message;
  runLogger.error(
    `[InstallHelper] Unexpected failure while ${stage} plugin "${pluginId}": ${details}`,
  );
  return {
    ok: false,
    error: {
      type: 'generic-error',
      source: 'cache',
      plugin: pluginId,
      error: `Failed while ${stage} plugin "${pluginId}": ${message}`,
    },
  };
}

/**
 * Download/copy a plugin to the versioned cache directory and register it
 * in installed_plugins.json.
 *
 * Steps:
 * 1. Fetch plugin source to a temp directory
 * 2. Validate plugin manifest
 * 3. Calculate version, copy to cache, register
 *
 * 日本語
 * プラグインをバージョン付きキャッシュディレクトリにダウンロード/コピーし、installed_plugins.json に登録する。
 *
 * 手順:
 * 1. プラグインのソースを一時ディレクトリに取得する
 * 2. プラグインのマニフェストを検証する
 * 3. バージョンを計算し、キャッシュにコピーして登録する
 * 【補足】source が文字列ならローカルパス（"./" で始まればマーケットプレイスの場所からの相対パス）。
 * オブジェクト（git/npm 等のリモート）ならマーケットプレイスを引いて cacheFromMarketplace() に委譲する。
 * 一時ディレクトリは成功・失敗に関わらず finally で削除する。
 */
export async function cacheAndRegisterPlugin(
  pluginId: string,
  source: PluginSource,
  scope: PluginScope,
  options?: {
    projectPath?: string;
    onProgress?: MarketplaceProgressFn;
    /** Pre-resolved marketplace install location (for local sources). （事前に解決済みのマーケットプレイスの配置場所。ローカルソース用） */
    marketplaceInstallLocation?: string;
    /** Override version string. （バージョン文字列を上書き指定する） */
    version?: string;
  },
): Promise<CacheAndRegisterResult | CacheAndRegisterError> {
  const { marketplace } = parsePluginIdentifier(pluginId);
  const marketplaceName = marketplace ?? 'unknown';

  const tempDir = createPluginTempDir('cache');

  try {
    await mkdir(tempDir, { recursive: true });

    // Resolve the source path for local (relative) plugin sources
    // ローカル（相対パス）のプラグインソースについて、ソースのパスを解決する
    let sourcePath: string;
    if (typeof source === 'string' && source.startsWith('./')) {
      if (!options?.marketplaceInstallLocation) {
        return {
          ok: false,
          error: {
            type: 'generic-error',
            source: 'cache',
            error: `Cannot resolve relative source "${source}" without marketplace install location`,
          },
        };
      }
      sourcePath = resolve(options.marketplaceInstallLocation, source);
    } else if (typeof source === 'string') {
      sourcePath = resolve(source);
    } else {
      // Non-local source — delegate to marketplace lookup
      // ローカル以外のソース — マーケットプレイスの検索に処理を委ねる
      return await cacheFromMarketplace(pluginId, scope, options);
    }

    // Copy local source to temp
    // ローカルのソースを一時ディレクトリにコピーする
    // 【補足】containmentRoot は、シンボリックリンクの参照先として許可する範囲。この外を指すリンクは
    // コピーしない（悪意あるプラグインが /etc などのファイルを取り込むのを防ぐ。pluginTreeCopy.ts 参照）。
    await copyPluginTree(sourcePath, tempDir, {
      containmentRoot: options?.marketplaceInstallLocation ?? sourcePath,
    });

    // Validate
    // 検証する（実際にプラグインとして読み込めるかを試す）
    const loadResult = await loadPluginFromDirectory(
      tempDir,
      marketplaceName,
      marketplaceName,
    );

    if (!loadResult.ok) {
      return { ok: false, error: loadResult.error };
    }

    return await commitToCache(
      tempDir,
      pluginId,
      marketplaceName,
      source,
      loadResult.plugin.manifest,
      scope,
      options,
    );
  } catch (e) {
    return toCacheStageError(pluginId, 'caching', e);
  } finally {
    try {
      await rm(tempDir, { recursive: true, force: true });
    } catch {
      /* best effort */
      // 【補足】一時ディレクトリの削除は「できればやる（best effort）」。失敗してもインストール結果には影響させない。
    }
  }
}

/**
 * Cache a plugin by looking it up in the marketplace and fetching it.
 * Used for non-local (remote) plugin sources.
 *
 * 日本語
 * マーケットプレイスでプラグインを検索して取得し、キャッシュする。
 * ローカル以外（リモート）のプラグインソースに使う。
 * 【補足】まず getPluginById()（必要ならマーケットプレイスを更新して検索）を試し、見つからなければ
 * キャッシュ済みのマーケットプレイス情報だけで再検索する（オフライン時などのフォールバック）。
 */
async function cacheFromMarketplace(
  pluginId: string,
  scope: PluginScope,
  options?: {
    projectPath?: string;
    onProgress?: MarketplaceProgressFn;
    version?: string;
  },
): Promise<CacheAndRegisterResult | CacheAndRegisterError> {
  const lookup = await getPluginById(pluginId);
  if (!lookup) {
    const cacheLookup = await getPluginByIdCacheOnly(pluginId);
    if (!cacheLookup) {
      return {
        ok: false,
        error: {
          type: 'plugin-not-found',
          source: 'cache',
          pluginId,
          marketplace: parsePluginIdentifier(pluginId).marketplace ?? 'all',
        },
      };
    }
    return cachePluginFromEntry(
      pluginId,
      cacheLookup.entry.source,
      cacheLookup.marketplaceName,
      scope,
      {
        ...options,
        marketplaceInstallLocation:
          cacheLookup.marketplaceInstallLocation,
      },
    );
  }

  return cachePluginFromEntry(
    pluginId,
    lookup.entry.source,
    lookup.marketplaceName,
    scope,
    {
      ...options,
      marketplaceInstallLocation: lookup.marketplaceInstallLocation,
    },
  );
}

/**
 * Cache a plugin given its resolved marketplace entry source.
 *
 * 日本語
 * 解決済みのマーケットプレイス項目の source をもとに、プラグインをキャッシュする。
 */
async function cachePluginFromEntry(
  pluginId: string,
  source: PluginSource,
  marketplaceName: string,
  scope: PluginScope,
  options?: {
    projectPath?: string;
    onProgress?: MarketplaceProgressFn;
    version?: string;
    marketplaceInstallLocation?: string;
  },
): Promise<CacheAndRegisterResult | CacheAndRegisterError> {
  // Relative sources are normalized to absolute paths when the marketplace is
  // materialized (see marketplaceManager), so `source` here is either an
  // absolute local path or a remote source descriptor. Both are handled by
  // fetchPluginSource below.
  //
  // 日本語
  // 相対パスのソースはマーケットプレイスの実体化時に絶対パスへ正規化されている（marketplaceManager を参照）。
  // そのためここでの `source` は、ローカルの絶対パスかリモートソースの記述子のどちらか。
  // どちらも下の fetchPluginSource で処理する。
  const tempDir = createPluginTempDir('fetch');
  try {
    await mkdir(tempDir, { recursive: true });

    const fetchResult = await fetchPluginSource(
      source,
      tempDir,
      options?.onProgress,
      options?.marketplaceInstallLocation,
    );
    if (!fetchResult.ok) {
      return { ok: false, error: fetchResult.error };
    }

    const loadResult = await loadPluginFromDirectory(
      tempDir,
      marketplaceName,
      marketplaceName,
    );
    if (!loadResult.ok) {
      return { ok: false, error: loadResult.error };
    }

    return await commitToCache(
      tempDir,
      pluginId,
      marketplaceName,
      source,
      loadResult.plugin.manifest,
      scope,
      options,
    );
  } catch (e) {
    return toCacheStageError(pluginId, 'caching', e);
  } finally {
    try {
      await rm(tempDir, { recursive: true, force: true });
    } catch {
      /* best effort */
      // （できればやる。失敗しても無視する）
    }
  }
}

// ---------------------------------------------------------------------------
// Install resolved plugin (settings-first)
// （解決済みプラグインのインストール。設定ファーストの流れ）
// ---------------------------------------------------------------------------

/**
 * Install a plugin that has already been resolved from a marketplace.
 *
 * Settings-first flow:
 * 1. Check policy blocklists
 * 2. Cache and register the plugin
 *
 * Dependency resolution is handled by the caller (pluginStartupCheck or
 * headlessPluginInstall) to avoid circular installs.
 *
 * 日本語
 * マーケットプレイスからすでに解決済みのプラグインをインストールする。
 *
 * 設定ファースト（settings-first）の流れ:
 * 1. ポリシーのブロックリストを確認する
 * 2. プラグインをキャッシュして登録する
 *
 * 依存関係の解決は、インストールの循環を避けるため呼び出し側（pluginStartupCheck または
 * headlessPluginInstall）が担当する。
 * 【補足】「設定ファースト」とは、settings.json で有効化が宣言されたプラグインを後から実体化する流れ。
 * そのため設定の書き込みはせず、ファイル配置と installed_plugins.json への登録だけを行う。
 */
export async function installResolvedPlugin(
  pluginId: string,
  scope: PluginScope,
  options?: {
    projectPath?: string;
    onProgress?: MarketplaceProgressFn;
    blockedMarketplaces?: string[];
    strictKnownMarketplaces?: boolean;
    marketplaceInstallLocation?: string;
  },
): Promise<InstallResolvedResult | InstallResolvedError> {
  // 1. Policy check
  // 1. ポリシーの確認
  const { marketplace } = parsePluginIdentifier(pluginId);
  if (marketplace) {
    const blocked = isPluginBlockedByPolicy(pluginId, {
      plugins: {
        disabled: undefined,
        blockedMarketplaces: options?.blockedMarketplaces,
      },
    });
    if (blocked) {
      return {
        ok: false,
        pluginId,
        error: `Plugin "${pluginId}" is blocked by policy`,
      };
    }
  }

  // 2. Look up and cache
  // 2. 検索してキャッシュする
  // 【補足】ID は検索結果の正式な名前・マーケットプレイス名から作り直す（入力との表記揺れを吸収）。
  const lookup = await getPluginById(pluginId);
  if (!lookup) {
    return {
      ok: false,
      pluginId,
      error: `Plugin "${pluginId}" not found in any marketplace`,
    };
  }

  const result = await cacheAndRegisterPlugin(
    buildPluginId(lookup.entry.name, lookup.marketplaceName),
    lookup.entry.source,
    scope,
    {
      projectPath: options?.projectPath,
      onProgress: options?.onProgress,
      marketplaceInstallLocation: lookup.marketplaceInstallLocation,
    },
  );

  if (!result.ok) {
    const errorMsg =
      'error' in result.error && typeof result.error.error === 'string'
        ? result.error.error
        : JSON.stringify(result.error);
    return { ok: false, pluginId, error: errorMsg };
  }

  return {
    ok: true,
    pluginId,
    installPath: result.installPath,
    version: result.version,
  };
}

// ---------------------------------------------------------------------------
// Plugin source fetching
// （プラグインソースの取得）
// ---------------------------------------------------------------------------

interface FetchOk {
  ok: true;
}

interface FetchFail {
  ok: false;
  error: PluginError;
}

/**
 * Clone a git repository to targetDir, optionally checking out a ref and
 * extracting a subdirectory.
 *
 * 日本語
 * git リポジトリを targetDir にクローンする。必要に応じて ref（ブランチ/タグ）をチェックアウトし、
 * サブディレクトリだけを取り出す。
 * 【補足】処理の流れ:
 *   1. `git clone --depth 1`（浅いクローン = 最新コミットだけ取得し、通信量と時間を節約）
 *   2. sha（特定コミット）指定時は、そのコミットを fetch してチェックアウトする。
 *      サーバーが特定コミットの浅い fetch に対応していなければ、`--unshallow` で全履歴を取得してから行う
 *   3. subPath 指定時は、別の場所にクローンしてから、そのサブディレクトリだけを targetDir にコピーし、
 *      クローンは finally で削除する
 * タイムアウト（ミリ秒）はネットワーク停止時に永久に待たないための保険。
 */
async function cloneGitSource(
  url: string,
  targetDir: string,
  opts?: {
    ref?: string;
    sha?: string;
    subPath?: string;
    onProgress?: MarketplaceProgressFn;
  },
): Promise<FetchOk | FetchFail> {
  opts?.onProgress?.(`Cloning ${url}...`);

  const args = ['clone', '--depth', '1'];
  if (opts?.ref) args.push('--branch', opts.ref);
  if (opts?.sha) args.push('--no-checkout');

  const cloneDir = opts?.subPath
    ? `${targetDir}-clone-${randomUUID()}`
    : targetDir;
  args.push(url, cloneDir);

  try {
    await execPluginGit(args, {
      timeout: 120000,
    });

    if (opts?.sha) {
      try {
        await execPluginGit(['fetch', '--depth', '1', 'origin', opts.sha], {
          cwd: cloneDir,
          timeout: 120000,
        });
      } catch {
        await execPluginGit(['fetch', '--unshallow'], {
          cwd: cloneDir,
          timeout: 120000,
        });
      }
      await execPluginGit(['checkout', opts.sha], {
        cwd: cloneDir,
        timeout: 60000,
      });
    }

    if (opts?.subPath) {
      await copyPluginTree(join(cloneDir, opts.subPath), targetDir, {
        containmentRoot: cloneDir,
      });
    }

    return { ok: true };
  } finally {
    if (opts?.subPath) {
      await rm(cloneDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Fetch a plugin from a URL source.
 *
 * Claude marketplace plugin `source: "url"` entries are git repository URLs.
 *
 * 日本語
 * URL ソースからプラグインを取得する。
 *
 * Claude マーケットプレイス形式のプラグインで `source: "url"` となっている項目は、git リポジトリの URL である。
 * 【補足】Extract<PluginSource, { source: 'url' }> は「PluginSource のユニオンのうち source が 'url' のもの」だけを取り出す型。
 */
async function fetchFromUrlSource(
  source: Extract<PluginSource, { source: 'url' }>,
  targetDir: string,
  onProgress?: MarketplaceProgressFn,
): Promise<FetchOk | FetchFail> {
  return cloneGitSource(source.url, targetDir, {
    ref: source.ref,
    sha: source.sha,
    onProgress,
  });
}

/**
 * Install a plugin from an npm package.
 *
 * Uses a shared npm-cache directory under the plugins directory.
 * Installs the package via `npm install --prefix`, then copies
 * from node_modules to the target directory.
 *
 * 日本語
 * npm パッケージからプラグインをインストールする。
 *
 * プラグインディレクトリ配下の共有ディレクトリ npm-cache を使う。
 * `npm install --prefix` でパッケージをインストールし、node_modules から対象ディレクトリへコピーする。
 * 【補足】npm コマンドが PATH 上に必要。失敗時は npm の標準エラー出力（stderr）をエラーメッセージに含める。
 */
async function installFromNpm(
  packageName: string,
  targetDir: string,
  options: { registry?: string; version?: string } = {},
): Promise<FetchOk | FetchFail> {
  const npmCachePath = join(getPluginsDirectory(), 'npm-cache');
  await mkdir(npmCachePath, { recursive: true });

  const packageSpec = options.version
    ? `${packageName}@${options.version}`
    : packageName;

  const args = ['install', packageSpec, '--prefix', npmCachePath];
  if (options.registry) {
    args.push('--registry', options.registry);
  }

  try {
    await execAsync('npm', args, { timeout: 120000 });
  } catch (e) {
    const stderr =
      e instanceof Error && 'stderr' in e
        ? (e as { stderr: string }).stderr
        : String(e);
    return {
      ok: false,
      error: {
        type: 'generic-error',
        source: 'fetch',
        error: `Failed to install npm package "${packageSpec}": ${stderr}`,
      },
    };
  }

  // Determine the installed package directory
  // For scoped packages like @scope/name, npm puts them in node_modules/@scope/name
  //
  // 日本語
  // インストールされたパッケージのディレクトリを求める。
  // @scope/name のようなスコープ付きパッケージは、npm が node_modules/@scope/name に置く。
  const packagePath = join(npmCachePath, 'node_modules', packageName);
  try {
    await copyPluginTree(packagePath, targetDir);
  } catch (e) {
    return {
      ok: false,
      error: {
        type: 'generic-error',
        source: 'fetch',
        error: `npm package installed but could not copy to target: ${e instanceof Error ? e.message : String(e)}`,
      },
    };
  }

  return { ok: true };
}

/**
 * Fetch plugin files from a PluginSource to a local directory.
 *
 * 日本語
 * PluginSource からプラグインのファイルをローカルディレクトリへ取得する。
 * 【補足】source の種類ごとに取得方法を振り分ける:
 *   - 文字列: ローカルパスからコピー
 *   - アーカイブ（isArchivePluginSource）: pluginArchiveFetch.ts でダウンロード・展開
 *   - { source: 'github' }: https://github.com/<repo>.git をクローン
 *   - { source: 'git' } / { source: 'git-subdir' }: 指定 URL をクローン（サブディレクトリ指定可）
 *   - { source: 'npm' }: npm パッケージとしてインストール
 *   - { source: 'url' }: git リポジトリ URL としてクローン
 * どれにも当たらなければ「未対応のソース」エラー。例外はすべて catch して FetchFail に変換する。
 * `src['repo'] as string` などの as は型アサーション（実行時の検査はしない）。【推測】マーケットプレイス読み込み時のスキーマ検証済みを前提にしている。
 */
async function fetchPluginSource(
  source: PluginSource,
  targetDir: string,
  onProgress?: MarketplaceProgressFn,
  marketplaceInstallLocation?: string,
): Promise<FetchOk | FetchFail> {
  try {
    if (typeof source === 'string') {
      const sourcePath = resolve(source);
      await copyPluginTree(sourcePath, targetDir, {
        containmentRoot: marketplaceInstallLocation ?? sourcePath,
      });
      return { ok: true };
    }

    if (isArchivePluginSource(source)) {
      await fetchArchiveSource(source, targetDir, onProgress);
      return { ok: true };
    }

    if (typeof source === 'object' && source !== null) {
      const src = source as Record<string, unknown>;

      if (src['source'] === 'github' || src['source'] === 'git') {
        const url =
          src['source'] === 'github'
            ? `https://github.com/${src['repo'] as string}.git`
            : (src['url'] as string);

        return await cloneGitSource(url, targetDir, {
          ref: src['ref'] as string | undefined,
          sha: src['sha'] as string | undefined,
          subPath: src['path'] as string | undefined,
          onProgress,
        });
      }

      if (src['source'] === 'git-subdir') {
        return await cloneGitSource(src['url'] as string, targetDir, {
          ref: src['ref'] as string | undefined,
          subPath: src['path'] as string,
          onProgress,
        });
      }

      if (src['source'] === 'npm') {
        return await installFromNpm(src['package'] as string, targetDir, {
          registry: src['registry'] as string | undefined,
          version: src['version'] as string | undefined,
        });
      }

      if (src['source'] === 'url') {
        return await fetchFromUrlSource(
          source as Extract<PluginSource, { source: 'url' }>,
          targetDir,
          onProgress,
        );
      }
    }

    return {
      ok: false,
      error: {
        type: 'generic-error',
        source: 'fetch',
        error: `Unsupported plugin source: ${JSON.stringify(source)}`,
      },
    };
  } catch (e) {
    return {
      ok: false,
      error: {
        type: 'generic-error',
        source: 'fetch',
        error: `Failed to fetch plugin: ${e instanceof Error ? e.message : String(e)}`,
      },
    };
  }
}
