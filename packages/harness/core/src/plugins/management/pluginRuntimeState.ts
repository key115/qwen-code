/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolve, sep } from 'node:path';

import { buildPluginId, parsePluginIdentifier } from '../pluginIdentifier.js';
import { getEffectiveBlockedMarketplaces } from '../pluginPolicy.js';
import type { LoadedPlugin, PluginError } from '../types.js';
import {
  type InstalledPluginsState,
} from './installedPluginsManager.js';

// 【補足】このファイルの役割: 「インストール済みプラグイン一覧」画面（/plugin 管理 UI など）に
// 表示する行データ（PluginRuntimeItem）を組み立てる純粋関数を提供する。
// 入力は 3 種類の情報源:
//   1. ディスク上のインストール記録（installedState: installed_plugins.json 相当）
//   2. 現在のセッションで実際にロードされているプラグイン（runtimePlugins）
//   3. ロード時に発生したエラー（pluginErrors）
// これらを突き合わせ、「有効/無効」「再読み込みが必要か」「上位スコープに隠されているか（shadowed）」
// 「削除待ちか」などを判定する。主な呼び出し元は
// packages/harness/core/src/plugins/management/pluginManager.ts の buildPluginRuntimeItems({...}) 呼び出し。

// 【補足】以下の *Item インターフェースは `type` プロパティの文字列リテラルで種類を区別する
// 「判別可能ユニオン（discriminated union）」の構成要素。Java の sealed interface + record に近く、
// `if (item.type === 'plugin')` と書くと TypeScript がその分岐内で型を自動的に絞り込む。

// 【補足】正常にロードされた（またはインストール記録とランタイムが一致した）プラグイン 1 行分。
// needsReload: ディスク上の有効/無効設定と現在のランタイム状態が食い違う（再起動/リロードで反映される）。
// pendingRemoval: ランタイムにはあるがインストール記録が無い（次回リロードで消える）。
// shadowed/shadowedBy: 同じプラグインが優先度の高い別スコープでも入っていて、こちらは使われない。
// canToggle: UI 上で有効/無効を切り替えられるか（外部管理のインストールでは false になり得る）。
export interface InstalledPluginItem {
  type: 'plugin';
  id: string;
  name: string;
  plugin: LoadedPlugin;
  marketplace: string;
  isEnabled: boolean;
  errorCount: number;
  needsReload?: boolean;
  pendingRemoval?: boolean;
  installScope?: string;
  shadowed?: boolean;
  shadowedBy?: string;
  canToggle?: boolean;
}

// 【補足】ロードに失敗し、ランタイムに存在しないプラグイン（エラーのみを持つ行）。
export interface FailedPluginItem {
  type: 'failed-plugin';
  id: string;
  name: string;
  marketplace: string;
  errorCount: number;
  errors: PluginError[];
}

export type PluginMcpServerStatus =
  | 'connected'
  | 'disabled'
  | 'pending'
  | 'needs-auth'
  | 'failed';

// 【補足】プラグインが提供する MCP（Model Context Protocol）サーバー 1 件分の行。
// 親プラグイン行の下にインデント（indented）して表示される。
export interface PluginMcpServerItem {
  type: 'mcp-server';
  id: string;
  name: string;
  status: PluginMcpServerStatus;
  indented: boolean;
  parentPlugin?: string;
  parentScope?: string;
}

// 【補足】ディスクにはインストールされているが、現セッションではまだロードされていないプラグイン。
// needsReload は常に true（リテラル型 `true`）で、反映には再読み込みが必要であることを示す。
export interface PendingPluginItem {
  type: 'pending-plugin';
  id: string;
  name: string;
  installPath: string;
  scope: string;
  isEnabled: boolean;
  needsReload: true;
  shadowed?: boolean;
  shadowedBy?: string;
}

export type PluginRuntimeItem =
  | InstalledPluginItem
  | FailedPluginItem
  | PluginMcpServerItem
  | PendingPluginItem;

