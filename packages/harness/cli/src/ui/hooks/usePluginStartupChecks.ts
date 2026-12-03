/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import type { Config } from '@qwen-code/core';
import {
  invalidateInstalledPluginsCache,
  clearAllPluginCaches,
  formatMissingPluginDiagnostic,
  getEffectiveBlockedMarketplaces,
  stopAutoUpdateScheduler,
  runLogger,
} from '@qwen-code/core';
import type { LoadedSettings } from '../../config/settings.js';
import {
  createCorePluginManager,
  migrateLegacyPluginIdentities,
} from '@qwen-code/core/plugin-management';
import { registerCleanup } from '../../utils/cleanup.js';
import {
  appEvents,
  AppEvent,
  LONG_TRANSIENT_MESSAGE_DURATION_MS,
  TransientMessageType,
} from '../../utils/events.js';

// 【補足】このファイルの役割: CLI 起動時に 1 回だけ、プラグインのインストール状態を点検・修復し、
// その後プラグイン自動更新のスケジューラーを開始するフック。
// - 呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx（戻り値 needsRefresh は現状参照されていない）。
// - フォルダーが信頼済み（isTrusted === true）になって初めて実行する。信頼されていないプロジェクトの
//   マーケットプレイス設定などを読んで外部から取得するのは危険なため。
// - 結果はトースト風の一時メッセージ（AppEvent.TransientMessage）とログ（runLogger）で通知する。
export interface PluginStartupChecksResult {
  needsRefresh: boolean;
}

export function usePluginStartupChecks(opts: {
  config: Config;
  settings: LoadedSettings;
  isTrusted: boolean | undefined;
}): PluginStartupChecksResult {
  const { settings, isTrusted } = opts;
  const [needsRefresh, setNeedsRefresh] = useState(false);
  // 【補足】ranRef: 再レンダーや依存値の変化で effect が再実行されても、点検を二重に走らせないためのフラグ。
  const ranRef = useRef(false);

  // 【補足】起動時点検の本体。手順:
  //   1. migrateLegacyPluginIdentities(): 旧形式のプラグイン識別子を新形式へ移行する。
  //   2. reconcileInstalledState(): 設定上「有効」なプラグインと、実際のインストール記録・マーケットプレイスを突き合わせ、
  //      必要なマーケットプレイスの取得・更新を行う（プロジェクト側のマーケットプレイス定義も含める）。
  //   3. 何か変わったらプラグイン関連キャッシュを捨て、「/plugins reload で反映して」と通知する
  //      （読み込み済みのプラグインは自動では差し替えない）。
  //   4. 有効なのに未インストールのプラグインがあれば警告する（1 件なら詳細、複数なら件数）。
  // 失敗しても CLI の起動は止めず、警告メッセージだけ出す。
  const run = useCallback(async () => {
    try {
      const identitiesMigrated = await migrateLegacyPluginIdentities(settings);
      const result = await createCorePluginManager(
        settings,
        { factory: opts.config.getPluginManagerFactory?.(), cwd: opts.config.getTargetDir?.() },
      ).reconcileInstalledState({
        includeProjectMarketplaces: true,
        onProgress: (msg: string) => {
          runLogger.log(`[Plugin StartupCheck] ${msg}`);
        },
      });

      if (result.changed || identitiesMigrated) {
        invalidateInstalledPluginsCache();
        clearAllPluginCaches({ clearOrphanExclusions: false });
        setNeedsRefresh(true);
        appEvents.emit(AppEvent.TransientMessage, {
          id: 'plugins-startup-updated',
          message:
            'Plugin configuration updated. Run /plugins reload to apply.',
          type: TransientMessageType.Success,
          durationMs: LONG_TRANSIENT_MESSAGE_DURATION_MS,
        });
        runLogger.log(
          `[Plugin StartupCheck] Marketplaces: ${result.marketplaces.installed} installed, ${result.marketplaces.updated} updated. Missing external plugins: ${result.plugins.missing.length}.`,
        );
      }
      if (result.plugins.missing.length > 0) {
        const { missing } = result.plugins;
        for (const diagnostic of missing) {
          runLogger.warn(
            `[Plugin StartupCheck] ${formatMissingPluginDiagnostic(diagnostic)}`,
          );
        }

        const message =
          missing.length === 1
            ? formatMissingPluginDiagnostic(missing[0])
            : `${missing.length} enabled plugins are not installed. Run /plugins to install them.`;
        appEvents.emit(AppEvent.TransientMessage, {
          id: 'plugins-not-installed',
          message,
          type: TransientMessageType.Warning,
          durationMs: LONG_TRANSIENT_MESSAGE_DURATION_MS,
        });
      }
    } catch (e) {
      runLogger.warn(
        `[Plugin StartupCheck] Failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      appEvents.emit(AppEvent.TransientMessage, {
        message: `Plugin startup check failed: ${e instanceof Error ? e.message : String(e)}`,
        type: TransientMessageType.Warning,
        persist: false,
      });
    }
  }, [settings, opts.config]);

  // 【補足】プラグイン自動更新の定期チェックを開始する。設定 plugins.autoUpdate が false なら無効、
  // ブロックされたマーケットプレイスや strictKnownMarketplaces（既知のマーケットプレイスのみ許可）も反映する。
  // registerCleanup() で CLI 終了時の後片付けとしてスケジューラーを止める（残ったタイマーが終了処理を妨げないように【推測】）。
  const scheduleAutoUpdate = useCallback(() => {
    const merged = settings.merged;
    createCorePluginManager(settings, {
      factory: opts.config.getPluginManagerFactory?.(),
      cwd: opts.config.getTargetDir?.(),
    }).startAutoUpdate({
      enabled: merged.plugins?.autoUpdate !== false,
      blockedMarketplaces: getEffectiveBlockedMarketplaces(
        merged.blockedMarketplaces,
      ),
      strictKnownMarketplaces: merged.strictKnownMarketplaces,
      onUpdateResult: (results) => {
        const updated = results.filter((r) => r.updated);
        if (updated.length === 0) return;
        runLogger.log(
          `[Plugin AutoUpdate] ${updated.length} plugin(s) updated.`,
        );
        appEvents.emit(AppEvent.TransientMessage, {
          id: 'plugins-auto-updated',
          message: `${updated.length} plugin(s) updated. Run /plugins reload to apply.`,
          type: TransientMessageType.Success,
          durationMs: LONG_TRANSIENT_MESSAGE_DURATION_MS,
        });
      },
    });
    registerCleanup(() => {
      stopAutoUpdateScheduler();
    });
  }, [settings, opts.config]);

  useEffect(() => {
    if (isTrusted !== true) return;
    if (ranRef.current) return;
    ranRef.current = true;

    // Reconcile first: the jitter can be as short as 0ms, so scheduling before
    // it settles risks an update check writing the install records while the
    // reconcile is still writing them too.
    // 先にインストール記録の整合を取る。
    // ランダムな開始遅延は 0 ミリ秒になることもあるため、整合処理の完了前に更新確認をスケジュールすると、両方が同時にインストール記録を書き込みかねない。
    void run()
      .then(scheduleAutoUpdate)
      .catch((e: unknown) => {
        runLogger.warn(
          `[Plugin AutoUpdate] Scheduling failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      });
  }, [isTrusted, run, scheduleAutoUpdate]);

  return { needsRefresh };
}
