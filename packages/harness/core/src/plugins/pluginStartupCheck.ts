/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runLogger } from '../utils/runLogger.js';
import {
  isPluginInstalled,
  isPluginInstalledForCwd,
} from './management/installedPluginsManager.js';
import {
  getPluginByIdCacheOnly,
  type MarketplaceProgressFn,
} from './management/marketplaceManager.js';
import { installResolvedPlugin } from './management/pluginInstallationHelpers.js';
import { parsePluginIdentifier, buildPluginId } from './pluginIdentifier.js';
import {
  ENTERPRISE_MARKETPLACE_PREFIXES,
  type PluginScope,
} from './schemas.js';

// 【補足】このファイルの役割: 起動時のプラグイン整合性チェックと自動インストール。
// 設定ファイルで「有効」とされているのに、実際にはインストールされていないプラグインを見つけ
// （findMissingPlugins / checkEnabledPlugins）、必要ならまとめてインストールする（installSelectedPlugins）。
// 例: チームで共有している .qwen/settings.json に有効化済みプラグインが書かれているが、
// 新しくクローンした人の環境にはまだ入っていない、というケースを補う。
// 主な呼び出し元: plugins/headlessPluginInstall.ts（非対話モードでの自動インストール）。

// ---------------------------------------------------------------------------
// Types
// （型定義）
// ---------------------------------------------------------------------------

// 【補足】一括インストールの結果。成功した ID と、失敗した ID＋エラーメッセージ。
export interface PluginInstallResult {
  installed: string[];
  failed: Array<{ pluginId: string; error: string }>;
}

export interface MissingPluginCheck {
  pluginId: string;
  reason: 'not-installed';
}

// ---------------------------------------------------------------------------
// Check enabled plugins
// （有効化されたプラグインの確認）
// ---------------------------------------------------------------------------

/**
 * Given a list of enabled plugin IDs (from settings), find those that are
 * registered external marketplace plugins and are not installed for the current cwd.
 * Local path entries are loaded in place and therefore do not require an
 * installation record. Settings-only intent that cannot be attributed to a
 * registered marketplace is shared configuration, not a CLI installation
 * failure, so it is logged and ignored.
 *
 * 日本語
 * 設定で有効とされたプラグイン ID の一覧から、登録済みの外部マーケットプレイスに属し、かつ
 * 現在の cwd に対してインストールされていないものを探す。ローカルパスのエントリはその場で
 * ロードされるので、インストール記録を必要としない。登録済みマーケットプレイスに帰属できない
 * 「設定だけの意図」は共有設定であって CLI のインストール失敗ではないため、ログを出して無視する。
 *
 * 【補足】処理の流れ:
 *   1. cwd に対してインストール済みのものを除外する。
 *   2. 残りを Promise.all で並列に調べる（各要素は null か MissingPluginCheck）。
 *      - マーケットプレイスが 'local' → 無視
 *      - エンタープライズ用接頭辞のマーケットプレイス → enterpriseSync が管理するので無視
 *      - キャッシュ済みマーケットプレイスで見つかり、ソースがオブジェクト（git 等）→ 「未インストール」
 *      - ソースが文字列（相対パス＝その場ロード）や見つからないもの → 無視
 *   3. null を除いて返す。
 *
 * @param enabledPluginIds Plugin IDs declared as enabled (e.g., from settings.plugins.enabled) （有効と宣言されたプラグイン ID。例: settings.plugins.enabled）
 * @param cwd Current working directory used for project/local scope checks （project/local スコープ判定に使う作業ディレクトリ）
 * @returns Missing registered external plugin diagnostics （未インストールの登録済み外部プラグインの診断結果）
 */
