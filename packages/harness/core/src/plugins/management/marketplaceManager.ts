/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プラグインの「マーケットプレイス」（プラグインのカタログ。GitHub リポジトリ・
// git URL・HTTP の JSON・ローカルディレクトリ等から取得する marketplace.json）を管理する中核モジュール。
// 主な機能:
//   - known_marketplaces.json（登録済みマーケットプレイスの一覧: 名前 → 取得元・展開先・更新日時）の読み書き
//   - マーケットプレイスの追加・削除・再取得（refresh）・取得元の差し替え
//   - 取得元の種類ごとの取得処理（git clone/pull、HTTP ダウンロード、ローカルコピー）
//   - プラグイン ID（"name@marketplace"）からカタログのエントリを引く
// キャッシュは 2 層: メモリ（marketplaceCache / knownMarketplacesConfigCache）と、
// ディスク上の展開先ディレクトリ（~/.qwen/plugins/marketplaces/<名前>/ 【推測】）。
// 主な呼び出し元: management/pluginManager.ts、pluginOperations.ts、reconciler.ts、pluginAutoUpdate.ts、
// marketplaceOperations.ts、headlessPluginInstall.ts など。

import {
  readFile,
  writeFile,
  mkdir,
  rm,
  rename,
  stat,
} from 'node:fs/promises';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname, isAbsolute, relative } from 'node:path';

import {
  KnownMarketplacesFileSchema,
  PluginMarketplaceSchema,
  MarketplaceNameSchema,
  type MarketplaceSource,
  type PluginMarketplaceEntry,
  isLocalMarketplaceSource,
} from '../schemas.js';
import {
  getMarketplacesDirectory,
  getKnownMarketplacesPath,
  ensurePluginsDirectoryExists,
  deletePluginDataDir,
} from '../pluginDirectories.js';
import { parsePluginIdentifier } from '../pluginIdentifier.js';
import { formatZodIssues } from '../validation/manifestErrors.js';
import { runLogger } from '../../utils/runLogger.js';
import { unmanagedRequest } from '../../utils/fetch.js';
import { removeAllPluginsForMarketplace } from './installedPluginsManager.js';
import { markPluginVersionOrphaned } from '../cacheUtils.js';
import {
  execPluginGit,
  formatPluginTimeoutDuration,
  getPluginGitTimeoutMs,
} from '../pluginGit.js';
import { copyPluginTree } from '../pluginTreeCopy.js';
import { BRAND_PLUGIN_META_DIR } from '../../config/brand.js';

// 【補足】git 操作のタイムアウト（ミリ秒）。モジュール読み込み時に 1 回だけ決まる。
const GIT_TIMEOUT_MS = getPluginGitTimeoutMs();

// 【補足】子プロセス実行（git）の失敗がタイムアウトによるものかを判定する。
// ETIMEDOUT コード、タイムアウトで SIGTERM により kill された、またはメッセージに timeout を含む場合に true。
function isExecTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const maybeExecError = error as Error & {
    killed?: boolean;
    signal?: NodeJS.Signals | string | null;
    code?: string | number | null;
  };

  return (
    maybeExecError.code === 'ETIMEDOUT' ||
    (maybeExecError.killed === true && maybeExecError.signal === 'SIGTERM') ||
    /\btimed out\b|\btimeout\b/i.test(error.message)
  );
}

