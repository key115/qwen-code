/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 旧バージョンの CLI が残した「ソース形式のマーケットプレイス名」を
// 正式名（canonical name）に移行する低レベル処理群。
// 背景: 昔の `marketplace add` は `owner/repo` のような取得元（ソース）文字列をそのままマーケットプレイスのキーにしていた。
// 現在はマーケットプレイスのマニフェスト（marketplace.json）に書かれた `name` を正式なキーとする。
// 例: キー "acme/plugins" → "acme-plugins"、プラグイン ID "foo@acme/plugins" → "foo@acme-plugins"
// 移行は 3 段階で、management/migrateLegacyPluginIdentities.ts の migrateLegacyPluginIdentities() が順番に呼ぶ:
//   1. discoverLegacyMarketplaceAliases: 旧キー → 正式名の対応表（alias）を見つける
//   2. migrateInstalledPluginIds: installed_plugins_v2.json 内のプラグイン ID を書き換える
//   （その間に呼び出し側で settings 内の参照も書き換える）
//   3. commitLegacyMarketplaceAliases: known_marketplaces.json のキーを最後に書き換える
// 3 を最後にすることで、途中で失敗しても次回起動時に 1 から再発見・再試行できる（冪等で再開可能な移行）。

import { readFileSync } from 'node:fs';

import {
  getInstalledPluginsV2Path,
  getKnownMarketplacesPath,
} from './pluginDirectories.js';
import {
  invalidateInstalledPluginsCache,
  loadInstalledPluginsFromDisk,
} from './management/installedPluginsManager.js';
import {
  clearMarketplacesCache,
  getMarketplaceCacheOnly,
  loadKnownMarketplacesConfig,
  saveKnownMarketplacesConfig,
  type KnownMarketplace,
} from './management/marketplaceManager.js';
import { buildPluginId, parsePluginIdentifier } from './pluginIdentifier.js';
import { MarketplaceNameSchema } from './schemas.js';
import { writeFileSyncAtomic } from '../utils/fileWriteUtils.js';
import { runLogger } from '../utils/runLogger.js';
import {
  logPluginStateReadFailure,
  pluginStateWriteDiagnostics,
} from './management/pluginStateDiagnostics.js';

// 【補足】旧マーケットプレイス名 → 正式マーケットプレイス名 の対応表。
export type LegacyMarketplaceAliases = Record<string, string>;

// 【補足】移行結果。changed: 実際にファイルを書き換えたか / success: 移行が失敗なく完了したか。
export interface LegacyIdentityMigrationResult {
  changed: boolean;
  success: boolean;
}

/**
 * Discover source-like marketplace keys left by old CLI add flows.
 *
 * Discovery is cache-only and conservative: only slash-containing keys whose
 * cached manifest declares a valid canonical name are considered. If the
 * manifest is temporarily unavailable, the old state is left untouched so a
 * later startup can retry.
 *
 * 日本語
 * 旧 CLI の追加処理（add フロー）が残した、ソース文字列のようなマーケットプレイスキーを発見する。
 *
 * 発見処理はキャッシュのみを見て、保守的に判定する: スラッシュを含むキーのうち、キャッシュ済みの
 * マニフェストが有効な正式名を宣言しているものだけを対象にする。マニフェストが一時的に取得できない
 * 場合は古い状態に手を付けず、後の起動時に再試行できるようにする。
 * 【補足】判定手順（キーごと）:
 *   1. `/` を含まないキー、またはすでに有効なマーケットプレイス名のキーはスキップ
 *   2. キャッシュからマニフェストを読み、`name` が有効かつ旧キーと異なるか確認
 *   3. 正式名のエントリがすでに存在し、しかも取得元（source）が異なるなら衝突として警告しスキップ
 *   4. 問題なければ aliases[旧キー] = 正式名 として登録
 * ネットワークアクセスはしない（getMarketplaceCacheOnly）ので起動を遅くしない。
 */
