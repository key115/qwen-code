/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runLogger } from '../utils/runLogger.js';
import { clearPluginCacheExclusions } from './orphanedPluginFilter.js';
import { clearMarketplacesCache } from './management/marketplaceManager.js';
import type { LoadedPlugin, PluginError } from './types.js';

// 【補足】このファイルの役割: プラグイン関連のメモリ上キャッシュを一括で消す clearAllPluginCaches() と、
// リフレッシュ処理で使う結果/オプションの型を定義する。キャッシュを消すことで、ディスク上の
// マーケットプレイス情報などの変更が次回の読み込みで反映される。
// 主な呼び出し元: management/refreshActivePlugins.ts（/reload-plugins）、management/marketplaceOperations.ts
// （マーケットプレイス追加/削除後）、packages/harness/cli/src/ui/hooks/usePluginStartupChecks.ts、
// packages/harness/cli/src/thread-manager/mcp/admin/poolSync.ts。

// ---------------------------------------------------------------------------
// Types
// （型定義）
// ---------------------------------------------------------------------------

export interface RefreshResult {
  /** Plugins that loaded successfully. （正常にロードできたプラグイン） */
  enabled: LoadedPlugin[];
  /** Plugins that were present but failed to load. （存在したがロードに失敗したプラグイン） */
  disabled: Array<{ pluginId: string; error: PluginError }>;
  /** All errors encountered during loading. （ロード中に発生したすべてのエラー） */
  errors: PluginError[];
}

export interface RefreshOptions {
  /** Plugin directories to scan. If not provided, uses default locations. （走査するプラグインディレクトリ。省略時は既定の場所） */
  pluginDirs?: string[];
  /** Source identifier for loaded plugins. （ロードしたプラグインに付けるソース識別子） */
  source?: string;
  /** Repository identifier for loaded plugins. （ロードしたプラグインに付けるリポジトリ識別子） */
  repository?: string;
  /** Whether to clear orphaned plugin cache exclusions (default: true).
   *  Set to true for explicit user-initiated reloads (/reload-plugins).
   *  Set to false for automatic background refreshes.
   *
   *  日本語
   *  孤立したプラグインキャッシュの除外情報を消すかどうか（既定: true）。
   *  ユーザーが明示的に行う再読み込み（/reload-plugins）では true、
   *  自動のバックグラウンドリフレッシュでは false にする。 */
  clearOrphanExclusions?: boolean;
}

// ---------------------------------------------------------------------------
// Cache clearing
// （キャッシュの消去）
// ---------------------------------------------------------------------------

/**
 * Clear all plugin-related memoization caches.
 *
 * Clears:
 *   - Marketplace cache (in-memory Map of loaded marketplaces)
 *   - Orphaned plugin exclusions (session-frozen glob patterns)
 *
 * Note: installedPluginsManager reads from disk each time (no memoization
 * to clear), and pluginLoader's loadAllPlugins is not memoized in core.
 *
 * 日本語
 * プラグイン関連のメモ化（memoization）キャッシュをすべて消す。
 *
 * 消すもの:
 *   - マーケットプレイスのキャッシュ（ロード済みマーケットプレイスのメモリ上 Map）
 *   - 孤立プラグインの除外情報（セッション中固定の glob パターン）
 *
 * 注: installedPluginsManager は毎回ディスクから読む（消すべきメモ化は無い）。また core の
 * pluginLoader の loadAllPlugins はメモ化されていない。
 *
 * 【補足】【注意: 実装との差異】現在 clearPluginCacheExclusions()（orphanedPluginFilter.ts）は中身が空で、
 * 実際に消えるのはマーケットプレイスのキャッシュだけ。また installedPluginsManager には
 * invalidateInstalledPluginsCache() があり（management/sessionPluginRuntime.ts で使用）、
 * 「メモ化は無い」という記述は現状と合わない可能性がある。
 */
export function clearAllPluginCaches(options?: {
  clearOrphanExclusions?: boolean;
}): void {
  clearMarketplacesCache();
  if (options?.clearOrphanExclusions !== false) {
    clearPluginCacheExclusions();
  }
  runLogger.log('[Refresh] Cleared all plugin caches');
}