// 【補足】タイムアウト時に、ユーザー向けの分かりやすいエラーメッセージ（ネットワーク確認を促す）を作る。
function marketplaceGitTimeoutError(
  operation: 'clone' | 'pull',
  url: string,
): Error {
  return new Error(
    `Git ${operation} timed out after ${formatPluginTimeoutDuration()}: ${url}. Check your network connection and try again.`,
  );
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
// 型定義

/**
 * A known marketplace entry stored in known_marketplaces.json.
 *
 * 日本語
 * known_marketplaces.json に保存される、既知（登録済み）マーケットプレイスの 1 エントリ。
 * 【補足】source = 取得元、installLocation = ローカル展開先ディレクトリ、lastUpdated = 最終更新日時（ISO 文字列）、
 * autoUpdate = 自動更新の対象にするか（pluginAutoUpdate.ts が参照）。
 */
export interface KnownMarketplace {
  source: MarketplaceSource;
  installLocation: string;
  lastUpdated: string;
  autoUpdate?: boolean;
}

/**
 * A fully parsed marketplace manifest.
 *
 * 日本語
 * 完全に解析済みのマーケットプレイスマニフェスト（marketplace.json の中身）。
 * 【補足】plugins が掲載プラグインのカタログ。metadata.pluginRoot は相対パスのプラグイン取得元の基準ディレクトリ。
 */
export interface PluginMarketplace {
  name: string;
  owner?: { name: string; email?: string; url?: string };
  plugins: PluginMarketplaceEntry[];
  metadata?: {
    pluginRoot?: string;
    version?: string;
    description?: string;
  };
  forceRemoveDeletedPlugins?: boolean;
  allowCrossMarketplaceDependenciesOn?: string[];
}

/**
 * Result of looking up a plugin by ID.
 *
 * 日本語
 * プラグイン ID でプラグインを検索した結果。
 */
export interface PluginLookupResult {
  entry: PluginMarketplaceEntry;
  marketplaceName: string;
  marketplaceSource: MarketplaceSource;
  /** Copy boundary for marketplace-backed local plugin sources. （マーケットプレイス由来のローカルプラグイン取得元をコピーする際の境界（この外のファイルはコピーしない）。） */
  marketplaceInstallLocation: string;
}

// 【補足】マーケットプレイス削除の結果。削除したプラグイン ID、孤立扱いにしたパス、
// キャッシュ削除をスキップしたか（展開先がキャッシュディレクトリ外だった場合 true）。
export interface MarketplaceRemovalResult {
  removedPluginIds: string[];
  orphanedPaths: string[];
  skippedCacheRemoval?: boolean;
}

/**
 * Progress callback for long-running marketplace operations.
 *
 * 日本語
 * 時間のかかるマーケットプレイス操作の進捗コールバック。
 */
export type MarketplaceProgressFn = (message: string) => void;

// ---------------------------------------------------------------------------
// In-memory cache
// ---------------------------------------------------------------------------
// メモリ内キャッシュ

// 【補足】マーケットプレイス名 → 解析済みマニフェスト のキャッシュと、known_marketplaces.json の内容のキャッシュ。
// 他プロセスの更新は検知しないので、変更があった時は clearMarketplacesCache() で明示的に破棄する。
const marketplaceCache = new Map<string, PluginMarketplace>();
let knownMarketplacesConfigCache: Record<string, KnownMarketplace> | null =
  null;

export function clearMarketplacesCache(): void {
  marketplaceCache.clear();
  knownMarketplacesConfigCache = null;
}

// ---------------------------------------------------------------------------
// Known marketplaces config (state layer)
// ---------------------------------------------------------------------------
// 既知マーケットプレイスの設定（状態レイヤー）

/**
 * Load known_marketplaces.json from disk.
 *
 * 日本語
 * known_marketplaces.json をディスクから読み込む。
 * 【補足】キャッシュがあればそれを返す。ファイルが無い・壊れている・スキーマ不一致の場合は空オブジェクトを返す
 * （空の結果はキャッシュしない）。
 */
export function loadKnownMarketplacesConfig(): Record<
  string,
  KnownMarketplace
> {
  if (knownMarketplacesConfigCache) return knownMarketplacesConfigCache;

  const filePath = getKnownMarketplacesPath();
  try {
    const raw = readFileSync(filePath, 'utf-8');
    const json = JSON.parse(raw);
    const result = KnownMarketplacesFileSchema.safeParse(json);
    if (result.success) {
      knownMarketplacesConfigCache = result.data as Record<
        string,
        KnownMarketplace
      >;
      return knownMarketplacesConfigCache;
    }
    runLogger.warn(
      `[Marketplace] Invalid known_marketplaces.json, returning empty`,
    );
    return {};
  } catch {
    return {};
  }
}

/**
 * Save known_marketplaces.json to disk.
 *
 * 日本語
 * known_marketplaces.json をディスクに保存する（保存後はメモリキャッシュも更新）。
 */
export function saveKnownMarketplacesConfig(
  config: Record<string, KnownMarketplace>,
): void {
  ensurePluginsDirectoryExists();
  const filePath = getKnownMarketplacesPath();
  writeFileSync(filePath, JSON.stringify(config, null, 2), 'utf-8');
  knownMarketplacesConfigCache = config;
}

/** Compare marketplace sources using JSON semantics without key-order sensitivity. （キーの順序に影響されない JSON の意味で、マーケットプレイスの取得元同士を比較する。） */
export function marketplaceSourcesEqual(
  left: MarketplaceSource,
  right: MarketplaceSource,
): boolean {
  return stableStringify(left) === stableStringify(right);
}

// 【補足】キーをソートして文字列化する安定版 stringify（legacyPluginIdentityMigration.ts にも同じ実装がある）。
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }

  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey));
    return `{${entries
      .map(
        ([key, entryValue]) =>
          `${JSON.stringify(key)}:${stableStringify(entryValue)}`,
      )
      .join(',')}}`;
  }

  return JSON.stringify(value);
}

// 【補足】マーケットプレイス名から展開先ディレクトリを決める。名前に "../" 等が含まれて
// キャッシュディレクトリの外を指す場合は例外を投げる（パストラバーサル（path traversal）対策）。
function getSafeMarketplaceInstallLocation(name: string): string {
  const marketplacesDir = resolve(getMarketplacesDirectory());
  const installLocation = resolve(join(marketplacesDir, name));
  const rel = relative(marketplacesDir, installLocation);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(
      `Marketplace name "${name}" resolves outside the marketplace cache directory.`,
    );
  }
  return installLocation;
}

// 【補足】パスがマーケットプレイスのキャッシュディレクトリ配下（それ自体は除く）かを判定する。
// キャッシュ外のディレクトリ（ユーザーのローカルフォルダ等）を誤って削除しないためのガード。
function isMarketplaceCacheLocation(path: string): boolean {
  const marketplacesDir = resolve(getMarketplacesDirectory());
  const target = resolve(path);
  const rel = relative(marketplacesDir, target);
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}

// ---------------------------------------------------------------------------
// Add / Remove marketplace sources
// ---------------------------------------------------------------------------
// マーケットプレイス取得元の追加 / 削除

/**
 * Add a new marketplace source. Fetches the marketplace manifest and
 * saves it to the local cache.
 *
 * 日本語
 * 新しいマーケットプレイスの取得元を追加する。マーケットプレイスのマニフェストを取得し、
 * ローカルキャッシュに保存する。
 * 【補足】こちらは呼び出し側が名前を指定する版。同名がすでにあれば例外。追加時は autoUpdate: true。
 */
export async function addMarketplaceSource(
  name: string,
  source: MarketplaceSource,
  onProgress?: MarketplaceProgressFn,
): Promise<PluginMarketplace> {
  ensurePluginsDirectoryExists();

  const nameResult = MarketplaceNameSchema.safeParse(name);
  if (!nameResult.success) {
    throw new Error(
      `Invalid marketplace name "${name}": ${nameResult.error.issues[0]?.message}`,
    );
  }

  const config = loadKnownMarketplacesConfig();

  if (config[name]) {
    throw new Error(
      `Marketplace "${name}" already exists. Use refreshMarketplace() to update it.`,
    );
  }

  const installLocation = getSafeMarketplaceInstallLocation(name);

  onProgress?.(`Fetching marketplace "${name}"...`);
  const fetched = await fetchMarketplaceFromSource(
    source,
    installLocation,
    onProgress,
  );
  const marketplace = normalizeMarketplacePluginSources(
    fetched,
    installLocation,
  );

  config[name] = {
    source,
    installLocation,
    lastUpdated: new Date().toISOString(),
    autoUpdate: true,
  };
  saveKnownMarketplacesConfig(config);
  marketplaceCache.set(name, marketplace);

  return marketplace;
}

