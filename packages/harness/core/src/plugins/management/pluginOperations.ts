/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import { resolve, basename, dirname, sep } from 'node:path';
import { cp, lstat, realpath, rm, stat } from 'node:fs/promises';

import { loadPluginFromDirectory } from '../pluginLoader.js';
import { getPluginContentValidationError } from '../validation/pluginContentValidation.js';
import {
  getPluginById,
  listKnownMarketplaces,
  type MarketplaceProgressFn,
} from './marketplaceManager.js';
import {
  addPluginInstallation,
  removePluginInstallation,
  getPluginInstallationsFresh,
  type PluginInstallationEntry,
} from './installedPluginsManager.js';
import {
  deletePluginDataDir,
  getVersionedCachePath,
} from '../pluginDirectories.js';
import { markPluginVersionOrphaned } from '../cacheUtils.js';
import { parsePluginIdentifier, buildPluginId } from '../pluginIdentifier.js';
import { cacheAndRegisterPlugin } from './pluginInstallationHelpers.js';
import { findEnabledDependents } from './pluginDependencies.js';
import { getEffectiveBlockedMarketplaces } from '../pluginPolicy.js';
import { runLogger } from '../../utils/runLogger.js';
import { debugLogger } from '../../utils/debugLogger.js';
import type { PluginScope } from '../schemas.js';
import { getPluginErrorMessage } from '../types.js';
import type { LoadedPlugin, PluginError } from '../types.js';
import { isPathContained } from '../../utils/pathContainment.js';

// 【補足】このファイルの役割: プラグインの「インストール / ローカルインストール / アンインストール / 更新」の
// 個々の操作（Op = operation）を実装する。設定ファイル（settings.json の enabledPlugins）は触らず、
// ファイル配置とインストール記録（installed_plugins.json）の更新だけを担当する。
// 有効化などの設定の書き込みは呼び出し側の pluginManager.ts（PluginManager.install 等）が行う。
// 実際の取得・キャッシュ処理は pluginInstallationHelpers.ts の cacheAndRegisterPlugin() に委譲する。
// 失敗は例外ではなく `{ ok: false, error }` の戻り値で返す。

// ---------------------------------------------------------------------------
// Result types
// （結果の型）
// ---------------------------------------------------------------------------

export interface InstallPluginResult {
  ok: true;
  pluginId: string;
  plugin: LoadedPlugin;
  installPath: string;
  marketplace: string;
}

export interface UninstallPluginResult {
  ok: true;
  pluginId: string;
  fullyRemoved: boolean;
  reverseDependents?: string[];
}

export interface UpdatePluginResult {
  ok: true;
  pluginId: string;
  oldPath: string;
  newPath: string;
  version?: string;
}

export interface PluginOperationError {
  ok: false;
  error: PluginError;
}

// ---------------------------------------------------------------------------
// Install
// （インストール）
// ---------------------------------------------------------------------------

/**
 * Install a plugin from a marketplace.
 *
 * Delegates to pluginInstallationHelpers for the actual fetch/cache/register
 * work. This function handles marketplace resolution and policy checks.
 *
 * 日本語
 * マーケットプレイスからプラグインをインストールする。
 *
 * 実際の取得・キャッシュ・登録の作業は pluginInstallationHelpers に委ねる。
 * この関数はマーケットプレイスの解決とポリシーチェックを担当する。
 * 【補足】処理の流れ:
 *   1. 問い合わせ文字列を "name@marketplace" に整え、製品による除外を確認
 *   2. マーケットプレイスが分かっていれば、ブロックリストと既知リスト（strict）を事前に確認
 *   3. マーケットプレイスからプラグインを検索し、正式な ID で再度除外を確認
 *   4. 名前だけの指定でマーケットプレイスが検索で初めて判明した場合は、ここでブロックリストを確認
 *   5. cacheAndRegisterPlugin() で取得・キャッシュ・登録
 *   6. キャッシュからプラグインを読み込み、LoadedPlugin として返す
 * 呼び出し元: pluginManager.ts の installMarketplacePlugin()、pluginDependencies.ts の autoInstallDependencies()。
 */
