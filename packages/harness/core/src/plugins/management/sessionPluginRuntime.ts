/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LoadedSettings, MergedSettings } from '@qwen-code/resource';
import {
  applyPluginConfigsToPlugins,
  type PluginConfigsRoot,
} from '../configuration/pluginConfigSubstitution.js';
import { invalidateInstalledPluginsCache } from './installedPluginsManager.js';
import type {
  PluginManagerFactory,
  PluginSessionLoadResult,
} from './pluginManager.js';
import { createCorePluginManager } from './pluginManagerSettings.js';

// 【補足】このファイルの役割: 1 つの CLI セッション分のプラグイン実行環境を作る。
// 起動時にプラグインをロードし、プラグインごとのユーザー設定値（pluginConfigs）を MCP 設定などへ
// 埋め込んだ結果を返す。さらに reload() で、他プロセスでの変更（インストール/設定変更）を取り込んで
// 再ロードできる。呼び出し元: packages/harness/cli/src/config/config.ts の loadCliConfig 周辺
// （`loadSessionPluginRuntime(loadedSettings, {...})`）。

// 【補足】初回ロード結果（PluginSessionLoadResult）のプロパティに reload() を足したもの。
// interface の extends は Java のインターフェース継承と同じ感覚。
export interface SessionPluginRuntime extends PluginSessionLoadResult {
  reload(): Promise<PluginSessionLoadResult>;
}

// 【補足】options の意味:
//   cwd: プロジェクト/ローカルスコープ判定に使う作業ディレクトリ
//   initialSettings: 起動時点でマージ済みの設定（pluginConfigs を取り出す）
//   factory: テスト等でプラグインマネージャーを差し替えるためのファクトリ（省略可）
//   pluginDirs: --plugin-dir 等で明示されたセッション限定のプラグインディレクトリ
//   skipAdditionalPlugins: 追加（外部管理）プラグインの読み込みを省略するか（初回ロードのみ適用）
export async function loadSessionPluginRuntime(
  settings: LoadedSettings,
  options: {
    cwd: string;
    initialSettings: MergedSettings;
    factory?: PluginManagerFactory;
    pluginDirs?: string[];
    skipAdditionalPlugins: boolean;
  },
): Promise<SessionPluginRuntime> {
  const { cwd, initialSettings, factory, pluginDirs, skipAdditionalPlugins } =
    options;
  const manager = createCorePluginManager(settings, { cwd, factory });
  const initial = await manager.loadSessionPlugins({
    pluginDirs,
    skipAdditionalPlugins,
  });
  applyPluginConfigsToPlugins(
    initial.plugins,
    (initialSettings as { pluginConfigs?: PluginConfigsRoot }).pluginConfigs,
    manager.getMcpConfigStringFields(),
  );

  return {
    ...initial,
    async reload() {
      invalidateInstalledPluginsCache();
      // Read edits from other processes while preserving invocation flags.
      // 起動時のフラグ（コマンドライン引数）は保ったまま、他プロセスが書き換えた設定を読み直す。
      // 【補足】直前の invalidateInstalledPluginsCache() でインストール状態のメモリキャッシュも捨てているので、
      // 別ターミナルで行った /plugin install なども反映される。collectPluginDirFailure: true は
      // --plugin-dir の読み込み失敗を例外にせず 'generic-error' としてエラー一覧に集める指定
      // （起動時は例外のまま投げる。pluginManager.ts の loadSessionPlugins 参照）。
      settings.reload();
      const { pluginConfigs } = settings.merged as {
        pluginConfigs?: PluginConfigsRoot;
      };
      const result = await manager.loadSessionPlugins({
        pluginDirs,
        collectPluginDirFailure: true,
      });
      applyPluginConfigsToPlugins(
        result.plugins,
        pluginConfigs,
        manager.getMcpConfigStringFields(),
      );
      return result;
    },
  };
}