/**
 * Add a marketplace source whose manifest declares its own marketplace name.
 * This matches the user-facing `/plugin marketplace add <source>` flow.
 *
 * 日本語
 * マニフェストが自分でマーケットプレイス名を宣言している取得元を追加する。
 * ユーザー向けの `/plugin marketplace add <source>` の流れに対応する。
 * 【補足】処理の流れ:
 *   1. ローカルの相対パスなら絶対パスに変換
 *   2. 同じ取得元がすでに登録済みなら、新規取得せず既存を返す（マニフェスト名とキーが違えばキーを付け替える）
 *   3. 一時ディレクトリ（.tmp-<時刻>-<乱数>）に取得し、マニフェストの name を検証
 *   4. 正式な展開先へ rename で移動し、known_marketplaces.json に登録
 *   5. 失敗時は一時ディレクトリを削除して例外を再送出
 * 名前は取得してみないと分からないので、まず一時ディレクトリに取得する必要がある。
 * 戻り値の alreadyMaterialized は「すでに登録済みだったか」。
 */
export async function addMarketplaceSourceFromSource(
  source: MarketplaceSource,
  onProgress?: MarketplaceProgressFn,
): Promise<{
  name: string;
  marketplace: PluginMarketplace;
  alreadyMaterialized: boolean;
  resolvedSource: MarketplaceSource;
}> {
  ensurePluginsDirectoryExists();

  const resolvedSource =
    isLocalMarketplaceSource(source) && !isAbsolute(source.path)
      ? { ...source, path: resolve(source.path) }
      : source;

  const config = loadKnownMarketplacesConfig();
  for (const [existingName, existingEntry] of Object.entries(config)) {
    if (marketplaceSourcesEqual(existingEntry.source, resolvedSource)) {
      const marketplace = await getMarketplace(existingName);
      if (marketplace && marketplace.name !== existingName) {
        delete config[existingName];
        config[marketplace.name] = {
          ...existingEntry,
          source: resolvedSource,
        };
        saveKnownMarketplacesConfig(config);
        marketplaceCache.delete(existingName);
        marketplaceCache.set(marketplace.name, marketplace);
        return {
          name: marketplace.name,
          marketplace,
          alreadyMaterialized: true,
          resolvedSource,
        };
      }
      return {
        name: existingName,
        marketplace:
          marketplace ?? {
            name: existingName,
            plugins: [],
          },
        alreadyMaterialized: true,
        resolvedSource,
      };
    }
  }

  const tempName = `.tmp-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2)}`;
  const tempLocation = join(getMarketplacesDirectory(), tempName);

  try {
    onProgress?.('Fetching marketplace...');
    const fetched = await fetchMarketplaceFromSource(
      resolvedSource,
      tempLocation,
      onProgress,
    );

    const nameResult = MarketplaceNameSchema.safeParse(fetched.name);
    if (!nameResult.success) {
      throw new Error(
        `Invalid marketplace name "${fetched.name}": ${nameResult.error.issues[0]?.message}`,
      );
    }

    const installLocation = getSafeMarketplaceInstallLocation(fetched.name);
    if (installLocation !== tempLocation) {
      await rm(installLocation, { recursive: true, force: true });
      await mkdir(dirname(installLocation), { recursive: true });
      await rename(tempLocation, installLocation);
    }

    // Resolve relative plugin sources against the final install location
    // (the marketplace was fetched into tempLocation and then relocated).
    // 【訳】相対パスのプラグイン取得元を、最終的な展開先を基準に解決する
    // （マーケットプレイスは tempLocation に取得されてから移動されたため）。
    const marketplace = normalizeMarketplacePluginSources(
      fetched,
      installLocation,
    );

    config[marketplace.name] = {
      source: resolvedSource,
      installLocation,
      lastUpdated: new Date().toISOString(),
      autoUpdate: true,
    };
    saveKnownMarketplacesConfig(config);
    marketplaceCache.set(marketplace.name, marketplace);

    return {
      name: marketplace.name,
      marketplace,
      alreadyMaterialized: false,
      resolvedSource,
    };
  } catch (error) {
    try {
      if (existsSync(tempLocation)) {
        await rm(tempLocation, { recursive: true, force: true });
      }
    } catch {
      // Best effort cleanup. （ベストエフォートの後片付け。）
    }
    throw error;
  }
}

/**
 * Remove a marketplace source and clean up cached files.
 *
 * 日本語
 * マーケットプレイスの取得元を削除し、キャッシュされたファイルを片付ける。
 * 【補足】処理順: (1) そのマーケットプレイスのプラグインのインストール記録を削除 → (2) キャッシュディレクトリ削除
 * （キャッシュ外ならスキップ）→ (3) known_marketplaces.json から削除 → (4) 孤立マーカー書き込みと
 * プラグインデータディレクトリ削除（Promise.allSettled で全部試し、失敗は警告のみ）。
 * isPluginExcluded で指定したプラグインは削除対象から外れる。
 */
