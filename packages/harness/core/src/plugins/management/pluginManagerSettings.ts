/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SettingScope,
  type LoadedSettings,
  type LoadableSettingScope,
  type MergedSettings,
} from '@qwen-code/resource';
import { getEffectiveBlockedMarketplaces } from '../pluginPolicy.js';
import type { PluginScope } from '../schemas.js';
import {
  createDefaultPluginManager,
  getDisabledPluginIds,
  getEnabledPluginIds,
  type PluginManagementScope,
  type PluginManagerMergedSettings,
  type PluginManager,
  type PluginManagerFactory,
  type PluginManagerSettingsStore,
} from './pluginManager.js';

// 【補足】このファイルの役割: CLI 側の設定オブジェクト（@qwen-code/resource の LoadedSettings / SettingsService）を、
// core の PluginManager が期待する狭いインターフェース PluginManagerSettingsStore に変換するアダプター。
// - createPluginSettingsAccessor(): 読み書き可能な設定から変換する
// - createReadOnlyPluginSettingsAccessor(): マージ済み設定だけから読み取り専用で変換する
// - createCorePluginManager(): 上記を使って PluginManager を生成する入口
// createCorePluginManager() は harness/cli の PluginBrowser（usePluginManager.ts）や
// usePluginStartupChecks.ts、plugins marketplace コマンドなどから呼ばれる。

// 【補足】プラグインのスコープ名を設定システムのスコープ（SettingScope）に対応付ける。
// 'managed'（管理者配布）は対応する書き込み先がないため Local に寄せている。未知の値は User 扱い。
function toSettingScope(
  scope: PluginScope | 'user',
): SettingScope.User | SettingScope.Project | SettingScope.Local {
  switch (scope) {
    case 'project':
      return SettingScope.Project;
    case 'local':
    case 'managed':
      return SettingScope.Local;
    case 'user':
    default:
      return SettingScope.User;
  }
}

// 【補足】プラグイン設定を読むために最低限必要な機能。
// - isTrusted: ワークスペース（フォルダ）が信頼済みか。未信頼なら project 設定を読ませない
// - merged: 全スコープをマージした設定
// - forScope(): 特定スコープの生の設定を取り出す
export type PluginSettingsReader = {
  isTrusted: boolean;
  merged: MergedSettings;
  forScope(scope: LoadableSettingScope): {
    settings: Pick<
      LoadedSettings['user']['settings'],
      'enabledPlugins' | 'extraKnownMarketplaces'
    >;
  };
};
// 【補足】読み取り機能に、任意（Partial）で書き込み機能 setValue / mutateScope を加えた型。
// `A & B` は交差型（両方のメンバーを持つ型）。Partial<Pick<...>> で「あれば使う」オプションにしており、
// 書き込み機能がない設定を渡された場合は、書き込み時に「読み取り専用」エラーになる。
export type PluginSettingsAccess = PluginSettingsReader &
  Partial<Pick<LoadedSettings, 'setValue' | 'mutateScope'>>;

export function createPluginSettingsAccessor(
  settings: PluginSettingsAccess,
): PluginManagerSettingsStore {
  // Legacy LoadedSettings hides the project layer in untrusted workspaces.
  // SettingsService snapshots retain raw layers, so preserve that boundary here.
  //
  // 日本語
  // 旧来の LoadedSettings は、信頼されていないワークスペースでは project 層の設定を隠す。
  // 一方 SettingsService のスナップショットは生の層をそのまま保持しているため、ここで同じ境界を守る。
  // 【補足】未信頼のリポジトリの .qwen/settings.json に書かれた enabledPlugins や
  // extraKnownMarketplaces で、勝手にプラグインやマーケットプレイスが有効になるのを防ぐセキュリティ対策。
  const scopedSettings = (scope: PluginManagementScope) =>
    scope === 'project' && !settings.isTrusted
      ? {}
      : settings.forScope(toSettingScope(scope)).settings;
  return {
    getEnabledPlugins: () => getEnabledPluginIds(settings.merged),
    getDisabledPlugins: () => getDisabledPluginIds(settings.merged),
    getPluginsSettings: () => ({
      disabled: getDisabledPluginIds(settings.merged),
      blockedMarketplaces: getEffectiveBlockedMarketplaces(
        settings.merged.blockedMarketplaces,
      ),
    }),
    setPluginEnabled: (scope, pluginId, enabled) => {
      const settingScope = toSettingScope(scope);
      if (!settings.setValue)
        return EMPTY_PLUGIN_SETTINGS.setPluginEnabled(scope, pluginId, enabled);
      return settings.setValue(
        settingScope,
        ['enabledPlugins', pluginId],
        enabled,
      );
    },
    getMergedSettings: () => ({
      enabledPlugins: settings.merged.enabledPlugins,
      blockedMarketplaces: settings.merged.blockedMarketplaces,
      strictKnownMarketplaces: settings.merged.strictKnownMarketplaces,
      extraKnownMarketplaces: settings.merged.extraKnownMarketplaces,
    }),
    getScopedEnabledPlugins: (scope) =>
      scopedSettings(scope).enabledPlugins ?? {},
    getScopedExtraKnownMarketplaces: (scope) =>
      (scopedSettings(scope).extraKnownMarketplaces ?? {}) as Record<
        string,
        { source: unknown }
      >,
    // 【補足】スコープの enabledPlugins を部分更新する。patch の値が undefined ならキーを削除、
    // それ以外は値を設定する。mutateScope に渡すコールバック内でまとめて編集し、1 回で保存させる。
    patchScopedEnabledPlugins: (scope, patch) => {
      if (!settings.mutateScope)
        return EMPTY_PLUGIN_SETTINGS.patchScopedEnabledPlugins(scope, patch);
      return settings.mutateScope(toSettingScope(scope), (editor) => {
        for (const [id, enabled] of Object.entries(patch)) {
          if (enabled === undefined) editor.delete(['enabledPlugins', id]);
          else editor.set(['enabledPlugins', id], enabled);
        }
      });
    },
  };
}

