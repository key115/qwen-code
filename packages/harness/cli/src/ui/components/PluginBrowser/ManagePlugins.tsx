/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /plugins 画面の「インストール済みプラグイン管理」タブの入口コンポーネント。
// - 呼び出し元: PluginBrowser/PluginSettings.tsx。
// - 処理は 3 層に分かれている（MVC に近い分担）:
//   1. useInstalledPluginItems … 表示対象のプラグイン一覧（データ）を集める
//   2. buildInstalledPluginPresentation … 各項目の表示用ラベル・状態などを作る（プレゼンテーション）
//   3. useInstalledPluginsController … キー操作・有効化/無効化/アンインストールなどの状態遷移（コントローラ）
//   描画そのものは InstalledPluginsView が行う。
import type React from 'react';
import { useMemo } from 'react';
import type { Config } from '@qwen-code/core';
import type { LoadedSettings } from '../../../config/settings.js';
import { useInstalledPluginItems } from './useInstalledPluginItems.js';
import { useInstalledPluginsController } from './useInstalledPluginsController.js';
import { buildInstalledPluginPresentation } from './installedPluginPresentation.js';
import { InstalledPluginsView } from './InstalledPluginsView.js';

export interface ManagePluginsProps {
  config: Config | null;
  settings: LoadedSettings;
  onClose: () => void;
  /** Callback invoked after any plugin operation (toggle/uninstall). */
  // プラグインの有効・無効の切り替えやアンインストールを行った後に呼ぶコールバック。
  onPluginsChanged?: () => void;
  /** Incremented when plugins change; triggers recomputation. */
  // プラグインが変わるたびに増加し、再計算を促す。
  refreshKey?: number;
  /** Pre-target a specific plugin by name (e.g. from /plugins enable <name>). */
  // /plugins enable <name> などで、対象プラグインを名前であらかじめ指定する。
  targetPlugin?: string;
  /** Action to auto-execute on the target plugin. */
  // 対象のプラグインで自動実行する操作。
  targetAction?: 'enable' | 'disable' | 'uninstall';
}

// 【補足】useMemo で items が変わったときだけ「id → 表示情報」の Map を作り直す（毎回の再計算を避ける）。
export function ManagePlugins(props: ManagePluginsProps): React.JSX.Element {
  const items = useInstalledPluginItems(props);
  const presentation = useMemo(
    () =>
      new Map(
        items.map((item) => [item.id, buildInstalledPluginPresentation(item)]),
      ),
    [items],
  );
  const controller = useInstalledPluginsController(props, items, presentation);
  return <InstalledPluginsView controller={controller} />;
}