export async function removeMarketplaceSource(
  name: string,
  isPluginExcluded?: (pluginId: string) => boolean,
): Promise<MarketplaceRemovalResult> {
  const config = loadKnownMarketplacesConfig();

  if (!config[name]) {
    throw new Error(`Marketplace "${name}" not found.`);
  }

  const entry = config[name];
  let skippedCacheRemoval = false;

  // Do this before touching anything else. Once the marketplace is forgotten,
  // nothing ever revisits its plugin records, so a failure here has to abort
  // while the marketplace is still intact.
  // 【訳】他の何よりも先にこれを行う。マーケットプレイスが忘れられた（登録解除された）後は、
  // そのプラグイン記録を二度と見直す処理が無いので、ここでの失敗はマーケットプレイスがまだ無傷のうちに中止しなければならない。
  const removal = removeAllPluginsForMarketplace(name, isPluginExcluded);
  if (!removal) {
    throw new Error(
      `Cannot remove marketplace "${name}": the plugin state file is unreadable, so its plugins cannot be cleaned up.`,
    );
  }
  const { removedPluginIds, orphanedPaths } = removal;

  if (entry.installLocation && existsSync(entry.installLocation)) {
    if (isMarketplaceCacheLocation(entry.installLocation)) {
      try {
        await rm(entry.installLocation, { recursive: true, force: true });
      } catch (e) {
        runLogger.warn(
          `[Marketplace] Failed to remove cache for "${name}": ${e}`,
        );
      }
    } else {
      skippedCacheRemoval = true;
      runLogger.warn(
        `[Marketplace] Skipping cache removal for "${name}" because installLocation is outside the marketplace cache directory: ${entry.installLocation}`,
      );
    }
  }

  delete config[name];
  saveKnownMarketplacesConfig(config);
  marketplaceCache.delete(name);

  // 【補足】Promise.allSettled は Promise.all と違い、一部が失敗しても全部の完了を待ち、各結果（fulfilled/rejected）を返す。
  const cleanups = await Promise.allSettled([
    ...orphanedPaths.map((installPath) =>
      markPluginVersionOrphaned(installPath),
    ),
    ...removedPluginIds.map((pluginId) => deletePluginDataDir(pluginId)),
  ]);
  for (const cleanup of cleanups) {
    if (cleanup.status === 'rejected') {
      runLogger.warn(
        `[Marketplace] Best-effort cleanup failed for "${name}": ${cleanup.reason}`,
      );
    }
  }

  return { removedPluginIds, orphanedPaths, skippedCacheRemoval };
}

// ---------------------------------------------------------------------------
// Load / Refresh marketplaces
// ---------------------------------------------------------------------------
// マーケットプレイスの読み込み / 再取得

/**
 * Get a marketplace by name. Uses in-memory cache, falls back to disk,
 * then fetches from source if needed.
 *
 * 日本語
 * 名前でマーケットプレイスを取得する。メモリキャッシュを使い、無ければディスクにフォールバックし、
 * 必要なら取得元から取得する。
 * 【補足】取得元からの取得に失敗した場合は警告を出して null を返す（例外は投げない）。
 */
export async function getMarketplace(
  name: string,
): Promise<PluginMarketplace | null> {
  // Check memory cache （メモリキャッシュを確認する）
  const cached = marketplaceCache.get(name);
  if (cached) return cached;

  const config = loadKnownMarketplacesConfig();
  const entry = config[name];
  if (!entry) return null;

  // Try loading from disk cache （ディスクキャッシュからの読み込みを試す）
  const diskResult = await loadMarketplaceFromDisk(entry.installLocation);
  if (diskResult) {
    marketplaceCache.set(name, diskResult);
    return diskResult;
  }

  // Fetch from source （取得元から取得する）
  try {
    const fetched = await fetchMarketplaceFromSource(
      entry.source,
      entry.installLocation,
    );
    const marketplace = normalizeMarketplacePluginSources(
      fetched,
      entry.installLocation,
    );
    marketplaceCache.set(name, marketplace);

    // Update timestamp （更新日時を更新する）
    entry.lastUpdated = new Date().toISOString();
    saveKnownMarketplacesConfig(config);

    return marketplace;
  } catch (e) {
    runLogger.warn(
      `[Marketplace] Failed to fetch "${name}": ${e instanceof Error ? e.message : String(e)}`,
    );
    return null;
  }
}

/**
 * Get a marketplace from disk cache only (no network).
 * Used for fast startup paths.
 *
 * 日本語
 * ディスクキャッシュだけからマーケットプレイスを取得する（ネットワークは使わない）。
 * 高速な起動経路で使う。
 */
export async function getMarketplaceCacheOnly(
  name: string,
): Promise<PluginMarketplace | null> {
  const cached = marketplaceCache.get(name);
  if (cached) return cached;

  const config = loadKnownMarketplacesConfig();
  const entry = config[name];
  if (!entry) return null;

  const diskResult = await loadMarketplaceFromDisk(entry.installLocation);
  if (diskResult) {
    marketplaceCache.set(name, diskResult);
    return diskResult;
  }

  return null;
}

/**
 * Refresh a marketplace from its source.
 *
 * 日本語
 * マーケットプレイスを取得元から再取得（refresh）する。
 * 【補足】登録済みの取得元で replaceMarketplaceCache を呼ぶ。未登録なら例外。
 */
export async function refreshMarketplace(
  name: string,
  onProgress?: MarketplaceProgressFn,
): Promise<PluginMarketplace> {
  const config = loadKnownMarketplacesConfig();
  const entry = config[name];
  if (!entry) {
    throw new Error(`Marketplace "${name}" not found.`);
  }
  return replaceMarketplaceCache(
    name,
    entry.source,
    `Refreshing marketplace "${name}"...`,
    onProgress,
  );
}

/**
 * Replace a marketplace's declared source without exposing a half-written
 * cache. The new source is fetched into a staging directory first; only a
 * successful fetch is swapped into place and persisted.
 *
 * 日本語
 * マーケットプレイスの宣言された取得元を、書きかけのキャッシュを見せることなく差し替える。
 * 新しい取得元はまずステージング（一時）ディレクトリに取得し、取得に成功した場合だけ所定の場所へ入れ替えて保存する。
 */
export async function replaceMarketplaceSource(
  name: string,
  source: MarketplaceSource,
  onProgress?: MarketplaceProgressFn,
): Promise<PluginMarketplace> {
  return replaceMarketplaceCache(
    name,
    source,
    `Replacing marketplace source for "${name}"...`,
    onProgress,
  );
}