// 【補足】buildPluginRuntimeItems() の引数。
// isPluginExcluded: 表示対象から完全に除外するプラグイン ID の判定関数（省略時は何も除外しない）。
// enabledPlugins: 設定ファイル上の「プラグイン ID → 有効フラグ」。キーがある＝設定済み。
// blockedMarketplaces: ポリシーでブロックされたマーケットプレイス名（これに属するものは表示しない）。
// cwd: 現在の作業ディレクトリ。project/local スコープのインストールが今のプロジェクトに該当するかの判定に使う。
export interface BuildPluginRuntimeItemsOptions {
  isPluginExcluded?: (pluginId: string) => boolean;
  runtimePlugins: LoadedPlugin[];
  pluginErrors: PluginError[];
  enabledPlugins?: Readonly<Record<string, boolean>>;
  blockedMarketplaces?: readonly string[];
  installedState: InstalledPluginsState;
  cwd: string;
  /** Product-computed state for externally managed installations. （外部管理されたインストールについて、製品側が計算した状態） */
  additionalPluginStates?: ReadonlyMap<string, { enabled: boolean; canToggle: boolean }>;
  /** Live connection status per MCP server name; missing names render as pending. （MCP サーバー名ごとの現在の接続状態。含まれない名前は pending として表示する） */
  mcpServerStatuses?: ReadonlyMap<string, PluginMcpServerStatus>;
}

// 【補足】インストールスコープの優先順位（数値が小さいほど優先）。同じプラグインが複数スコープに
// ある場合、先頭（最優先）のものが実際に使われ、それ以外は shadowed（隠される）扱いになる。
// 例: project と user の両方に入っていれば project が勝ち、user 側は shadowedBy='project'。
const SCOPE_ORDER: Record<string, number> = {
  flag: 0,
  local: 1,
  project: 2,
  user: 3,
  managed: 4,
  builtin: 5,
};

// 【補足】インストール記録の projectPath が現在の cwd に当てはまるかを判定する。
// projectPath が無ければ常に該当。あれば cwd がそのディレクトリ自身か配下（`${path}${sep}` で前方一致）
// のときだけ該当する。`/a/foo` が `/a/foobar` に誤マッチしないよう区切り文字 sep を付けて比較している。
function projectPathApplies(
  entryProjectPath: string | undefined,
  cwd: string,
): boolean {
  if (!entryProjectPath) return true;
  const entryPath = resolve(entryProjectPath);
  const currentPath = resolve(cwd);
  return (
    currentPath === entryPath || currentPath.startsWith(`${entryPath}${sep}`)
  );
}

/**
 * Build the installed-plugin state consumed by interactive renderers. Disk is
 * authoritative for installed plugins; session-only and built-in plugins do not
 * require an installation record. Other runtime plugins expose pending removal.
 *
 * 日本語
 * 対話型 UI（レンダラー）が使う「インストール済みプラグインの状態」を組み立てる。
 * インストール済みかどうかはディスク上の記録が正（authoritative）とする。
 * セッション限定（--plugin-dir 等の flag 由来）や組み込み（built-in）プラグインはインストール記録を必要としない。
 * それ以外で記録が無いランタイムプラグインは「削除待ち（pending removal）」として表示する。
 *
 * 【補足】処理の流れ:
 *   1. 除外・ブロック判定用のヘルパーと、有効 ID / 設定済み ID の集合を用意する。
 *   2. エラーをプラグイン名ごとにまとめ、ランタイムに存在しないものを failed-plugin 行にする。
 *   3. ディスクのインストール記録をスコープ優先順に並べ、先頭を有効エントリ、残りを shadowed として行を作る。
 *      ランタイムにあれば plugin 行（＋配下の mcp-server 行）、無ければ pending-plugin 行。
 *   4. 記録側で処理されなかったランタイムプラグイン（flag/builtin/削除待ち）を最後に追加する。
 */
