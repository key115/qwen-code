/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useMemo, useRef } from 'react';
import {
  loadInstalledPluginsFromDisk,
  type LoadedPlugin,
  type PluginError,
} from '@qwen-code/core';
import { createCorePluginManager } from '@qwen-code/core/plugin-management';
import type { ManagePluginsProps } from './ManagePlugins.js';
import type { UnifiedInstalledItem, McpServerStatus } from './unifiedTypes.js';
import {
  collectPluginMcpServerStatuses,
  subscribeToPluginMcpChanges,
} from './pluginMcpStatuses.js';
import { getPluginBrowserCwd } from './pluginBrowserCwd.js';
import type { Config } from '@qwen-code/core';

// 【補足】このファイルの役割: インストール済みタブに並べる項目（プラグイン、読み込み失敗したプラグイン、
// インストール処理中のプラグイン、プラグイン提供の MCP サーバー）を 1 つの配列にまとめて返すカスタムフック。
// - 呼び出し元: ManagePlugins.tsx。
// - データ源: Config が保持する実行時プラグイン・エラー、設定（有効化状態・ブロック済みマーケットプレイス）、
//   ディスク上のインストール記録、MCP の接続状態。
// - refreshKey が増えると（操作後に親が増やす）再計算される。

// 【補足】一覧を組み立てる純粋関数。実際の統合ロジックは core のプラグインマネージャー
// （buildRuntimeItems）にあり、ここでは入力を揃えて渡すだけ。
// ディスク上のインストール記録の読み込みに失敗しても、空の記録で続行する（一覧表示を止めない）。
function buildUnifiedList(
  runtimePlugins: LoadedPlugin[],
  pluginErrors: PluginError[],
  enabledPlugins: Readonly<Record<string, boolean>> | undefined,
  blockedMarketplaces: readonly string[],
  cwd: string,
  config?: Config | null,
  mcpServerStatuses?: ReadonlyMap<string, McpServerStatus>,
): UnifiedInstalledItem[] {
  let installedState: ReturnType<typeof loadInstalledPluginsFromDisk> = {
    version: 2,
    plugins: {},
  };
  try {
    installedState = loadInstalledPluginsFromDisk();
  } catch {
    // Runtime-only plugins can still be rendered if installed state is bad.
    // インストール状態の記録に問題があっても、実行時に読み込まれているプラグインは表示できる。
  }

  return createCorePluginManager(undefined, {
    mergedSettings: {
      enabledPlugins: enabledPlugins ? { ...enabledPlugins } : undefined,
      blockedMarketplaces: [...blockedMarketplaces],
    },
    cwd,
    factory: config?.getPluginManagerFactory?.(),
  }).buildRuntimeItems({
    runtimePlugins,
    pluginErrors,
    enabledPlugins,
    blockedMarketplaces,
    installedState,
    cwd,
    mcpServerStatuses,
  });
}

export function useInstalledPluginItems({
  config,
  settings,
  refreshKey,
}: Pick<
  ManagePluginsProps,
  'config' | 'settings' | 'refreshKey'
>): UnifiedInstalledItem[] {
  // 【補足】mountedRef はコンポーネントがまだ画面上にあるかを記録するフラグ。
  // 遅延タイマーの発火時に、破棄済みのコンポーネントへ setState しないために使う。
  // useRef は再描画をまたいで値を保持する箱で、値を変えても再描画は起きない（Java のフィールドに近い）。
  const mountedRef = useRef(true);
  const cwd = getPluginBrowserCwd(config);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // All loaded plugins
  // 読み込み済みのすべてのプラグイン
  const allPlugins = useMemo(
    () => config?.getPlugins?.() ?? [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [config, refreshKey],
  );

  // Plugin errors from Config (populated during load/reload)
  // 読み込みや再読み込み時に Config に記録したプラグインエラー。
  const pluginErrors = useMemo<PluginError[]>(
    () => config?.getPluginErrors?.() ?? [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [config, refreshKey],
  );

  // 【補足】全プラグインが提供する MCP サーバー名を平坦化（flatMap）して 1 つの配列にする。
  const mcpServerNames = useMemo(
    () => allPlugins.flatMap((plugin) => Object.keys(plugin.mcpServers ?? {})),
    [allPlugins],
  );

  // MCP connections settle (and can reconnect) while this dialog is open;
  // re-read them on manager updates instead of showing the mount-time snapshot.
  // ダイアログを開いている間にも MCP の接続が完了したり再接続したりする。
  // マウント時の情報を表示し続けず、マネージャーの更新時に状態を読み直す。
  // 【補足】デバウンス（debounce）処理: MCP の変更イベントが短時間に連続しても、最後のイベントから
  // 300ms 待ってから 1 回だけ nonce（再計算用のカウンタ）を増やす。nonce の変化で下の useEffect が
  // 状態を読み直す。無駄な再描画と状態収集を減らすのが目的。
  const [mcpStatusNonce, setMcpStatusNonce] = useState(0);
  const mcpStatusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const schedule = () => {
      if (mcpStatusTimerRef.current !== null) {
        clearTimeout(mcpStatusTimerRef.current);
      }
      mcpStatusTimerRef.current = setTimeout(() => {
        mcpStatusTimerRef.current = null;
        if (mountedRef.current) {
          setMcpStatusNonce((nonce) => nonce + 1);
        }
      }, 300);
    };
    const unsubscribe = subscribeToPluginMcpChanges(schedule);
    return () => {
      unsubscribe();
      if (mcpStatusTimerRef.current !== null) {
        clearTimeout(mcpStatusTimerRef.current);
        mcpStatusTimerRef.current = null;
      }
    };
  }, []);

  const [mcpServerStatuses, setMcpServerStatuses] = useState<
    ReadonlyMap<string, McpServerStatus>
  >(() => new Map());
  useEffect(() => {
    setMcpServerStatuses(
      collectPluginMcpServerStatuses(config, mcpServerNames),
    );
  }, [config, mcpServerNames, mcpStatusNonce]);

  // 【補足】依存値のいずれかが変わったときだけ一覧を作り直す。
  return useMemo(
    () =>
      buildUnifiedList(
        allPlugins,
        pluginErrors,
        settings.merged.enabledPlugins,
        settings.merged.blockedMarketplaces,
        cwd,
        config,
        mcpServerStatuses,
      ),
    [
      allPlugins,
      pluginErrors,
      settings.merged.enabledPlugins,
      settings.merged.blockedMarketplaces,
      cwd,
      config,
      mcpServerStatuses,
    ],
  );
}
