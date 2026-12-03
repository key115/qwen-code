/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マーケットプレイス情報（known_marketplaces.json と各 marketplace.json）を
// 「ZIP キャッシュ」ディレクトリ（zipCache.ts 参照。共有ボリューム上のプラグインキャッシュ）へ
// 保存・読み出しするアダプター。
// 使い捨てのコンテナ（ephemeral container）ではグローバル設定が毎回消えるため、マーケットプレイスを
// 再クローンせずに使えるよう共有ボリュームへ同期しておく。
// syncMarketplacesToZipCache() は plugins/headlessPluginInstall.ts（ヘッドレス環境での
// プラグインインストール）から呼ばれる。
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { runLogger } from '../utils/runLogger.js';
import { loadKnownMarketplacesConfig } from './management/marketplaceManager.js';
import { BRAND_PLUGIN_META_DIR } from '../config/brand.js';
import {
  KnownMarketplacesFileSchema,
  type KnownMarketplacesFile,
} from './schemas.js';
import {
  atomicWriteToZipCache,
  getMarketplaceJsonRelativePath,
  getPluginZipCachePath,
  getZipCacheKnownMarketplacesPath,
} from './zipCache.js';

// ── Metadata I/O ──
// （メタデータの読み書き）

/**
 * Read known_marketplaces.json from the zip cache.
 * Returns empty object if file doesn't exist, can't be parsed, or fails schema
 * validation (data comes from a shared mounted volume — other containers may write).
 *
 * 日本語
 * ZIP キャッシュから known_marketplaces.json を読む。
 * ファイルが存在しない・パースできない・スキーマ検証に通らない場合は空オブジェクトを返す
 * （データは共有マウントされたボリューム由来で、他のコンテナが書き込む可能性があるため信用しない）。
 */
export async function readZipCacheKnownMarketplaces(): Promise<KnownMarketplacesFile> {
  try {
    const content = await readFile(getZipCacheKnownMarketplacesPath(), 'utf-8');
    const parsed = KnownMarketplacesFileSchema.safeParse(JSON.parse(content));
    if (!parsed.success) {
      runLogger.warn(
        `Invalid known_marketplaces.json in zip cache: ${parsed.error.message}`,
      );
      return {};
    }
    return parsed.data;
  } catch {
    return {};
  }
}
/**
 * Write known_marketplaces.json to the zip cache atomically.
 *
 * 日本語
 * known_marketplaces.json を ZIP キャッシュへアトミック（不可分）に書き込む。
 * 【補足】atomicWriteToZipCache は一時ファイルに書いてから rename するため、
 * 他のコンテナが書きかけのファイルを読むことがない。
 */
export async function writeZipCacheKnownMarketplaces(
  data: KnownMarketplacesFile,
): Promise<void> {
  await atomicWriteToZipCache(
    getZipCacheKnownMarketplacesPath(),
    JSON.stringify(data, null, 2),
  );
}


/**
 * Save a marketplace JSON to the zip cache from its install location.
 *
 * 日本語
 * マーケットプレイスのインストール先からマーケットプレイス JSON を読み、ZIP キャッシュへ保存する。
 * 【補足】ZIP キャッシュが無効（環境変数未設定）なら何もしない。
 */
export async function saveMarketplaceJsonToZipCache(
  marketplaceName: string,
  installLocation: string,
): Promise<void> {
  const zipCachePath = getPluginZipCachePath();
  if (!zipCachePath) {
    return;
  }
  const content = await readMarketplaceJsonContent(installLocation);
  if (content !== null) {
    const relPath = getMarketplaceJsonRelativePath(marketplaceName);
    await atomicWriteToZipCache(join(zipCachePath, relPath), content);
  }
}

/**
 * Read marketplace.json content from a cloned marketplace directory or file.
 * Checks the brand's metadata directory, marketplace.json, and the path itself
 * (for URL sources where installLocation IS the marketplace JSON file).
 *
 * 日本語
 * クローン済みのマーケットプレイスのディレクトリ（またはファイル）から marketplace.json の内容を読む。
 * ブランドのメタデータディレクトリ配下、直下の marketplace.json、そしてパスそのもの
 * （URL ソースの場合は installLocation 自体がマーケットプレイス JSON ファイル）の順に試す。
 */
async function readMarketplaceJsonContent(dir: string): Promise<string | null> {
  const candidates = [
    join(dir, BRAND_PLUGIN_META_DIR, 'marketplace.json'),
    join(dir, 'marketplace.json'),
    dir, // For URL sources, installLocation IS the marketplace JSON file （URL ソースでは installLocation 自体が JSON ファイル）
  ];
  for (const candidate of candidates) {
    try {
      return await readFile(candidate, 'utf-8');
    } catch {
      // ENOENT or EISDIR — try next
      // 存在しない（ENOENT）かディレクトリ（EISDIR）なら次の候補へ
    }
  }
  return null;
}

/**
 * Sync marketplace data to zip cache for offline access.
 * Saves marketplace JSONs and merges with previously cached data
 * so ephemeral containers can access marketplaces without re-cloning.
 *
 * 日本語
 * オフラインでも使えるよう、マーケットプレイスのデータを ZIP キャッシュへ同期する。
 * 各マーケットプレイス JSON を保存し、以前キャッシュされたデータとマージすることで、
 * 使い捨てのコンテナでも再クローンなしにマーケットプレイスへアクセスできるようにする。
 * 【補足】マージはスプレッド構文で「キャッシュ側 → 現在の設定」の順に重ねるので、
 * 同名のマーケットプレイスは現在のローカル設定が優先される。
 */
export async function syncMarketplacesToZipCache(): Promise<void> {
  let knownMarketplaces: Record<string, { installLocation?: string }>;
  try {
    knownMarketplaces = loadKnownMarketplacesConfig();
  } catch {
    // Corrupted config — don't throw during startup paths
    // 設定ファイルが壊れていても、起動処理の途中で例外を投げない
    return;
  }

  // Save marketplace JSONs to zip cache
  // 各マーケットプレイス JSON を ZIP キャッシュへ保存（1 件の失敗で全体を止めない）
  for (const [name, entry] of Object.entries(knownMarketplaces)) {
    if (!entry.installLocation) continue;
    try {
      await saveMarketplaceJsonToZipCache(name, entry.installLocation);
    } catch (error) {
      runLogger.warn(`Failed to save marketplace JSON for ${name}: ${error}`);
    }
  }

  // Merge with previously cached data (ephemeral containers lose global config)
  // 以前キャッシュされたデータとマージする（使い捨てコンテナではグローバル設定が失われるため）
  const zipCacheKnownMarketplaces = await readZipCacheKnownMarketplaces();
  const mergedKnownMarketplaces: KnownMarketplacesFile = {
    ...zipCacheKnownMarketplaces,
    ...(knownMarketplaces as KnownMarketplacesFile),
  };
  await writeZipCacheKnownMarketplaces(mergedKnownMarketplaces);
}
