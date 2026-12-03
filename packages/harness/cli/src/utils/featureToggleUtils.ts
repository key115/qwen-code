/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandSettings } from '../config/createCliSettingsService.js';
import {
  SettingScope,
  isLoadableSettingScope,
  type LoadableSettingScope,
} from '../config/settings.js';

// 【補足】このファイルの役割: スキルやサブエージェントなどの「機能」を、設定ファイル（User/Project スコープ）上で
// 有効化・無効化する汎用ロジック。どの設定キーをどう書き換えるかは FeatureToggleStrategy として
// 呼び出し側が渡す（skillSettings.ts、agentSettings.ts）。ここでは「どのスコープを書き換えるか」
// 「既に目的の状態か（no-op）」「書き込み失敗（error）」の判定と結果オブジェクトの組み立てを担う。

// 【補足】変更対象になったスコープと、その settings.json のパス（結果メッセージの表示に使う）。
export interface ModifiedScope {
  scope: SettingScope;
  path: string;
}

export type FeatureActionStatus = 'success' | 'no-op' | 'error';

export interface FeatureActionResult {
  status: FeatureActionStatus;
  featureName: string;
  action: 'enable' | 'disable';
  /** Scopes where the feature's state was actually changed. */
  // 機能の状態を実際に変更したスコープ。
  modifiedScopes: ModifiedScope[];
  /** Scopes where the feature was already in the desired state. */
  // 機能が既に目的の状態にあったスコープ。
  alreadyInStateScopes: ModifiedScope[];
  /** Error message if status is 'error'. */
  // 状態が 'error' の場合のエラーメッセージ。
  error?: string;
}

/**
 * Strategy pattern to handle differences between feature types (e.g. skills vs agents).
 */
// スキルとエージェントなど、機能の種類による違いを扱うストラテジーパターン。
export interface FeatureToggleStrategy {
  /**
   * Checks if the feature needs to be enabled in the given scope.
   * For skills (blacklist): returns true if in disabled list.
   * For agents (whitelist): returns true if NOT explicitly enabled (false or undefined).
   */
  // 指定したスコープで機能を有効にする必要があるか調べる。
  // スキルは拒否リスト方式のため、無効化リストにあれば true。
  // エージェントは許可リスト方式のため、明示的に有効でなければ（false または undefined）true。
  needsEnabling(
    settings: CommandSettings,
    scope: LoadableSettingScope,
    featureName: string,
  ): boolean;

  /**
   * Applies the enable change to the settings object.
   */
  // 有効化の変更を設定オブジェクトに適用する。
  enable(
    settings: CommandSettings,
    scope: LoadableSettingScope,
    featureName: string,
  ): boolean;

  /**
   * Checks if the feature is explicitly disabled in the given scope.
   * For skills (blacklist): returns true if in disabled list.
   * For agents (whitelist): returns true if explicitly set to false.
   */
  // 指定したスコープで機能が明示的に無効になっているか調べる。
  // スキルは拒否リスト方式のため、無効化リストにあれば true。
  // エージェントは許可リスト方式のため、明示的に false に設定されていれば true。
  isExplicitlyDisabled(
    settings: CommandSettings,
    scope: LoadableSettingScope,
    featureName: string,
  ): boolean;

  /**
   * Applies the disable change to the settings object.
   */
  // 無効化した内容を設定オブジェクトに反映する。
  disable(
    settings: CommandSettings,
    scope: LoadableSettingScope,
    featureName: string,
  ): boolean;
}

/**
 * Enables a feature. When a specific scope is provided, only that scope is
 * written to. Otherwise falls back to enabling in all writable scopes.
 */
