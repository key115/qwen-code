/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isPluginBlockedByPolicy } from '../pluginPolicy.js';
import {
  getPluginInstallationsFresh,
  isManagedLocked,
} from './installedPluginsManager.js';
import {
  findEnabledDependents,
  getLoadedPluginId,
  resolveDependencyOrder,
} from './pluginDependencies.js';
import type { LoadedPlugin } from '../types.js';
import type { PluginScope } from '../schemas.js';

// 【補足】このファイルの役割: プラグインの有効化/無効化を設定に書き込む中核処理 setPluginEnabledOp() を提供する。
// 書き込む前に次のガード（防御チェック）を順に行う:
//   ポリシーによるブロック → 管理者ロック → 依存の有効化 → 依存元（逆依存）の確認 → 冪等性（既に同じ状態か）
// 設定の読み書きは PluginSettingsAccessor インターフェース経由で行い、ファイル I/O の詳細は CLI 側に任せる。
// 主な呼び出し元: pluginManager.ts の PluginManager.setPluginEnabled()（除外フィルタ付きのラッパー）。

// ---------------------------------------------------------------------------
// Types
// （型定義）
// ---------------------------------------------------------------------------

// 【補足】成功時の結果。`ok: true` というリテラル型を持たせることで、`if (result.ok)` の判定だけで
// TypeScript が EnableDisableResult / EnableDisableError のどちらかに型を絞り込める（判別可能なユニオン型）。
// Java なら例外で失敗を表すところを、ここでは戻り値で表している。
export interface EnableDisableResult {
  ok: true;
  pluginId: string;
  enabled: boolean;
  message?: string;
}

export interface EnableDisableError {
  ok: false;
  error: string;
  /** Hint guiding the user to the correct scope. （正しいスコープへユーザーを案内するヒント） */
  hint?: string;
}

/**
 * Minimal settings accessor — the CLI layer passes in its LoadedSettings
 * wrapper so core stays I/O-agnostic.
 *
 * 日本語
 * 最小限の設定アクセサー。CLI 層が LoadedSettings のラッパーを渡すことで、core は I/O（ファイル読み書き）に
 * 依存しないままでいられる。
 * 【補足】pluginManager.ts の PluginManagerSettingsStore はこのインターフェースを拡張（extends）したもの。
 */
export interface PluginSettingsAccessor {
  /** Read merged plugin IDs whose `enabledPlugins[id]` value is `true`. （マージ済み設定で `enabledPlugins[id]` が `true` のプラグイン ID を読む） */
  getEnabledPlugins(): string[];
  /** Read merged plugin IDs whose `enabledPlugins[id]` value is `false`. （マージ済み設定で `enabledPlugins[id]` が `false` のプラグイン ID を読む） */
  getDisabledPlugins(): string[];
  /** Read the full merged plugins settings (for policy check). （ポリシーチェック用に、マージ済みのプラグイン設定全体を読む） */
  getPluginsSettings(): {
    disabled?: string[];
    blockedMarketplaces?: string[];
  };
  /** Write a single plugin enabled/disabled value at a specific scope. （指定スコープに、1 つのプラグインの有効/無効の値を書き込む。永続化に成功したら true） */
  setPluginEnabled(
    scope: PluginScope | 'user',
    pluginId: string,
    enabled: boolean,
  ): boolean;
}

// ---------------------------------------------------------------------------
// Core operation
// （中核となる操作）
// ---------------------------------------------------------------------------

/**
 * Enable or disable a plugin.
 *
 * 日本語
 * プラグインを有効化または無効化する。
 * 【補足】処理の順序:
 *   1. 有効化時: 組織ポリシーでブロックされていれば拒否
 *   2. 無効化時: 管理者（managed）が無効化を禁止したプラグインなら拒否
 *   3. 有効化時: 依存プラグインを先に有効化（enableInstalledDependencies）
 *   4. 無効化時: このプラグインに依存する有効なプラグインがあれば拒否
 *   5. すでに目的の状態なら何もせず成功を返す（冪等性 = 何度呼んでも結果が同じ）
 *   6. 設定に書き込む（組み込みプラグインは常に user スコープ）
 * 失敗は例外ではなく `{ ok: false, error }` で返すので、呼び出し側は戻り値を必ず確認する。
 *
 * @param pluginId Full plugin ID (`name@marketplace`) or bare name for builtins. （完全なプラグイン ID（`name@marketplace`）。組み込みプラグインは名前のみ）
 * @param enabled  `true` to enable, `false` to disable. （`true` で有効化、`false` で無効化）
 * @param settings Settings accessor provided by the CLI layer. （CLI 層から渡される設定アクセサー）
 * @param options  Additional context. （追加の文脈情報）
 */
