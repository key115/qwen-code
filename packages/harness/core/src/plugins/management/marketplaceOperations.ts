/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザー操作によるマーケットプレイスの追加・削除を、settings（設定ファイル）と
// 実体（known_marketplaces.json・キャッシュディレクトリ）の両方にまたがって整合的に行う上位レベルの操作。
//   - addConfiguredMarketplace: 入力文字列（owner/repo、URL、./path 等）を解析 → 取得して登録 →
//     settings の extraKnownMarketplaces に宣言を保存
//   - removeConfiguredMarketplace: 指定スコープの宣言だけ外す、または実体ごと完全に削除する
// 主な呼び出し元: management/pluginManagement.ts（add）、management/pluginManager.ts（remove）。
// marketplaceManager.ts は実体（キャッシュ）の管理、こちらは settings との連携、という役割分担。

import {
  SettingScope,
  type LoadedSettings,
  type LoadableSettingScope,
} from '@qwen-code/resource';
import { parseMarketplaceInput } from '../parseMarketplaceInput.js';
import { clearAllPluginCaches } from '../refresh.js';
import type { MarketplaceSource } from '../schemas.js';
import {
  getInstalledPluginsForMarketplace,
  invalidateInstalledPluginsCache,
} from './installedPluginsManager.js';
import {
  addMarketplaceSourceFromSource,
  loadKnownMarketplacesConfig,
  removeMarketplaceSource,
} from './marketplaceManager.js';
import type { PluginManagementScope } from './pluginManager.js';

// 【補足】LoadedSettings のうち、この処理で使うメソッドだけを取り出した型。
// `Pick<T, K>` は型 T からプロパティ K だけを抜き出す型操作。テストで最小限のモックを渡しやすくなる。
type MarketplaceSettings = Pick<
  LoadedSettings,
  'forScope' | 'setValue' | 'deleteValue' | 'mutateScope'
>;

// 【補足】プラグイン管理用のスコープ名（'user' | 'project' | 'local'）→ settings の SettingScope の対応表。
// `satisfies` は「この型の条件を満たすか」をコンパイル時に検査しつつ、変数の型自体はリテラルのまま保つ構文。
// これにより 3 つのスコープ全部を網羅していることを保証できる（1 つでも欠けるとコンパイルエラー）。
const SETTINGS_SCOPES = {
  user: SettingScope.User,
  project: SettingScope.Project,
  local: SettingScope.Local,
} satisfies Record<PluginManagementScope, LoadableSettingScope>;

// 【補足】`--sparse` オプション（sparse checkout で取得するパス）を取得元に付ける。
// git 系（github / git）の取得元以外で指定された場合はエラー。
function sourceWithSparse(
  source: MarketplaceSource,
  sparsePaths?: string[],
): MarketplaceSource {
  if (!sparsePaths?.length) return source;
  if (source.source === 'github' || source.source === 'git') {
    return { ...source, sparsePaths };
  }
  throw new Error(
    `--sparse is only supported for github and git marketplace sources (got: ${source.source}).`,
  );
}

// 【補足】settings に保存する取得元を決める。user 以外のスコープ（project / local）で、ユーザーが
// "./foo" や "../foo" のような相対パスで指定した file/directory 取得元は、絶対パスに解決せず入力どおり保存する。
// 【推測】project の settings はリポジトリにコミットされ他の人の環境でも使われるため、マシン固有の絶対パスを
// 書き込まないようにしている。
function sourceForSettings(
  source: MarketplaceSource,
  scope: PluginManagementScope,
  sourceInput: string,
): MarketplaceSource {
  const input = sourceInput.trim();
  if (
    scope !== 'user' &&
    (source.source === 'file' || source.source === 'directory') &&
    /^\.{1,2}[/\\]/u.test(input)
  ) {
    return { ...source, path: input };
  }
  return source;
}

// 【補足】マーケットプレイスを追加する。処理の流れ:
//   1. parseMarketplaceInput で入力を取得元オブジェクトに変換（形式不正ならエラー）
//   2. --sparse の指定があれば付加
//   3. addMarketplaceSourceFromSource で取得・known_marketplaces.json へ登録（名前はマニフェストから決まる）
//   4. 指定スコープの settings の extraKnownMarketplaces.<名前> に取得元を保存
//   5. プラグイン関連のキャッシュをクリア
// 戻り値の alreadyMaterialized は、同じ取得元がすでに登録済みだったか。
export async function addConfiguredMarketplace(args: {
  settings: MarketplaceSettings;
  sourceInput: string;
  scope: PluginManagementScope;
  sparsePaths?: string[];
  onProgress?: (message: string) => void;
}): Promise<{ name: string; alreadyMaterialized: boolean }> {
  const parsed = await parseMarketplaceInput(args.sourceInput);
  if (!parsed) {
    throw new Error(
      'Invalid marketplace source format. Try: owner/repo, https://..., or ./path',
    );
  }
  // 【補足】`'error' in parsed` はオブジェクトに error プロパティがあるかの判定で、TypeScript は
  // これを型ガードとして扱い、エラー結果か取得元かを絞り込む。
  if ('error' in parsed) {
    throw new Error(parsed.error);
  }

  const source = sourceWithSparse(parsed, args.sparsePaths);
  const { name, resolvedSource, alreadyMaterialized } =
    await addMarketplaceSourceFromSource(source, args.onProgress);
  const saved = args.settings.setValue(
    SETTINGS_SCOPES[args.scope],
    ['extraKnownMarketplaces', name],
    { source: sourceForSettings(resolvedSource, args.scope, args.sourceInput) },
  );
  if (!saved) {
    throw new Error(`Failed to persist marketplace "${name}" settings.`);
  }
  clearAllPluginCaches({ clearOrphanExclusions: false });

  return { name, alreadyMaterialized };
}

