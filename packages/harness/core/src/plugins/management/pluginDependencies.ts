/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parsePluginIdentifier, buildPluginId } from '../pluginIdentifier.js';
import { isPluginInstalled } from './installedPluginsManager.js';
import { installPluginOp } from './pluginOperations.js';
import type { LoadedPlugin, PluginError } from '../types.js';
import type { PluginScope } from '../schemas.js';

// 【補足】このファイルの役割: プラグイン間の依存関係（manifest の dependencies）を扱うユーティリティ群。
// - checkDependencies(): 1 つのプラグインの依存がインストール済み・有効かを調べる
// - verifyAndDemoteDependencies(): 依存が満たされないプラグインを「無効扱いに降格（demote）」する。
//   pluginManager.ts のプラグイン読み込み処理（loadPlugins 系）から呼ばれる
// - autoInstallDependencies(): 未インストールの依存をマーケットプレイスから自動インストールする
//   （pluginManager.ts のインストール処理から呼ばれる）
// - resolveDependencyOrder() / findEnabledDependents(): 有効化・無効化時の順序決定と逆依存の検出
//   （pluginEnableDisable.ts から呼ばれる）
// プラグイン ID は「name@marketplace」形式（例: "formatter@official"）。ローカル/フラグ指定の
// プラグインはマーケットプレイスを持たないため、名前だけで照合するケースがある点に注意。

// ---------------------------------------------------------------------------
// Types
// （型定義）
// ---------------------------------------------------------------------------

// 【補足】checkDependencies() の戻り値。依存がすべて揃っているか、揃っているもの/いないものの一覧。
export interface DependencyCheckResult {
  /** All dependencies satisfied （すべての依存が満たされているか） */
  satisfied: boolean;
  /** Dependencies that are installed and enabled （インストール済みかつ有効な依存の ID 一覧） */
  resolved: string[];
  /** Dependencies that are missing or disabled （未インストールまたは無効な依存の一覧） */
  unsatisfied: DependencyIssue[];
}

export interface DependencyIssue {
  /** The dependency reference as written in manifest （manifest に書かれたままの依存の参照文字列） */
  ref: string;
  /** Resolved plugin ID (name@marketplace) （解決後のプラグイン ID。name@marketplace 形式） */
  pluginId: string;
  /** Why it's unsatisfied （満たされない理由） */
  // 【補足】文字列リテラルのユニオン型（Java の enum に近いが、実体はただの文字列）。
  // 'not-installed' のものだけが autoInstallDependencies() の自動インストール対象になる。
  reason: 'not-installed' | 'not-enabled' | 'not-found-in-marketplace';
}

// 【補足】autoInstallDependencies() の戻り値。成功したプラグイン ID と、失敗したものとその理由。
export interface AutoInstallResult {
  installed: string[];
  failed: Array<{ pluginId: string; error: PluginError }>;
}

// 【補足】読み込み済みプラグインから一意な ID（"name@source"、source が無ければ "name"）を作る。
// Pick<LoadedPlugin, 'name' | 'source'> は「LoadedPlugin のうち name と source だけを持つ型」。
// テストなどで LoadedPlugin 全体を用意しなくても呼べるよう、必要最小限の型にしている。
// pluginMcpOwner.ts、pluginManager.ts など多数から呼ばれる、ID 生成の共通窓口。
export function getLoadedPluginId(plugin: Pick<LoadedPlugin, 'name' | 'source'>): string {
  return buildPluginId(plugin.name, plugin.source);
}

// 【補足】manifest の dependencies の 1 要素を文字列に正規化する。
// 依存は文字列（"foo" や "foo@market"）でも、オブジェクト（{ name: "foo", marketplace: "market" }）でも
// 書けるため、どちらも "foo@market" / "foo" 形式にそろえる。引数が unknown なのは、manifest が
// 外部ファイル由来で形が保証されないため（想定外の値は `${dep}` で文字列化してエラー表示に使える形にする）。
export function dependencyRefToString(dep: unknown): string {
  if (typeof dep === 'string') return dep;
  if (
    dep &&
    typeof dep === 'object' &&
    'name' in dep &&
    typeof (dep as { name: unknown }).name === 'string'
  ) {
    const obj = dep as { name: string; marketplace?: unknown };
    return typeof obj.marketplace === 'string'
      ? `${obj.name}@${obj.marketplace}`
      : obj.name;
  }
  return `${dep}`;
}