export function buildPluginRuntimeItems(
  options: BuildPluginRuntimeItemsOptions,
): PluginRuntimeItem[] {
  const {
    runtimePlugins,
    pluginErrors,
    installedState,
    cwd,
  } = options;
  const isPluginExcluded = options.isPluginExcluded ?? (() => false);
  const enabledIds = new Set(
    Object.entries(options.enabledPlugins ?? {})
      .filter(([, enabled]) => enabled)
      .map(([pluginId]) => pluginId)
      .filter((pluginId) => !isPluginExcluded(pluginId)),
  );
  const configuredIds = new Set(
    Object.keys(options.enabledPlugins ?? {}).filter(
      (pluginId) => !isPluginExcluded(pluginId),
    ),
  );
  const items: PluginRuntimeItem[] = [];
  const blockedMarketplaceSet = new Set(
    getEffectiveBlockedMarketplaces(options.blockedMarketplaces),
  );
  const isBlockedMarketplace = (marketplace: string | undefined): boolean =>
    !!marketplace && blockedMarketplaceSet.has(marketplace.toLowerCase());
  const isBlockedPluginId = (pluginId: string): boolean => {
    if (isPluginExcluded(pluginId)) return true;
    return isBlockedMarketplace(parsePluginIdentifier(pluginId).marketplace);
  };
  // 【補足】PluginError はユニオン型で、種類によって marketplace / pluginId を持たないものもある。
  // `'marketplace' in error` は「そのプロパティを持つ型」に絞り込む型ガード（Java の instanceof に近い）。
  const isBlockedPluginError = (error: PluginError): boolean => {
    if ('marketplace' in error && isBlockedMarketplace(error.marketplace)) {
      return true;
    }
    if (
      'pluginId' in error &&
      error.pluginId &&
      isBlockedPluginId(error.pluginId)
    ) return true;
    return isBlockedMarketplace(error.source);
  };

  const errorsByPlugin = new Map<string, PluginError[]>();
  for (const error of pluginErrors) {
    if (isBlockedPluginError(error)) continue;
    const pluginName =
      ('pluginId' in error ? error.pluginId : undefined) ?? error.source;
    const errors = errorsByPlugin.get(pluginName) ?? [];
    errors.push(error);
    errorsByPlugin.set(pluginName, errors);
  }

  // 【補足】ランタイム（現セッションでロード済み）のプラグインを ID で引けるようにする。
  // flagLoadedNames は --plugin-dir 等のフラグで読み込まれたもの。フラグ由来は全インストールスコープより優先され、
  // 同名のインストール済みエントリはすべて shadowed（shadowedBy='flag'）になる。
  const runtimeMap = new Map<string, LoadedPlugin>();
  const runtimeNames = new Set<string>();
  const flagLoadedNames = new Set<string>();
  for (const plugin of runtimePlugins) {
    const pluginId = buildPluginId(plugin.name, plugin.source);
    if (isPluginExcluded(pluginId)) continue;
    runtimeMap.set(pluginId, plugin);
    runtimeNames.add(plugin.name);
    if (plugin.source === 'flag') flagLoadedNames.add(plugin.name);
  }

  for (const [name, errors] of errorsByPlugin) {
    if (runtimeNames.has(name)) continue;
    items.push({
      type: 'failed-plugin',
      id: `failed-${name}`,
      name,
      marketplace: errors[0]?.source ?? '',
      errorCount: errors.length,
      errors,
    });
  }

  // 【補足】ここからディスク上のインストール記録を 1 プラグインずつ処理する。
  // managed スコープ（管理者配布）は additionalPluginStates が渡された場合のみ表示し、
  // そうでなければ非表示にして、ランタイム側の残り処理（末尾ループ）でも重複表示しないよう processed 扱いにする。
  // 設定（enabledPlugins）に一度も現れないプラグインは表示しない。
  const processedRuntimeIds = new Set<string>();
  for (const [pluginId, entries] of Object.entries(installedState.plugins)) {
    if (isPluginExcluded(pluginId)) continue;
    const { marketplace, name } = parsePluginIdentifier(pluginId);
    if (isBlockedMarketplace(marketplace)) continue;
    const additionalState = options.additionalPluginStates?.get(pluginId);
    const hasManagedEntry = entries.some((entry) => entry.scope === 'managed');
    const visibleEntries = additionalState
      ? entries
      : entries.filter((entry) => entry.scope !== 'managed');
    if (hasManagedEntry && visibleEntries.length === 0) {
      processedRuntimeIds.add(pluginId);
      continue;
    }
    if (!entries.length) continue;
    if (!additionalState && !configuredIds.has(pluginId)) continue;

    const sortedEntries = visibleEntries
      .filter(
        (entry) =>
          (entry.scope !== 'project' && entry.scope !== 'local') ||
          projectPathApplies(entry.projectPath, cwd),
      )
      .sort(
        (a, b) => (SCOPE_ORDER[a.scope] ?? 99) - (SCOPE_ORDER[b.scope] ?? 99),
      );
    const shadowedByFlag = flagLoadedNames.has(name || pluginId);
    let primaryEntry: (typeof sortedEntries)[0] | null = null;

    // 【補足】先頭（最優先スコープ）のエントリだけが実際に有効。2 件目以降、またはフラグで同名が
    // 読み込まれている場合は shadowed。needsReload はディスク上の有効設定とランタイム状態の不一致で判定する。
    for (let index = 0; index < sortedEntries.length; index++) {
      const entry = sortedEntries[index];
      const isShadowed = index > 0 || shadowedByFlag;
      if (!primaryEntry) primaryEntry = entry;

      const runtimePlugin = !isShadowed ? runtimeMap.get(pluginId) : undefined;
      const isAdditionalEntry = !!additionalState && entry.scope === 'managed';
      const diskEnabled = isAdditionalEntry ? additionalState.enabled : enabledIds.has(pluginId);

      if (runtimePlugin && !isShadowed) {
        processedRuntimeIds.add(pluginId);
        const runtimeEnabled = runtimePlugin.enabled !== false;
        items.push({
          type: 'plugin',
          id: `plugin-${runtimePlugin.name}`,
          name: runtimePlugin.displayName ?? runtimePlugin.name,
          plugin: runtimePlugin,
          marketplace: runtimePlugin.source ?? '',
          isEnabled: diskEnabled,
          errorCount: errorsByPlugin.get(runtimePlugin.name)?.length ?? 0,
          needsReload: isAdditionalEntry ? false : runtimeEnabled !== diskEnabled,
          installScope: entry.scope,
          canToggle: !isAdditionalEntry || additionalState.canToggle,
        });

        for (const serverName of Object.keys(runtimePlugin.mcpServers ?? {})) {
          items.push({
            type: 'mcp-server',
            id: `mcp-${runtimePlugin.name}-${serverName}`,
            name: serverName,
            status: diskEnabled
              ? (options.mcpServerStatuses?.get(serverName) ?? 'pending')
              : 'disabled',
            indented: true,
            parentPlugin: runtimePlugin.name,
            parentScope: entry.scope,
          });
        }
      } else if (isShadowed) {
        const shadowedBy = shadowedByFlag ? 'flag' : primaryEntry.scope;
        const shadowedRuntimePlugin = runtimeMap.get(pluginId);
        if (shadowedRuntimePlugin) {
          items.push({
            type: 'plugin',
            id: `plugin-${shadowedRuntimePlugin.name}-${entry.scope}`,
            name:
              shadowedRuntimePlugin.displayName ?? shadowedRuntimePlugin.name,
            plugin: shadowedRuntimePlugin,
            marketplace: shadowedRuntimePlugin.source ?? '',
            isEnabled: enabledIds.has(pluginId),
            errorCount: 0,
            installScope: entry.scope,
            shadowed: true,
            shadowedBy,
          });
        } else {
          items.push({
            type: 'pending-plugin',
            id: `pending-${pluginId}-${entry.scope}`,
            name: name || pluginId,
            installPath: entry.installPath,
            scope: entry.scope,
            isEnabled: enabledIds.has(pluginId),
            needsReload: true,
            shadowed: true,
            shadowedBy,
          });
        }
      } else {
        items.push({
          type: 'pending-plugin',
          id: `pending-${pluginId}-${entry.scope}`,
          name: name || pluginId,
          installPath: entry.installPath,
          scope: entry.scope,
          isEnabled: diskEnabled,
          needsReload: true,
        });
      }
    }
  }

  // 【補足】インストール記録と対応付かなかったランタイムプラグインを追加する。
  // flag 由来・builtin はインストール不要なので通常表示、それ以外は「記録が消えた＝削除待ち」として
  // pendingRemoval / needsReload を立てる（例: 別プロセスでアンインストールされた直後）。
  for (const [pluginId, plugin] of runtimeMap) {
    if (processedRuntimeIds.has(pluginId)) continue;
    if (isBlockedMarketplace(parsePluginIdentifier(pluginId).marketplace)) {
      continue;
    }
    const isFlagLoaded = plugin.source === 'flag';
    const isBuiltin = plugin.isBuiltin === true;
    const requiresInstallation = !isFlagLoaded && !isBuiltin;
    items.push({
      type: 'plugin',
      id: `plugin-${plugin.name}`,
      name: plugin.displayName ?? plugin.name,
      plugin,
      marketplace: plugin.source ?? '',
      isEnabled: plugin.enabled !== false,
      errorCount: errorsByPlugin.get(plugin.name)?.length ?? 0,
      pendingRemoval: requiresInstallation,
      needsReload: requiresInstallation,
      installScope: isFlagLoaded ? 'flag' : isBuiltin ? 'builtin' : undefined,
    });
  }

  return items;
}