export function setPluginEnabledOp(
  pluginId: string,
  enabled: boolean,
  settings: PluginSettingsAccessor,
  options?: {
    /** Explicit scope — defaults to 'user'. （明示的なスコープ。省略時は 'user'） */
    scope?: PluginScope;
    /** Currently loaded plugins (for dependency checks). （現在読み込まれているプラグイン。依存チェック用。省略すると依存チェックは行わない） */
    loadedPlugins?: LoadedPlugin[];
    /** Whether the plugin is a builtin. （組み込みプラグインかどうか） */
    isBuiltin?: boolean;
    /** Internal escape hatch for bulk disable operations. （一括無効化のための内部用の抜け道。依存元チェックを省略する） */
    skipDependentCheck?: boolean;
    /** Internal escape hatch when dependencies were already handled. （依存の処理が済んでいるときの内部用の抜け道。依存の有効化を省略する） */
    skipDependencyCheck?: boolean;
    /** Keep recursive dependency writes on the caller's management path. （依存の再帰的な書き込みも、呼び出し元の管理経路（ラッパー）を通るようにする） */
    // 【補足】PluginManager.setPluginEnabled() は自分自身をここに渡し、依存の有効化でも
    // 製品の除外チェックが効くようにしている。未指定なら setPluginEnabledOp を直接使う。
    toggleDependency?: typeof setPluginEnabledOp;
  },
): EnableDisableResult | EnableDisableError {
  const scope = options?.scope ?? 'user';

  // --- Policy guard: block enabling org-blocked plugins ---
  // --- ポリシーガード: 組織によってブロックされたプラグインの有効化を拒否する ---
  if (enabled) {
    const pluginSettings = settings.getPluginsSettings();
    if (isPluginBlockedByPolicy(pluginId, { plugins: pluginSettings })) {
      return {
        ok: false,
        error: `Plugin "${pluginId}" is blocked by organization policy.`,
      };
    }
  }

  // --- Enterprise guard: forbid disabling locked managed entries
  // (admin-enforced via userCanDisable=false, or userVisible=false which
  // leaves no UI affordance to re-enable). ---
  //
  // 日本語
  // --- 企業向けガード: ロックされた managed（管理者配布）エントリの無効化を禁止する
  // （管理者が userCanDisable=false で強制した場合、または userVisible=false で UI に表示されず
  // 再有効化する手段がない場合）。---
  // 【補足】getPluginInstallationsFresh() はキャッシュを使わずディスクから最新のインストール記録を読む。
  if (!enabled) {
    if (getPluginInstallationsFresh(pluginId).some(isManagedLocked)) {
      return {
        ok: false,
        error: `Plugin "${pluginId}" is blocked by enterprise policy and cannot be disabled.`,
      };
    }
  }

  // --- Built-in plugins always write at user scope ---
  // --- 組み込みプラグインは常に user スコープに書き込む ---
  const writeScope = options?.isBuiltin ? 'user' : scope;

  // --- Read current state ---
  // --- 現在の状態を読む ---
  // 【補足】enabled と disabled の両方に載っている場合（スコープ間で値が異なる等）は無効扱い。
  let enabledList = settings.getEnabledPlugins();
  let disabledList = settings.getDisabledPlugins();

  const isCurrentlyEnabled =
    enabledList.includes(pluginId) && !disabledList.includes(pluginId);
  const isCurrentlyDisabled = disabledList.includes(pluginId);

  if (enabled && options?.loadedPlugins && !options.skipDependencyCheck) {
    const dependencyResult = enableInstalledDependencies(
      pluginId,
      settings,
      options.loadedPlugins,
      scope,
      options.toggleDependency,
    );
    if (!dependencyResult.ok) {
      return dependencyResult;
    }
    // 【補足】依存の有効化で設定が書き換わった可能性があるので読み直す。
    // ただし isCurrentlyEnabled/Disabled は上で計算済みで再計算されない点に注意。
    enabledList = settings.getEnabledPlugins();
    disabledList = settings.getDisabledPlugins();
  }

  // --- Reverse-dependency guard on disable ---
  // --- 無効化時の逆依存ガード（これに依存する有効なプラグインがあれば拒否） ---
  if (!enabled && options?.loadedPlugins && !options.skipDependentCheck) {
    const deps = findEnabledDependents(pluginId, options.loadedPlugins);
    if (deps.length > 0) {
      return {
        ok: false,
        error: `Cannot disable "${pluginId}" because enabled plugins depend on it: ${deps.join(', ')}. Disable those plugins first.`,
      };
    }
  }

  // --- Idempotency ---
  // --- 冪等性: すでに目的の状態なら書き込まずに成功を返す ---
  if (enabled && isCurrentlyEnabled) {
    return {
      ok: true,
      pluginId,
      enabled: true,
      message: `Plugin "${pluginId}" is already enabled.`,
    };
  }
  if (!enabled && isCurrentlyDisabled) {
    return {
      ok: true,
      pluginId,
      enabled: false,
      message: `Plugin "${pluginId}" is already disabled.`,
    };
  }

  // --- Mutate settings ---
  // --- 設定を書き換える ---
  if (!settings.setPluginEnabled(writeScope, pluginId, enabled)) {
    return {
      ok: false,
      error: `Failed to persist plugin "${pluginId}" settings.`,
    };
  }

  return {
    ok: true,
    pluginId,
    enabled,
    message: enabled
      ? `Plugin "${pluginId}" enabled.`
      : `Plugin "${pluginId}" disabled.`,
  };
}