// 【補足】設定が何も与えられていない場合に使う空の実装（Null Object パターン）。
// 読み取りは常に空、書き込みは「この文脈では読み取り専用」エラーを投げる。
// なお、const は宣言前に参照すると実行時エラーになるが、上の関数内での参照は呼び出し時に評価されるので問題ない。
const EMPTY_PLUGIN_SETTINGS: PluginManagerSettingsStore = {
  getEnabledPlugins: () => [],
  getDisabledPlugins: () => [],
  getPluginsSettings: () => ({}),
  setPluginEnabled: () => {
    throw new Error('Plugin settings are read-only in this context.');
  },
  getMergedSettings: () => ({}),
  getScopedEnabledPlugins: () => ({}),
  getScopedExtraKnownMarketplaces: () => ({}),
  patchScopedEnabledPlugins: () => {
    throw new Error('Plugin settings are read-only in this context.');
  },
};

// 【補足】マージ済み設定だけ（スコープ別の情報なし）から作る読み取り専用のアクセサー。
// スコープ別の enabledPlugins は分からないので空を返し、extraKnownMarketplaces は user スコープ分として扱う。
function createReadOnlyPluginSettingsAccessor(
  settings: MergedSettings | PluginManagerMergedSettings,
): PluginManagerSettingsStore {
  return {
    getEnabledPlugins: () => getEnabledPluginIds(settings),
    getDisabledPlugins: () => getDisabledPluginIds(settings),
    getPluginsSettings: () => ({
      disabled: getDisabledPluginIds(settings),
      blockedMarketplaces: getEffectiveBlockedMarketplaces(
        settings.blockedMarketplaces,
      ),
    }),
    setPluginEnabled: EMPTY_PLUGIN_SETTINGS.setPluginEnabled,
    getMergedSettings: () => ({
      enabledPlugins: settings.enabledPlugins,
      blockedMarketplaces: settings.blockedMarketplaces,
      strictKnownMarketplaces: settings.strictKnownMarketplaces,
      extraKnownMarketplaces: settings.extraKnownMarketplaces,
    }),
    getScopedEnabledPlugins: EMPTY_PLUGIN_SETTINGS.getScopedEnabledPlugins,
    getScopedExtraKnownMarketplaces: (scope) =>
      scope === 'user'
        ? ((settings.extraKnownMarketplaces ?? {}) as Record<
            string,
            { source: unknown }
          >)
        : {},
    patchScopedEnabledPlugins: EMPTY_PLUGIN_SETTINGS.patchScopedEnabledPlugins,
  };
}

// 【補足】PluginManager を生成する入口関数。設定の渡し方に応じてアクセサーを選ぶ:
//   1. settings（読み書き可能な設定）あり → createPluginSettingsAccessor()
//   2. options.mergedSettings のみ → 読み取り専用アクセサー
//   3. どちらもなし → 空の設定（EMPTY_PLUGIN_SETTINGS）
// factory を渡すと製品固有の PluginManager サブクラスを生成できる。
// installRemotePluginZip は `await import()`（動的 import）で必要になった時に初めて
// pluginZipUtils.js を読み込む。ZIP 処理のモジュールを起動時に読み込まずに済ませ、起動を軽くするため。
export function createCorePluginManager(
  settings?: PluginSettingsAccess,
  options?: {
    mergedSettings?: MergedSettings | PluginManagerMergedSettings;
    cwd?: string;
    factory?: PluginManagerFactory;
  },
): PluginManager {
  const create = options?.factory ?? createDefaultPluginManager;
  return create({
    settings: settings
      ? createPluginSettingsAccessor(settings)
      : options?.mergedSettings
        ? createReadOnlyPluginSettingsAccessor(options.mergedSettings)
        : EMPTY_PLUGIN_SETTINGS,
    cwd: options?.cwd ?? process.cwd(),
    installRemotePluginZip: async (...args) => {
      const { installRemotePluginZip } = await import('./pluginZipUtils.js');
      return installRemotePluginZip(...args);
    },
  });
}