// 【補足】refreshMarketplace / replaceMarketplaceSource の共通実装。安全な入れ替え手順:
//   1. 新しい内容を一時ディレクトリ（.tmp-replace-<nonce>）に取得
//   2. 既存のキャッシュをバックアップ（.backup-replace-<nonce>）へ rename で退避
//   3. 一時ディレクトリを正式な場所へ rename
//   4. known_marketplaces.json を更新し、成功したらバックアップを削除
//   途中で失敗したら、入れたものを消してバックアップを戻す（ロールバック）
// rename は同一ファイルシステム内ではほぼアトミックなので、利用者が中途半端な状態を見る時間を最小化できる。
async function replaceMarketplaceCache(
  name: string,
  source: MarketplaceSource,
  progressMessage: string,
  onProgress?: MarketplaceProgressFn,
): Promise<PluginMarketplace> {
  ensurePluginsDirectoryExists();

  const config = loadKnownMarketplacesConfig();
  const entry = config[name];
  if (!entry) {
    throw new Error(`Marketplace "${name}" not found.`);
  }

  const finalLocation = isMarketplaceCacheLocation(entry.installLocation)
    ? entry.installLocation
    : getSafeMarketplaceInstallLocation(name);
  const nonce = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const tempLocation = join(getMarketplacesDirectory(), `.tmp-replace-${nonce}`);
  const backupLocation = join(
    getMarketplacesDirectory(),
    `.backup-replace-${nonce}`,
  );
  let movedExistingCache = false;
  let installedReplacement = false;

  try {
    onProgress?.(progressMessage);
    const fetched = await fetchMarketplaceFromSource(
      source,
      tempLocation,
      onProgress,
    );
    const marketplace = normalizeMarketplacePluginSources(
      fetched,
      finalLocation,
    );

    await mkdir(dirname(finalLocation), { recursive: true });
    if (existsSync(finalLocation)) {
      await rename(finalLocation, backupLocation);
      movedExistingCache = true;
    }
    await rename(tempLocation, finalLocation);
    installedReplacement = true;

    // 【補足】保存に失敗した場合に entry を元に戻せるよう、変更前の値を浅いコピーで保持しておく。
    const previousEntry = { ...entry };
    entry.source = source;
    entry.installLocation = finalLocation;
    entry.lastUpdated = new Date().toISOString();
    try {
      // Keep the shared config object so concurrent refreshes of different
      // marketplaces cannot overwrite one another's persisted timestamps or
      // cache-location migrations.
      // 【訳】共有の config オブジェクトをそのまま使う。これにより、別々のマーケットプレイスを同時に refresh しても、
      // 保存される更新日時やキャッシュ位置の移行を互いに上書きし合わない。
      saveKnownMarketplacesConfig(config);
    } catch (error) {
      Object.assign(entry, previousEntry);
      throw error;
    }
    marketplaceCache.set(name, marketplace);

    if (movedExistingCache) {
      try {
        await rm(backupLocation, { recursive: true, force: true });
      } catch (error) {
        runLogger.warn(
          `[Marketplace] Failed to remove replacement backup for "${name}": ${error}`,
        );
      }
    }

    return marketplace;
  } catch (error) {
    // 【補足】ロールバック: 入れた新しい内容を消し、退避したバックアップを戻し、一時ディレクトリを消す。
    try {
      if (installedReplacement && existsSync(finalLocation)) {
        await rm(finalLocation, { recursive: true, force: true });
      }
      if (movedExistingCache && existsSync(backupLocation)) {
        await rename(backupLocation, finalLocation);
      }
      if (existsSync(tempLocation)) {
        await rm(tempLocation, { recursive: true, force: true });
      }
    } catch (rollbackError) {
      runLogger.warn(
        `[Marketplace] Failed to roll back source replacement for "${name}": ${rollbackError}`,
      );
    }
    throw error;
  }
}

/**
 * Refresh all known marketplaces.
 *
 * 日本語
 * 既知のすべてのマーケットプレイスを再取得する。
 * 【補足】Promise.allSettled で並行実行し、成功した名前の一覧と、失敗した名前とエラーメッセージの一覧を返す。
 * 1 つ失敗しても他は続行する。
 */
export async function refreshAllMarketplaces(
  onProgress?: MarketplaceProgressFn,
): Promise<{
  refreshed: string[];
  errors: Array<{ name: string; error: string }>;
}> {
  const config = loadKnownMarketplacesConfig();
  const names = Object.keys(config);

  const results = await Promise.allSettled(
    names.map((name) => refreshMarketplace(name, onProgress)),
  );

  const refreshed: string[] = [];
  const errors: Array<{ name: string; error: string }> = [];
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.status === 'fulfilled') {
      refreshed.push(names[i]);
    } else {
      errors.push({
        name: names[i],
        error:
          result.reason instanceof Error
            ? result.reason.message
            : String(result.reason),
      });
    }
  }

  return { refreshed, errors };
}

/**
 * Set auto-update flag for a marketplace.
 *
 * 日本語
 * マーケットプレイスの自動更新フラグを設定する。
 */
export function setMarketplaceAutoUpdate(
  name: string,
  autoUpdate: boolean,
): void {
  const config = loadKnownMarketplacesConfig();
  const entry = config[name];
  if (!entry) {
    throw new Error(`Marketplace "${name}" not found.`);
  }
  entry.autoUpdate = autoUpdate;
  saveKnownMarketplacesConfig(config);
}

/**
 * List all known marketplace names.
 *
 * 日本語
 * 既知のマーケットプレイス名をすべて列挙する。
 */
export function listKnownMarketplaces(): string[] {
  return Object.keys(loadKnownMarketplacesConfig());
}

// ---------------------------------------------------------------------------
// Plugin lookup across marketplaces
// ---------------------------------------------------------------------------
// マーケットプレイス横断のプラグイン検索

/**
 * Look up a plugin by its identifier across all known marketplaces.
 *
 * If the identifier includes a marketplace (name@marketplace), only
 * that marketplace is searched. Otherwise, all marketplaces are checked
 * and the first match wins.
 *
 * 日本語
 * 既知のすべてのマーケットプレイスから、識別子でプラグインを検索する。
 *
 * 識別子にマーケットプレイスが含まれる（name@marketplace）場合は、そのマーケットプレイスだけを探す。
 * そうでなければすべてのマーケットプレイスを調べ、最初に見つかったものを採用する。
 * 【補足】getMarketplace を使うので、ディスクキャッシュが無ければネットワーク取得が発生し得る。
 */
