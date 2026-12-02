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

/**
 * Shared scope labels for dialog components that need to display setting scopes
 */
// 設定スコープを表示するダイアログ間で共有するラベル。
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