export async function installPluginOp(
  pluginQuery: string,
  scope: Exclude<PluginScope, 'managed'>,
  options?: {
    /** Check product ownership before and after resolving a marketplace ID. （マーケットプレイス ID の解決前と解決後の両方で、製品が所有（除外）していないかを確認する） */
    getPluginExclusionReason?: (pluginId: string) => string | undefined;
    version?: string;
    marketplace?: string;
    projectPath?: string;
    onProgress?: MarketplaceProgressFn;
    /** Enterprise policy: only allow plugins from known marketplaces （企業ポリシー: 既知のマーケットプレイスのプラグインだけを許可する） */
    strictKnownMarketplaces?: boolean;
    /** Enterprise policy: blocked marketplace names （企業ポリシー: ブロックするマーケットプレイス名） */
    blockedMarketplaces?: string[];
  },
): Promise<InstallPluginResult | PluginOperationError> {
  const { name, marketplace: parsedMarketplace } =
    parsePluginIdentifier(pluginQuery);
  const targetMarketplace = options?.marketplace ?? parsedMarketplace;
  const fullQuery = targetMarketplace
    ? buildPluginId(name, targetMarketplace)
    : name;

  const exclusionReason = options?.getPluginExclusionReason?.(fullQuery);
  if (exclusionReason !== undefined) {
    return {
      ok: false,
      error: {
        type: 'generic-error',
        source: 'install',
        plugin: fullQuery,
        error: exclusionReason,
      },
    };
  }

  // --- Enterprise policy checks ---
  // --- 企業ポリシーのチェック ---
  // 【補足】マーケットプレイス名は大文字小文字を区別せずにブロックリストと比較する（toLowerCase）。
  // エラーには allowedSources（使ってよいマーケットプレイス）を含め、UI で代替案を示せるようにしている。
  if (targetMarketplace) {
    const blocked = new Set(
      getEffectiveBlockedMarketplaces(options?.blockedMarketplaces),
    );
    if (blocked.has(targetMarketplace.toLowerCase())) {
      return {
        ok: false,
        error: {
          type: 'marketplace-blocked-by-policy',
          source: 'install',
          plugin: fullQuery,
          marketplace: targetMarketplace,
          blockedByBlocklist: true,
          allowedSources: listKnownMarketplaces().filter(
            (m) => !blocked.has(m.toLowerCase()),
          ),
        },
      };
    }

    if (options?.strictKnownMarketplaces) {
      const known = new Set(listKnownMarketplaces());
      if (!known.has(targetMarketplace)) {
        return {
          ok: false,
          error: {
            type: 'marketplace-blocked-by-policy',
            source: 'install',
            plugin: fullQuery,
            marketplace: targetMarketplace,
            blockedByBlocklist: false,
            allowedSources: [...known].filter((m) => !blocked.has(m)),
          },
        };
      }
    }
  }

  // 1. Look up plugin in marketplaces
  // 1. マーケットプレイスからプラグインを検索する
  options?.onProgress?.(`Searching for plugin "${fullQuery}"...`);
  const lookup = await getPluginById(fullQuery);

  if (!lookup) {
    return {
      ok: false,
      error: {
        type: 'plugin-not-found',
        source: 'install',
        pluginId: fullQuery,
        marketplace: targetMarketplace ?? 'all',
      },
    };
  }

  const { entry, marketplaceName, marketplaceInstallLocation } = lookup;
  const pluginId = buildPluginId(entry.name, marketplaceName);
  const resolvedExclusionReason = options?.getPluginExclusionReason?.(pluginId);
  if (resolvedExclusionReason !== undefined) {
    return {
      ok: false,
      error: {
        type: 'generic-error',
        source: 'install',
        plugin: pluginId,
        error: resolvedExclusionReason,
      },
    };
  }
  runLogger.log(
    `[installPluginOp] found: pluginId=${pluginId}, marketplace=${marketplaceName}`,
  );

  // Post-lookup policy check (for unqualified queries where marketplace is resolved now)
  // 検索後のポリシーチェック（マーケットプレイスを指定しない問い合わせで、ここで初めてマーケットプレイスが判明した場合）
  if (!targetMarketplace) {
    const blocked = new Set(
      getEffectiveBlockedMarketplaces(options?.blockedMarketplaces),
    );
    if (blocked.has(marketplaceName.toLowerCase())) {
      return {
        ok: false,
        error: {
          type: 'marketplace-blocked-by-policy',
          source: 'install',
          plugin: pluginId,
          marketplace: marketplaceName,
          blockedByBlocklist: true,
          allowedSources: listKnownMarketplaces().filter(
            (m) => !blocked.has(m.toLowerCase()),
          ),
        },
      };
    }
  }

  // 2. Cache and register via shared helpers (handles fetch, validate, version, zip cache)
  // 2. 共通ヘルパーでキャッシュ・登録する（取得、検証、バージョン決定、ZIP キャッシュを担当）
  options?.onProgress?.(`Downloading plugin "${pluginId}"...`);

  // Relative plugin sources are normalized to absolute paths when the
  // marketplace is materialized (see marketplaceManager), so entry.source is
  // already absolute here.
  //
  // 日本語
  // 相対パスのプラグインソースはマーケットプレイスの実体化時に絶対パスへ正規化される（marketplaceManager を参照）。
  // そのため、ここでの entry.source はすでに絶対パスになっている。
  const cacheResult = await cacheAndRegisterPlugin(
    pluginId,
    entry.source,
    scope,
    {
      projectPath: options?.projectPath,
      onProgress: options?.onProgress,
      version: options?.version,
      marketplaceInstallLocation,
    },
  );

  if (!cacheResult.ok) {
    // Only the TUI sees this failure otherwise: the log used to stop at the
    // "found" line above, which is why a failed marketplace install could not
    // be diagnosed from qwen.log at all.
    //
    // 日本語
    // ここでログに残さないと、この失敗は TUI（画面）にしか表示されない。以前はログが上の "found" の行で
    // 止まっていたため、マーケットプレイスからのインストール失敗を qwen.log から全く診断できなかった。
    runLogger.error(
      `[installPluginOp] install failed: pluginId=${pluginId}, error=${getPluginErrorMessage(cacheResult.error)}`,
    );
    return { ok: false, error: cacheResult.error };
  }

  // 3. Load the cached plugin to return full LoadedPlugin
  // 3. キャッシュしたプラグインを読み込み、完全な LoadedPlugin として返す
  const loadResult = await loadPluginFromDirectory(
    cacheResult.installPath,
    marketplaceName,
    marketplaceName,
  );

  if (!loadResult.ok) {
    return { ok: false, error: loadResult.error };
  }

  const plugin = loadResult.plugin;
  plugin.path = cacheResult.installPath;
  plugin.source = marketplaceName;

  return {
    ok: true,
    pluginId,
    plugin,
    installPath: cacheResult.installPath,
    marketplace: marketplaceName,
  };
}