export async function getPluginById(
  pluginId: string,
): Promise<PluginLookupResult | null> {
  const { name, marketplace: specifiedMarketplace } =
    parsePluginIdentifier(pluginId);

  if (specifiedMarketplace) {
    const mp = await getMarketplace(specifiedMarketplace);
    if (!mp) return null;
    const config = loadKnownMarketplacesConfig();
    const entry = mp.plugins.find((p) => p.name === name);
    if (!entry) return null;
    return {
      entry,
      marketplaceName: specifiedMarketplace,
      marketplaceSource: config[specifiedMarketplace].source,
      marketplaceInstallLocation:
        config[specifiedMarketplace].installLocation,
    };
  }

  // Search all marketplaces （すべてのマーケットプレイスを検索する）
  const config = loadKnownMarketplacesConfig();
  for (const [mpName, mpConfig] of Object.entries(config)) {
    const mp = await getMarketplace(mpName);
    if (!mp) continue;
    const entry = mp.plugins.find((p) => p.name === name);
    if (entry) {
      return {
        entry,
        marketplaceName: mpName,
        marketplaceSource: mpConfig.source,
        marketplaceInstallLocation: mpConfig.installLocation,
      };
    }
  }

  return null;
}

/**
 * Look up a plugin using cache-only marketplace data (no network).
 *
 * 日本語
 * キャッシュ済みのマーケットプレイスデータだけを使ってプラグインを検索する（ネットワークは使わない）。
 * 【補足】getPluginById の getMarketplace を getMarketplaceCacheOnly に置き換えただけの版。
 */