// 【補足】指定したスコープの settings から extraKnownMarketplaces.<name> の宣言を削除する。保存失敗は例外。
function removeMarketplaceDeclarations(
  settings: MarketplaceSettings,
  name: string,
  scopes: readonly LoadableSettingScope[],
): void {
  for (const scope of scopes) {
    if (!settings.deleteValue(scope, ['extraKnownMarketplaces', name])) {
      throw new Error(`Failed to persist marketplace "${name}" settings.`);
    }
  }
}

// 【補足】全スコープの settings の enabledPlugins から、このマーケットプレイスのプラグイン（ID の末尾が @name）を削除する。
// マーケットプレイスを消した後に、存在しないプラグインの有効化設定が残らないようにするため。
function removeMarketplaceEnabledPlugins(
  settings: MarketplaceSettings,
  name: string,
  isPluginExcluded: (pluginId: string) => boolean,
): void {
  for (const scope of Object.values(SETTINGS_SCOPES)) {
    const ids = Object.keys(
      settings.forScope(scope).settings.enabledPlugins ?? {},
    ).filter((id) => id.endsWith(`@${name}`) && !isPluginExcluded(id));
    if (ids.length === 0) continue;
    const saved = settings.mutateScope(scope, (editor) => {
      for (const id of ids) editor.delete(['enabledPlugins', id]);
    });
    if (!saved) {
      throw new Error(`Failed to persist plugins from marketplace "${name}".`);
    }
  }
}

// 【補足】削除結果の判別可能なユニオン型:
//   - 'scope-only': 指定スコープの宣言だけ外した（他スコープにまだ宣言があるので実体は残した）。keptCount は残したプラグイン数
//   - 'removed': マーケットプレイスを実体ごと削除した
type RemoveConfiguredMarketplaceResult =
  | { kind: 'scope-only'; scope: PluginManagementScope; keptCount: number }
  | { kind: 'removed'; removedCount: number; skippedCacheRemoval: boolean };

// 【補足】マーケットプレイスを削除する。
//   - scope 指定あり、かつ他のスコープにも宣言がある → そのスコープの宣言だけ削除（'scope-only'）
//   - それ以外 → removeMarketplaceSource で実体とインストール記録を削除し、settings の宣言・有効化設定も削除（'removed'）
// isPluginExcluded に該当するプラグインは削除対象から外れる。`isPluginExcluded = () => false` は分割代入時のデフォルト値。
export async function removeConfiguredMarketplace(args: {
  settings: MarketplaceSettings;
  name: string;
  scope?: PluginManagementScope;
  isPluginExcluded?: (pluginId: string) => boolean;
}): Promise<RemoveConfiguredMarketplaceResult> {
  const { settings, name, scope, isPluginExcluded = () => false } = args;
  if (!loadKnownMarketplacesConfig()[name]) {
    throw new Error(`Marketplace "${name}" not found.`);
  }

  const allScopes = Object.values(SETTINGS_SCOPES);
  const isDeclaredIn = (settingScope: LoadableSettingScope) =>
    Boolean(
      settings.forScope(settingScope).settings.extraKnownMarketplaces?.[name],
    );

  if (scope) {
    const settingScope = SETTINGS_SCOPES[scope];
    if (!isDeclaredIn(settingScope)) {
      throw new Error(
        `Marketplace "${name}" is not declared in ${scope} settings. Omit --scope to remove it from all scopes.`,
      );
    }
    if (
      allScopes.some((other) => other !== settingScope && isDeclaredIn(other))
    ) {
      const { pluginIds } = getInstalledPluginsForMarketplace(
        name,
        isPluginExcluded,
      );
      removeMarketplaceDeclarations(settings, name, [settingScope]);
      clearAllPluginCaches({ clearOrphanExclusions: false });
      return { kind: 'scope-only', scope, keptCount: pluginIds.length };
    }
  }

  const removal = await removeMarketplaceSource(name, isPluginExcluded);
  removeMarketplaceDeclarations(
    settings,
    name,
    scope ? [SETTINGS_SCOPES[scope]] : allScopes,
  );
  removeMarketplaceEnabledPlugins(settings, name, isPluginExcluded);
  clearAllPluginCaches({ clearOrphanExclusions: false });
  invalidateInstalledPluginsCache();
  return {
    kind: 'removed',
    removedCount: removal.removedPluginIds.length,
    skippedCacheRemoval: removal.skippedCacheRemoval ?? false,
  };
}