// ---------------------------------------------------------------------------
// Local install helpers
// （ローカルインストールのヘルパー）
// ---------------------------------------------------------------------------

/** Top-level entries that should never be copied from a plugin directory. （プラグインディレクトリから決してコピーしてはいけない、最上位の項目） */
// 【補足】.git や node_modules は巨大で不要、.env 系は API キーなどの秘密情報を含みうるため、キャッシュに複製しない。
const EXCLUDED_TOP_LEVEL = new Set(['.git', 'node_modules', '.env']);
const EXCLUDED_PATTERNS = [/^\.env\./]; // .env.local, .env.production, etc. （.env.local、.env.production など）

// 【補足】既存の利用元のために、検証関数をこのモジュールからも再エクスポートしている。
export { getPluginContentValidationError } from '../validation/pluginContentValidation.js';

/**
 * Derive a plugin name from a directory path using its basename.
 *
 * Strips leading dots and returns the remainder verbatim. The directory passed
 * to a local install is treated as the plugin root, so the name comes straight
 * from its basename. When a manifest is present the loader's manifest.name
 * takes precedence over this value.
 *
 * Returns `undefined` only when the stripped basename is empty.
 *
 * 日本語
 * ディレクトリパスの末尾の名前（basename）からプラグイン名を導出する。
 *
 * 先頭のドットを取り除き、残りをそのまま返す。ローカルインストールに渡されたディレクトリは
 * プラグインのルートとして扱われるため、名前はその basename から直接決まる。
 * マニフェストがある場合は、この値よりローダーが読んだ manifest.name が優先される。
 *
 * ドットを除いた basename が空になる場合（例: ".." や "..."）に限り `undefined` を返す。
 */
function derivePluginNameFromPath(absolutePath: string): string | undefined {
  const stripped = basename(absolutePath).replace(/^\.+/, '');
  if (!stripped) return undefined;
  return stripped;
}

