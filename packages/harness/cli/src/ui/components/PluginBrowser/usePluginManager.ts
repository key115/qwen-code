/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: core パッケージのプラグインマネージャー（インストール・有効化・マーケットプレイス操作を担う）
// を React コンポーネントから使うためのカスタムフック。
// - 呼び出し元: ManageMarketplaces.tsx、BrowseMarketplace.tsx、DiscoverPlugins.tsx。
// - useMemo で config・settings・cwd が変わらない限り同じインスタンスを返す（再描画のたびに作り直さない）。
// - factory は Config 側で差し替え可能なマネージャー生成関数（`?.()` はメソッドが存在するときだけ呼ぶ）。
import { useMemo } from 'react';
import type { Config } from '@qwen-code/core';
import { createCorePluginManager } from '@qwen-code/core/plugin-management';
import type { LoadedSettings } from '../../../config/settings.js';
import { getPluginBrowserCwd } from './pluginBrowserCwd.js';

export function usePluginManager(
  config: Config | null | undefined,
  settings: LoadedSettings,
) {
  const cwd = getPluginBrowserCwd(config);
  return useMemo(
    () =>
      createCorePluginManager(settings, {
        cwd,
        factory: config?.getPluginManagerFactory?.(),
      }),
    [config, settings, cwd],
  );
}
