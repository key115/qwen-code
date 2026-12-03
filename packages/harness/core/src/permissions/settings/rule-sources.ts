/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LoadedSettings } from '@qwen-code/resource';
import {
  permissionRuleValueFromString,
  type PermissionRule,
  type PermissionRuleSource,
} from '../manager/decision/index.js';

// 【補足】このファイルの役割: 起動時に読み込み済みの設定（LoadedSettings: user / project /
// local / flag の各層）から権限ルールを集める。permissionsLoader.ts がファイルを読み直すのに対し、
// こちらはすでにメモリ上にある設定オブジェクトを使う。
// 呼び出し元: packages/harness/core/src/config/config.ts（セッション開始時の rulesFromSettings）。
// 引数を unknown で受け取り typeof で一つずつ確認しているのは、ユーザーが手書きした設定 JSON に
// 想定外の型（文字列でない要素など）が混じっていても例外を出さず無視するため。

/** 企业策略要求只认托管规则时，普通设置里的权限规则一律不生效。 （企業ポリシーが「管理ルールのみ」を要求しているとき、通常の設定の権限ルールはすべて無効になる） */
export function hasManagedPermissionRulesOnly(settings: unknown): boolean {
  return (
    typeof settings === 'object' &&
    settings !== null &&
    (settings as { allowManagedPermissionRulesOnly?: unknown })
      .allowManagedPermissionRulesOnly === true
  );
}

/** 把一层设置的 permissions 映射成带来源的规则。 （1 層分の設定の permissions を、出所付きのルールに変換する） */
export function settingsToPermissionRules(
  settings: unknown,
  source: PermissionRuleSource,
): PermissionRule[] {
  if (typeof settings !== 'object' || settings === null) {
    return [];
  }

  const permissions = (settings as { permissions?: unknown }).permissions;
  if (typeof permissions !== 'object' || permissions === null) {
    return [];
  }

  const rules: PermissionRule[] = [];
  for (const behavior of ['allow', 'deny', 'ask'] as const) {
    const entries = (permissions as Record<string, unknown>)[behavior];
    if (!Array.isArray(entries)) {
      continue;
    }
    for (const entry of entries) {
      if (typeof entry !== 'string') {
        continue;
      }
      rules.push({
        source,
        ruleBehavior: behavior,
        ruleValue: permissionRuleValueFromString(entry),
      });
    }
  }
  return rules;
}

/** 按 user → project → local → flag 顺序汇总会话启动规则。 （user → project → local → flag の順でセッション開始時のルールを集める） */
// 【補足】merged（全層をマージした設定）で管理ルールのみが有効なら空配列を返す。
// policySettings のルールはここでは扱わず、別経路で読み込まれる。【推測】
export function loadPermissionRulesFromLoadedSettings(
  loadedSettings: LoadedSettings,
): PermissionRule[] {
  if (hasManagedPermissionRulesOnly(loadedSettings.merged)) {
    return [];
  }

  return [
    ...settingsToPermissionRules(loadedSettings.user.settings, 'userSettings'),
    ...settingsToPermissionRules(
      loadedSettings.project.settings,
      'projectSettings',
    ),
    ...settingsToPermissionRules(
      loadedSettings.local.settings,
      'localSettings',
    ),
    ...settingsToPermissionRules(loadedSettings.flag.settings, 'flagSettings'),
  ];
}