// 【補足】copyAndRegisterLocalPlugin() の引数をまとめたオブジェクト型（引数が多いので名前付きにしている）。
interface LocalInstallArgs {
  sourcePath: string;
  plugin: LoadedPlugin;
  name: string;
  version: string;
  scope: Exclude<PluginScope, 'managed'>;
  projectPath?: string;
}

/**
 * Copy a plugin directory to the versioned cache path and register
 * the installation entry.
 *
 * 日本語
 * プラグインディレクトリをバージョン付きキャッシュパスにコピーし、インストール記録を登録する。
 * 【補足】コピー時の安全対策:
 *   - 同じバージョンへの再インストールでは、古いディレクトリを先に削除してから上書きする
 *   - .git / node_modules / .env 系は除外する（ブロックリスト方式）
 *   - シンボリックリンクはリンク先の中身をコピーする（dereference）が、最上位のリンクについては
 *     (a) リンク先がプラグインのルートの外を指す、または
 *     (b) リンク先が自分の親ディレクトリ（祖先）で、コピーが無限に再帰してしまう
 *     場合はスキップする。悪意のあるプラグインが ~/.ssh などをキャッシュに取り込ませるのを防ぐため。
 * ID は常に "name@local" になる。
 */
async function copyAndRegisterLocalPlugin(
  args: LocalInstallArgs,
): Promise<InstallPluginResult | PluginOperationError> {
  const { sourcePath, plugin, name, version, scope, projectPath } = args;
  const pluginId = buildPluginId(name, 'local');
  const cachePath = getVersionedCachePath('local', name, version);

  try {
    const canonicalSourceRoot = await realpath(sourcePath);
    // A same-version reinstall must replace the old tree rather than merge
    // into it; otherwise commands/hooks removed from the new source survive.
    //
    // 日本語
    // 同じバージョンの再インストールでは、古いツリーにマージするのではなく置き換えなければならない。
    // そうしないと、新しいソースから削除したコマンドや Hook がキャッシュに残り続けてしまう。
    await rm(cachePath, { recursive: true, force: true });
    await cp(sourcePath, cachePath, {
      recursive: true,
      force: true,
      // Dereference symlinks — copy the target content, never the link itself
      // シンボリックリンクを解決する — リンク自体ではなく、リンク先の中身をコピーする
      dereference: true,
      // Blocklist: exclude known harmful entries, allow everything else
      // ブロックリスト方式: 既知の有害な項目を除外し、それ以外はすべて許可する
      // 【補足】filter はコピー対象の各パスについて呼ばれ、false を返すとそのパス（と配下）はコピーされない。
      // rel はソースのルートから見た最上位の項目名（例: "skills/foo.md" なら "skills"）。
      filter: async (srcPath) => {
        if (srcPath === sourcePath) return true;
        const rel = srcPath.slice(sourcePath.length + 1).split(sep)[0];
        if (!rel) return true;
        if (EXCLUDED_TOP_LEVEL.has(rel)) return false;
        if (EXCLUDED_PATTERNS.some((p) => p.test(rel))) return false;
        // With dereference enabled, materialize safe top-level links while
        // preventing the copy from reaching outside or recursing into an
        // ancestor directory.
        //
        // 日本語
        // dereference が有効な状態で、安全な最上位のリンクは中身として実体化しつつ、
        // コピーがプラグインの外に届いたり、祖先ディレクトリへ再帰したりするのを防ぐ。
        // 【補足】realpath() はシンボリックリンクをすべて解決した正規の絶対パスを返す。
        // 正規化した上で isPathContained() により「ルートの内側か」を判定する。
        if (srcPath === `${sourcePath}${sep}${rel}`) {
          try {
            const sourceStat = await lstat(srcPath);
            if (sourceStat.isSymbolicLink()) {
              const canonicalTarget = await realpath(srcPath);
              const targetStat = await stat(srcPath);
              const canonicalParent = await realpath(dirname(srcPath));
              if (
                !isPathContained(canonicalTarget, canonicalSourceRoot) ||
                (targetStat.isDirectory() &&
                  isPathContained(canonicalParent, canonicalTarget))
              ) {
                debugLogger.warn(
                  `[installLocalPluginOp] Skipping unsafe symlink: ${srcPath}`,
                );
                return false;
              }
              debugLogger.debug(
                `[installLocalPluginOp] Materializing contained symlink: ${srcPath}`,
              );
            }
          } catch {
            // If we can't stat it, skip it
            // 情報を取得（stat）できない場合はスキップする（安全側に倒す）
            return false;
          }
        }
        return true;
      },
    });
  } catch (e) {
    return {
      ok: false,
      error: {
        type: 'generic-error',
        source: 'install-local',
        plugin: name,
        error: `Failed to copy plugin to cache: ${e instanceof Error ? e.message : String(e)}`,
      },
    };
  }

  const installEntry: PluginInstallationEntry = {
    scope,
    installPath: cachePath,
    displayName: plugin.displayName,
    version,
    installedAt: new Date().toISOString(),
    projectPath,
  };
  addPluginInstallation(pluginId, installEntry);

  return {
    ok: true,
    pluginId,
    plugin,
    installPath: cachePath,
    marketplace: 'local',
  };
}