export async function getPluginByIdCacheOnly(
  pluginId: string,
): Promise<PluginLookupResult | null> {
  const { name, marketplace: specifiedMarketplace } =
    parsePluginIdentifier(pluginId);

  if (specifiedMarketplace) {
    const mp = await getMarketplaceCacheOnly(specifiedMarketplace);
    if (!mp) return null;
    const config = loadKnownMarketplacesConfig();
    const entry = mp.plugins.find((p) => p.name === name);
    if (!entry) return null;
    return {
      entry,
      marketplaceName: specifiedMarketplace,
      marketplaceSource: config[specifiedMarketplace].source,
      marketplaceInstallLocation:
        config[specifiedMarketplace].installLocation,
    };
  }

  const config = loadKnownMarketplacesConfig();
  for (const [mpName, mpConfig] of Object.entries(config)) {
    const mp = await getMarketplaceCacheOnly(mpName);
    if (!mp) continue;
    const entry = mp.plugins.find((p) => p.name === name);
    if (entry) {
      return {
        entry,
        marketplaceName: mpName,
        marketplaceSource: mpConfig.source,
        marketplaceInstallLocation: mpConfig.installLocation,
      };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Source fetching (git, url, file, directory)
// ---------------------------------------------------------------------------
// 取得元からの取得（git、url、file、directory）

/**
 * Fetch a marketplace manifest from its source and save to disk.
 *
 * 日本語
 * 取得元からマーケットプレイスのマニフェストを取得し、ディスクに保存する。
 * 【補足】source.source（取得元の種類）で分岐する。`source` は判別可能なユニオン型なので、各 case の中では
 * その種類固有のフィールド（repo や url など）に型安全にアクセスできる。npm は未実装。
 */
async function fetchMarketplaceFromSource(
  source: MarketplaceSource,
  installLocation: string,
  onProgress?: MarketplaceProgressFn,
): Promise<PluginMarketplace> {
  switch (source.source) {
    case 'github':
      return fetchFromGithub(source, installLocation, onProgress);
    case 'git':
      return fetchFromGit(source, installLocation, onProgress);
    case 'url':
      return fetchFromUrl(source, installLocation, onProgress);
    case 'file':
      return fetchFromFile(source, installLocation);
    case 'directory':
      return fetchFromDirectory(source, installLocation);
    case 'npm':
      throw new Error('NPM marketplace source is not yet implemented.');
    default:
      throw new Error(
        `Unsupported marketplace source type: ${(source as { source: string }).source}`,
      );
  }
}

/**
 * Load a marketplace manifest from disk cache.
 *
 * 日本語
 * ディスクキャッシュからマーケットプレイスのマニフェストを読み込む。
 * 【補足】候補パスを順に試し、最初に読めて検証に通ったものを返す。どれも駄目なら null。
 */
async function loadMarketplaceFromDisk(
  installLocation: string,
): Promise<PluginMarketplace | null> {
  // Try marketplace.json in standard locations (most specific first)
  // 【訳】標準の場所にある marketplace.json を試す（より具体的なものから順に）。
  // 【補足】BRAND_PLUGIN_META_DIR は Qwen 用のメタディレクトリ（既定は .qwen-plugin。環境変数で上書き可能）、.claude-plugin は Claude Code 互換。
  for (const candidate of [
    join(installLocation, BRAND_PLUGIN_META_DIR, 'marketplace.json'),
    join(installLocation, '.claude-plugin', 'marketplace.json'),
    join(installLocation, 'marketplace.json'), // root fallback （ルート直下へのフォールバック）
    installLocation, // the path itself might be a JSON file (URL sources) （パス自体が JSON ファイルの場合がある（URL 取得元））
  ]) {
    try {
      const raw = await readFile(candidate, 'utf-8');
      const marketplace = parseMarketplaceManifest(raw, candidate);
      return normalizeMarketplacePluginSources(marketplace, installLocation);
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Parse and validate a marketplace manifest.
 *
 * 日本語
 * マーケットプレイスのマニフェストを解析し、検証する。
 * 【補足】JSON 構文エラーとスキーマ（zod の PluginMarketplaceSchema）違反を、取得元を含む分かりやすいエラーにして投げる。
 */
function parseMarketplaceManifest(
  raw: string,
  source: string,
): PluginMarketplace {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    throw new Error(
      `Invalid JSON in marketplace manifest (${source}): ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  const result = PluginMarketplaceSchema.safeParse(json);
  if (!result.success) {
    throw new Error(
      `Invalid marketplace manifest (${source}): ${formatZodIssues(result.error)}`,
    );
  }

  return result.data as PluginMarketplace;
}

/**
 * Resolve each plugin entry's relative ("./…") source against the
 * marketplace's install location.
 *
 * A relative plugin source is only meaningful relative to the marketplace
 * root (its `installLocation`). Historically every consumer that fetched a
 * plugin (install, update, headless startup install) had to re-derive that
 * location and pass it down, and paths that forgot to — notably
 * `/plugins update` — failed with "Cannot resolve relative source ... without
 * marketplace install location".
 *
 * We fix this at the root by normalizing sources to absolute paths at the
 * single point where a marketplace object is materialized with its final
 * `installLocation`. Downstream consumers then never observe an unresolved
 * relative source. Object (non-string) sources and already-absolute paths are
 * returned unchanged.
 *
 * 日本語
 * 各プラグインエントリの相対パス（"./…"）の取得元を、マーケットプレイスの展開先を基準に解決する。
 *
 * 相対パスのプラグイン取得元は、マーケットプレイスのルート（その `installLocation`）からの相対としてしか
 * 意味を持たない。以前は、プラグインを取得する利用者（install、update、ヘッドレス起動時のインストール）が
 * それぞれその場所を導き直して渡す必要があり、渡し忘れた経路 — 特に `/plugins update` — は
 * "Cannot resolve relative source ... without marketplace install location" で失敗していた。
 *
 * そこで根本対策として、マーケットプレイスオブジェクトが最終的な `installLocation` と共に実体化される
 * 唯一の地点で、取得元を絶対パスに正規化する。これにより下流の利用者が未解決の相対パスを目にすることはない。
 * オブジェクト形式（文字列でない）の取得元や、すでに絶対パスのものはそのまま返す。
 * 【補足】変更が無ければ元のオブジェクトをそのまま返し、変更があれば新しいオブジェクトを作る（元は書き換えない、イミュータブルな更新）。
 */
function normalizeMarketplacePluginSources(
  marketplace: PluginMarketplace,
  installLocation: string,
): PluginMarketplace {
  let changed = false;
  const plugins = marketplace.plugins.map((entry) => {
    const { source } = entry;
    if (typeof source !== 'string' || !source.startsWith('./')) {
      return entry;
    }
    changed = true;
    return { ...entry, source: resolve(installLocation, source) };
  });

  return changed ? { ...marketplace, plugins } : marketplace;
}

// ---------------------------------------------------------------------------
// Source-specific fetch implementations
// ---------------------------------------------------------------------------
// 取得元の種類ごとの取得処理の実装

// 【補足】GitHub リポジトリ（"owner/repo"）を浅い clone で取得し、マニフェストを読む。
// `Extract<MarketplaceSource, { source: 'github' }>` はユニオン型から source が 'github' の型だけを取り出す型操作。
async function fetchFromGithub(
  source: Extract<MarketplaceSource, { source: 'github' }>,
  installLocation: string,
  onProgress?: MarketplaceProgressFn,
): Promise<PluginMarketplace> {
  const { repo, ref, path: subPath } = source;

  // Try SSH first, fall back to HTTPS
  // 【訳】まず SSH を試し、駄目なら HTTPS にフォールバックする。
  // 【補足】SSH 鍵が設定されていれば非公開リポジトリも取得でき、無ければ HTTPS（公開リポジトリ・資格情報ヘルパー）で取得する。
  const sshUrl = `git@github.com:${repo}.git`;
  const httpsUrl = `https://github.com/${repo}.git`;

  try {
    onProgress?.(`Cloning ${repo} via SSH...`);
    await gitClone(sshUrl, installLocation, ref, source.sparsePaths);
  } catch {
    onProgress?.(`SSH failed, trying HTTPS...`);
    await gitClone(httpsUrl, installLocation, ref, source.sparsePaths);
  }

  const manifestPath = subPath
    ? await resolveSubPathManifestPath(installLocation, subPath)
    : await resolveMarketplaceManifestPath(installLocation);

  const raw = await readFile(manifestPath, 'utf-8');
  return parseMarketplaceManifest(raw, manifestPath);
}

// 【補足】任意の git URL を clone して取得する。path があればリポジトリ内のサブパスからマニフェストを探す。
async function fetchFromGit(
  source: Extract<MarketplaceSource, { source: 'git' }>,
  installLocation: string,
  onProgress?: MarketplaceProgressFn,
): Promise<PluginMarketplace> {
  const { url, ref, path: subPath } = source;

  onProgress?.(`Cloning ${url}...`);
  await gitClone(url, installLocation, ref, source.sparsePaths);

  const manifestPath = subPath
    ? await resolveSubPathManifestPath(installLocation, subPath)
    : await resolveMarketplaceManifestPath(installLocation);

  const raw = await readFile(manifestPath, 'utf-8');
  return parseMarketplaceManifest(raw, manifestPath);
}

// 【補足】HTTP(S) で marketplace.json を直接ダウンロードする。source.headers で認証ヘッダー等を追加できる。
// unmanagedRequest（utils/fetch.ts）に全体タイムアウトと、本文受信が 30 秒止まった場合のタイムアウトを指定する。
async function fetchFromUrl(
  source: Extract<MarketplaceSource, { source: 'url' }>,
  installLocation: string,
  onProgress?: MarketplaceProgressFn,
): Promise<PluginMarketplace> {
  onProgress?.(`Fetching ${source.url}...`);

  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(source.headers ?? {}),
  };

  const response = await unmanagedRequest(source.url, { headers }, {
    timeoutMs: GIT_TIMEOUT_MS,
    bodyIdleTimeoutMs: 30_000,
  });
  if (!response.ok) {
    throw new Error(
      `HTTP ${response.status} fetching marketplace from ${source.url}`,
    );
  }

  const raw = await response.text();
  const marketplace = parseMarketplaceManifest(raw, source.url);

  // Cache to disk （ディスクにキャッシュする）
  const targetPath = installLocation.endsWith('.json')
    ? installLocation
    : join(installLocation, 'marketplace.json');
  await mkdir(dirname(targetPath), { recursive: true });
  await writeFile(targetPath, raw, 'utf-8');

  return marketplace;
}

// 【補足】ローカルの marketplace.json ファイルを読み、キャッシュ位置へコピーする。
async function fetchFromFile(
  source: Extract<MarketplaceSource, { source: 'file' }>,
  installLocation: string,
): Promise<PluginMarketplace> {
  const absolutePath = resolve(source.path);
  const raw = await readFile(absolutePath, 'utf-8');
  const marketplace = parseMarketplaceManifest(raw, absolutePath);

  // Copy to cache location （キャッシュ位置へコピーする）
  const targetPath = installLocation.endsWith('.json')
    ? installLocation
    : join(installLocation, 'marketplace.json');
  await mkdir(dirname(targetPath), { recursive: true });
  await writeFile(targetPath, raw, 'utf-8');

  return marketplace;
}

// 【補足】ローカルディレクトリのマーケットプレイスを読み、ディレクトリ全体をキャッシュ位置へコピーする
// （相対パスのプラグイン取得元をキャッシュから解決できるようにするため）。
async function fetchFromDirectory(
  source: Extract<MarketplaceSource, { source: 'directory' }>,
  installLocation: string,
): Promise<PluginMarketplace> {
  const absolutePath = resolve(source.path);
  const manifestPath = await resolveMarketplaceManifestPath(absolutePath);
  const raw = await readFile(manifestPath, 'utf-8');
  const marketplace = parseMarketplaceManifest(raw, manifestPath);

  if (absolutePath !== installLocation) {
    await mkdir(dirname(installLocation), { recursive: true });
    try {
      await rm(installLocation, { recursive: true, force: true });
    } catch {
      /* ok if doesn't exist （存在しなくても問題ない） */
    }
    await copyPluginTree(absolutePath, installLocation);
  }

  return marketplace;
}

// ---------------------------------------------------------------------------
// Marketplace manifest path resolution
// ---------------------------------------------------------------------------
// マーケットプレイスのマニフェストパスの解決

/**
 * Resolve a marketplace manifest path when a sub-path is explicitly provided.
 *
 * Three-stage resolution:
 * 1. If subPath ends in `.json` → treat as direct file path
 * 2. If subPath resolves to an existing file → use it directly
 * 3. Otherwise treat subPath as a directory and delegate to
 *    resolveMarketplaceManifestPath for convention-based discovery
 *
 * 日本語
 * サブパスが明示的に指定された場合に、マーケットプレイスのマニフェストのパスを解決する。
 *
 * 3 段階の解決:
 * 1. subPath が `.json` で終わる → ファイルへの直接パスとして扱う
 * 2. subPath が既存のファイルを指す → それをそのまま使う
 * 3. それ以外は subPath をディレクトリとして扱い、規約ベースの探索を resolveMarketplaceManifestPath に任せる
 */
export async function resolveSubPathManifestPath(
  installLocation: string,
  subPath: string,
): Promise<string> {
  const direct = join(installLocation, subPath);

  if (subPath.toLowerCase().endsWith('.json')) {
    return direct;
  }

  try {
    const s = await stat(direct);
    if (s.isFile()) return direct;
  } catch {
    /* fall through to directory resolution （ディレクトリとしての解決へ進む） */
  }

  return resolveMarketplaceManifestPath(direct);
}

/**
 * Resolve the marketplace.json path within a cloned/cached directory.
 * Checks the current brand, compatibility directories, then the root.
 *
 * 日本語
 * clone / キャッシュしたディレクトリ内の marketplace.json のパスを解決する。
 * 現在のブランドのディレクトリ、互換用ディレクトリ、ルートの順に確認する。
 */
async function resolveMarketplaceManifestPath(
  installLocation: string,
): Promise<string> {
  const candidates = [
    join(installLocation, BRAND_PLUGIN_META_DIR, 'marketplace.json'),
    join(installLocation, '.claude-plugin', 'marketplace.json'),
    join(installLocation, 'marketplace.json'),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  // Default to the current brand's path (will produce a clear error on read).
  // 【訳】既定は現在のブランドのパス（読み込み時に分かりやすいエラーになる）。
  return join(installLocation, BRAND_PLUGIN_META_DIR, 'marketplace.json');
}

// ---------------------------------------------------------------------------
// Git helpers
// ---------------------------------------------------------------------------
// Git ヘルパー

/**
 * Clone a git repository to a target path.
 *
 * 日本語
 * git リポジトリを対象パスへ clone する。
 * 【補足】`--depth 1`（履歴を 1 コミット分だけ取得する浅い clone）で高速化する。sparsePaths 指定時は
 * `--filter=blob:none --sparse` で必要なファイルだけ取得し、その後 sparse-checkout で対象パスを設定する。
 * ref 指定時はそのブランチ/タグを取得する。失敗時は中途半端な clone を削除し、タイムアウトなら分かりやすいエラーに変換する。
 */
async function gitClone(
  url: string,
  targetPath: string,
  ref?: string,
  sparsePaths?: string[],
): Promise<void> {
  // Remove existing directory if present
  // 【訳】既存のディレクトリがあれば削除する。
  if (existsSync(targetPath)) {
    await rm(targetPath, { recursive: true, force: true });
  }

  await mkdir(dirname(targetPath), { recursive: true });

  const args = ['clone', '--depth', '1'];
  if (sparsePaths && sparsePaths.length > 0) {
    args.push('--filter=blob:none', '--sparse');
  }
  if (ref) {
    args.push('--branch', ref);
  }
  args.push(url, targetPath);

  try {
    await execPluginGit(args, {
      timeout: GIT_TIMEOUT_MS,
    });
    if (sparsePaths && sparsePaths.length > 0) {
      await execPluginGit(['sparse-checkout', 'set', ...sparsePaths], {
        cwd: targetPath,
        timeout: GIT_TIMEOUT_MS,
      });
    }
  } catch (error) {
    // Clean up partial clone
    // 【訳】途中まで clone されたものを片付ける。
    try {
      await rm(targetPath, { recursive: true, force: true });
    } catch {
      /* best effort （ベストエフォート） */
    }
    if (isExecTimeoutError(error)) {
      throw marketplaceGitTimeoutError('clone', url);
    }
    throw error;
  }
}
