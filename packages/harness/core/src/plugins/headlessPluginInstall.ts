/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI 起動時（対話 UI を伴わない「ヘッドレス」処理）に、
// settings に宣言されたマーケットプレイス（プラグイン配布元）を実体化・同期し、
// 「有効化されているのにインストールされていないプラグイン」を診断する。
// 主な呼び出し元: plugins/management/pluginManager.ts の reconcile 系メソッド（reconcilePluginsForStartup を呼ぶ）。
// 重要な設計: マーケットプレイスは自動で取得・更新するが、プラグイン本体は自動インストールしない
// （settings で enabled と書かれているだけでは外部コードのダウンロード・実行を許可したとはみなさない。セキュリティ上の判断）。
// 足りないプラグインは警告と「`qwen plugins install ...` を実行して」という案内を出すだけ。
import { mkdir } from 'node:fs/promises';

import {
  emitSessionPhaseFinished,
  emitSessionPhaseStarted,
} from '../utils/diagnosticInterceptors.js';
import { runLogger } from '../utils/runLogger.js';
import { BRAND_CLI_BIN } from '../config/brand.js';
import { clearMarketplacesCache } from './management/marketplaceManager.js';
import {
  reconcileMarketplaces,
  type DeclaredMarketplace,
  type ReconcileProgressEvent,
} from './reconciler.js';
import {
  checkEnabledPlugins,
  type PluginInstallResult,
} from './pluginStartupCheck.js';
import {
  cleanupSessionPluginCache,
  getZipCacheMarketplacesDir,
  getZipCachePluginsDir,
  isMarketplaceSourceSupportedByZipCache,
  isPluginZipCacheEnabled,
} from './zipCache.js';
import { syncMarketplacesToZipCache } from './zipCacheAdapters.js';
import type { PluginScope } from './schemas.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
// 型定義

// 【補足】reconcilePluginsForStartup() に渡すオプション。
export interface HeadlessInstallOptions {
  /** Declared marketplaces from settings.extraKnownMarketplaces. （settings.extraKnownMarketplaces で宣言されたマーケットプレイス。） */
  declaredMarketplaces: Record<string, DeclaredMarketplace>;
  /** Plugin IDs enabled in settings. （settings で有効化されているプラグイン ID 一覧。） */
  enabledPluginIds: string[];
  /** Plugin IDs explicitly disabled. （明示的に無効化されているプラグイン ID 一覧。） */
  disabledPluginIds?: string[];
  /** Fallback scope used when the settings owner cannot be resolved. （その設定を所有するスコープが解決できない時に使うフォールバックのスコープ。`Exclude<T, U>` は T から U を除いた型で、ここでは 'managed' 以外のスコープ。） */
  scope: Exclude<PluginScope, 'managed'>;
  /** Project path for project-scoped installations. （プロジェクトスコープのインストールで使うプロジェクトパス。） */
  projectPath?: string;
  /** Progress callback. （進捗通知のコールバック。） */
  onProgress?: (message: string) => void;
  /** Blocked marketplace names from policy. （ポリシーでブロックされたマーケットプレイス名。【注意: 実装との差異】この関数内では参照されていない。） */
  blockedMarketplaces?: string[];
  /** Strict known-marketplaces enforcement. （既知マーケットプレイスの厳格な強制。【注意: 実装との差異】この関数内では参照されていない。） */
  strictKnownMarketplaces?: boolean;
  /** Callback to register cleanup function at process exit. （プロセス終了時の後片付け関数を登録するためのコールバック。） */
  registerCleanup?: (fn: () => Promise<void>) => void;
  /** Session ID for diagnostic segment correlation. （診断セグメントを関連付けるためのセッション ID。） */
  sessionId?: string;
  /** Resolve the settings scope that owns an enabled plugin intent. （有効化されたプラグインの意図（intent）をどの settings スコープが持っているかを解決する。） */
  getPluginScope?: (
    pluginId: string,
  ) => Exclude<PluginScope, 'managed'>;
}

// 【補足】「有効化されているがインストールされていない」プラグイン 1 件分の診断情報。
// `reason: 'not-installed'` は文字列リテラル型で、この値以外は代入できない（Java の enum に近い使い方）。
export interface MissingPluginDiagnostic {
  pluginId: string;
  scope: Exclude<PluginScope, 'managed'>;
  reason: 'not-installed';
}

// 【補足】`extends` で PluginInstallResult（installed / failed）を継承し、missing を追加した結果型。
export interface StartupPluginCheckResult extends PluginInstallResult {
  /** Registered external plugins that require explicit installation. （明示的なインストールが必要な、登録済みの外部プラグイン。） */
  missing: MissingPluginDiagnostic[];
}