export async function discoverLegacyMarketplaceAliases(): Promise<LegacyMarketplaceAliases> {
  const config = loadKnownMarketplacesConfig();
  const aliases: LegacyMarketplaceAliases = {};

  for (const [legacyName, entry] of Object.entries(config)) {
    if (!legacyName.includes('/')) continue;
    if (MarketplaceNameSchema.safeParse(legacyName).success) continue;

    try {
      const marketplace = await getMarketplaceCacheOnly(legacyName);
      const canonicalName = marketplace?.name;
      if (
        !canonicalName ||
        canonicalName === legacyName ||
        !MarketplaceNameSchema.safeParse(canonicalName).success
      ) {
        continue;
      }

      const canonicalEntry = config[canonicalName];
      if (
        canonicalEntry &&
        !marketplaceSourcesEqual(canonicalEntry, entry)
      ) {
        runLogger.warn(
          `[PluginMigration] Cannot normalize marketplace "${legacyName}" to "${canonicalName}": canonical name already uses a different source`,
        );
        continue;
      }

      aliases[legacyName] = canonicalName;
    } catch (error) {
      runLogger.debug(
        `[PluginMigration] Cannot inspect legacy marketplace "${legacyName}" yet: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return aliases;
}

/**
 * Rewrite installed V2 plugin IDs from legacy marketplace aliases to their
 * canonical manifest names. The raw object is preserved so unrelated malformed
 * or sibling-owned entries are never deleted as a side effect of this repair.
 *
 * 日本語
 * インストール済み（V2 形式）のプラグイン ID を、旧マーケットプレイスのエイリアスから正式なマニフェスト名へ
 * 書き換える。生の JSON オブジェクトをそのまま保持して書き換えるので、無関係な不正エントリや
 * 他（兄弟プロセス等）が所有するエントリが、この修復の副作用として削除されることはない。
 * 【補足】型付きの読み込み関数（loadInstalledPluginsFromDisk）を通すとスキーマに合わないエントリが落ちてしまうため、
 * あえて readFileSync + JSON.parse で生データを直接扱っている。
 * 書き込みは writeFileSyncAtomic（一時ファイルに書いてからリネーム）で、途中クラッシュでもファイルが壊れない。
 */
export function migrateInstalledPluginIds(
  aliases: LegacyMarketplaceAliases,
): LegacyIdentityMigrationResult {
  if (Object.keys(aliases).length === 0) {
    return { changed: false, success: true };
  }

  const filePath = getInstalledPluginsV2Path();
  let json: unknown;
  let raw: string | undefined;
  try {
    raw = readFileSync(filePath, 'utf-8');
    json = JSON.parse(raw);
  } catch (error) {
    // 【補足】ENOENT（ファイルが存在しない）以外の読み込み・パース失敗は、データを壊さないよう移行を中止する。
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logPluginStateReadFailure(
        filePath,
        raw,
        (error as NodeJS.ErrnoException).code ??
          (raw === undefined ? 'UNKNOWN' : 'JSON_INVALID'),
      );
      runLogger.warn(
        `[PluginMigration] Cannot read installed plugin state: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { changed: false, success: false };
    }

    // Preserve the existing one-time migration from the legacy shared file.
    // It may materialize installed_plugins_v2.json for us.
    // 【訳】旧来の共有ファイルからの既存の 1 回限りの移行処理は維持する。
    // その処理が installed_plugins_v2.json を作ってくれる場合がある。
    // 【補足】V2 ファイルが無い場合、キャッシュを破棄して loadInstalledPluginsFromDisk() を呼ぶと、
    // 旧形式ファイルからの移行で V2 ファイルが生成されることがある。その後もう一度読み直す。
    invalidateInstalledPluginsCache();
    loadInstalledPluginsFromDisk();
    try {
      raw = undefined;
      raw = readFileSync(filePath, 'utf-8');
      json = JSON.parse(raw);
    } catch (retryError) {
      if ((retryError as NodeJS.ErrnoException).code === 'ENOENT') {
        return { changed: false, success: true };
      }
      logPluginStateReadFailure(
        filePath,
        raw,
        (retryError as NodeJS.ErrnoException).code ??
          (raw === undefined ? 'UNKNOWN' : 'JSON_INVALID'),
      );
      runLogger.warn(
        `[PluginMigration] Cannot read migrated plugin state: ${retryError instanceof Error ? retryError.message : String(retryError)}`,
      );
      return { changed: false, success: false };
    }
  }

  // 【補足】V2 形式（{ version: 2, plugins: { [pluginId]: エントリ配列 } }）であることを確認する。
  // 想定外の形なら書き換えずに失敗として返す。
  const root = json as { version?: unknown; plugins?: unknown } | null;
  if (
    !root ||
    typeof root !== 'object' ||
    root.version !== 2 ||
    !root.plugins ||
    typeof root.plugins !== 'object' ||
    Array.isArray(root.plugins)
  ) {
    runLogger.warn(
      `[PluginMigration] Cannot normalize plugin IDs because ${filePath} is not a V2 state`,
    );
    return { changed: false, success: false };
  }

  const plugins = root.plugins as Record<string, unknown>;
  let changed = false;

  // 【補足】各プラグイン ID "name@marketplace" を分解し、marketplace が旧名なら正式名の ID に付け替える。
  // 正式名側にすでにエントリがあれば mergeInstallationEntries で統合する。
  for (const pluginId of Object.keys(plugins)) {
    const { name, marketplace } = parsePluginIdentifier(pluginId);
    if (!marketplace) continue;
    const canonicalMarketplace = aliases[marketplace];
    if (!canonicalMarketplace) continue;

    const legacyEntries = plugins[pluginId];
    if (!Array.isArray(legacyEntries)) {
      runLogger.warn(
        `[PluginMigration] Cannot normalize installed plugin "${pluginId}": installation entries are not an array`,
      );
      return { changed: false, success: false };
    }

    const canonicalId = buildPluginId(name, canonicalMarketplace);
    const canonicalEntries = plugins[canonicalId];
    if (canonicalEntries !== undefined && !Array.isArray(canonicalEntries)) {
      runLogger.warn(
        `[PluginMigration] Cannot merge installed plugin "${pluginId}" into "${canonicalId}": canonical entries are not an array`,
      );
      return { changed: false, success: false };
    }

    plugins[canonicalId] = mergeInstallationEntries(
      legacyEntries,
      canonicalEntries ?? [],
    );
    delete plugins[pluginId];
    changed = true;
  }

  if (!changed) return { changed: false, success: true };

  try {
    writeFileSyncAtomic(filePath, JSON.stringify(json, null, 2), {
      encoding: 'utf8',
      onDiagnostic: pluginStateWriteDiagnostics('identity-migration'),
    });
    invalidateInstalledPluginsCache();
    return { changed: true, success: true };
  } catch (error) {
    runLogger.warn(
      `[PluginMigration] Failed to save normalized plugin IDs: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { changed: false, success: false };
  }
}

/**
 * Commit marketplace key normalization after all dependent state has migrated.
 * Keeping this as the last step makes an interrupted migration discoverable
 * and retryable on the next startup.
 *
 * 日本語
 * 依存するすべての状態の移行が終わった後で、マーケットプレイスキーの正規化を確定（commit）する。
 * これを最後の手順にしておくことで、移行が途中で中断されても次回起動時に再発見・再試行できる。
 * 【補足】known_marketplaces.json の旧キーのエントリを正式名キーへ移す。正式名キーがすでにあり
 * 取得元が同じなら旧キーを消すだけ。取得元が違えば衝突として失敗を返す。
 */
export function commitLegacyMarketplaceAliases(
  aliases: LegacyMarketplaceAliases,
): LegacyIdentityMigrationResult {
  if (Object.keys(aliases).length === 0) {
    return { changed: false, success: true };
  }

  const current = loadKnownMarketplacesConfig();
  const next = { ...current };
  let changed = false;

  for (const [legacyName, canonicalName] of Object.entries(aliases)) {
    const legacyEntry = next[legacyName];
    if (!legacyEntry) continue;

    const canonicalEntry = next[canonicalName];
    if (
      canonicalEntry &&
      !marketplaceSourcesEqual(canonicalEntry, legacyEntry)
    ) {
      runLogger.warn(
        `[PluginMigration] Marketplace "${legacyName}" was not normalized because "${canonicalName}" now uses a different source`,
      );
      return { changed: false, success: false };
    }

    if (!canonicalEntry) next[canonicalName] = legacyEntry;
    delete next[legacyName];
    changed = true;
  }

  if (!changed) return { changed: false, success: true };

  try {
    saveKnownMarketplacesConfig(next);
    clearMarketplacesCache();
    return { changed: true, success: true };
  } catch (error) {
    runLogger.warn(
      `[PluginMigration] Failed to save normalized marketplaces at ${getKnownMarketplacesPath()}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { changed: false, success: false };
  }
}

// 【補足】同じプラグインのインストール記録（旧 ID 側と正式 ID 側）を 1 つの配列に統合する。
// 「同一インストール」の判定は getInstallationIdentity（スコープ + プロジェクトパス）で行う。
function mergeInstallationEntries(
  legacyEntries: unknown[],
  canonicalEntries: unknown[],
): unknown[] {
  const merged = [...legacyEntries];
  const indices = new Map<string, number>();

  for (let i = 0; i < merged.length; i++) {
    const identity = getInstallationIdentity(merged[i]);
    if (identity) indices.set(identity, i);
  }

  // Canonical entries win collisions: they may have been written more
  // recently than the legacy record.
  // 【訳】衝突した場合は正式（canonical）側のエントリを優先する。旧レコードより新しく書かれている可能性があるため。
  for (const entry of canonicalEntries) {
    const identity = getInstallationIdentity(entry);
    const existingIndex = identity ? indices.get(identity) : undefined;
    if (existingIndex === undefined) {
      if (identity) indices.set(identity, merged.length);
      merged.push(entry);
    } else {
      merged[existingIndex] = entry;
    }
  }

  return merged;
}

// 【補足】インストール記録の同一性キーを作る。user/managed スコープはスコープ名のみ、
// project/local スコープはプロジェクトごとに別インストールなので "scope:projectPath" とする。
// 形が不正なエントリは null（同一性判定せず、そのまま残す）。
function getInstallationIdentity(entry: unknown): string | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const record = entry as Record<string, unknown>;
  const scope = record['scope'];
  if (!isString(scope)) return null;
  if (scope === 'project' || scope === 'local') {
    return `${scope}:${String(record['projectPath'] ?? '')}`;
  }
  return scope;
}

// 【補足】戻り値の `value is string` は型ガード（type predicate）。true を返すと呼び出し側で value が string 型として扱われる。
function isString(value: unknown): value is string {
  return typeof value === 'string';
}

// 【補足】2 つのマーケットプレイス設定の取得元（source）が同じかを、キー順に依存しない文字列化で比較する。
function marketplaceSourcesEqual(
  left: KnownMarketplace,
  right: KnownMarketplace,
): boolean {
  return stableStringify(left.source) === stableStringify(right.source);
}

// 【補足】キーをソートして JSON 化する安定版 stringify。JSON.stringify はキーの挿入順に依存するため、
// {a:1,b:2} と {b:2,a:1} を同一とみなすために自前で実装している。undefined の値は無視する。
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