// 【補足】依存参照を完全なプラグイン ID に解決する。
// 依存側でマーケットプレイスが省略されていれば、依存元プラグイン自身の source（マーケットプレイス）を補う。
// 例: market "official" のプラグインが "lint" に依存 → "lint@official" と解釈する。
export function resolveDependencyPluginId(
  dependency: unknown,
  plugin: LoadedPlugin,
): string {
  const depRef = dependencyRefToString(dependency);
  const { name, marketplace } = parsePluginIdentifier(depRef);
  const resolvedMarketplace = marketplace ?? plugin.source;
  return resolvedMarketplace ? buildPluginId(name, resolvedMarketplace) : name;
}

// ---------------------------------------------------------------------------
// Dependency checking
// （依存関係のチェック）
// ---------------------------------------------------------------------------

/**
 * Check if all dependencies of a plugin are satisfied.
 *
 *
 * 日本語
 * プラグインのすべての依存が満たされているかを確認する。
 * 【補足】判定は 2 段階: (1) インストール済みか（installedPluginsManager の記録を参照）、
 * (2) 有効化されているか（enabledPluginIds に含まれるか）。どちらも完全 ID と名前だけの両方で照合する。
 *
 * @param plugin The plugin whose dependencies to check （依存を調べる対象プラグイン）
 * @param enabledPluginIds Set of currently enabled plugin IDs （現在有効なプラグイン ID の集合）
 * @returns Result indicating whether all deps are met （すべての依存が満たされているかを示す結果）
 */
export function checkDependencies(
  plugin: LoadedPlugin,
  enabledPluginIds: Set<string>,
): DependencyCheckResult {
  const deps = plugin.manifest.dependencies ?? [];
  const resolved: string[] = [];
  const unsatisfied: DependencyIssue[] = [];

  for (const dep of deps) {
    const depRef = dependencyRefToString(dep);
    const { name } = parsePluginIdentifier(depRef);
    const depPluginId = resolveDependencyPluginId(dep, plugin);

    // Check if installed
    // インストール済みかを確認する
    if (!isPluginInstalled(depPluginId)) {
      // Also try bare name match (for local plugins)
      // 名前だけでの一致も試す（マーケットプレイスを持たないローカルプラグイン向け）
      const bareInstalled = isPluginInstalled(name);
      if (!bareInstalled) {
        unsatisfied.push({
          ref: depRef,
          pluginId: depPluginId,
          reason: 'not-installed',
        });
        continue;
      }
    }

    // Check if enabled
    // 有効化されているかを確認する
    if (!enabledPluginIds.has(depPluginId) && !enabledPluginIds.has(name)) {
      unsatisfied.push({
        ref: depRef,
        pluginId: depPluginId,
        reason: 'not-enabled',
      });
      continue;
    }

    resolved.push(depPluginId);
  }

  return {
    satisfied: unsatisfied.length === 0,
    resolved,
    unsatisfied,
  };
}