export async function findMissingPlugins(
  enabledPluginIds: string[],
  cwd?: string,
): Promise<MissingPluginCheck[]> {
  // Filter to plugins not installed for this cwd, then look up all in parallel.
  // この cwd に対して未インストールのものに絞り込み、それらをすべて並列に調べる。
  const candidates = enabledPluginIds.filter(
    (id) => !(cwd ? isPluginInstalledForCwd(id, cwd) : isPluginInstalled(id)),
  );

  const lookups = await Promise.all(
    candidates.map(async (pluginId) => {
      const { name, marketplace } = parsePluginIdentifier(pluginId);
      const normalizedMarketplace = marketplace?.toLowerCase();
      if (normalizedMarketplace === 'local') {
        runLogger.log(
          `[StartupCheck] Ignoring local plugin intent "${pluginId}" without an installation for the current project`,
        );
        return null;
      }
      if (
        normalizedMarketplace &&
        ENTERPRISE_MARKETPLACE_PREFIXES.some((prefix) =>
          normalizedMarketplace.startsWith(prefix),
        )
      ) {
        runLogger.log(
          `[StartupCheck] Ignoring enterprise-managed plugin intent "${pluginId}"; enterpriseSync owns its lifecycle`,
        );
        return null;
      }
      const qualifiedId = marketplace ? pluginId : name;
      const lookup = await getPluginByIdCacheOnly(qualifiedId);
      if (lookup) {
        // Marketplace-relative/local directory plugins are loaded in place.
        // They intentionally have no installed_plugins registry entry.
        // マーケットプレイス相対/ローカルディレクトリのプラグインはその場でロードされる。
        // 意図的に installed_plugins の登録エントリを持たない。
        if (typeof lookup.entry.source === 'string') return null;
        return {
          pluginId: buildPluginId(lookup.entry.name, lookup.marketplaceName),
          reason: 'not-installed' as const,
        };
      }
      runLogger.log(
        `[StartupCheck] Ignoring enabled plugin intent "${pluginId}" because it is not resolvable from a registered marketplace`,
      );
      return null;
    }),
  );

  // 【補足】`(result): result is MissingPluginCheck` は型述語（type predicate）。filter 後の配列の型から
  // null が除かれ、MissingPluginCheck[] として扱える（Java には無い TypeScript 特有の型ガード）。
  return lookups.filter(
    (result): result is MissingPluginCheck => result !== null,
  );
}

/**
 * Check enabled plugins against installed state and return the list of
 * missing plugin IDs.
 *
 * 日本語
 * 有効化されたプラグインをインストール状態と照合し、未インストールのプラグイン ID 一覧を返す。
 * 【補足】明示的に無効化された ID を除いてから findMissingPlugins() に委譲する薄いラッパー。
 *
 * @param enabledPluginIds Plugin IDs from settings （設定由来のプラグイン ID）
 * @param disabledPluginIds Plugin IDs explicitly disabled （明示的に無効化されたプラグイン ID）
 */
export async function checkEnabledPlugins(
  enabledPluginIds: string[],
  disabledPluginIds?: string[],
  cwd?: string,
): Promise<MissingPluginCheck[]> {
  const disabledSet = new Set(disabledPluginIds ?? []);

  // Filter out explicitly disabled plugins
  // 明示的に無効化されたプラグインを除外する
  const effectiveEnabled = enabledPluginIds.filter(
    (id) => !disabledSet.has(id),
  );

  return findMissingPlugins(effectiveEnabled, cwd);
}

// ---------------------------------------------------------------------------
// Install missing plugins
// （未インストールのプラグインをインストールする）
// ---------------------------------------------------------------------------

/**
 * Install a list of missing plugins.
 *
 * 日本語
 * 未インストールのプラグインの一覧をインストールする。
 * 【補足】1 件ずつ順番に（直列で）インストールし、1 件の失敗で全体を止めず結果に記録して続行する。
 * scope の型 `Exclude<PluginScope, 'managed'>` は「PluginScope から 'managed' を除いたユニオン」で、
 * 管理者配布スコープへはここからインストールできないことを型で表している。
 *
 * @param pluginIds Plugin IDs to install （インストールするプラグイン ID）
 * @param scope Installation scope （インストールスコープ）
 * @param options Additional options （追加オプション）
 */
export async function installSelectedPlugins(
  pluginIds: string[],
  scope: Exclude<PluginScope, 'managed'>,
  options?: {
    projectPath?: string;
    onProgress?: MarketplaceProgressFn;
    blockedMarketplaces?: string[];
    strictKnownMarketplaces?: boolean;
    /** Re-check desired state immediately before each asynchronous install. （非同期インストールの直前ごとに、まだインストールすべきかを再確認する） */
    shouldInstall?: (pluginId: string) => boolean;
  },
): Promise<PluginInstallResult> {
  const result: PluginInstallResult = {
    installed: [],
    failed: [],
  };

  for (const pluginId of pluginIds) {
    if (options?.shouldInstall && !options.shouldInstall(pluginId)) {
      runLogger.log(
        `[StartupCheck] Skipping "${pluginId}" because it is no longer enabled`,
      );
      continue;
    }
    options?.onProgress?.(`Installing "${pluginId}"...`);

    const installResult = await installResolvedPlugin(pluginId, scope, {
      projectPath: options?.projectPath,
      onProgress: options?.onProgress,
      blockedMarketplaces: options?.blockedMarketplaces,
      strictKnownMarketplaces: options?.strictKnownMarketplaces,
    });

    if (installResult.ok) {
      result.installed.push(pluginId);
      runLogger.log(`[StartupCheck] Installed "${pluginId}"`);
    } else {
      result.failed.push({ pluginId, error: installResult.error });
      runLogger.warn(
        `[StartupCheck] Failed to install "${pluginId}": ${installResult.error}`,
      );
    }
  }

  return result;
}
