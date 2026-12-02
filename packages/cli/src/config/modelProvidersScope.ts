/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SettingScope, type LoadedSettings } from './settings.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';

export function hasOwnModelProviders(settingsObj: unknown): boolean {
  if (!settingsObj || typeof settingsObj !== 'object') {
    return false;
  }
  const obj = settingsObj as Record<string, unknown>;
  // Treat an explicitly configured empty object (modelProviders: {}) as "owned"
  // by this scope: ownership is keyed on presence of the setting, not on
  // whether it has any entries.
  //
  // 日本語
  // modelProviders: {} のように空のオブジェクトを明示した場合も、
  // このスコープが設定を所有する。所有者は設定の有無で決まり、
  // 項目の有無には依存しない。
  return Object.prototype.hasOwnProperty.call(obj, 'modelProviders');
}

/**
 * Returns which writable scope (Workspace/User) owns the effective modelProviders
 * configuration.
 *
 * Note: Workspace scope is only considered when the workspace is trusted.
 *
 * 日本語
 * 有効な modelProviders 設定をどの書き込み可能なスコープ（Workspace または User）が所有するか返す。
 * Workspace スコープは、ワークスペースが信頼済みの場合に限り考慮する。
 */
export function getModelProvidersOwnerScope(
  settings: LoadedSettings,
): SettingScope | undefined {
  if (settings.isTrusted && hasOwnModelProviders(settings.workspace.settings)) {
    return SettingScope.Workspace;
  }

  if (hasOwnModelProviders(settings.user.settings)) {
    return SettingScope.User;
  }

  return undefined;
}

/**
 * Choose the settings scope to persist a model selection.
 * Prefer persisting back to the scope that contains the effective modelProviders
 * config, otherwise fall back to the legacy trust-based heuristic.
 *
 * 日本語
 * モデル選択の保存先となる設定スコープを決める。
 * 有効な modelProviders があるスコープに書き戻すことを優先し、
 * 見つからない場合は従来どおり信頼状態に基づいて推定する。
 */
export function getPersistScopeForModelSelection(
  settings: LoadedSettings,
): SettingScope {
  // Subscription activation owns workspace auth/model settings without a
  // modelProviders entry; writing to User would be shadowed on restart.
  //
  // 日本語
  // サブスクリプションの有効化は、modelProviders の項目がなくても
  // ワークスペースの認証とモデル設定を所有する。User に書いても再起動時に上書きされる。
  if (
    settings.isTrusted &&
    settings.workspace.settings.security?.auth?.selectedType ===
      AuthType.QWEN_SUBSCRIPTION
  ) {
    return SettingScope.Workspace;
  }
  return getModelProvidersOwnerScope(settings) ?? SettingScope.User;
}

export function getSubscriptionStartupFallbackModel(
  settings: LoadedSettings,
  authType: AuthType | undefined,
  config: Pick<Config, 'getModel'>,
): string | undefined {
  if (
    authType !== AuthType.QWEN_SUBSCRIPTION ||
    !settings.isTrusted ||
    !settings.workspaceSettingsActive
  ) {
    return undefined;
  }
  const { user, workspace, system } = settings;
  const enforcedType = settings.merged.security?.auth?.enforcedType;
  const projectModel = workspace.settings.model;
  if (
    projectModel?.name &&
    projectModel.name === config.getModel() &&
    user.settings.security?.auth?.selectedType === authType &&
    (!enforcedType || enforcedType === authType) &&
    workspace.settings.security?.auth?.selectedType === undefined &&
    !projectModel.baseUrl &&
    workspace.settings.modelProviders === undefined &&
    system.settings.security?.auth?.selectedType === undefined &&
    system.settings.model?.name === undefined
  ) {
    return user.settings.model?.name;
  }
  return undefined;
}

/**
 * The writable scopes that contribute to the effective (merged) config, highest
 * precedence first. Workspace is only writable/honored when trusted.
 *
 * 日本語
 * 有効なマージ済み設定に寄与する、書き込み可能なスコープを優先度が高い順に並べる。
 * ワークスペースの設定を読み書きするのは、信頼済みの場合に限る。
 */
export function getWritableScopes(settings: LoadedSettings): SettingScope[] {
  return settings.isTrusted
    ? [SettingScope.Workspace, SettingScope.User]
    : [SettingScope.User];
}

/**
 * Returns the highest-precedence writable scope that explicitly owns `key`
 * (top-level settings key), or `undefined` when no writable scope sets it.
 * Used to persist an edit to a key back to the same scope it lives in, since
 * keys like `modelFallbacks` / `model` are independently scoped from
 * `modelProviders`.
 *
 * 日本語
 * トップレベルの設定キー `key` を明示的に持つ、優先度が最も高い書き込み可能なスコープを返す。
 * どの書き込み可能なスコープにもなければ `undefined`。`modelFallbacks` や `model` は
 * `modelProviders` と別のスコープに置けるため、変更したキーを元のスコープへ保存するのに使う。
 */
export function getOwnKeyScope(
  settings: LoadedSettings,
  key: string,
): SettingScope | undefined {
  for (const scope of getWritableScopes(settings)) {
    const obj = settings.forScope(scope).settings as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(obj, key)) return scope;
  }
  return undefined;
}