// 【補足】読み込んだ全プラグインについて依存を検証し、依存が満たされないプラグインを「降格（demote）」
// ＝有効なのに実際には起動させない対象として返す。pluginManager.ts のプラグイン読み込み時に呼ばれる。
// 処理の流れ:
//   1. 全プラグインの ID・名前を集め、有効なものを enabledPluginIds に入れる
//   2. 有効なプラグインの依存を 1 つずつ確認し、満たされないものがあればそのプラグインを有効集合から外す
//   3. 1 つ外すと、それに依存していた別のプラグインも満たされなくなる可能性がある（連鎖）。
//      そのため変化がなくなるまで（changed === false）ループを繰り返す（不動点計算）
//   4. 「元々有効だったが最終的に有効集合に残らなかった」プラグインの ID を demoted として返す
// 例: A → B → C（A が B に依存、B が C に依存）で C が無効なら、1 周目で B が、2 周目で A が降格される。
// errors には UI に表示する 'dependency-unsatisfied' エラーが積まれる。
export function verifyAndDemoteDependencies(
  plugins: readonly LoadedPlugin[],
): { demoted: Set<string>; errors: PluginError[] } {
  const knownPluginIds = new Set<string>();
  const knownPluginNames = new Set<string>();
  const enabledPluginIds = new Set<string>();
  // 【補足】名前だけで照合する場合に「同名で有効なプラグインが何個あるか」を数える。
  // 同名プラグインが複数マーケットプレイスにあり得るので、Set ではなく個数で管理し、
  // 1 つ降格しても他に同名の有効プラグインが残っていれば名前一致は成立させ続ける。
  const enabledPluginNameCounts = new Map<string, number>();
  const pluginIdMap = new Map<LoadedPlugin, string>();
  const errors: PluginError[] = [];

  for (const plugin of plugins) {
    const pluginId = getLoadedPluginId(plugin);
    pluginIdMap.set(plugin, pluginId);
    knownPluginIds.add(pluginId);
    knownPluginNames.add(plugin.name);

    if (plugin.enabled !== false) {
      enabledPluginIds.add(pluginId);
      enabledPluginNameCounts.set(
        plugin.name,
        (enabledPluginNameCounts.get(plugin.name) ?? 0) + 1,
      );
    }
  }

  let changed = true;
  while (changed) {
    changed = false;

    for (const plugin of plugins) {
      const pluginId = pluginIdMap.get(plugin)!;
      if (!enabledPluginIds.has(pluginId)) continue;

      for (const dependency of plugin.manifest.dependencies ?? []) {
        const dependencyRef = dependencyRefToString(dependency);
        const { name, marketplace } = parsePluginIdentifier(dependencyRef);
        const dependencyId = resolveDependencyPluginId(dependency, plugin);
        // 【補足】依存側でマーケットプレイス指定がなく、依存元が local/flag/builtin（マーケットプレイス
        // 由来でない）プラグインの場合だけ、名前のみの一致を許す。マーケットプレイス由来の
        // プラグインでは別マーケットプレイスの同名プラグインを誤って依存先とみなさないため。
        const allowNameOnlyMatch =
          !marketplace &&
          (plugin.source === 'local' ||
            plugin.source === 'flag' ||
            plugin.source === 'builtin');
        const satisfied =
          enabledPluginIds.has(dependencyId) ||
          (allowNameOnlyMatch &&
            (enabledPluginNameCounts.get(name) ?? 0) > 0);

        if (satisfied) continue;

        // 【補足】依存先がそもそも読み込まれているか（存在するが無効 = 'not-enabled'、
        // 存在しない = 'not-found'）を、エラーメッセージの理由づけに使う。
        const known =
          knownPluginIds.has(dependencyId) ||
          (allowNameOnlyMatch && knownPluginNames.has(name));

        enabledPluginIds.delete(pluginId);
        const count = enabledPluginNameCounts.get(plugin.name) ?? 0;
        if (count <= 1) {
          enabledPluginNameCounts.delete(plugin.name);
        } else {
          enabledPluginNameCounts.set(plugin.name, count - 1);
        }
        errors.push({
          type: 'dependency-unsatisfied',
          source: plugin.source,
          plugin: plugin.name,
          dependency: dependencyId,
          reason: known ? 'not-enabled' : 'not-found',
        });
        // 【補足】このプラグインは降格済みなので残りの依存は見ずに抜け、while で全体を再走査する。
        changed = true;
        break;
      }
    }
  }

  return {
    demoted: new Set(
      plugins
        .filter(
          (plugin) =>
            plugin.enabled !== false &&
            !enabledPluginIds.has(pluginIdMap.get(plugin)!),
        )
        .map((plugin) => pluginIdMap.get(plugin)!),
    ),
    errors,
  };
}

// ---------------------------------------------------------------------------
// Auto-installation of missing dependencies
// （不足している依存の自動インストール）
// ---------------------------------------------------------------------------