/**
 * Install a plugin from a local directory (no marketplace lookup).
 *
 * The path is always treated as the plugin root (it must contain convention
 * dirs/files or a manifest). Version subdirectories are not supported — point
 * the install directly at the directory holding the plugin content.
 *
 * Always registers as `name@local`. The version comes from the manifest's
 * `version` field when present, otherwise falls back to `local`. Completely
 * independent of the marketplace system; marketplace.json (if present) is
 * silently ignored.
 *
 * Copies to cache for consistency with the marketplace install flow.
 *
 * 日本語
 * ローカルディレクトリからプラグインをインストールする（マーケットプレイスの検索は行わない）。
 *
 * パスは常にプラグインのルートとして扱われる（規約どおりのディレクトリ/ファイル、またはマニフェストを
 * 含んでいる必要がある）。バージョンごとのサブディレクトリには対応しない。プラグインの中身を
 * 直接含むディレクトリを指定すること。
 *
 * 常に `name@local` として登録する。バージョンはマニフェストの `version` があればそれを使い、
 * なければ `local` にする。マーケットプレイスの仕組みとは完全に独立しており、
 * marketplace.json があっても黙って無視する。
 *
 * マーケットプレイスからのインストールの流れと揃えるため、キャッシュへコピーする。
 * 【補足】コピーするので、インストール後に元のディレクトリを編集しても反映されない（再インストールが必要）。
 * 呼び出し元: pluginManager.ts の PluginManager.install()（引数がローカルパスに見える場合）。
 */
export async function installLocalPluginOp(
  pluginPath: string,
  scope: Exclude<PluginScope, 'managed'>,
  options?: {
    projectPath?: string;
  },
): Promise<InstallPluginResult | PluginOperationError> {
  const absolutePath = resolve(pluginPath);

  // The plugin loader silently tolerates missing/non-directory paths (needed
  // for --plugin-dir). As an explicit install operation, surface a precise
  // error here instead of falling through to the generic "no plugin content"
  // message.
  //
  // 日本語
  // プラグインローダーは、存在しないパスやディレクトリでないパスを黙って許容する（--plugin-dir のために必要）。
  // 明示的なインストール操作では、汎用的な「プラグインの中身がない」というメッセージに流れるのではなく、
  // ここで正確なエラーを示す。
  let pathStat;
  try {
    pathStat = await stat(absolutePath);
  } catch (err) {
    return {
      ok: false,
      error: {
        type: 'generic-error',
        source: 'install-local',
        plugin: basename(absolutePath),
        error:
          (err as NodeJS.ErrnoException)?.code === 'ENOENT'
            ? `Directory not found: ${absolutePath}`
            : `Cannot access path: ${absolutePath} (${(err as NodeJS.ErrnoException)?.code ?? err})`,
      },
    };
  }
  if (!pathStat.isDirectory()) {
    return {
      ok: false,
      error: {
        type: 'generic-error',
        source: 'install-local',
        plugin: basename(absolutePath),
        error: `Not a directory: ${absolutePath}`,
      },
    };
  }

  // Derive a fallback plugin name from the directory basename. When a manifest
  // is present its name wins (see below); this only matters for manifest-less,
  // convention-only plugins.
  //
  // 日本語
  // ディレクトリの basename から予備のプラグイン名を導出する。マニフェストがあればその名前が優先される（下記参照）。
  // これが意味を持つのは、マニフェストがなく規約（ディレクトリ構成）だけで構成されたプラグインの場合だけ。
  const pluginName = derivePluginNameFromPath(absolutePath);
  if (!pluginName) {
    return {
      ok: false,
      error: {
        type: 'generic-error',
        source: 'install-local',
        plugin: basename(absolutePath),
        error: `Invalid plugin directory name: "${basename(absolutePath)}". The basename cannot be empty after stripping leading dots.`,
      },
    };
  }

  const loadResult = await loadPluginFromDirectory(
    absolutePath,
    'local',
    'local',
  );

  if (!loadResult.ok) {
    return { ok: false, error: loadResult.error };
  }

  // 【補足】読み込めても、スキル・コマンド等の中身が 1 つもないディレクトリはエラーにする
  // （間違ったディレクトリを指定したケースを検出するため）。
  const contentValidationError = getPluginContentValidationError(
    loadResult.plugin,
    absolutePath,
  );
  if (contentValidationError) {
    return {
      ok: false,
      error: {
        type: 'generic-error',
        source: 'install-local',
        plugin: pluginName,
        error: contentValidationError,
      },
    };
  }

  // Manifest is the source of truth for name/version; fall back to the
  // directory basename for the name and 'local' for the version.
  //
  // 日本語
  // 名前とバージョンはマニフェストを正とする。なければ名前はディレクトリの basename、バージョンは 'local' にする。
  return copyAndRegisterLocalPlugin({
    sourcePath: absolutePath,
    plugin: loadResult.plugin,
    name: loadResult.plugin.name || pluginName,
    version: loadResult.plugin.manifest.version ?? 'local',
    scope,
    projectPath: options?.projectPath,
  });
}

