/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: インストール済みタブの 1 行（UnifiedInstalledItem）から、描画に必要な
// 表示用データ（グループ名・並び順・スコープ表示名・詳細欄・エラーメッセージなど）を組み立てる純粋関数群。
// - 呼び出し元: ManagePlugins.tsx（項目ごとに Map 化して useInstalledPluginsController へ渡す）。
// - 表示ロジックを React コンポーネントから切り離すことで、View 側は値を並べるだけになり、単体テストもしやすい。
import {
  buildPluginDetailFields,
  getPluginScope,
  SCOPE_LABELS,
  type PluginDetailField,
} from './pluginDetailsHelpers.js';
import { formatErrorMessage } from './PluginErrors.js';
import {
  SCOPE_GROUP_LABELS,
  SCOPE_GROUP_ORDER,
  type UnifiedInstalledItem,
  type ScopeGroup,
} from './unifiedTypes.js';

/** Complete display data for an installed row. Product rules are resolved before rendering. */
// インストール済みの行の描画に必要なデータ一式。
// 製品ごとの規則は描画前に適用する。
export interface InstalledPluginPresentation {
  groupLabel: string;
  groupOrder: number;
  scopeLabel: string;
  shadowedByLabel?: string;
  fields: PluginDetailField[];
  toggleDisabledReason?: string;
  uninstallDisabledReason?: string;
  showPath: boolean;
  errorMessages: string[];
}

// 【補足】項目の「スコープ（user / project / local など、どこに設定が保存されているか）」を決める。
// item.type による判別共用体（discriminated union）の switch で、case ごとに TypeScript が item の型を絞り込む
// （Java の instanceof 分岐 + キャストを型安全にしたようなもの）。
// - plugin: 実際のインストール先スコープ、なければプラグイン情報から推定
// - mcp-server: 親プラグインのスコープ（空なら 'user'）
// - failed-plugin など: 'user' 扱い
export function getInstalledItemScope(item: UnifiedInstalledItem): string {
  switch (item.type) {
    case 'plugin':
      return item.installScope ?? getPluginScope(item.plugin);
    case 'pending-plugin':
      return item.scope;
    case 'mcp-server':
      return item.parentScope || 'user';
    case 'failed-plugin':
    default:
      return 'user';
  }
}

export function buildInstalledPluginPresentation(
  item: UnifiedInstalledItem,
): InstalledPluginPresentation {
  const scope = getInstalledItemScope(item);
  // 【補足】削除予定（pendingRemoval）のプラグインはスコープに関係なく「Removing」グループに入れる。
  // 並び順は SCOPE_GROUP_ORDER の位置。未知のグループ（indexOf が -1）は末尾に回す。
  // shadowedBy は「別スコープの同名プラグインに隠されている」ことを示す（`'x' in item` で該当プロパティの有無を判定）。
  const group = (
    item.type === 'plugin' && item.pendingRemoval ? 'removing' : scope
  ) as ScopeGroup;
  const order = SCOPE_GROUP_ORDER.indexOf(group);
  const shadowedBy = 'shadowedBy' in item ? item.shadowedBy : undefined;
  return {
    groupLabel: SCOPE_GROUP_LABELS[group] ?? scope,
    groupOrder: order < 0 ? SCOPE_GROUP_ORDER.length : order,
    scopeLabel: SCOPE_LABELS[scope] ?? scope,
    shadowedByLabel: shadowedBy
      ? (SCOPE_LABELS[shadowedBy] ?? shadowedBy)
      : undefined,
    fields:
      item.type === 'plugin'
        ? buildPluginDetailFields(
            item.plugin,
            item.isEnabled,
            item.installScope,
            item.canToggle !== false,
          )
        : [],
    showPath: true,
    errorMessages:
      item.type === 'failed-plugin' ? item.errors.map(formatErrorMessage) : [],
  };
}