/**
 * Attempt to auto-install missing dependencies from marketplaces.
 *
 * This only installs dependencies that are missing ('not-installed').
 * Dependencies that are installed but disabled require user action.
 *
 *
 * 日本語
 * 不足している依存をマーケットプレイスから自動インストールしようとする。
 * 対象は未インストール（'not-installed'）の依存だけ。インストール済みだが無効な依存は、
 * 勝手に有効化せずユーザーの操作を必要とする。
 * 【補足】pluginManager.ts のプラグインインストール処理から、依存 1 件ごとに呼ばれる。
 * Exclude<PluginScope, 'managed'> は「PluginScope から 'managed' を除いた型」。管理者配布（managed）
 * スコープには自動インストールしない、という制約を型で表している。
 *
 * @param issues The unsatisfied dependencies from checkDependencies （checkDependencies が返した未充足の依存）
 * @param scope The scope to install dependencies at （依存をインストールするスコープ）
 * @param options Policy and progress options （ポリシーと進捗通知のオプション）
 */
export async function autoInstallDependencies(
  issues: DependencyIssue[],
  scope: Exclude<PluginScope, 'managed'>,
  options?: {
    projectPath?: string;
    strictKnownMarketplaces?: boolean;
    blockedMarketplaces?: string[];
    /** Marketplace names allowed for cross-marketplace dep resolution （別マーケットプレイスの依存を解決してよいマーケットプレイス名の一覧） */
    allowedCrossMarketplaces?: string[];
    onProgress?: (msg: string) => void;
    // 【補足】インストール関数の差し替え口（テストでモックを注入するため）。未指定なら installPluginOp。
    installPlugin?: typeof installPluginOp;
  },
): Promise<AutoInstallResult> {
  const installable = issues.filter((i) => i.reason === 'not-installed');
  const installed: string[] = [];
  const failed: Array<{ pluginId: string; error: PluginError }> = [];

  for (const issue of installable) {
    const { marketplace } = parsePluginIdentifier(issue.pluginId);

    // Check if the marketplace is allowed for auto-install
    // そのマーケットプレイスからの自動インストールが許可されているかを確認する
    // 【補足】許可リストが渡されたときだけチェックする。許可外なら「ポリシーでブロック」として失敗扱いにし、
    // 信頼していないマーケットプレイスから依存経由で勝手にコードが入るのを防ぐ（セキュリティ上の制約）。
    if (marketplace && options?.allowedCrossMarketplaces) {
      const allowed = new Set(options.allowedCrossMarketplaces);
      if (!allowed.has(marketplace)) {
        failed.push({
          pluginId: issue.pluginId,
          error: {
            type: 'marketplace-blocked-by-policy',
            source: 'dependency-auto-install',
            plugin: issue.pluginId,
            marketplace,
            blockedByBlocklist: false,
            allowedSources: [...allowed],
          },
        });
        continue;
      }
    }

    options?.onProgress?.(`Auto-installing dependency: ${issue.pluginId}...`);

    const result = await (options?.installPlugin ?? installPluginOp)(
      issue.pluginId,
      scope,
      {
        marketplace,
        projectPath: options?.projectPath,
        strictKnownMarketplaces: options?.strictKnownMarketplaces,
        blockedMarketplaces: options?.blockedMarketplaces,
        onProgress: options?.onProgress,
      },
    );

    if (result.ok) {
      installed.push(issue.pluginId);
    } else {
      failed.push({ pluginId: issue.pluginId, error: result.error });
    }
  }

  return { installed, failed };
}

// ---------------------------------------------------------------------------
// Dependency graph utilities
// （依存グラフのユーティリティ）
// ---------------------------------------------------------------------------