// 機能を有効にする。スコープを指定した場合はそこだけに書き込み、
// 省略時は書き込めるすべてのスコープで有効にする。
// 【補足】処理の流れ:
//  1. 対象スコープを決める（指定があればそれだけ、無ければ Project と User の両方）。
//  2. 各スコープについて strategy.needsEnabling() で「有効化が必要」か「既に有効」かに振り分ける。
//  3. 必要なスコープが 0 件なら 'no-op'。
//  4. 必要なスコープに順に strategy.enable() で書き込み、1 つでも失敗したらそこで 'error' を返す
//     （それまでに書き込めたスコープは modifiedScopes に残る）。全部成功なら 'success'。
// スコープ未指定時に両方を書き換えるのは、どちらか一方で無効になっていると機能が使えないままになるため。
export function enableFeature(
  settings: CommandSettings,
  featureName: string,
  strategy: FeatureToggleStrategy,
  scope?: SettingScope,
): FeatureActionResult {
  const writableScopes =
    scope !== undefined && isLoadableSettingScope(scope)
      ? [scope]
      : [SettingScope.Project, SettingScope.User];
  const foundInDisabledScopes: ModifiedScope[] = [];
  const alreadyEnabledScopes: ModifiedScope[] = [];

  for (const scope of writableScopes) {
    if (isLoadableSettingScope(scope)) {
      const scopePath = settings.forScope(scope).path;
      if (strategy.needsEnabling(settings, scope, featureName)) {
        foundInDisabledScopes.push({ scope, path: scopePath });
      } else {
        alreadyEnabledScopes.push({ scope, path: scopePath });
      }
    }
  }

  if (foundInDisabledScopes.length === 0) {
    return {
      status: 'no-op',
      featureName,
      action: 'enable',
      modifiedScopes: [],
      alreadyInStateScopes: alreadyEnabledScopes,
    };
  }

  const modifiedScopes: ModifiedScope[] = [];
  for (const { scope, path } of foundInDisabledScopes) {
    if (isLoadableSettingScope(scope)) {
      if (!strategy.enable(settings, scope, featureName)) {
        return {
          status: 'error',
          featureName,
          action: 'enable',
          modifiedScopes,
          alreadyInStateScopes: alreadyEnabledScopes,
          error: `Failed to update settings for ${scope}.`,
        };
      }
      modifiedScopes.push({ scope, path });
    }
  }

  return {
    status: 'success',
    featureName,
    action: 'enable',
    modifiedScopes,
    alreadyInStateScopes: alreadyEnabledScopes,
  };
}

/**
 * Disables a feature in the specified scope.
 */
// 指定したスコープで機能を無効にする。
// 【補足】有効化と違い、書き込むのは指定スコープ 1 つだけ。もう一方のスコープでも既に無効なら
// alreadyInStateScopes に入れて、結果メッセージで「両方のスコープで無効」と表示できるようにする。
export function disableFeature(
  settings: CommandSettings,
  featureName: string,
  scope: SettingScope,
  strategy: FeatureToggleStrategy,
): FeatureActionResult {
  if (!isLoadableSettingScope(scope)) {
    return {
      status: 'error',
      featureName,
      action: 'disable',
      modifiedScopes: [],
      alreadyInStateScopes: [],
      error: `Invalid settings scope: ${scope}`,
    };
  }

  const scopePath = settings.forScope(scope).path;

  if (strategy.isExplicitlyDisabled(settings, scope, featureName)) {
    return {
      status: 'no-op',
      featureName,
      action: 'disable',
      modifiedScopes: [],
      alreadyInStateScopes: [{ scope, path: scopePath }],
    };
  }

  // Check if it's already disabled in the other writable scope
  // もう一方の書き込み可能なスコープで既に無効になっているか調べる。
  const otherScope =
    scope === SettingScope.Project
      ? SettingScope.User
      : SettingScope.Project;
  const alreadyDisabledInOther: ModifiedScope[] = [];

  if (isLoadableSettingScope(otherScope)) {
    if (strategy.isExplicitlyDisabled(settings, otherScope, featureName)) {
      alreadyDisabledInOther.push({
        scope: otherScope,
        path: settings.forScope(otherScope).path,
      });
    }
  }

  if (!strategy.disable(settings, scope, featureName)) {
    return {
      status: 'error',
      featureName,
      action: 'disable',
      modifiedScopes: [],
      alreadyInStateScopes: alreadyDisabledInOther,
      error: `Failed to update settings for ${scope}.`,
    };
  }

  return {
    status: 'success',
    featureName,
    action: 'disable',
    modifiedScopes: [{ scope, path: scopePath }],
    alreadyInStateScopes: alreadyDisabledInOther,
  };
}
