/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定ダイアログ（テーマ、承認モードなど）で、保存先スコープ（ユーザー / ワークスペース）の
// 選択肢と「他のスコープでも設定されている」旨の注意書きを作る共通処理。
// 主な呼び出し元: packages/cli/src/ui/components/shared/ScopeSelector.tsx（getScopeItems）、
// packages/cli/src/ui/components/ThemeDialog.tsx・ApprovalModeDialog.tsx（getScopeMessageForSetting）、
// packages/cli/src/ui/opentui/dialogs-settings.tsx。
import type { LoadedSettings } from './settings.js';
import { SettingScope } from './settings.js';
import { settingExistsInScope } from './settingsUtils.js';

/**
 * Shared scope labels for dialog components that need to display setting scopes
 *
 * 日本語
 * 設定の適用範囲を表示するダイアログで共通のラベル。
 */
export const SCOPE_LABELS = {
  [SettingScope.User]: 'User Settings',
  [SettingScope.Workspace]: 'Workspace Settings',

  // TODO: migrate system settings to user settings
  // we don't want to save settings to system scope, it is a troublemaker
  // comment it out for now.
  // [SettingScope.System]: 'System Settings',
  //
  // 日本語
  // TODO: システム設定をユーザー設定に移す。
  // システムスコープへの設定保存は問題が起きるため、
  // いったんコメントアウトしておく。
} as const;
// 【補足】`as const` を付けると、値が readonly のリテラル型（'User Settings' など）として推論される。
// Java の static final 定数のように、ラベルを変更不可にしている。

/**
 * Helper function to get scope items for radio button selects
 *
 * 日本語
 * ラジオボタンで選べるスコープの項目を取得するヘルパー。
 */
export function getScopeItems() {
  return [
    { label: SCOPE_LABELS[SettingScope.User], value: SettingScope.User },
    {
      label: SCOPE_LABELS[SettingScope.Workspace],
      value: SettingScope.Workspace,
    },
    // { label: SCOPE_LABELS[SettingScope.System], value: SettingScope.System },
    // （上はシステムスコープの選択肢。SCOPE_LABELS と同じ理由でコメントアウトしている）
  ];
}

/**
 * Generate scope message for a specific setting
 *
 * 日本語
 * 指定した設定の適用範囲を示すメッセージを生成する。
 */
export function getScopeMessageForSetting(
  settingKey: string,
  selectedScope: SettingScope,
  settings: LoadedSettings,
): string {
  // 【補足】選択中以外の全スコープ（System なども含む）で、この設定キーが明示的に書かれているかを調べる。
  // 他スコープの値が優先されたり上書きしたりして、変更が効かないように見える場合にユーザーへ知らせるため。
  // 戻り値: 他スコープに無ければ ''、現在のスコープにもあれば "(Also modified in ...)"、
  // 現在のスコープに無ければ "(Modified in ...)"。
  const otherScopes = Object.values(SettingScope).filter(
    (scope) => scope !== selectedScope,
  );

  const modifiedInOtherScopes = otherScopes.filter((scope) => {
    const scopeSettings = settings.forScope(scope).settings;
    return settingExistsInScope(settingKey, scopeSettings);
  });

  if (modifiedInOtherScopes.length === 0) {
    return '';
  }

  const modifiedScopesStr = modifiedInOtherScopes.join(', ');
  const currentScopeSettings = settings.forScope(selectedScope).settings;
  const existsInCurrentScope = settingExistsInScope(
    settingKey,
    currentScopeSettings,
  );

  return existsInCurrentScope
    ? `(Also modified in ${modifiedScopesStr})`
    : `(Modified in ${modifiedScopesStr})`;
}