/**
 * Get the full dependency tree for a plugin (recursive).
 * Returns plugin IDs in topological order (dependencies first).
 *
 *
 * 日本語
 * プラグインの依存ツリー全体を（再帰的に）求める。
 * プラグイン ID をトポロジカル順（依存されるものが先）で返す。
 * 【補足】深さ優先探索（DFS）で実装。visiting = 現在たどっている経路上のノード、visited = 処理済みノード。
 * 経路上のノードに再び到達したら循環依存（cycle）とみなし、その経路を返す。
 * 戻り値はユニオン型 `{ order } | { cycle }` で、呼び出し側は `'cycle' in result` のように判別する。
 * pluginEnableDisable.ts の有効化処理（依存を先に有効化するため）から呼ばれる。
 *
 * @param pluginId The root plugin ID to resolve （起点となるプラグイン ID）
 * @param loadedPlugins All currently loaded plugins （現在読み込まれている全プラグイン）
 * @returns Ordered list of dependency plugin IDs, or cycle error （順序付きの依存 ID 一覧、または循環エラー）
 */
export function resolveDependencyOrder(
  pluginId: string,
  loadedPlugins: LoadedPlugin[],
): { order: string[] } | { cycle: string[] } {
  const pluginMap = new Map<string, LoadedPlugin>();
  for (const p of loadedPlugins) {
    const id = getLoadedPluginId(p);
    pluginMap.set(id, p);
    pluginMap.set(p.name, p); // also index by bare name （名前だけでも引けるよう登録する）
  }

  const visited = new Set<string>();
  const visiting = new Set<string>();
  const order: string[] = [];

  function visit(id: string, path: string[]): string[] | null {
    if (visited.has(id)) return null;
    if (visiting.has(id)) return [...path, id]; // cycle detected （循環を検出）

    visiting.add(id);
    const plugin = pluginMap.get(id);

    if (plugin) {
      const deps = plugin.manifest.dependencies ?? [];
      for (const dep of deps) {
        const depId = resolveDependencyPluginId(dep, plugin);

        const cycle = visit(depId, [...path, id]);
        if (cycle) return cycle;
      }
    }

    // 【補足】すべての依存を処理し終えてから自分を order に追加する（後順 = post-order）。
    // これにより依存されるプラグインが必ず先に並ぶ。最後の要素は起点の pluginId 自身。
    visiting.delete(id);
    visited.add(id);
    order.push(id);
    return null;
  }

  const cycle = visit(pluginId, []);
  if (cycle) return { cycle };
  return { order };
}

/**
 * Find all plugins that depend on a given plugin (reverse dependencies).
 * Useful for uninstall: warns user about dependents.
 *
 *
 * 日本語
 * 指定したプラグインに依存しているプラグイン（逆依存）を探す。
 * アンインストール時に「これに依存しているプラグインがある」と警告するのに使う。
 * 【補足】直接の依存元のみを返し、推移的な依存元はたどらない。pluginId が "@" を含まない
 * （名前だけ）の場合は、どのマーケットプレイスの同名依存でも一致とみなす。
 *
 * @param pluginId The plugin being considered for removal （削除を検討中のプラグイン）
 * @param loadedPlugins All currently loaded plugins （現在読み込まれている全プラグイン）
 * @returns Plugin IDs that directly depend on the given plugin （指定プラグインに直接依存するプラグイン ID 一覧）
 */
export function findDependents(
  pluginId: string,
  loadedPlugins: LoadedPlugin[],
): string[] {
  const { name: targetName } = parsePluginIdentifier(pluginId);
  const targetIsQualified = pluginId.includes('@');
  const dependents: string[] = [];

  for (const plugin of loadedPlugins) {
    const deps = plugin.manifest.dependencies ?? [];
    for (const dep of deps) {
      const depRef = dependencyRefToString(dep);
      const { name } = parsePluginIdentifier(depRef);
      const depId = resolveDependencyPluginId(dep, plugin);

      if (depId === pluginId || (!targetIsQualified && name === targetName)) {
        dependents.push(getLoadedPluginId(plugin));
        break;
      }
    }
  }

  return dependents;
}

// 【補足】findDependents() の「有効なプラグインだけ」版。pluginEnableDisable.ts でプラグインを
// 無効化する前に「有効な依存元が残っていないか」を確認するために使う（壊れた状態を防ぐ）。
export function findEnabledDependents(
  pluginId: string,
  loadedPlugins: LoadedPlugin[],
): string[] {
  return findDependents(
    pluginId,
    loadedPlugins.filter((plugin) => plugin.enabled !== false),
  );
}