// ---------------------------------------------------------------------------
// Uninstall
// （アンインストール）
// ---------------------------------------------------------------------------

/**
 * Uninstall a plugin at a specific scope.
 *
 * If this is the last scope, the cache directory is marked as orphaned
 * and the plugin's data directory is deleted.
 *
 * 日本語
 * 指定したスコープからプラグインをアンインストールする。
 *
 * それが最後のスコープだった場合は、キャッシュディレクトリを孤立（orphaned）としてマークし、
 * プラグインのデータディレクトリを削除する。
 * 【補足】キャッシュはその場で削除せず「孤立」の印を付けるだけ（実行中の別セッションが使っている可能性が
 * あるため、後で安全なタイミングに掃除する設計【推測】）。deleteData: false ならデータは残す。
 * force でなければ、このプラグインに依存する有効なプラグインを reverseDependents として返す
 * （アンインストール自体は止めず、警告に使う）。
 */
export async function uninstallPluginOp(
  pluginId: string,
  scope: Exclude<PluginScope, 'managed'>,
  options?: {
    projectPath?: string;
    deleteData?: boolean;
    loadedPlugins?: LoadedPlugin[];
    force?: boolean;
  },
): Promise<UninstallPluginResult | PluginOperationError> {
  const installations = getPluginInstallationsFresh(pluginId);

  if (installations.length === 0) {
    return {
      ok: false,
      error: {
        type: 'generic-error',
        source: 'uninstall',
        plugin: pluginId,
        error: `Plugin "${pluginId}" is not installed.`,
      },
    };
  }

  // Managed entries are controlled by the organization; users cannot
  // uninstall them.
  // managed（管理者配布）のエントリは組織が管理しており、ユーザーはアンインストールできない。
  if (installations.some((e) => e.scope === 'managed')) {
    return {
      ok: false,
      error: {
        type: 'generic-error',
        source: 'uninstall',
        plugin: pluginId,
        error: `Plugin "${pluginId}" is blocked by enterprise policy and cannot be uninstalled.`,
      },
    };
  }

  // Find installation at the specified scope
  // 指定スコープのインストールを探す
  // 【補足】project/local スコープはプロジェクトごとに別のインストールなので、projectPath も一致させる。
  const scopeEntry = installations.find(
    (e) =>
      e.scope === scope &&
      (scope === 'project' || scope === 'local'
        ? e.projectPath === options?.projectPath
        : true),
  );

  if (!scopeEntry) {
    return {
      ok: false,
      error: {
        type: 'generic-error',
        source: 'uninstall',
        plugin: pluginId,
        error: `Plugin "${pluginId}" is not installed at scope "${scope}".`,
      },
    };
  }

  const reverseDependents =
    options?.loadedPlugins && options.force !== true
      ? findEnabledDependents(pluginId, options.loadedPlugins)
      : [];

  // Remove from installed_plugins.json
  // installed_plugins.json から削除する（戻り値は、全スコープ・全プロジェクトから消えたかどうか）
  const fullyRemoved = removePluginInstallation(
    pluginId,
    scope,
    options?.projectPath,
  );

  // If fully removed, mark cache orphaned and optionally delete data
  // 完全に削除された場合は、キャッシュを孤立としてマークし、必要ならデータも削除する
  if (fullyRemoved) {
    if (scopeEntry.installPath && existsSync(scopeEntry.installPath)) {
      await markPluginVersionOrphaned(scopeEntry.installPath);
    }
    if (options?.deleteData !== false) {
      await deletePluginDataDir(pluginId);
    }
  }

  return {
    ok: true,
    pluginId,
    fullyRemoved,
    reverseDependents:
      reverseDependents.length > 0 ? reverseDependents : undefined,
  };
}