// ---------------------------------------------------------------------------
// Convenience wrappers
// （便利なラッパー関数）
// ---------------------------------------------------------------------------

/**
 * Disable all currently-enabled plugins.
 * Returns an array of results (one per plugin toggled).
 *
 * 日本語
 * 現在有効なすべてのプラグインを無効化する。
 * 結果の配列（切り替えたプラグインごとに 1 つ）を返す。
 * 【補足】設定上の有効プラグインと、読み込み済みで有効なプラグインの和集合を対象にする。
 * 全部まとめて無効化するので依存元チェックは省略している（skipDependentCheck: true）。
 * plugins/index.ts から公開されているが、PluginManager.disableAll() は別実装を使っている。
 */
export function disableAllPluginsOp(
  settings: PluginSettingsAccessor,
  options?: {
    loadedPlugins?: LoadedPlugin[];
  },
): Array<EnableDisableResult | EnableDisableError> {
  const enabled = settings.getEnabledPlugins();
  const disabled = settings.getDisabledPlugins();

  // Plugins that are truly enabled = in enabled list AND not overridden by disabled
  // 本当に有効なプラグイン = 有効リストにあり、かつ無効リストで上書きされていないもの
  const disabledSet = new Set(disabled);
  const toDisable = enabled.filter((id) => !disabledSet.has(id));

  const loadedIds =
    options?.loadedPlugins
      ?.filter((plugin) => plugin.enabled !== false)
      .map((plugin) => getLoadedPluginId(plugin)) ?? [];
  const allToDisable = [...new Set([...toDisable, ...loadedIds])];

  return allToDisable.map((pluginId) =>
    setPluginEnabledOp(pluginId, false, settings, {
      loadedPlugins: options?.loadedPlugins,
      skipDependentCheck: true,
    }),
  );
}

// 【補足】plugin を有効化する前に、その依存（推移的な依存も含む）を依存される側から順に有効化する。
//   1. resolveDependencyOrder() で依存順を求める（循環があればエラー）
//   2. 順序の最後の要素は plugin 自身なので slice(0, -1) で除外し、依存だけを処理する
//   3. 読み込まれていない依存があれば「未インストール」エラー（ここでは自動インストールしない）
//   4. すでに有効な依存はスキップし、無効なものだけ toggleDependency で有効化する
// メモリ上の LoadedPlugin.enabled も true に更新し、後続の判定と整合させる。
function enableInstalledDependencies(
  pluginId: string,
  settings: PluginSettingsAccessor,
  loadedPlugins: LoadedPlugin[],
  scope: PluginScope,
  toggleDependency: typeof setPluginEnabledOp = setPluginEnabledOp,
): EnableDisableResult | EnableDisableError {
  const orderResult = resolveDependencyOrder(pluginId, loadedPlugins);
  if ('cycle' in orderResult) {
    return {
      ok: false,
      error: `Cannot enable "${pluginId}" because its dependency graph has a cycle: ${orderResult.cycle.join(' -> ')}.`,
    };
  }

  const pluginMap = new Map<string, LoadedPlugin>();
  for (const plugin of loadedPlugins) {
    pluginMap.set(getLoadedPluginId(plugin), plugin);
    pluginMap.set(plugin.name, plugin);
  }

  const disabled = new Set(settings.getDisabledPlugins());
  for (const depId of orderResult.order.slice(0, -1)) {
    const dependency = pluginMap.get(depId);
    if (!dependency) {
      return {
        ok: false,
        error: `Cannot enable "${pluginId}" because dependency "${depId}" is not installed.`,
      };
    }

    if (dependency.enabled !== false && !disabled.has(depId)) {
      continue;
    }

    const result = toggleDependency(depId, true, settings, {
      scope,
      loadedPlugins,
      skipDependencyCheck: true,
    });
    if (!result.ok) {
      return result;
    }
    dependency.enabled = true;
    disabled.delete(depId);
  }

  return { ok: true, pluginId, enabled: true };
}
