/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandSettings } from '../config/createCliSettingsService.js';
import type { SettingScope } from '../config/settings.js';

import {
  type FeatureActionResult,
  type FeatureToggleStrategy,
  enableFeature,
  disableFeature,
} from './featureToggleUtils.js';

export type { ModifiedScope } from './featureToggleUtils.js';

// 【補足】このファイルの役割: スキルの有効化/無効化を設定ファイルに反映する。
// 設定の `skills.disabled`（無効化するスキル名の配列）を、指定スコープ（User/Project など）ごとに編集する。
// 汎用のトグル処理は featureToggleUtils.ts の enableFeature()/disableFeature() にあり、
// ここではスキル用の「戦略（strategy）」オブジェクトを渡すだけ（Java の Strategy パターンに相当）。
// 主な呼び出し元: commands/skills/enable.ts・disable.ts、ui/components/SkillBrowser.tsx・SkillDetailView.tsx。

/**
 * Metadata representing the result of a skill settings operation.
 */
// スキルの設定操作の結果を示すメタデータ。
// 【補足】Omit<T, 'k'> は型 T から k プロパティを除いた型。汎用の featureName を skillName に名前替えしている。
export interface SkillActionResult
  extends Omit<FeatureActionResult, 'featureName'> {
  skillName: string;
}

// 【補足】スキル用のトグル戦略。各関数はスコープごとの `skills.disabled` 配列を読み書きする。
// - needsEnabling / isExplicitlyDisabled: そのスコープの無効化リストに含まれているか
// - enable: リストから取り除いて保存 / disable: リストに（重複しないよう）追加して保存
const skillStrategy: FeatureToggleStrategy = {
  needsEnabling: (settings, scope, skillName) => {
    const scopeDisabled = settings.forScope(scope).settings.skills?.disabled;
    return !!scopeDisabled?.includes(skillName);
  },
  enable: (settings, scope, skillName) => {
    const disabled = settings.forScope(scope).settings.skills?.disabled ?? [];
    return settings.setValue(
      scope,
      'skills.disabled',
      disabled.filter((name) => name !== skillName),
    );
  },
  isExplicitlyDisabled: (settings, scope, skillName) => {
    const currentScopeDisabled =
      settings.forScope(scope).settings.skills?.disabled ?? [];
    return currentScopeDisabled.includes(skillName);
  },
  disable: (settings, scope, skillName) => {
    const disabled = settings.forScope(scope).settings.skills?.disabled ?? [];
    return settings.setValue(
      scope,
      'skills.disabled',
      disabled.includes(skillName) ? disabled : [...disabled, skillName],
    );
  },
};

/**
 * Enables a skill by removing it from the disabled list.
 * When a scope is provided, only that scope is written to.
 */
// 無効化リストから取り除いて、スキルを有効にする。
// スコープの指定があれば、そのスコープだけに書き込む。
export function enableSkill(
  settings: CommandSettings,
  skillName: string,
  scope?: SettingScope,
): SkillActionResult {
  const { featureName, ...rest } = enableFeature(
    settings,
    skillName,
    skillStrategy,
    scope,
  );
  return {
    ...rest,
    skillName: featureName,
  };
}

/**
 * Disables a skill by adding it to the disabled list in the specified scope.
 */
// 指定したスコープの無効化リストに追加して、スキルを無効にする。
export function disableSkill(
  settings: CommandSettings,
  skillName: string,
  scope: SettingScope,
): SkillActionResult {
  const { featureName, ...rest } = disableFeature(
    settings,
    skillName,
    scope,
    skillStrategy,
  );
  return {
    ...rest,
    skillName: featureName,
  };
}