// ---------------------------------------------------------------------------
// Update
// （プラグインの更新）
// ---------------------------------------------------------------------------

/**
 * Update a plugin to the latest version from its marketplace.
 *
 * Delegates to pluginInstallationHelpers for fetch/cache. Handles version
 * tracking and orphaning of old versions.
 *
 * 日本語
 * マーケットプレイスから、プラグインを最新バージョンに更新する。
 *
 * 取得とキャッシュは pluginInstallationHelpers に委ねる。この関数はバージョンの追跡と、
 * 古いバージョンを孤立（orphaned）扱いにする処理を担当する。
 * 【補足】新しいバージョンは別ディレクトリ（バージョン付きパス）に配置され、インストール記録が
 * 新しいパスで上書き登録される。旧パスと新パスが異なる場合だけ、旧パスに孤立の印を付ける。
 * 呼び出し元: PluginManager.update()、pluginAutoUpdate.ts の自動更新（checkAndUpdatePlugin 経由）。
 */
export async function updatePluginOp(
  pluginId: string,
  scope: Exclude<PluginScope, 'managed'>,
  options?: {
    projectPath?: string;
    onProgress?: MarketplaceProgressFn;
  },
): Promise<UpdatePluginResult | PluginOperationError> {
  const installations = getPluginInstallationsFresh(pluginId);
  const scopeEntry = installations.find(
    (e) =>
      e.scope === scope &&
      (scope === 'project' || scope === 'local'
        ? e.projectPath === options?.projectPath
        : true),
  );

  if (!scopeEntry) {
    return {
      ok: false,
      error: {
        type: 'generic-error',
        source: 'update',
        plugin: pluginId,
        error: `Plugin "${pluginId}" is not installed at scope "${scope}".`,
      },
    };
  }

  // Look up latest version
  // 最新バージョンを検索する
  const lookup = await getPluginById(pluginId);
  if (!lookup) {
    return {
      ok: false,
      error: {
        type: 'plugin-not-found',
        source: 'update',
        pluginId,
        marketplace: parsePluginIdentifier(pluginId).marketplace ?? 'all',
      },
    };
  }

  const { entry, marketplaceName, marketplaceInstallLocation } = lookup;
  const resolvedPluginId = buildPluginId(entry.name, marketplaceName);

  // Fetch, validate, cache via shared helpers
  // 共通ヘルパーで取得・検証・キャッシュする
  options?.onProgress?.(`Downloading update for "${pluginId}"...`);
  const cacheResult = await cacheAndRegisterPlugin(
    resolvedPluginId,
    entry.source,
    scope,
    {
      projectPath: options?.projectPath,
      onProgress: options?.onProgress,
      marketplaceInstallLocation,
    },
  );

  if (!cacheResult.ok) {
    return { ok: false, error: cacheResult.error };
  }

  // Mark old version orphaned
  // 古いバージョンを孤立としてマークする
  const oldPath = scopeEntry.installPath;
  if (oldPath && oldPath !== cacheResult.installPath && existsSync(oldPath)) {
    await markPluginVersionOrphaned(oldPath);
  }

  return {
    ok: true,
    pluginId,
    oldPath,
    newPath: cacheResult.installPath,
    version: cacheResult.version,
  };
}
