/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared types, helpers, and constants for the PluginBrowser components.
 */
// プラグイン一覧の各コンポーネントが共用する型、補助関数、定数。

import type { LoadedPlugin } from '@qwen-code/core';

// 【補足】このファイルの役割: スコープ（local / project / user / builtin / flag）の表示名と並び順、
// およびプラグイン詳細画面の行（フィールド）を組み立てる関数を提供する。
// - 利用箇所: installedPluginPresentation.ts（buildPluginDetailFields, getPluginScope, SCOPE_LABELS）など。
// - スコープとは「プラグインの設定がどこに属するか」: flag = 起動時フラグで指定、local/project = プロジェクト配下、
//   user = ユーザーのホーム設定、builtin = 製品に同梱。

// ---------------------------------------------------------------------------
// Scope ordering — determines visual sort in the installed list
// ---------------------------------------------------------------------------
// インストール済み一覧での表示順を決めるスコープの順序。

/**
 * Display label for each plugin source/scope.
 */
// プラグインの各取得元やスコープを示す表示用ラベル。
export const SCOPE_LABELS: Record<string, string> = {
  local: 'Local',
  project: 'Project',
  user: 'User',
  builtin: 'Built-in',
  flag: 'Flag',
};

/** Scope sort priority — lower numbers sort first. */
// スコープを並べる優先順位。
// 数値が小さいものを先にする。
export const SCOPE_ORDER: Record<string, number> = {
  flag: 0,
  local: 1,
  project: 2,
  user: 3,
  builtin: 4,
};

/**
 * Classify a plugin into a tab-friendly scope bucket.
 * Marketplace plugins go into 'user' unless they came from project config.
 */
// タブに表示するため、プラグインをスコープ別に分類する。
// マーケットプレイス由来のものは、プロジェクト設定に由来する場合を除き user に入れる。
export function getPluginScope(plugin: LoadedPlugin): string {
  // 【注意: 実装との差異】上の説明には「プロジェクト設定由来なら user 以外」とあるが、この関数は 'project' を返さない。
  // project スコープは呼び出し側が installScope として渡す値で表現される（installedPluginPresentation.ts 参照）。
  const src = plugin.source;
  if (src === 'builtin') return 'builtin';
  if (src === 'local') return 'local';
  if (src === 'flag') return 'flag';
  // Marketplace-sourced plugins are treated as 'user' by default
  // マーケットプレイス由来のプラグインは既定で user として扱う。
  return 'user';
}

// ---------------------------------------------------------------------------
// Detail view helpers
// ---------------------------------------------------------------------------
// 詳細画面用の補助関数

/** Actions available in the plugin detail view. */
// プラグインの詳細画面で使える操作。
export type PluginDetailAction =
  | 'toggle'
  | 'uninstall'
  | 'open-homepage'
  | 'view-repository';

export interface PluginDetailField {
  kind: 'info' | 'toggle' | 'action';
  label: string;
  value: string;
  action?: PluginDetailAction;
  disabled?: boolean;
}

/**
 * Build the list of detail fields for a plugin.
 */
// プラグインの詳細画面に表示するフィールドの一覧を作る。
export function buildPluginDetailFields(
  plugin: LoadedPlugin,
  isEnabledOverride?: boolean,
  installScope?: string,
  canToggle: boolean = true,
): PluginDetailField[] {
  // 【補足】返す配列の並び: Status（切り替え行 or 表示のみ）→ Version → Scope → Description → Author →
  // Source → Path → Homepage / Repository（操作行）→ Uninstall（操作行）。値がない項目は省く。
  // isEnabledOverride が渡されれば（設定上の有効状態）それを優先し、なければ plugin.enabled が false でない限り有効とみなす。
  // canToggle=false（設定変更が許されない場合など）のときは Status を操作不可の info 行にする。
  const fields: PluginDetailField[] = [];
  const isEnabled = isEnabledOverride ?? plugin.enabled !== false;

  // A read-only field has no action, so it cannot trigger a mutation.
  // 読み取り専用のフィールドには操作を割り当てないため、状態を書き換えられない。
  const statusText = isEnabled ? '✓ Enabled' : '○ Disabled';
  fields.push(
    canToggle
      ? { kind: 'toggle', label: 'Status', value: statusText, action: 'toggle' }
      : {
          kind: 'info',
          label: 'Status',
          value: statusText,
        },
  );

  // Info fields
  // 情報を表示するフィールド
  if (plugin.manifest.version) {
    fields.push({
      kind: 'info',
      label: 'Version',
      value: `v${plugin.manifest.version}`,
    });
  }

  const scope = installScope ?? getPluginScope(plugin);
  fields.push({
    kind: 'info',
    label: 'Scope',
    value: SCOPE_LABELS[scope] ?? scope,
  });

  if (plugin.manifest.description) {
    fields.push({
      kind: 'info',
      label: 'Description',
      value: plugin.manifest.description,
    });
  }

  if (plugin.manifest.author) {
    const author = plugin.manifest.author;
    const authorStr = author.name + (author.email ? ` <${author.email}>` : '');
    fields.push({
      kind: 'info',
      label: 'Author',
      value: authorStr,
    });
  }

  fields.push({
    kind: 'info',
    label: 'Source',
    value: plugin.source,
  });
  fields.push({ kind: 'info', label: 'Path', value: plugin.path });

  // Components: detailed display is handled by PluginComponentsDisplay.
  // See ManagePlugins.tsx plugin-details view for integration.
  // コンポーネントの詳細は PluginComponentsDisplay が表示する。
  // 組み込み方は ManagePlugins.tsx の plugin-details 画面を参照。
  // 【注意: 実装との差異】現在の ManagePlugins.tsx は薄い入口だけで、詳細画面は InstalledPluginsView.tsx 側にある。

  // Actions
  // 操作の項目（Enter で実行できる行）
  if (plugin.manifest.homepage) {
    fields.push({
      kind: 'action',
      label: 'Homepage',
      value: plugin.manifest.homepage,
      action: 'open-homepage',
    });
  }

  if (plugin.manifest.repository) {
    fields.push({
      kind: 'action',
      label: 'Repository',
      value: plugin.manifest.repository,
      action: 'view-repository',
    });
  }

  // Built-in and flag-loaded plugins are not removable installations.
  // 組み込みのプラグインやフラグで読み込んだプラグインは、アンインストールの対象ではない。
  if (!plugin.isBuiltin && plugin.source !== 'flag') {
    fields.push({
      kind: 'action',
      label: 'Uninstall',
      value: 'Remove this plugin',
      action: 'uninstall',
    });
  }

  return fields;
}