export interface HeadlessInstallResult {
  /** Whether anything changed (caller should refresh Layer 3). （何か変化があったか（呼び出し側は Layer 3 を再読み込みすべき）。【推測】Layer 3 はプラグイン由来のコマンド・スキル等を読み込む層。） */
  changed: boolean;
  /** Marketplace reconciliation counts. （マーケットプレイス同期（reconcile）の件数集計。） */
  marketplaces: {
    installed: number;
    updated: number;
    failed: number;
    skipped: number;
  };
  /** Plugin startup check result. Startup reconcile never installs plugins. （プラグインの起動時チェック結果。起動時の reconcile はプラグインを決してインストールしない。） */
  plugins: StartupPluginCheckResult;
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------
// メインのエントリーポイント

/**
 * Reconcile marketplaces and diagnose registered missing plugins for startup.
 *
 * Marketplace materialization is automatic, but enabled intent is not an
 * authorization to download and install external plugin code.
 *
 * 日本語
 * 起動時に、マーケットプレイスを同期（reconcile）し、登録済みだが欠けているプラグインを診断する。
 *
 * マーケットプレイスの実体化（materialization）は自動で行うが、「有効化されている」という意図は
 * 外部プラグインのコードをダウンロード・インストールする許可ではない。
 *
 * 【補足】処理の流れ:
 *   0. zip キャッシュモードならキャッシュ用ディレクトリを作成
 *   1. 宣言されたマーケットプレイスを実体と突き合わせ、インストール/更新（reconcileMarketplaces）
 *   2. zip キャッシュモードならマーケットプレイスのデータを zip キャッシュへ同期
 *   3. 有効化済みプラグインのうち未インストールのものを診断して警告
 *   4. zip キャッシュモードならセッション終了時のクリーンアップを登録
 * 例外は外へ投げず、警告ログを出して途中までの result を返す（起動を止めないため）。
 * finally で診断イベント（session phase finished）を必ず送る。
 *
 * @returns Result including whether any changes were made.（変更があったかどうかを含む結果を返す。）
 */
export async function reconcilePluginsForStartup(
  options: HeadlessInstallOptions,
): Promise<HeadlessInstallResult> {
  const { enabledPluginIds, disabledPluginIds } = options;
  const zipCacheMode = isPluginZipCacheEnabled();
  runLogger.log(
    `[HeadlessInstall] Starting${zipCacheMode ? ' (zip cache mode)' : ''}`,
  );
  const startedAt = Date.now();
  const declaredMarketplaceCount = Object.keys(
    options.declaredMarketplaces,
  ).length;
  // 【補足】何もすることがない起動（zip キャッシュなし・マーケットプレイス宣言なし・有効プラグインなし）では
  // 診断イベントを出さず、ノイズを減らす。
  const shouldEmitDiagnostics =
    zipCacheMode ||
    declaredMarketplaceCount > 0 ||
    enabledPluginIds.length > 0;
  if (shouldEmitDiagnostics) {
    emitSessionPhaseStarted({
      sessionId: options.sessionId,
      phase: 'headless_plugin_install',
      data: {
        zip_cache_mode: zipCacheMode,
        declared_marketplace_count: declaredMarketplaceCount,
        enabled_plugin_count: enabledPluginIds.length,
        disabled_plugin_count: disabledPluginIds?.length ?? 0,
        scope: options.scope,
      },
    });
  }

  const result: HeadlessInstallResult = {
    changed: false,
    marketplaces: { installed: 0, updated: 0, failed: 0, skipped: 0 },
    plugins: { installed: [], failed: [], missing: [] },
  };
  let failedError: unknown;

  // Ensure zip cache directory structure exists
  // 【訳】zip キャッシュのディレクトリ構成が存在することを保証する。
  // 【補足】Promise.all で 2 つの mkdir を並行実行し、両方の完了を待つ。recursive: true なので既存でもエラーにならない。
  if (zipCacheMode) {
    await Promise.all([
      mkdir(getZipCacheMarketplacesDir(), { recursive: true }),
      mkdir(getZipCachePluginsDir(), { recursive: true }),
    ]);
  }

  try {
    // 1. Reconcile declared marketplaces with materialized state
    // 【訳】1. 宣言されたマーケットプレイスを、実体化済みの状態と突き合わせる（reconcile）。
    if (Object.keys(options.declaredMarketplaces).length === 0) {
      runLogger.log('[HeadlessInstall] No marketplaces declared');
    } else {
      const reconcileResult = await reconcileMarketplaces(
        options.declaredMarketplaces,
        {
          // 【補足】zip キャッシュモードでは、zip キャッシュが扱えないソース種別のマーケットプレイスをスキップする。
          skip: zipCacheMode
            ? (_name, source) => !isMarketplaceSourceSupportedByZipCache(source)
            : undefined,
          onProgress: (event: ReconcileProgressEvent) => {
            if (event.type === 'installed') {
              const message =
                event.action === 'update'
                  ? `Reconciled marketplace "${event.name}" to its declared source`
                  : `Installed marketplace "${event.name}"`;
              runLogger.log(`[HeadlessInstall] ${message}`);
              options.onProgress?.(message);
            } else if (event.type === 'failed') {
              const action = event.action ?? 'install';
              runLogger.log(
                `[HeadlessInstall] Failed to ${action} marketplace "${event.name}": ${event.error}`,
              );
            }
          },
          projectRoot: options.projectPath,
        },
      );

      result.marketplaces = {
        installed: reconcileResult.installed.length,
        updated: reconcileResult.updated.length,
        failed: reconcileResult.failed.length,
        skipped: reconcileResult.skipped.length,
      };

      if (reconcileResult.skipped.length > 0) {
        runLogger.log(
          `[HeadlessInstall] Skipped ${reconcileResult.skipped.length} marketplace(s) unsupported by zip cache`,
        );
      }

      const marketplacesChanged =
        reconcileResult.installed.length + reconcileResult.updated.length;

      // 【補足】追加・更新があればマーケットプレイスのメモリキャッシュを破棄し、次回読み込みで最新を読ませる。
      if (marketplacesChanged > 0) {
        clearMarketplacesCache();
        result.changed = true;
      }
    }

    // 2. Sync marketplace data to zip cache for offline access
    // 【訳】2. オフラインでも使えるよう、マーケットプレイスのデータを zip キャッシュへ同期する。
    if (zipCacheMode) {
      await syncMarketplacesToZipCache();
    }

    // 3. Check enabled plugins. Registered external plugins require explicit
    // install; unattributed shared settings intent is ignored by the checker.
    // 【訳】3. 有効化されたプラグインを確認する。登録済みの外部プラグインは明示的なインストールが必要。
    // 誰の意図か特定できない共有 settings の有効化指定は、チェッカー側で無視される。
    if (enabledPluginIds.length > 0) {
      const missing = await checkEnabledPlugins(
        enabledPluginIds,
        disabledPluginIds,
        options.projectPath,
      );

      if (missing.length > 0) {
        runLogger.log(
          `[HeadlessInstall] ${missing.length} enabled external plugin(s) require explicit installation`,
        );

        // 【補足】スコープは getPluginScope（その有効化を書いた settings のスコープ）を優先し、無ければ options.scope。
        // `?.(` はオプショナル呼び出しで、関数が undefined なら呼ばずに undefined を返す。
        result.plugins.missing = missing.map(({ pluginId, reason }) => ({
          pluginId,
          scope: options.getPluginScope?.(pluginId) ?? options.scope,
          reason,
        }));
        for (const { pluginId, scope, reason } of result.plugins.missing) {
          const message = formatMissingPluginDiagnostic({
            pluginId,
            scope,
            reason,
          });
          runLogger.warn(`[StartupCheck] ${message}`);
          options.onProgress?.(message);
        }
      }
    }

    // 4. Register session cleanup for zip cache
    // 【訳】4. zip キャッシュ用のセッション後片付けを登録する。
    if (zipCacheMode && options.registerCleanup) {
      options.registerCleanup(cleanupSessionPluginCache);
    }

    return result;
  } catch (error) {
    failedError = error;
    runLogger.warn(
      `[HeadlessInstall] Failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return result;
  } finally {
    if (shouldEmitDiagnostics) {
      emitSessionPhaseFinished({
        sessionId: options.sessionId,
        phase: 'headless_plugin_install',
        durationMs: Date.now() - startedAt,
        success:
          failedError === undefined &&
          result.plugins.failed.length === 0 &&
          result.marketplaces.failed === 0,
        error: failedError,
        data: {
          changed: result.changed,
          marketplace_installed: result.marketplaces.installed,
          marketplace_updated: result.marketplaces.updated,
          marketplace_failed: result.marketplaces.failed,
          marketplace_skipped: result.marketplaces.skipped,
          plugin_missing: result.plugins.missing.length,
        },
      });
    }
  }
}

// 【補足】未インストールプラグインの警告メッセージを組み立てる。ユーザーがそのまま実行できる
// インストールコマンド（例: `qwen plugins install foo@bar --scope user`）を含める。
export function formatMissingPluginDiagnostic(
  diagnostic: MissingPluginDiagnostic,
): string {
  const { pluginId, scope } = diagnostic;
  return (
    `Plugin "${pluginId}" is enabled for scope "${scope}" but is not installed. ` +
    `Run \`${BRAND_CLI_BIN} plugins install ${pluginId} --scope ${scope}\`.`
  );
}

/** @deprecated Use reconcilePluginsForStartup. （非推奨: reconcilePluginsForStartup を使うこと。旧名の互換エイリアス。） */
export const installPluginsForHeadless = reconcilePluginsForStartup;
