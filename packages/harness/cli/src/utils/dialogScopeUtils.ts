/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getLoadableSettingScopes,
  SettingScope,
  type LoadableSettingScope,
  type Settings,
} from '../config/settings.js';
import { isInSettingsScope } from './settingsUtils.js';
import {
  CONFIG_DIR,
  getUserConfigDisplayPath,
} from '@qwen-code/core';

// 【補足】このファイルの役割: 設定の保存先スコープ（User = ~/.qwen/settings.json、
// Project = ./.qwen/settings.json）を選ばせるダイアログ用の、表示ラベル・説明文・選択肢・注記の共通部品。
// 主な利用箇所: ui/components/shared/ScopeSelector.tsx、ui/components/ThemeDialog.tsx。
// 設定は Project が User を上書きする（Project の方が優先度が高い）。

/**
 * Shared scope labels for dialog components that need to display setting scopes
 */
// 設定スコープを表示するダイアログ間で共有するラベル。
// 【補足】`[SettingScope.User]: ...` は計算プロパティ名（enum の値をキーにする）。`as const` を付けると
// 値が string ではなく 'User Settings' という具体的なリテラル型・読み取り専用になる。
export const SCOPE_LABELS = {
  [SettingScope.User]: 'User Settings',
  [SettingScope.Project]: 'Project Settings',
} as const;

/**
 * Scope description hints shown below tabs in Settings dialog.
 * Each describes the storage location and priority relative to other scopes.
 */
// 設定ダイアログのタブの下に表示する、スコープごとの説明。
// 各説明は保存場所と、他のスコープに対する優先順位を示す。
export const SCOPE_DESCRIPTIONS: Partial<Record<LoadableSettingScope, string>> =
  {
    [SettingScope.User]: `Stored in ${getUserConfigDisplayPath('settings.json')}. Lower priority than Project settings.`,
    [SettingScope.Project]: `Stored in ./${CONFIG_DIR}/settings.json. Overrides User settings.`,
  };

/**
 * Helper function to get scope items for radio button selects
 */
// ラジオボタンで選択するスコープの項目を取得する補助関数。
export function getScopeItems(): Array<{
  label: string;
  value: LoadableSettingScope;
}> {
  return [
    { label: SCOPE_LABELS[SettingScope.User], value: SettingScope.User },
    {
      label: SCOPE_LABELS[SettingScope.Project],
      value: SettingScope.Project,
    },
  ];
}

/**
 * Human-readable short names for scopes used in annotation messages.
 */
// 注記に表示する、スコープの読みやすい短縮名。
const SCOPE_DISPLAY_NAMES: Partial<Record<string, string>> = {
  [SettingScope.User]: 'User',
  [SettingScope.Project]: 'Project',
};

/**
 * Generate scope message for a specific setting
 */
// 指定した設定のスコープを示すメッセージを作る。
// 【補足】選択中以外のスコープでも同じ設定キーが設定されている場合に、ダイアログの項目横に出す注記を返す。
// 例: User を選択中で Project にも値がある → 現スコープにも値があれば "(Also modified in Project)"、
// 無ければ "(Modified in Project)"。他スコープに値が無ければ空文字（注記なし）。
// Project の値が User を上書きするため、「ここで変えても効かないかもしれない」ことに気付かせる目的。
export function getScopeMessageForSetting(
  settingKey: string,
  selectedScope: LoadableSettingScope,
  settings: {
    forScope: (scope: LoadableSettingScope) => { settings: Settings };
  },
): string {
  const otherScopes = getLoadableSettingScopes()
    .filter((scope) => scope !== selectedScope);

  const modifiedInOtherScopes = otherScopes.filter((scope) => {
    const scopeSettings = settings.forScope(scope).settings;
    return isInSettingsScope(settingKey, scopeSettings);
  });

  if (modifiedInOtherScopes.length === 0) {
    return '';
  }

  const modifiedScopesStr = modifiedInOtherScopes
    .map((s) => SCOPE_DISPLAY_NAMES[s] ?? s)
    .join(', ');
  const currentScopeSettings = settings.forScope(selectedScope).settings;
  const existsInCurrentScope = isInSettingsScope(
    settingKey,
    currentScopeSettings,
  );

  return existsInCurrentScope
    ? `(Also modified in ${modifiedScopesStr})`
    : `(Modified in ${modifiedScopesStr})`;
}
