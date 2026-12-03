/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  buildPluginRuntimeItems,
  type BuildPluginRuntimeItemsOptions,
  type PluginRuntimeItem,
} from './pluginRuntimeState.js';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, resolve, sep } from 'node:path';

import { getEffectiveBlockedMarketplaces } from '../pluginPolicy.js';
import { BRAND_CLI_BIN } from '../../config/brand.js';
import {
  buildPluginId,
  parsePluginIdentifier,
} from '../pluginIdentifier.js';
import { loadAllPlugins, loadPluginFromDirectory } from '../pluginLoader.js';
import { collectPluginResources } from '../loading/pluginResourceCollector.js';
import { validatePlugin } from '../validation/validatePlugin.js';
import type { PluginScope } from '../schemas.js';
import {
  getPluginErrorMessage,
  type LoadedPlugin,
  type PluginError,
} from '../types.js';
import {
  autoInstallDependencies,
  dependencyRefToString,
  getLoadedPluginId,
  resolveDependencyPluginId,
  verifyAndDemoteDependencies,
  type DependencyIssue,
} from './pluginDependencies.js';
import {
  invalidateInstalledPluginsCache,
  refreshPluginDisplayName,
  isPluginInstalled,
  isPluginInstalledForCwd,
  loadInstalledPluginsFromDisk,
  getInstalledPluginsForMarketplace,
  type PluginInstallationEntry,
  type InstalledPluginsState,
} from './installedPluginsManager.js';
import {
  getMarketplace,
  getPluginById,
  getPluginByIdCacheOnly,
  listKnownMarketplaces,
  loadKnownMarketplacesConfig,
} from './marketplaceManager.js';
import {
  installLocalPluginOp,
  installPluginOp,
  uninstallPluginOp,
  updatePluginOp,
  type InstallPluginResult,
  type PluginOperationError,
} from './pluginOperations.js';
import {
  setPluginEnabledOp,
  type PluginSettingsAccessor,
} from './pluginEnableDisable.js';
import type { PluginResources } from '../loading/pluginResourceCollector.js';
import type { PluginValidationReport } from '../validation/validatePlugin.js';
import { runLogger } from '../../utils/runLogger.js';
import {
  reconcilePluginsForStartup,
  type HeadlessInstallResult,
} from '../headlessPluginInstall.js';
import type { DeclaredMarketplace } from '../reconciler.js';
import { removeConfiguredMarketplace } from './marketplaceOperations.js';
import {
  startAutoUpdateScheduler,
  collectUpdateCandidates,
  checkAndUpdatePlugin,
  type AutoUpdateOptions,
  type PluginUpdateCandidate,
} from './pluginAutoUpdate.js';

// 【補足】このファイルの役割: プラグイン管理の中心となる PluginManager クラスと、その周辺の型・関数を定義する。
// - セッション起動時の「有効なプラグインの読み込み」（loadSessionPlugins / loadUserPlugins）
// - CLI の `plugins install / uninstall / update / enable / disable / list` 相当の管理操作
// - マーケットプレイス（プラグイン配布元）・依存関係・ポリシー（ブロックリスト等）のチェック
// 実際のファイル操作は pluginOperations.ts、有効/無効の設定書き込みは pluginEnableDisable.ts、
// インストール記録の読み書きは installedPluginsManager.ts に委譲し、ここはそれらを束ねる「司令塔」。
// 設定（settings.json）へのアクセスは PluginManagerHost.settings という狭いインターフェース経由で行い、
// CLI 側の設定実装からは pluginManagerSettings.ts の createCorePluginManager() でつながる。
// 製品（product）固有の挙動は、このクラスを継承（extends）して protected メソッドを上書きして差し込む設計。
// 主な利用元: pluginManagement.ts、sessionPluginRuntime.ts、harness/cli の PluginBrowser / plugins コマンド。

// 【補足】設定を書き込めるスコープ（範囲）の一覧。
// - user: ユーザー全体（~/.qwen/settings.json 等）
// - project: プロジェクトで共有する設定（リポジトリにコミットされる想定）
// - local: そのプロジェクトのローカル専用設定（コミットしない想定）
// `as const` を付けると要素が string ではなくリテラル型 'user' | 'project' | 'local' のまま保持される。
export const PLUGIN_MANAGEMENT_SCOPES = [
  'user',
  'project',
  'local',
] as const;

// 【補足】`(typeof X)[number]` は「配列 X の要素の型」を取り出す TypeScript の書き方。
// 結果は 'user' | 'project' | 'local' のユニオン型になり、配列と型の定義を一箇所にまとめられる。
export type PluginManagementScope =
  (typeof PLUGIN_MANAGEMENT_SCOPES)[number];

// 【補足】全スコープをマージした後の、プラグイン関連設定だけを抜き出した型。
// - enabledPlugins: プラグイン ID → true（有効）/ false（明示的に無効）
// - blockedMarketplaces: 使用禁止のマーケットプレイス名（企業ポリシー等）
// - strictKnownMarketplaces: true なら既知（登録済み）マーケットプレイス以外のプラグインを拒否
// - extraKnownMarketplaces: 設定ファイルで追加宣言されたマーケットプレイス
export interface PluginManagerMergedSettings {
  enabledPlugins?: Record<string, boolean>;
  blockedMarketplaces?: string[];
  strictKnownMarketplaces?: boolean;
  extraKnownMarketplaces?: Record<string, { source: unknown }>;
}

/**
 * Core-owned view of plugin settings. The CLI adapts its multi-scope
 * LoadedSettings object to this narrow contract.
 *
 * 日本語
 * core パッケージが所有する「プラグイン設定の見え方」。CLI は複数スコープを持つ
 * LoadedSettings オブジェクトを、この狭い契約（インターフェース）に合わせて変換して渡す。
 * 【補足】実装は pluginManagerSettings.ts の createPluginSettingsAccessor() など。
 * core が CLI の設定クラスに直接依存しないための「アダプター」の境界になっている。
 * - getScopedEnabledPlugins / getScopedExtraKnownMarketplaces: 特定スコープだけの値を読む
 * - patchScopedEnabledPlugins: 特定スコープの enabledPlugins を部分更新する
 *   （値 undefined はキー削除）。永続化できたら true を返す
 */
export interface PluginManagerSettingsStore extends PluginSettingsAccessor {
  getMergedSettings(): PluginManagerMergedSettings;
  getScopedEnabledPlugins(
    scope: PluginManagementScope,
  ): Readonly<Record<string, boolean>>;
  getScopedExtraKnownMarketplaces(
    scope: PluginManagementScope,
  ): Readonly<Record<string, { source: unknown }>>;
  patchScopedEnabledPlugins(
    scope: PluginManagementScope,
    patch: Record<string, boolean | undefined>,
  ): boolean;
}

// 【補足】PluginManager が外部（ホスト = CLI など）から受け取る依存一式。
// コンストラクタ注入（Java の DI に近い）にすることで、テストでは偽の設定や cwd を渡せる。
// cwd は「現在のプロジェクト」を判定する基準ディレクトリ（project/local スコープの判定に使う）。
export interface PluginManagerHost {
  settings: PluginManagerSettingsStore;
  cwd: string;
  /** Enables remote ZIP installation for this host. （このホストでリモート ZIP からのインストールを可能にする） */
  // 【補足】未指定のホストでは ZIP の URL を指定した install() がエラーになる。
  // createCorePluginManager() は pluginZipUtils.js を動的 import する実装を渡している。
  installRemotePluginZip?: (
    source: string,
    scope: PluginManagementScope,
    options: { projectPath?: string },
  ) => Promise<InstallPluginResult | PluginOperationError>;
}

// 【補足】構造化されたプラグインエラー（PluginError）を保持する例外クラス。
// message には人が読める文字列を入れつつ、呼び出し側（CLI の UI 等）は pluginError の type を見て
// 表示やハンドリングを分けられる。`readonly pluginError` はコンストラクタ引数で
// フィールドを同時に宣言する TypeScript の「パラメータプロパティ」構文。
export class PluginManagerError extends Error {
  constructor(readonly pluginError: PluginError) {
    super(getPluginErrorMessage(pluginError));
    this.name = 'PluginManagerError';
  }
}

// 【補足】list() が返す、インストール済みプラグイン 1 行分の情報（CLI の一覧表示や PluginBrowser で使う）。
// scope の 'flag' は --plugin-dir などのコマンドライン指定で読み込んだもの（無効化不可 = canDisable: false）。
export interface PluginListRow {
  id: string;
  name: string;
  source: string;
  version?: string;
  scope: PluginManagementScope | 'managed' | 'flag';
  enabled: boolean;
  canDisable: boolean;
  /** Project root associated with project/local installations. （project/local スコープでのインストールに紐づくプロジェクトのルート） */
  projectPath?: string;
  installPath: string;
  installedAt?: string;
  lastUpdated?: string;
  displayName?: string;
  description?: string;
  resources?: PluginResources;
}

// 【補足】「設定では有効になっているが、現在のプロジェクトでは実際にはインストールされていない」
// 古い（stale）設定項目。一覧表示で警告したり、無効化を促したりするのに使う。
export interface StaleEnabledPluginSetting {
  pluginId: string;
  scope: PluginManagementScope;
}

// 【補足】list() の戻り値。available はインストール可能だが未インストールのプラグイン（オプション指定時のみ）。
export interface PluginListResult {
  installed: PluginListRow[];
  available?: Array<{
    pluginId: string;
    name: string;
    marketplaceName: string;
    version?: string;
    displayName?: string;
    description?: string;
    source: unknown;
  }>;
  staleSettings: StaleEnabledPluginSetting[];
  warnings: string[];
}

export interface PluginManagerInstallResult {
  pluginId: string;
  version: string;
  installPath: string;
  shadowedByManagedPluginId?: string;
  /** Product-supplied notices; terminal adapters render them without product checks. （製品が提供するお知らせ。ターミナル側は製品固有の判定をせずそのまま表示する） */
  notices?: string[];
  // 【補足】型が `true`（リテラル型）なので常に true。インストール後は実行中セッションの
  // プラグイン（スキル・MCP サーバー等）を読み直す必要がある、と呼び出し側に伝える目印。
  runtimeReloadRequired: true;
}

// 【補足】uninstall() の戻り値。fullyRemoved は全スコープ・全プロジェクトから記録が消えたか、
// reverseDependents はこのプラグインに依存している他のプラグイン（警告表示用）。
export interface PluginManagerUninstallResult {
  pluginId: string;
  scope: PluginManagementScope;
  fullyRemoved: boolean;
  reverseDependents: string[];
  runtimeReloadRequired: true;
}

export interface PluginManagerUpdateResult {
  pluginId: string;
  runtimeReloadRequired: true;
}

// 【補足】setEnabled() の戻り値。staleSettingDisabled は「未インストールの古い設定を無効化しただけ」の場合 true。
export interface PluginManagerEnableResult {
  pluginId: string;
  enabled: boolean;
  staleSettingDisabled?: boolean;
  runtimeReloadRequired: boolean;
}

// 【補足】disableAll() の戻り値。skippedLocked は無効化が禁止（ロック）されていてスキップした数。
export interface PluginManagerDisableAllResult {
  disabledCount: number;
  skippedLocked: number;
  runtimeReloadRequired: boolean;
}

// 【補足】loadSessionPlugins() のオプション。pluginDirs はコマンドラインで直接指定されたプラグインのディレクトリ。
export interface PluginSessionLoadOptions {
  pluginDirs?: string[];
  /** Startup preserves thrown directory-loader failures; reload collects them. （起動時はディレクトリ読み込みの例外をそのまま投げ、再読み込み時はエラーとして収集する） */
  collectPluginDirFailure?: boolean;
  /** Skip product-supplied plugins before the host identity is available. （ホストの身元（サインイン等）が確定する前は製品提供プラグインを読み込まない） */
  skipAdditionalPlugins?: boolean;
}

export interface PluginSessionLoadResult {
  plugins: LoadedPlugin[];
  errors: PluginError[];
}

// 【補足】マーケットプレイスのカタログ上のプラグイン項目のうち、依存解決に必要な部分だけを表す型。
type MarketplaceDependencyEntry = {
  name: string;
  dependencies?: unknown[];
};

// 【補足】同じプラグインが複数スコープにインストールされているとき、どれを採用するかの優先度。
// 数値が小さいほど優先（ソートで先頭に来る）。より狭い範囲（local）の設定がより広い範囲（user）に勝つ。
// managed（管理者配布）は -1 で最優先だが、通常の読み込み経路では除外して扱われることが多い。
const SCOPE_PRIORITY: Record<PluginScope, number> = {
  managed: -1,
  local: 0,
  project: 1,
  user: 2,
};

// 【補足】設定の上書き順（後に適用されるものほど大きい）。user < project < local の順に上書きされる。
// assertExplicitScopeCanToggle() で「指定されたスコープへの書き込みが、より強いスコープの設定に
// 打ち消されて意味がないか」を判定するのに使う。
const SCOPE_PRECEDENCE: Record<PluginManagementScope, number> = {
  user: 0,
  project: 1,
  local: 2,
};

// 【補足】enabledPlugins のうち値が true のプラグイン ID だけを返す。
// Object.entries() は { key: value } を [key, value] の配列に変換する（Java の Map.entrySet() に相当）。
// `([, enabled])` は分割代入でキーを読み飛ばし、値だけを受け取る書き方。
export function getEnabledPluginIds(
  settings: PluginManagerMergedSettings,
): string[] {
  return Object.entries(settings.enabledPlugins ?? {})
    .filter(([, enabled]) => enabled === true)
    .map(([id]) => id);
}

// 【補足】enabledPlugins のうち値が明示的に false（ユーザーが無効化した）のプラグイン ID を返す。
// 設定に書かれていないプラグインは「有効」でも「無効」でもない（未設定）扱いになる点に注意。
export function getDisabledPluginIds(
  settings: PluginManagerMergedSettings,
): string[] {
  return Object.entries(settings.enabledPlugins ?? {})
    .filter(([, enabled]) => enabled === false)
    .map(([id]) => id);
}

// 【補足】インストール記録に紐づくプロジェクトパスが、現在のディレクトリに適用されるかを判定する。
// 現在地がそのプロジェクトのルート自身か、その配下（サブディレクトリ）なら true。
// `${entryPath}${sep}` で区切り文字まで含めて比較するのは、"/a/foo" と "/a/foobar" を誤って一致させないため。
function projectPathApplies(
  entryProjectPath: string | undefined,
  currentProjectPath: string,
): boolean {
  if (!entryProjectPath) return true;
  const entryPath = resolve(entryProjectPath);
  const currentPath = resolve(currentProjectPath);
  return (
    currentPath === entryPath || currentPath.startsWith(`${entryPath}${sep}`)
  );
}

// 【補足】"~" や "~/xxx" をホームディレクトリの絶対パスに展開する（シェルのような展開は Node.js では自動で行われない）。
function expandHome(input: string): string {
  if (input === '~') return homedir();
  if (input.startsWith('~/')) return resolve(homedir(), input.slice(2));
  return input;
}

// 【補足】install() の引数が「マーケットプレイスのプラグイン名」ではなく「ローカルのパス」らしいかを判定する。
// 相対/絶対パス・~・Windows のドライブ文字（C:\ など）で始まるか、または実際にそのパスが存在すれば true。
function looksLikeLocalPath(input: string, cwd: string): boolean {
  const expanded = expandHome(input);
  return (
    input.startsWith('./') ||
    input.startsWith('../') ||
    input.startsWith('/') ||
    input.startsWith('~') ||
    /^[a-zA-Z]:[/\\]/.test(input) ||
    existsSync(resolve(cwd, expanded))
  );
}

function resolveLocalPath(input: string, cwd: string): string {
  const expanded = expandHome(input);
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

// 【補足】http(s) で .zip で終わる URL ならリモート ZIP からのインストールとみなす。
// new URL() は不正な文字列で例外を投げるので、catch して false（URL ではない）とする。
export function isRemotePluginZipUrl(source: string): boolean {
  try {
    const url = new URL(source);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.pathname.toLowerCase().endsWith('.zip')
    );
  } catch {
    return false;
  }
}

// 【補足】UI 表示用の名前を決める。優先順: インストール記録の displayName → プラグインの displayName → name。
// `??` は左辺が null/undefined のときだけ右辺を使う演算子（空文字列は採用される点が `||` と異なる）。
export function getPluginDisplayLabel(
  plugin: { name: string; displayName?: string },
  entry?: { displayName?: string },
): string {
  return entry?.displayName ?? plugin.displayName ?? plugin.name;
}

// 【補足】「すべて無効化」の対象を選ぶ。有効なプラグイン ID を重複なく集め（new Set で重複除去）、
// canDisable が false を返す（ロックされた）ものは除外してその数を skippedLocked として返す。
export function selectDisableAllCandidates(
  loadedPlugins: readonly LoadedPlugin[],
  canDisable: (pluginId: string) => boolean = () => true,
): { pluginIds: string[]; skippedLocked: number } {
  const enabledIds = [
    ...new Set(
      loadedPlugins
        .filter((plugin) => plugin.enabled !== false)
        .map((plugin) => getLoadedPluginId(plugin)),
    ),
  ];
  const isLocked = (pluginId: string) => !canDisable(pluginId);
  return {
    pluginIds: enabledIds.filter((id) => !isLocked(id)),
    skippedLocked: enabledIds.filter(isLocked).length,
  };
}

// 【補足】製品（サブクラス）が独自のプラグインを追加で読み込む loadAdditionalPlugins() に渡すオプション。
// purpose は通常セッション用（'session'）か管理操作用（'management'）かの区別。
export interface AdditionalPluginLoadOptions {
  disabledIds: ReadonlySet<string>;
  purpose: 'session' | 'management';
  blockedMarketplaces: ReadonlySet<string>;
}

export interface AdditionalPluginLoadResult extends PluginSessionLoadResult {
  /** Names remain claimed even when a product plugin fails to load. （製品プラグインの読み込みに失敗しても、その名前は確保されたままになる） */
  // 【補足】確保された名前と同名の通常インストール済みプラグインは読み込まれない。失敗時に
  // 同名の別プラグインへ黙って切り替わる（すり替わる）のを防ぐため。
  claimedNames: ReadonlySet<string>;
}

// 【補足】PluginManager を生成する関数の型。製品はここに自分のサブクラスを生成する関数を渡して差し替えられる。
export type PluginManagerFactory = (host: PluginManagerHost) => PluginManager;

export function createDefaultPluginManager(
  host: PluginManagerHost,
): PluginManager {
  return new PluginManager(host);
}

// 【補足】プラグイン管理の本体クラス。基本実装は「製品固有の追加なし」の素の挙動で、
// protected メソッド（isPluginExcluded, loadAdditionalPlugins, findPreferredPluginId など）を
// サブクラスが上書きすることで、製品ごとのプラグイン除外や同梱プラグインを実現する（テンプレートメソッドパターン）。
export class PluginManager {
  constructor(protected readonly host: PluginManagerHost) {}

  /** Products may declare default marketplaces for startup reconciliation. （製品は起動時の整合処理用に既定のマーケットプレイスを宣言できる） */
  protected getBuiltinDeclaredMarketplaces(): Record<string, DeclaredMarketplace> {
    return {};
  }

  /** Products may reserve installations without removing them from shared storage. （製品は共有ストレージから削除せずに、特定のインストールを予約（除外）できる） */
  // 【補足】true を返したプラグインは、このクラスのほぼすべての操作（一覧・読み込み・有効化・更新）から
  // 見えなくなる。複数の製品が同じインストール領域を共有するため、削除ではなく「見ないこと」で除外する。
  // 引数名の先頭 `_` は「基本実装では使わない」ことを示す慣習（未使用変数の lint 警告を避ける）。
  protected isPluginExcluded(_pluginId: string): boolean {
    return false;
  }

  protected getPluginUnsupportedMessage(pluginId: string): string {
    return `Plugin "${pluginId}" is unsupported in this runtime.`;
  }

  protected getEnabledPluginIds(
    settings = this.host.settings.getMergedSettings(),
  ): string[] {
    return getEnabledPluginIds(settings).filter(
      (id) => !this.isPluginExcluded(id),
    );
  }

  protected getDisabledPluginIds(
    settings = this.host.settings.getMergedSettings(),
  ): string[] {
    return getDisabledPluginIds(settings).filter(
      (id) => !this.isPluginExcluded(id),
    );
  }

  protected refreshPluginDisplayName(
    ...args: Parameters<typeof refreshPluginDisplayName>
  ): void {
    if (this.isPluginExcluded(args[0])) return;
    refreshPluginDisplayName(...args);
  }

  // 【補足】pluginEnableDisable.ts の setPluginEnabledOp() のラッパー。
  // `...args: Parameters<typeof f>` は「関数 f と同じ引数リスト」をそのまま受け取る書き方で、
  // 元関数のシグネチャ変更に自動で追従できる。ここでは次の 2 点を足している:
  //   1. 除外プラグインの操作を拒否し、読み取り側から除外プラグインを見えなくする
  //   2. 依存プラグインの連鎖的な有効化（toggleDependency）も、このラッパー経由で行わせる
  protected setPluginEnabled(
    ...args: Parameters<typeof setPluginEnabledOp>
  ): ReturnType<typeof setPluginEnabledOp> {
    if (this.isPluginExcluded(args[0])) {
      return { ok: false, error: this.getPluginUnsupportedMessage(args[0]) };
    }
    const [pluginId, enabled, settings, options] = args;
    const filterIds = (ids: string[]) =>
      ids.filter((id) => !this.isPluginExcluded(id));
    // Filter the operation's read view; writes still target the original settings.
    // 操作から見える「読み取り」側だけをフィルタする。書き込みは元の設定に対して行う。
    const filteredSettings: PluginSettingsAccessor = {
      getEnabledPlugins: () => filterIds(settings.getEnabledPlugins()),
      getDisabledPlugins: () => filterIds(settings.getDisabledPlugins()),
      getPluginsSettings: () => {
        const pluginSettings = settings.getPluginsSettings();
        return {
          ...pluginSettings,
          disabled: pluginSettings.disabled
            ? filterIds(pluginSettings.disabled)
            : undefined,
        };
      },
      setPluginEnabled: (...values) => settings.setPluginEnabled(...values),
    };
    return setPluginEnabledOp(pluginId, enabled, filteredSettings, {
      ...options,
      toggleDependency: (...dependencyArgs) =>
        this.setPluginEnabled(...dependencyArgs),
    });
  }

  // 【補足】installPluginOp() のラッパー。インストール前に除外判定の関数を渡し、
  // 除外対象（製品が予約したプラグイン）をマーケットプレイスからインストールできないようにする。
  protected async installMarketplacePlugin(
    ...args: Parameters<typeof installPluginOp>
  ): ReturnType<typeof installPluginOp> {
    const [plugin, scope, options] = args;
    return installPluginOp(plugin, scope, {
      ...options,
      getPluginExclusionReason: (id) =>
        this.isPluginExcluded(id)
          ? this.getPluginUnsupportedMessage(id)
          : undefined,
    });
  }

  /** Marketplace browsing includes installed entries as well as available ones. （マーケットプレイスの閲覧では、利用可能なものに加えてインストール済みの項目も含める） */
  async getMarketplacePlugins(name: string) {
    const marketplace = await getMarketplace(name);
    if (!marketplace) return null;
    return {
      ...marketplace,
      plugins: marketplace.plugins.filter(
        (entry) => !this.isPluginExcluded(buildPluginId(entry.name, name)),
      ),
    };
  }

  getInstalledPluginsForMarketplace(name: string) {
    return getInstalledPluginsForMarketplace(name, (id) =>
      this.isPluginExcluded(id),
    );
  }

  removeMarketplace(
    args: Omit<
      Parameters<typeof removeConfiguredMarketplace>[0],
      'isPluginExcluded'
    >,
  ) {
    return removeConfiguredMarketplace({
      ...args,
      isPluginExcluded: (id) => this.isPluginExcluded(id),
    });
  }

  // 【補足】pluginAutoUpdate.ts の定期自動更新スケジューラを開始する。
  // Omit<T, 'manager'> は「T から manager プロパティを除いた型」。manager には自分自身（this）を渡す。
  startAutoUpdate(options: Omit<AutoUpdateOptions, 'manager'>): void {
    startAutoUpdateScheduler({ ...options, manager: this });
  }

  collectAutoUpdateCandidates(
    options: AutoUpdateOptions,
    refreshedMarketplaces: ReadonlySet<string>,
  ): PluginUpdateCandidate[] {
    return collectUpdateCandidates(options, refreshedMarketplaces).filter(
      ({ pluginId }) => !this.isPluginExcluded(pluginId),
    );
  }

  // 【補足】自動更新の候補 1 件について、新しいバージョンがあれば更新する。除外プラグインは
  // Promise.resolve(null)（「何もしなかった」を非同期で返す）で即終了する。
  checkAndUpdatePlugin(candidate: PluginUpdateCandidate) {
    if (this.isPluginExcluded(candidate.pluginId)) return Promise.resolve(null);
    return checkAndUpdatePlugin(
      candidate.pluginId,
      candidate.entry,
      (id, scope, options) => {
        this.assertPluginSupported(id);
        return updatePluginOp(id, scope, options);
      },
    );
  }

  /** Builtin writes share management checks; the host owns runtime reload/MCP. （組み込みプラグインの書き込みも同じ管理チェックを通す。実行時の再読み込みや MCP の扱いはホスト側の責任） */
  setBuiltinEnabled(args: {
    pluginId: string;
    enabled: boolean;
    loadedPlugins: LoadedPlugin[];
  }) {
    this.assertPluginSupported(args.pluginId);
    return this.setPluginEnabled(
      args.pluginId,
      args.enabled,
      this.host.settings,
      {
        isBuiltin: true,
        loadedPlugins: args.loadedPlugins,
      },
    );
  }

  /** Additional product fields that participate in MCP variable substitution. （MCP 設定の変数置換の対象に加える、製品固有のフィールド名） */
  getMcpConfigStringFields(): readonly string[] {
    return [];
  }

  buildRuntimeItems(
    options: BuildPluginRuntimeItemsOptions,
  ): PluginRuntimeItem[] {
    return buildPluginRuntimeItems({
      ...options,
      isPluginExcluded: (id) => this.isPluginExcluded(id),
    });
  }

  /** Product preparation runs only for explicit management operations. （製品固有の準備処理。明示的な管理操作（install 等）のときだけ実行される） */
  protected async prepareOperation(): Promise<void> {}

  /** A product may claim a bare name before ordinary installations. （製品は、通常のインストールより先に「名前だけ」の指定を自分のプラグインとして確保できる） */
  // 【補足】例: ユーザーが "foo" とだけ指定したとき、製品が "foo@product" を返せばそちらが優先される。
  protected findPreferredPluginId(_bareName: string): string | undefined {
    return undefined;
  }

  /** Additional plugins join the common resource/dependency loading pass. （追加プラグインも、共通のリソース収集・依存チェックの処理に合流する） */
  protected async loadAdditionalPlugins(
    _state: InstalledPluginsState,
    _options: AdditionalPluginLoadOptions,
  ): Promise<AdditionalPluginLoadResult> {
    return { plugins: [], errors: [], claimedNames: new Set() };
  }

  // 【補足】disableAll() の対象選定。製品がロックされたプラグインを除外したい場合に上書きする。
  protected getDisableAllCandidates(
    plugins: readonly LoadedPlugin[],
    _state: InstalledPluginsState,
  ): { pluginIds: string[]; skippedLocked: number } {
    return selectDisableAllCandidates(plugins);
  }

  /**
   * Resolve the plugins active for the current CLI session from explicit
   * directories and installed state. This operation is disk/cache-only and
   * does not refresh marketplaces or install plugins.
   *
   * 日本語
   * 明示的に指定されたディレクトリとインストール状態から、現在の CLI セッションで有効なプラグインを解決する。
   * この処理はディスク/キャッシュだけを参照し、マーケットプレイスの更新やプラグインのインストールは行わない。
   * 【補足】起動を速く・オフラインでも動くようにするため、ネットワークアクセスをしない。
   * sessionPluginRuntime.ts などのセッション起動処理から呼ばれる。
   */
  async loadSessionPlugins(
    options: PluginSessionLoadOptions = {},
  ): Promise<PluginSessionLoadResult> {
    return this.loadPlugins(options);
  }

  /**
   * The plugins installed for the user, independent of any project: user-scope
   * installations only. `skipAdditionalPlugins` keeps product plugins out of a
   * process that has no identity yet; load again once it has one. Never starts
   * or waits for sign-in.
   *
   * 日本語
   * プロジェクトに関係なく、そのユーザーにインストールされたプラグイン（user スコープのみ）を返す。
   * `skipAdditionalPlugins` を指定すると、まだ身元（identity）が確定していないプロセスでは
   * 製品プラグインを読み込まない。身元が確定したら改めて読み込むこと。サインインの開始や待機は一切しない。
   */
  async loadUserPlugins(
    options: Pick<PluginSessionLoadOptions, 'skipAdditionalPlugins'> = {},
  ): Promise<PluginSessionLoadResult> {
    return this.loadPlugins(options, true);
  }

  // 【補足】loadSessionPlugins / loadUserPlugins の共通実装。処理の流れ:
  //   1. pluginDirs（コマンドライン指定のディレクトリ）からプラグインを読み込む（source = 'flag'）
  //   2. インストール記録（installed_plugins）から、設定で有効/無効が指定されたプラグインを読み込む
  //   3. ローカルパス型マーケットプレイスの有効プラグインを直接読み込む（インストール記録不要）
  //   4. verifyAndDemoteDependencies() で依存が満たされないプラグインを無効化（このセッション限り）
  //   5. 有効なプラグインの Hook 読み込み警告をエラー一覧に加える
  // エラーは例外にせず errors 配列に集めて返すので、1 つのプラグインの失敗で起動全体が止まらない。
  private async loadPlugins(
    options: PluginSessionLoadOptions,
    userScopeOnly = false,
  ): Promise<PluginSessionLoadResult> {
    let plugins: LoadedPlugin[] = [];
    const errors: PluginError[] = [];

    if (options.pluginDirs?.length) {
      // 【補足】`!` は非 null アサーション（「ここでは undefined ではない」とコンパイラに伝える）。
      // 直前の `options.pluginDirs?.length` チェックで保証されているが、クロージャ内では型の絞り込みが効かないため。
      const loadPluginDirs = async () => {
        const result = await loadAllPlugins(
          options.pluginDirs!.map((dir) => resolve(this.host.cwd, dir)),
          'flag',
          'local',
        );
        plugins = result.enabled;
        errors.push(...result.errors);
        for (const error of result.errors) {
          runLogger.warn(`[Plugin] Load error: ${JSON.stringify(error)}`);
        }
      };

      if (options.collectPluginDirFailure) {
        try {
          await loadPluginDirs();
        } catch (error) {
          errors.push({
            type: 'generic-error',
            source: 'flag',
            error: `Failed to reload flag plugins: ${
              error instanceof Error ? error.message : String(error)
            }`,
          });
        }
      } else {
        await loadPluginDirs();
      }
    }

    const installed = await this.loadInstalledPluginsForSession(
      plugins,
      options.skipAdditionalPlugins === true,
      userScopeOnly,
    );
    plugins = installed.plugins;
    errors.push(...installed.errors);
    if (installed.errors.length > 0) {
      runLogger.warn(
        `[Plugin] ${installed.errors.length} plugin(s) failed to load from installed state`,
      );
    }

    const localMarketplace =
      await this.loadEnabledLocalMarketplacePlugins(plugins);
    plugins.push(...localMarketplace.plugins);
    errors.push(...localMarketplace.errors);

    // 【補足】依存が欠けたプラグインは設定を書き換えず、メモリ上の enabled を false にするだけ。
    // そのため依存が揃えば次回起動時には自動的に有効に戻る。
    const dependencyResult = verifyAndDemoteDependencies(plugins);
    for (const plugin of plugins) {
      if (dependencyResult.demoted.has(getLoadedPluginId(plugin))) {
        plugin.enabled = false;
      }
    }
    for (const error of dependencyResult.errors) {
      if (error.type === 'dependency-unsatisfied') {
        runLogger.warn(
          `[Plugin] "${error.plugin}" disabled for this session: dependency "${error.dependency}" is ${error.reason}`,
        );
      }
    }
    errors.push(...dependencyResult.errors);

    // 已安装、企业和本地市场路径也要保留已检测到的 Hook 解析警告。
    // 显式插件路径已经汇总过同一对象，避免重复上报。
    //
    // 日本語
    // インストール済み・企業（管理者配布）・ローカルマーケットプレイス経由で読み込んだプラグインについても、
    // 検出済みの Hook 解析警告を残す。明示指定のプラグインパス（pluginDirs）では同じオブジェクトが
    // すでに集計済みなので、二重に報告しないようにする（errors.includes で同一オブジェクトを判定）。
    for (const plugin of plugins) {
      if (!plugin.enabled) continue;
      for (const warning of plugin.warnings ?? []) {
        if (
          (warning.type === 'hook-load-failed' ||
            (warning.type === 'component-load-failed' && warning.component === 'hooks')) &&
          !errors.includes(warning)
        ) {
          errors.push(warning);
        }
      }
    }

    return { plugins, errors };
  }

  // 【補足】設定ファイルで宣言された内容（マーケットプレイス・有効プラグイン）と、実際のディスク上の
  // インストール状態を突き合わせ、不足しているものを取得・インストールする（headlessPluginInstall.ts の
  // reconcilePluginsForStartup() に委譲）。harness/cli/src/ui/hooks/usePluginStartupChecks.ts から起動時に呼ばれる。
  // loadSessionPlugins() と違い、ネットワークアクセスやインストールを伴う。
  async reconcileInstalledState(options?: {
    scope?: PluginManagementScope;
    sessionId?: string;
    onProgress?: (message: string) => void;
    /** Project settings may materialize marketplaces only after TUI trust. （プロジェクト設定に書かれたマーケットプレイスは、TUI でワークスペースを信頼した後でなければ実体化しない） */
    // 【補足】false の場合は user と local スコープの宣言だけを使う。信頼していないリポジトリの
    // project 設定経由で、任意のマーケットプレイスからコードを取得されるのを防ぐためのセキュリティ境界。
    includeProjectMarketplaces?: boolean;
  }): Promise<HeadlessInstallResult> {
    const merged = this.host.settings.getMergedSettings();
    const scopedMarketplaces: Record<string, { source: unknown }> =
      options?.includeProjectMarketplaces === false
        ? Object.assign(
            {},
            this.host.settings.getScopedExtraKnownMarketplaces('user'),
            this.host.settings.getScopedExtraKnownMarketplaces('local'),
          )
        : (merged.extraKnownMarketplaces ?? {});
    const declaredMarketplaces: Record<string, DeclaredMarketplace> = {
      ...this.getBuiltinDeclaredMarketplaces(),
      ...Object.fromEntries(
        Object.entries(scopedMarketplaces).map(([name, declaration]) => [
          name,
          {
            name,
            source: declaration.source as DeclaredMarketplace['source'],
          },
        ]),
      ),
    };
    return reconcilePluginsForStartup({
      declaredMarketplaces,
      enabledPluginIds: this.getEnabledPluginIds(merged),
      disabledPluginIds: this.getDisabledPluginIds(merged),
      scope: options?.scope ?? 'user',
      projectPath: this.host.cwd,
      blockedMarketplaces: getEffectiveBlockedMarketplaces(
        merged.blockedMarketplaces,
      ),
      strictKnownMarketplaces: merged.strictKnownMarketplaces,
      getPluginScope: (pluginId) => this.findEnabledPluginScope(pluginId),
      onProgress: options?.onProgress,
      sessionId: options?.sessionId,
    });
  }

  async validate(pluginPath: string): Promise<PluginValidationReport> {
    return validatePlugin(pluginPath);
  }

  // 【補足】ユーザーが入力したプラグイン指定（"foo" や "foo@market"、表示名）を完全なプラグイン ID に解決する。
  // 解決の優先順:
  //   1. "@" を含めば完全 ID とみなしてそのまま返す
  //   2. 製品が確保した名前（findPreferredPluginId）
  //   3. 設定ファイルに書かれていて、managed 以外でインストール済みの ID
  //   4. その名前そのものの ID でインストール済み
  //   5. 名前部分が一致するインストール済み ID（1 件なら採用、複数なら曖昧としてエラー）
  //   6. 表示名（displayName）が一致するもの（複数なら曖昧としてエラー）
  // どれにも当たらなければ入力をそのまま返す（後続の処理で「未インストール」エラーになる）。
  resolvePluginId(plugin: string): string {
    if (plugin.includes('@')) return plugin;

    const managedId = this.findPreferredPluginId(plugin);
    if (managedId) return managedId;

    const installed = loadInstalledPluginsFromDisk();
    const configured = this.findPluginInSettings(plugin);
    if (
      configured &&
      installed.plugins[configured.pluginId]?.some(
        (entry) => entry.scope !== 'managed',
      )
    ) {
      return configured.pluginId;
    }
    if (installed.plugins[plugin] && !this.isPluginExcluded(plugin))
      return plugin;

    const matches = Object.keys(installed.plugins).filter(
      (id) =>
        !this.isPluginExcluded(id) &&
        installed.plugins[id].some((entry) => entry.scope !== 'managed') &&
        parsePluginIdentifier(id).name === plugin,
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(
        `Plugin "${plugin}" is ambiguous. Use one of: ${matches.join(', ')}`,
      );
    }
    const aliases = Object.entries(installed.plugins)
      .filter(
        ([id, entries]) =>
          !this.isPluginExcluded(id) &&
          entries.some(
            (entry) =>
              entry.scope !== 'managed' && entry.displayName === plugin,
          ),
      )
      .map(([id]) => id);
    if (aliases.length > 1) {
      throw new Error(
        `Plugin "${plugin}" is ambiguous. Use one of: ${aliases.join(', ')}`,
      );
    }
    return aliases[0] ?? plugin;
  }

  // 【補足】操作対象のスコープを決める。明示指定があればそれを優先し、なければ設定ファイル上の
  // 記載スコープ、それもなければインストール記録のうち最も優先度の高い（狭い）スコープ、最後は 'user'。
  resolveScopeForPlugin(
    pluginId: string,
    explicitScope?: PluginManagementScope,
  ): PluginManagementScope {
    if (explicitScope) return explicitScope;
    const configured = this.findPluginInSettings(pluginId);
    if (configured) return configured.scope;

    const entries = loadInstalledPluginsFromDisk().plugins[pluginId] ?? [];
    const sorted = entries
      .filter((entry) => this.entryAppliesToCurrentProject(entry))
      .sort(
        (a, b) =>
          (SCOPE_PRIORITY[a.scope as PluginManagementScope] ?? 9) -
          (SCOPE_PRIORITY[b.scope as PluginManagementScope] ?? 9),
      );
    const scope = sorted[0]?.scope;
    return scope === 'project' || scope === 'local' || scope === 'user'
      ? scope
      : 'user';
  }

  // 【補足】有効設定はあるのに、現在のプロジェクトにはインストールされていないプラグインを列挙する。
  // 例: project スコープで別のプロジェクトにだけインストールしたプラグインを、user 設定で有効にしている場合。
  getStaleEnabledPluginSettings(
    installedState = loadInstalledPluginsFromDisk(),
  ): StaleEnabledPluginSetting[] {
    return this.getEnabledPluginIds(this.host.settings.getMergedSettings())
      .filter(
        (pluginId) =>
          !this.isPluginInstalledForCurrentProject(pluginId, installedState),
      )
      .map((pluginId) => ({
        pluginId,
        scope: this.findEnabledPluginScope(pluginId),
      }))
      .sort((a, b) => a.pluginId.localeCompare(b.pluginId));
  }

  // 【補足】プラグイン一覧を作る（CLI の `plugins list` や PluginBrowser から利用）。行の出どころは 3 種類:
  //   1. pluginDirs（コマンドライン指定）  2. ローカルパス型マーケットプレイスの有効プラグイン
  //   3. インストール記録（installed_plugins）
  // 1・2 と同じインストールパスの行は 3 から除外して重複表示を防ぐ。includeResources が true なら
  // 各プラグインのスキル・エージェント・MCP サーバー等の一覧も読み込んで付与する（ディスク読み込みが増える）。
  async list(options?: {
    includeAvailable?: boolean;
    includeResources?: boolean;
    pluginDirs?: string[];
  }): Promise<PluginListResult> {
    const pluginDirResult = await this.getPluginDirRows(options?.pluginDirs);
    const localMarketplace =
      await this.loadEnabledLocalMarketplacePlugins([]);
    const localMarketplaceRows = localMarketplace.plugins.map((plugin) => {
      const id = getLoadedPluginId(plugin);
      const scope = this.findEnabledPluginScope(id);
      return {
        id,
        name: plugin.name,
        source: plugin.source,
        version: plugin.manifest.version,
        scope,
        enabled: true,
        canDisable: true,
        ...(scope === 'project' || scope === 'local'
          ? { projectPath: this.host.cwd }
          : {}),
        installPath: plugin.path,
        displayName: plugin.displayName,
        description: plugin.manifest.description,
        // 【補足】`satisfies` は「この値が PluginListRow 型を満たすか」を検査しつつ、
        // 変数の型自体は推論されたより具体的な型のまま保つ TypeScript 4.9+ の構文（`as` のような強制変換ではない）。
      } satisfies PluginListRow;
    });
    const excludedPaths = new Set(
      [...pluginDirResult.rows, ...localMarketplaceRows].map(
        (row) => row.installPath,
      ),
    );
    let installed = [
      ...pluginDirResult.rows,
      ...localMarketplaceRows,
      ...this.getInstalledPluginRows(excludedPaths),
    ];
    if (options?.includeResources) {
      installed = await this.enrichRows(installed);
    }
    return {
      installed,
      ...(options?.includeAvailable
        ? {
            available: await this.getAvailablePluginRows(
              new Set(localMarketplaceRows.map((row) => row.id)),
            ),
          }
        : {}),
      staleSettings: this.getStaleEnabledPluginSettings().filter(
        ({ pluginId }) =>
          !localMarketplaceRows.some((row) => row.id === pluginId),
      ),
      warnings: [
        ...pluginDirResult.warnings,
        ...localMarketplace.errors.map(
          (error) => `Warning: ${getPluginErrorMessage(error)}`,
        ),
      ],
    };
  }

  // 【補足】プラグインをインストールして有効化する（CLI の `plugins install` から呼ばれる）。2 つの経路がある:
  // (A) ローカルパスまたはリモート ZIP の場合:
  //     ファイルを配置 → インストール記録のキャッシュを破棄 → 依存を確保 → 有効化
  // (B) マーケットプレイスのプラグイン名の場合:
  //     1. resolveMarketplaceDependencyClosure() で「本体 + 未有効の依存」を依存が先になる順に列挙
  //     2. すべてについて除外・ポリシー（ブロック/既知リスト）を事前チェック（途中で失敗して中途半端に入るのを減らす）
  //     3. 順にインストール → まとめて有効化 → 最後に ensurePluginDependencies() で依存の有効状態を再確認
  // どちらも失敗時は例外（PluginManagerError / Error）を投げる。
  async install(args: {
    plugin: string;
    scope: PluginManagementScope;
  }): Promise<PluginManagerInstallResult> {
    await this.prepareOperation();
    const projectPath = this.getProjectPathForScope(args.scope);
    const remoteZip = isRemotePluginZipUrl(args.plugin);

    if (remoteZip || looksLikeLocalPath(args.plugin, this.host.cwd)) {
      if (remoteZip && !this.host.installRemotePluginZip) {
        throw new Error('Remote plugin ZIP installation is unavailable.');
      }
      const result = remoteZip
        ? await this.host.installRemotePluginZip!(args.plugin, args.scope, {
            projectPath,
          })
        : await installLocalPluginOp(
            resolveLocalPath(args.plugin, this.host.cwd),
            args.scope,
            { projectPath },
          );
      if (!result.ok) throw new PluginManagerError(result.error);

      // 【補足】インストール記録はメモリにキャッシュされているため、書き込み後は破棄して読み直させる。
      // これを忘れると直後の依存チェックが古い状態を見てしまう。
      invalidateInstalledPluginsCache();
      await this.ensurePluginDependencies(result.pluginId, args.scope);
      await this.enablePluginId(result.pluginId, args.scope, true);
      return {
        pluginId: result.pluginId,
        version: result.plugin?.manifest?.version ?? 'local',
        installPath: result.installPath,
        shadowedByManagedPluginId: this.getPluginShadow(result.pluginId),
        runtimeReloadRequired: true,
      };
    }

    const closure = await this.resolveMarketplaceDependencyClosure(args.plugin);
    for (const pluginId of closure) {
      this.assertPluginSupported(pluginId);
      this.assertMarketplaceAllowed(pluginId);
    }

    let lastInstallPath = '';
    let lastVersion = 'unknown';
    const settings = this.host.settings.getMergedSettings();
    const blockedMarketplaces = getEffectiveBlockedMarketplaces(
      settings.blockedMarketplaces,
    );
    for (const pluginId of closure) {
      const { marketplace } = parsePluginIdentifier(pluginId);
      const result = await this.installMarketplacePlugin(pluginId, args.scope, {
        marketplace,
        projectPath,
        strictKnownMarketplaces: settings.strictKnownMarketplaces ?? false,
        blockedMarketplaces,
      });
      if (!result.ok) throw new PluginManagerError(result.error);
      lastInstallPath = result.installPath;
      lastVersion = result.plugin?.manifest?.version ?? 'unknown';
    }

    invalidateInstalledPluginsCache();
    for (const pluginId of closure) {
      await this.enablePluginId(pluginId, args.scope, true);
    }

    // 【補足】closure は依存が先・本体が最後の順なので、末尾がユーザーが指定したプラグイン本体。
    const rootPluginId = closure[closure.length - 1] ?? args.plugin;
    await this.ensurePluginDependencies(rootPluginId, args.scope);
    return {
      pluginId: rootPluginId,
      version: lastVersion,
      installPath: lastInstallPath,
      shadowedByManagedPluginId: this.getPluginShadow(rootPluginId),
      runtimeReloadRequired: true,
    };
  }

  // 【補足】プラグインをアンインストールする（CLI の `plugins uninstall` から呼ばれる）。
  // keepData が true ならプラグインのデータディレクトリを残す。完全に削除できたら全スコープの
  // enabledPlugins 設定を消し、他のプロジェクト/スコープに記録が残る場合は指定スコープの設定だけを消す。
  async uninstall(args: {
    plugin: string;
    scope: PluginManagementScope;
    keepData?: boolean;
  }): Promise<PluginManagerUninstallResult> {
    await this.prepareOperation();
    const pluginId = this.resolvePluginId(args.plugin);
    this.assertPluginSupported(pluginId);
    if (!isPluginInstalled(pluginId)) {
      throw new Error(`Plugin "${pluginId}" is not installed.`);
    }

    const loadedPlugins = await this.loadInstalledPlugins();
    const result = await uninstallPluginOp(pluginId, args.scope, {
      projectPath: this.getProjectPathForScope(args.scope),
      deleteData: !args.keepData,
      loadedPlugins,
    });
    if (!result.ok) throw new PluginManagerError(result.error);
    if (result.fullyRemoved) {
      this.removePluginIntent(result.pluginId);
    } else {
      // Partial removal: the plugin still has records in other projects/scopes.
      // Clean the enabledPlugins entry for the scope being uninstalled in the
      // current project's settings to avoid a dangling key (Bug2).
      //
      // 日本語
      // 部分的な削除: プラグインは他のプロジェクトやスコープにまだ記録が残っている。
      // 現在のプロジェクトの設定から、アンインストール対象スコープの enabledPlugins 項目だけを消し、
      // 宙ぶらりんのキー（dangling key）が残らないようにする（Bug2 への対応）。
      this.removePluginIntentForScope(result.pluginId, args.scope);
    }
    invalidateInstalledPluginsCache();
    return {
      pluginId: result.pluginId,
      scope: args.scope,
      fullyRemoved: result.fullyRemoved,
      reverseDependents: result.reverseDependents ?? [],
      runtimeReloadRequired: true,
    };
  }

  // 【補足】インストール済みプラグインを最新版に更新する（CLI の `plugins update` から呼ばれる）。
  async update(args: {
    plugin: string;
    scope: PluginManagementScope;
  }): Promise<PluginManagerUpdateResult> {
    await this.prepareOperation();
    const pluginId = this.resolvePluginId(args.plugin);
    this.assertPluginSupported(pluginId);
    if (!isPluginInstalled(pluginId)) {
      throw new Error(`Plugin "${pluginId}" is not installed.`);
    }
    const result = await updatePluginOp(pluginId, args.scope, {
      projectPath: this.getProjectPathForScope(args.scope),
    });
    if (!result.ok) throw new PluginManagerError(result.error);
    invalidateInstalledPluginsCache();
    return { pluginId: result.pluginId, runtimeReloadRequired: true };
  }

  // 【補足】プラグインを有効化/無効化する（CLI の `plugins enable/disable` や PluginBrowser から呼ばれる）。
  // 処理の流れ:
  //   1. ID を解決し、除外プラグインでないことを確認
  //   2. 特例: 完全 ID 指定で無効化しようとしたが未インストール（古い設定だけ残っている）の場合は、
  //      設定の値を false にするだけで終える（staleSettingDisabled: true、再読み込み不要）
  //   3. 現在のプロジェクトに適用されるインストールがなければエラー
  //      （製品が確保した名前だけで存在する「追加プラグイン」は例外として user スコープで扱う）
  //   4. 明示スコープが他スコープの設定と矛盾しないか検査（assertExplicitScopeCanToggle）
  //   5. 有効化なら依存を確保してから有効化、無効化なら依存元チェック付きで無効化
  async setEnabled(args: {
    plugin: string;
    enabled: boolean;
    scope?: PluginManagementScope;
  }): Promise<PluginManagerEnableResult> {
    await this.prepareOperation();
    const pluginId = this.resolvePluginId(args.plugin);
    this.assertPluginSupported(pluginId);
    const configured = this.findPluginInSettings(pluginId);

    if (
      !args.enabled &&
      args.plugin.includes('@') &&
      configured?.pluginId === pluginId &&
      !isPluginInstalled(pluginId)
    ) {
      if (args.scope && args.scope !== configured.scope) {
        throw new Error(
          `Plugin "${pluginId}" is configured at ${configured.scope} scope, not ${args.scope}. Use --scope ${configured.scope} or omit --scope to auto-detect.`,
        );
      }
      const result = this.setPluginEnabled(
        pluginId,
        false,
        this.host.settings,
        { scope: configured.scope },
      );
      if (!result.ok) throw new Error(result.error);
      return {
        pluginId,
        enabled: false,
        staleSettingDisabled: true,
        runtimeReloadRequired: false,
      };
    }

    const installedScopes = this.getApplicableInstallationScopes(pluginId);
    // 【補足】isAdditionalOnly: 通常のインストール記録は現在のプロジェクトに無いが、製品が同梱する
    // 「追加プラグイン」として名前が確保されているケース。
    const isAdditionalOnly =
      isPluginInstalled(pluginId) &&
      installedScopes.length === 0 &&
      !!this.findPreferredPluginId(
        parsePluginIdentifier(pluginId).name,
      );
    if (
      !isPluginInstalled(pluginId) ||
      (installedScopes.length === 0 && !isAdditionalOnly)
    ) {
      if (
        isPluginInstalled(pluginId) &&
        installedScopes.length === 0 &&
        !isAdditionalOnly
      ) {
        throw new Error(
          `Plugin "${args.plugin}" is installed in another project but not in the current directory. Run \`${BRAND_CLI_BIN} plugins install ${args.plugin} -s local\` to install it here first.`,
        );
      }
      const suffix = args.plugin.includes('@')
        ? ''
        : ' Use plugin@marketplace format if the name is ambiguous.';
      throw new Error(`Plugin "${args.plugin}" is not installed.${suffix}`);
    }
    if (args.scope && !isAdditionalOnly) {
      this.assertExplicitScopeCanToggle({
        pluginId,
        requestedScope: args.scope,
        installedScopes,
      });
    }
    const scope = isAdditionalOnly
      ? 'user'
      : this.resolveScopeForPlugin(pluginId, args.scope);

    if (args.enabled) {
      if (!isAdditionalOnly) {
        await this.ensurePluginDependencies(pluginId, scope);
      }
      await this.enablePluginId(pluginId, scope, true);
    } else {
      const loadedPlugins = await this.loadInstalledPlugins();
      const result = this.setPluginEnabled(
        pluginId,
        false,
        this.host.settings,
        { scope, loadedPlugins },
      );
      if (!result.ok) throw new Error(result.error);
    }
    invalidateInstalledPluginsCache();
    return {
      pluginId,
      enabled: args.enabled,
      runtimeReloadRequired: true,
    };
  }

  // 【補足】有効なプラグインをすべて無効化する。skipDependentCheck: true にしているのは、
  // 全部まとめて無効化するので「依存元がまだ有効」というチェックが順序次第で誤検知になるため。
  async disableAll(): Promise<PluginManagerDisableAllResult> {
    // Additional-plugin loading owns any identity preparation it requires.
    // 追加プラグインの読み込み処理が、必要な身元（identity）の準備を自ら行う（そのため prepareOperation() は呼ばない）。
    const loadedPlugins = await this.loadInstalledPlugins();
    const { pluginIds, skippedLocked } = this.getDisableAllCandidates(
      loadedPlugins,
      loadInstalledPluginsFromDisk(),
    );
    for (const pluginId of pluginIds) {
      const result = this.setPluginEnabled(
        pluginId,
        false,
        this.host.settings,
        {
          scope: this.resolveScopeForPlugin(pluginId),
          loadedPlugins,
          skipDependentCheck: true,
        },
      );
      if (!result.ok) throw new Error(result.error);
    }
    return {
      disabledCount: pluginIds.length,
      skippedLocked,
      runtimeReloadRequired: pluginIds.length > 0,
    };
  }

  // 【補足】project/local スコープのインストールはプロジェクトに紐づくため、そのルート（cwd）を返す。
  private getProjectPathForScope(
    scope: PluginManagementScope,
  ): string | undefined {
    return scope === 'project' || scope === 'local'
      ? this.host.cwd
      : undefined;
  }

  private entryAppliesToCurrentProject(entry: {
    scope: PluginScope;
    projectPath?: string;
  }): boolean {
    if (entry.scope !== 'project' && entry.scope !== 'local') return true;
    return projectPathApplies(entry.projectPath, this.host.cwd);
  }

  private isPluginInstalledForCurrentProject(
    pluginId: string,
    installedState: InstalledPluginsState,
  ): boolean {
    return (installedState.plugins[pluginId] ?? []).some((entry) =>
      this.entryAppliesToCurrentProject(entry),
    );
  }

  // 【補足】設定ファイルの enabledPlugins（true/false どちらでも）から、指定プラグインが書かれているスコープを探す。
  // local → project → user の順に探し、最初に見つかったもの（最も強いスコープ）を返す。
  // 名前だけの指定なら、"name@xxx" の名前部分の一致も許す。
  private findPluginInSettings(
    plugin: string,
  ): { pluginId: string; scope: PluginManagementScope } | undefined {
    for (const scope of ['local', 'project', 'user'] as const) {
      const enabledPlugins = this.host.settings.getScopedEnabledPlugins(scope);
      const match = Object.keys(enabledPlugins).find((id) => {
        if (id === plugin) return true;
        if (plugin.includes('@')) return false;
        return parsePluginIdentifier(id).name === plugin;
      });
      if (match) return { pluginId: match, scope };
    }
    return undefined;
  }

  // 【補足】プラグインを「有効（true）」にしているスコープを探す。マーケットプレイスなしの古い形式
  // （legacy の名前だけの ID）で書かれた設定も、名前一致で拾う。見つからなければ 'user'。
  private findEnabledPluginScope(pluginId: string): PluginManagementScope {
    const { name } = parsePluginIdentifier(pluginId);
    for (const scope of ['local', 'project', 'user'] as const) {
      const enabledPlugins = this.host.settings.getScopedEnabledPlugins(scope);
      const matchesEnabledIntent = Object.entries(enabledPlugins).some(
        ([configuredId, enabled]) =>
          enabled === true &&
          (configuredId === pluginId ||
            (!configuredId.includes('@') &&
              parsePluginIdentifier(configuredId).name === name)),
      );
      if (matchesEnabledIntent) {
        return scope;
      }
    }
    return 'user';
  }

  // 【補足】インストールしたプラグインと同名のものを製品が確保していれば、その ID を返す。
  // この場合、インストールしたプラグインは製品プラグインに「隠される（shadowed）」ので、UI で警告に使う。
  private getPluginShadow(pluginId: string): string | undefined {
    const managedId = this.findPreferredPluginId(
      parsePluginIdentifier(pluginId).name,
    );
    return managedId && managedId !== pluginId ? managedId : undefined;
  }

  protected assertPluginSupported(pluginId: string): void {
    if (this.isPluginExcluded(pluginId)) {
      throw new Error(this.getPluginUnsupportedMessage(pluginId));
    }
  }

  private getBlockedMarketplaceSet(): Set<string> {
    return new Set(
      getEffectiveBlockedMarketplaces(
        this.host.settings.getMergedSettings().blockedMarketplaces,
      ),
    );
  }

  // 【補足】マーケットプレイスのポリシーチェック。(1) ブロックリストに入っていないか（大文字小文字は無視）、
  // (2) strictKnownMarketplaces が有効なら既知のマーケットプレイスか。違反すれば例外を投げてインストールを止める。
  private assertMarketplaceAllowed(pluginId: string): void {
    const { marketplace } = parsePluginIdentifier(pluginId);
    if (!marketplace) return;
    if (this.getBlockedMarketplaceSet().has(marketplace.toLowerCase())) {
      throw new Error(
        `Marketplace '${marketplace}' is blocked by enterprise policy`,
      );
    }
    if (
      this.host.settings.getMergedSettings().strictKnownMarketplaces &&
      !new Set(listKnownMarketplaces()).has(marketplace)
    ) {
      throw new Error(
        `Marketplace '${marketplace}' is not in the allowed marketplace list`,
      );
    }
  }

  // 【補足】現在のプロジェクトに適用されるインストール記録のスコープを、優先度順（local → project → user）で返す。
  private getApplicableInstallationScopes(
    pluginId: string,
  ): PluginManagementScope[] {
    const scopes = new Set<PluginManagementScope>();
    for (const entry of loadInstalledPluginsFromDisk().plugins[pluginId] ?? []) {
      if (!this.entryAppliesToCurrentProject(entry)) continue;
      if (
        entry.scope === 'user' ||
        entry.scope === 'project' ||
        entry.scope === 'local'
      ) {
        scopes.add(entry.scope);
      }
    }
    return [...scopes].sort((a, b) => SCOPE_PRIORITY[a] - SCOPE_PRIORITY[b]);
  }

  // 【補足】ユーザーが --scope を明示したとき、その操作が実際に効果を持つかを検査する。
  // 例: project スコープで設定されているプラグインを user スコープで無効化しても、user は project に
  // 上書きされるため効果がない。こうした「書いても無意味な」操作を、正しいスコープを案内するエラーで止める。
  private assertExplicitScopeCanToggle(args: {
    pluginId: string;
    requestedScope: PluginManagementScope;
    installedScopes: PluginManagementScope[];
  }): void {
    const configured = this.findPluginInSettings(args.pluginId);
    if (
      configured &&
      configured.scope !== args.requestedScope &&
      SCOPE_PRECEDENCE[args.requestedScope] <=
        SCOPE_PRECEDENCE[configured.scope]
    ) {
      throw new Error(
        `Plugin "${args.pluginId}" is configured at ${configured.scope} scope, not ${args.requestedScope}. Use --scope ${configured.scope} or omit --scope to auto-detect.`,
      );
    }
    if (args.installedScopes.includes(args.requestedScope)) return;
    const installedScope = args.installedScopes[0];
    if (
      installedScope &&
      SCOPE_PRECEDENCE[args.requestedScope] <
        SCOPE_PRECEDENCE[installedScope]
    ) {
      throw new Error(
        `Plugin "${args.pluginId}" is installed at ${installedScope} scope, not ${args.requestedScope}. Use --scope ${installedScope} or omit --scope to auto-detect.`,
      );
    }
  }

  // 【補足】すべてのスコープから、そのプラグインの enabledPlugins 設定（＝ユーザーの意図 intent）を削除する。
  private removePluginIntent(pluginId: string): void {
    for (const scope of PLUGIN_MANAGEMENT_SCOPES) {
      this.removePluginIntentForScope(pluginId, scope);
    }
  }

  /**
   * Remove the enabledPlugins entry for a plugin in a single scope only.
   *
   * Used on partial uninstall (plugin still installed in other projects/scopes)
   * to clean the uninstalled scope's settings without touching other scopes.
   * This prevents a dangling `enabledPlugins` key in the current project's
   * settings file (Bug2).
   *
   * 日本語
   * 1 つのスコープだけについて、プラグインの enabledPlugins 項目を削除する。
   * 部分的なアンインストール（他のプロジェクトやスコープにはまだインストールされている）のときに、
   * 他のスコープに触れずにアンインストールしたスコープの設定だけを掃除するために使う。
   * これにより、現在のプロジェクトの設定ファイルに宙ぶらりんの `enabledPlugins` キーが残るのを防ぐ（Bug2）。
   * 【補足】マーケットプレイスなしの古い形式（名前だけ）で書かれたキーも同時に消す。
   * patch の値 undefined は patchScopedEnabledPlugins() で「キー削除」として扱われる。
   */
  private removePluginIntentForScope(
    pluginId: string,
    scope: PluginManagementScope,
  ): void {
    const { name } = parsePluginIdentifier(pluginId);
    const patch: Record<string, undefined> = {};
    const current = this.host.settings.getScopedEnabledPlugins(scope);
    for (const configuredId of Object.keys(current)) {
      const legacyBareId =
        !configuredId.includes('@') &&
        parsePluginIdentifier(configuredId).name === name;
      if (configuredId === pluginId || legacyBareId) {
        patch[configuredId] = undefined;
      }
    }
    if (Object.keys(patch).length === 0) return;
    const success = this.host.settings.patchScopedEnabledPlugins(scope, patch);
    if (!success) {
      throw new Error(`Failed to persist plugin "${pluginId}" settings.`);
    }
  }

  // 【補足】セッション用に、インストール記録からプラグインを読み込む（loadPlugins() の手順 2）。
  // 各インストール済みプラグインについて、次の条件に当てはまるものはスキップする:
  //   - 製品が除外している / マーケットプレイスがブロックされている / 製品が同名を確保している
  //   - managed（管理者配布）のインストールしかない（それは製品側の経路で扱う）
  //   - 設定ファイルで有効/無効のどちらも指定されていない（未設定のプラグインは読み込まない）
  //   - 既知マーケットプレイス制限（strict）に違反 / 現在のプロジェクトに適用されるインストールがない
  //   - 同名のプラグインがすでに読み込まれている（pluginDirs 指定などが優先）
  // 無効設定のプラグインも enabled = false で読み込む（UI に「無効」として表示するため）。
  private async loadInstalledPluginsForSession(
    basePlugins: LoadedPlugin[],
    skipAdditionalPlugins = false,
    userScopeOnly = false,
  ): Promise<PluginSessionLoadResult> {
    const plugins = [...basePlugins];
    const errors: PluginError[] = [];
    const merged = this.host.settings.getMergedSettings();
    const enabledIds = new Set(this.getEnabledPluginIds(merged));
    const disabledIds = new Set(this.getDisabledPluginIds(merged));
    const configuredIds = new Set([...enabledIds, ...disabledIds]);
    const blockedMarketplaces = new Set(
      getEffectiveBlockedMarketplaces(merged.blockedMarketplaces),
    );
    let knownMarketplaceNames: Set<string> | null = null;

    if (merged.strictKnownMarketplaces) {
      try {
        knownMarketplaceNames = new Set(listKnownMarketplaces());
      } catch {
        // Preserve startup availability if the known-marketplace cache is bad.
        // 既知マーケットプレイスのキャッシュが壊れていても、起動できる状態を保つ（制限をかけずに続行する）。
      }
    }

    try {
      const state = loadInstalledPluginsFromDisk();
      const entries = Object.entries(state.plugins);
      const additional = skipAdditionalPlugins
        ? { plugins: [], errors: [], claimedNames: new Set<string>() }
        : await this.loadAdditionalPlugins(state, {
            disabledIds,
            purpose: 'session',
            blockedMarketplaces,
          });
      plugins.push(...additional.plugins);
      errors.push(...additional.errors);

      for (const [pluginId, installations] of entries) {
        if (this.isPluginExcluded(pluginId)) continue;
        const { marketplace, name } = parsePluginIdentifier(pluginId);
        if (
          marketplace &&
          blockedMarketplaces.has(marketplace.toLowerCase())
        ) {
          continue;
        }
        if (additional.claimedNames.has(name)) continue;
        if (installations.every((entry) => entry.scope === 'managed')) continue;
        if (!configuredIds.has(pluginId)) continue;

        // Product-owned installations must never fall through to ordinary loading.
        // 製品が所有するインストール（managed）が、通常の読み込み経路に紛れ込んではならない。
        const candidates = installations.filter((entry) => entry.scope !== 'managed');
        const sorted = [...candidates].sort(
          (a: PluginInstallationEntry, b: PluginInstallationEntry) =>
            (SCOPE_PRIORITY[a.scope as PluginManagementScope] ?? 9) -
            (SCOPE_PRIORITY[b.scope as PluginManagementScope] ?? 9),
        );
        const entry = sorted.find((candidate) => {
          if (
            marketplace &&
            knownMarketplaceNames &&
            !knownMarketplaceNames.has(marketplace)
          ) {
            runLogger.warn(
              `[Plugin] Skipping "${pluginId}": marketplace not in known list (strictKnownMarketplaces policy)`,
            );
            return false;
          }
          return userScopeOnly
            ? candidate.scope === 'user'
            : this.entryAppliesToCurrentProject(candidate);
        });
        if (!entry || plugins.some((plugin) => plugin.name === name)) continue;

        try {
          const source = marketplace ?? 'unknown';
          const loaded = await loadPluginFromDirectory(
            entry.installPath,
            source,
            source,
            { nameOverride: name },
          );
          if (loaded.ok) {
            this.refreshPluginDisplayName(
              pluginId,
              entry.installPath,
              loaded.plugin.displayName,
            );
            loaded.plugin.enabled = enabledIds.has(pluginId);
            plugins.push(loaded.plugin);
          } else {
            errors.push(loaded.error);
            runLogger.warn(
              `[Plugin] Failed to load installed plugin "${pluginId}": ${JSON.stringify(loaded.error)}`,
            );
          }
        } catch (error) {
          errors.push({
            type: 'generic-error',
            source: marketplace ?? 'unknown',
            plugin: name,
            error: `Failed to load plugin "${name}": ${
              error instanceof Error ? error.message : String(error)
            }`,
          });
          runLogger.warn(
            `[Plugin] Error loading installed plugin "${pluginId}": ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    } catch (error) {
      runLogger.warn(
        `[Plugin] Failed to load installed plugins state: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    return { plugins, errors };
  }

  /**
   * Load enabled local-path marketplace plugins directly from the materialized
   * marketplace. These entries intentionally need no installation record.
   *
   * 日本語
   * ローカルパス型のマーケットプレイスで有効化されているプラグインを、実体化済みのマーケットプレイスから直接読み込む。
   * これらは意図的にインストール記録を必要としない。
   * 【補足】マーケットプレイスの項目の source がローカルディレクトリ（文字列）の場合、コピーせず
   * その場所から直接読み込む。開発中のプラグインを編集しながら試す用途を想定【推測】。
   * キャッシュのみ参照（getPluginByIdCacheOnly）なのでネットワークアクセスはしない。
   */
  private async loadEnabledLocalMarketplacePlugins(
    loadedPlugins: readonly LoadedPlugin[],
  ): Promise<PluginSessionLoadResult> {
    const plugins: LoadedPlugin[] = [];
    const errors: PluginError[] = [];
    const merged = this.host.settings.getMergedSettings();
    const blockedMarketplaces = new Set(
      getEffectiveBlockedMarketplaces(merged.blockedMarketplaces),
    );

    for (const configuredId of this.getEnabledPluginIds(merged)) {
      const { name, marketplace } = parsePluginIdentifier(configuredId);
      if (!marketplace || blockedMarketplaces.has(marketplace.toLowerCase())) {
        continue;
      }
      if (
        isPluginInstalledForCwd(configuredId, this.host.cwd) ||
        loadedPlugins.some((plugin) => plugin.name === name) ||
        plugins.some((plugin) => plugin.name === name)
      ) {
        continue;
      }

      const lookup = await getPluginByIdCacheOnly(configuredId);
      if (!lookup || typeof lookup.entry.source !== 'string') continue;

      const loaded = await loadPluginFromDirectory(
        lookup.entry.source,
        lookup.marketplaceName,
        lookup.marketplaceName,
        { nameOverride: lookup.entry.name },
      );
      if (loaded.ok) {
        loaded.plugin.enabled = true;
        plugins.push(loaded.plugin);
      } else {
        errors.push(loaded.error);
        runLogger.warn(
          `[Plugin] Failed to load local marketplace plugin "${configuredId}": ${JSON.stringify(loaded.error)}`,
        );
      }
    }

    return { plugins, errors };
  }

  // 【補足】管理操作（有効化・アンインストール・依存確保など）用に、インストール済みプラグインを読み込む。
  // loadInstalledPluginsForSession() と似ているが、ブロック中のマーケットプレイスも含め、エラーは黙って捨てる。
  // includeUnconfigured が true なら、設定ファイルに記載のないプラグインも含める（依存解決用）。
  private async loadInstalledPlugins(options?: {
    includeUnconfigured?: boolean;
  }): Promise<LoadedPlugin[]> {
    const merged = this.host.settings.getMergedSettings();
    const enabledIds = new Set(this.getEnabledPluginIds(merged));
    const disabledIds = new Set(this.getDisabledPluginIds(merged));
    const configuredIds = new Set([...enabledIds, ...disabledIds]);
    const state = loadInstalledPluginsFromDisk();
    const entries = Object.entries(state.plugins);
    const plugins: LoadedPlugin[] = [];
    const additional = await this.loadAdditionalPlugins(state, {
      disabledIds,
      purpose: 'management',
      blockedMarketplaces: new Set(),
    });
    plugins.push(...additional.plugins);

    for (const [pluginId, installations] of entries) {
      if (this.isPluginExcluded(pluginId)) continue;
      const { marketplace, name } = parsePluginIdentifier(pluginId);
      if (additional.claimedNames.has(name)) continue;
      if (installations.every((entry) => entry.scope === 'managed')) continue;
      if (!options?.includeUnconfigured && !configuredIds.has(pluginId)) {
        continue;
      }
      const sorted = [...installations]
        .filter((entry) => entry.scope !== 'managed' && this.entryAppliesToCurrentProject(entry))
        .sort(
          (a, b) =>
            (SCOPE_PRIORITY[a.scope as PluginManagementScope] ?? 9) -
            (SCOPE_PRIORITY[b.scope as PluginManagementScope] ?? 9),
        );
      const entry = sorted[0];
      if (!entry) continue;
      const source = marketplace ?? 'local';
      const loaded = await loadPluginFromDirectory(
        entry.installPath,
        source,
        source,
        { nameOverride: name },
      );
      if (!loaded.ok) continue;
      this.refreshPluginDisplayName(
        pluginId,
        entry.installPath,
        loaded.plugin.displayName,
      );
      loaded.plugin.enabled = enabledIds.has(pluginId);
      plugins.push(loaded.plugin);
    }
    return plugins;
  }

  // 【補足】設定ファイルにプラグインを有効として書き込む。skipDependencyCheck は、呼び出し側で
  // 依存の確保（ensurePluginDependencies）を済ませているときに二重チェックを省くためのもの。
  private async enablePluginId(
    pluginId: string,
    scope: PluginManagementScope,
    skipDependencyCheck: boolean,
  ): Promise<void> {
    const result = this.setPluginEnabled(pluginId, true, this.host.settings, {
      scope,
      loadedPlugins: await this.loadInstalledPlugins(),
      skipDependencyCheck,
    });
    if (!result.ok) throw new Error(result.error);
  }

  // 【補足】依存の自動インストールを許すマーケットプレイスの一覧を返す。プラグイン自身のマーケットプレイスと、
  // そのマーケットプレイスが allowCrossMarketplaceDependenciesOn で許可した他マーケットプレイス。
  // local/flag/builtin のプラグインは undefined（制限なし）を返す。
  private async getAllowedDependencyMarketplaces(
    plugin: LoadedPlugin,
  ): Promise<string[] | undefined> {
    if (
      plugin.source === 'local' ||
      plugin.source === 'flag' ||
      plugin.source === 'builtin'
    ) {
      return undefined;
    }
    const marketplace = await getMarketplace(plugin.source).catch(() => null);
    return [
      plugin.source,
      ...(marketplace?.allowCrossMarketplaceDependenciesOn ?? []),
    ];
  }

  // 【補足】指定プラグインの依存を再帰的に「インストール済みかつ有効」の状態にする。
  // 深さ優先探索（DFS）で依存をたどり、各依存について:
  //   1. 未インストールならマーケットプレイスから自動インストールし、プラグイン一覧を読み直す
  //      （マーケットプレイスなし or local の依存は自動インストールできないのでエラー）
  //   2. 最初から有効だった依存はそれ以上たどらない（その依存の依存も満たされている前提）
  //   3. そうでなければ依存の依存を先に確保（再帰）してから、その依存を有効化する
  // visiting に入っている ID に再到達したら循環依存としてエラーにする。
  private async ensurePluginDependencies(
    pluginId: string,
    scope: PluginManagementScope,
  ): Promise<void> {
    const visiting = new Set<string>();
    const visited = new Set<string>();
    let loaded = await this.loadInstalledPlugins({ includeUnconfigured: true });
    let map = new Map(loaded.map((plugin) => [getLoadedPluginId(plugin), plugin]));
    const initiallyEnabled = new Set(
      loaded
        .filter((plugin) => plugin.enabled !== false)
        .map((plugin) => getLoadedPluginId(plugin)),
    );
    const root = map.get(pluginId);
    if (!root) throw new Error(`Plugin "${pluginId}" is not installed.`);
    const allowed = await this.getAllowedDependencyMarketplaces(root);

    const reload = async () => {
      loaded = await this.loadInstalledPlugins({ includeUnconfigured: true });
      map = new Map(
        loaded.map((plugin) => [getLoadedPluginId(plugin), plugin]),
      );
    };

    const ensure = async (id: string, stack: string[]): Promise<void> => {
      if (visited.has(id)) return;
      if (visiting.has(id)) {
        throw new Error(
          `Dependency cycle detected: ${[...stack, id].join(' -> ')}`,
        );
      }
      const plugin = map.get(id);
      if (!plugin) throw new Error(`Plugin "${id}" is not installed.`);
      visiting.add(id);
      for (const dependency of plugin.manifest.dependencies ?? []) {
        const dependencyRef = dependencyRefToString(dependency);
        const dependencyId = resolveDependencyPluginId(dependency, plugin);
        let dependencyPlugin = map.get(dependencyId);
        if (!dependencyPlugin) {
          const { marketplace } = parsePluginIdentifier(dependencyId);
          if (!marketplace || marketplace === 'local') {
            throw new Error(
              `Dependency "${dependencyRef}" for "${id}" is not installed and cannot be auto-installed from a marketplace.`,
            );
          }
          const issue: DependencyIssue = {
            ref: dependencyRef,
            pluginId: dependencyId,
            reason: 'not-installed',
          };
          const settings = this.host.settings.getMergedSettings();
          const result = await autoInstallDependencies([issue], scope, {
            projectPath: this.getProjectPathForScope(scope),
            strictKnownMarketplaces:
              settings.strictKnownMarketplaces ?? false,
            blockedMarketplaces: getEffectiveBlockedMarketplaces(
              settings.blockedMarketplaces,
            ),
            allowedCrossMarketplaces: allowed,
            installPlugin: (...args) => this.installMarketplacePlugin(...args),
          });
          if (result.failed.length > 0) {
            const failure = result.failed[0];
            throw new Error(
              `Failed to install dependency "${failure.pluginId}" for "${id}": ${getPluginErrorMessage(failure.error)}`,
            );
          }
          invalidateInstalledPluginsCache();
          await reload();
          dependencyPlugin = map.get(dependencyId);
          if (!dependencyPlugin) {
            throw new Error(
              `Dependency "${dependencyId}" was installed but could not be loaded.`,
            );
          }
        }
        if (
          dependencyPlugin.enabled !== false &&
          initiallyEnabled.has(dependencyId)
        ) {
          continue;
        }
        await ensure(dependencyId, [...stack, id]);
        if (dependencyPlugin.enabled === false) {
          const result = this.setPluginEnabled(
            dependencyId,
            true,
            this.host.settings,
            {
              scope: this.resolveScopeForPlugin(dependencyId),
              loadedPlugins: loaded,
              skipDependencyCheck: true,
            },
          );
          if (!result.ok) throw new Error(result.error);
          dependencyPlugin.enabled = true;
        }
      }
      visiting.delete(id);
      visited.add(id);
    };
    await ensure(pluginId, []);
  }

  // 【補足】マーケットプレイスからインストールする前に、本体と「まだ有効でない依存」の全体（閉包 closure）を
  // 依存が先・本体が最後の順で求める。インストール前なので、カタログ（マーケットプレイスの情報）だけを見る。
  // チェック内容:
  //   - 依存のマーケットプレイスが、本体のマーケットプレイスか、それが許可した他マーケットプレイスであること
  //   - 循環依存がないこと（visiting をスタックとして使い、循環した経路をエラーメッセージに含める）
  //   - カタログ上に依存が存在すること
  // 例: A@m が B@m に依存し B@m が C@m に依存（C は有効済み）→ 結果は [B@m, A@m]。
  private async resolveMarketplaceDependencyClosure(
    plugin: string,
  ): Promise<string[]> {
    const rootLookup = await getPluginById(plugin);
    if (!rootLookup) {
      throw new Error(`Plugin "${plugin}" not found in any marketplace.`);
    }
    const rootId = buildPluginId(rootLookup.entry.name, rootLookup.marketplaceName);
    const rootMarketplace = rootLookup.marketplaceName;
    const marketplace = await getMarketplace(rootMarketplace).catch(() => null);
    const allowed = new Set([
      rootMarketplace,
      ...(marketplace?.allowCrossMarketplaceDependenciesOn ?? []),
    ]);
    const alreadyEnabled = new Set(
      (await this.loadInstalledPlugins())
        .filter((item) => item.enabled !== false)
        .map((item) => getLoadedPluginId(item)),
    );
    const entryById = new Map<
      string,
      { entry: MarketplaceDependencyEntry; marketplaceName: string }
    >([
      [
        rootId,
        { entry: rootLookup.entry, marketplaceName: rootLookup.marketplaceName },
      ],
    ]);
    const closure: string[] = [];
    const visited = new Set<string>();
    const visiting: string[] = [];

    // 【補足】カタログ検索結果のメモ化（キャッシュ）。同じ依存を何度も問い合わせないようにする。
    const lookup = async (id: string) => {
      const cached = entryById.get(id);
      if (cached) return cached;
      const found = await getPluginById(id);
      if (!found) return undefined;
      const resolvedId = buildPluginId(found.entry.name, found.marketplaceName);
      const value = {
        entry: found.entry,
        marketplaceName: found.marketplaceName,
      };
      entryById.set(resolvedId, value);
      return value;
    };

    const visit = async (id: string, requiredBy: string): Promise<void> => {
      if (id !== rootId && alreadyEnabled.has(id)) return;
      const { marketplace: marketplaceName } = parsePluginIdentifier(id);
      if (!marketplaceName || !allowed.has(marketplaceName)) {
        throw new Error(
          `Dependency "${id}" (required by ${requiredBy}) is in a marketplace that is not allowed by the root marketplace.`,
        );
      }
      const cycleStart = visiting.indexOf(id);
      if (cycleStart !== -1) {
        throw new Error(
          `Dependency cycle detected: ${[...visiting.slice(cycleStart), id].join(' -> ')}`,
        );
      }
      if (visited.has(id)) return;
      const info = await lookup(id);
      if (!info) {
        throw new Error(`Dependency "${id}" (required by ${requiredBy}) not found.`);
      }
      visiting.push(id);
      for (const dependency of info.entry.dependencies ?? []) {
        const ref = dependencyRefToString(dependency);
        const parsed = parsePluginIdentifier(ref);
        await visit(
          buildPluginId(parsed.name, parsed.marketplace ?? info.marketplaceName),
          id,
        );
      }
      visiting.pop();
      visited.add(id);
      closure.push(id);
    };
    await visit(rootId, rootId);
    return closure;
  }

  // 【補足】コマンドライン指定（--plugin-dir 等）のプラグインを一覧の行に変換する。
  // これらは設定ファイルで管理していないので無効化できない（canDisable: false）。
  private async getPluginDirRows(pluginDirs?: string[]): Promise<{
    rows: PluginListRow[];
    warnings: string[];
  }> {
    if (!pluginDirs?.length) return { rows: [], warnings: [] };
    const result = await loadAllPlugins(
      pluginDirs.map((dir) => resolve(this.host.cwd, dir)),
      'flag',
      'local',
    );
    return {
      rows: [...result.enabled, ...result.disabled].map((plugin) => {
        const id = getLoadedPluginId(plugin);
        const { name } = parsePluginIdentifier(id);
        return {
          id,
          name,
          source: buildPluginId(name, 'inline'),
          version: plugin.manifest.version,
          scope: 'flag' as const,
          enabled: plugin.enabled !== false,
          canDisable: false,
          installPath: plugin.path,
          description: plugin.manifest.description,
        };
      }),
      warnings: result.errors.map(
        (error) => `Warning: ${getPluginErrorMessage(error)}`,
      ),
    };
  }

  // 【補足】インストール記録の各エントリ（プラグイン × スコープ × プロジェクト）を一覧の行に変換する。
  // 1 つのプラグインが複数スコープにあれば複数行になる。managed とブロック中のマーケットプレイスは除外。
  protected getInstalledPluginRows(
    excludedPaths: Set<string>,
  ): PluginListRow[] {
    const merged = this.host.settings.getMergedSettings();
    const enabledIds = new Set(this.getEnabledPluginIds(merged));
    const blocked = this.getBlockedMarketplaceSet();
    const rows: PluginListRow[] = [];

    for (const [pluginId, entries] of Object.entries(
      loadInstalledPluginsFromDisk().plugins,
    ).sort()) {
      if (this.isPluginExcluded(pluginId)) continue;
      const { marketplace, name } = parsePluginIdentifier(pluginId);
      if (marketplace && blocked.has(marketplace.toLowerCase())) continue;
      for (const entry of entries) {
        if (entry.scope === 'managed' || excludedPaths.has(entry.installPath)) continue;
        rows.push({
          id: pluginId,
          name,
          source: pluginId,
          version: entry.version,
          scope: entry.scope,
          enabled: enabledIds.has(pluginId),
          canDisable: true,
          projectPath: entry.projectPath,
          installPath: entry.installPath,
          installedAt: entry.installedAt,
          lastUpdated: entry.lastUpdated,
          displayName: undefined,
        });
      }
    }
    return rows;
  }

  // 【補足】既知の全マーケットプレイスのカタログから、まだ現在のプロジェクトにインストールされていない
  // プラグインを「インストール可能」として列挙する（マーケットプレイスの取得で時間がかかる場合がある）。
  private async getAvailablePluginRows(
    excludedPluginIds: ReadonlySet<string> = new Set(),
  ): Promise<
    NonNullable<PluginListResult['available']>
  > {
    const blocked = this.getBlockedMarketplaceSet();
    const available: NonNullable<PluginListResult['available']> = [];
    for (const marketplaceName of Object.keys(
      loadKnownMarketplacesConfig(),
    ).sort()) {
      if (blocked.has(marketplaceName.toLowerCase())) continue;
      const marketplace = await getMarketplace(marketplaceName);
      if (!marketplace) continue;
      for (const entry of marketplace.plugins) {
        const pluginId = buildPluginId(entry.name, marketplaceName);
        if (
          this.isPluginExcluded(pluginId) ||
          excludedPluginIds.has(pluginId) ||
          isPluginInstalledForCwd(pluginId, this.host.cwd)
        ) {
          continue;
        }
        available.push({
          pluginId,
          name: entry.name,
          marketplaceName,
          version: entry.version,
          displayName: entry.displayName,
          description: entry.description,
          source: entry.source,
        });
      }
    }
    return available;
  }

  // 【補足】一覧の各行について、プラグインを実際に読み込み、含まれるリソース（スキル・エージェント・
  // MCP サーバー・コマンド・Hook）を付与する。Promise.all で全行を並行に処理する。
  // 読み込みに失敗した行も一覧から消さず、空のリソースで返す（一覧表示全体を失敗させないため）。
  private async enrichRows(rows: PluginListRow[]): Promise<PluginListRow[]> {
    const emptyResources: PluginResources = {
      skills: [],
      agents: [],
      mcpServers: [],
      commands: [],
      hooks: [],
    };
    return Promise.all(
      rows.map(async (row) => {
        if (row.resources) return row;
        try {
          const { marketplace } = parsePluginIdentifier(row.id);
          const result = await loadPluginFromDirectory(
            row.installPath,
            marketplace ?? 'local',
            marketplace ?? 'local',
          );
          if (!result.ok) return { ...row, resources: emptyResources };
          this.refreshPluginDisplayName(
            row.id,
            row.installPath,
            result.plugin.displayName,
          );
          return {
            ...row,
            displayName: row.displayName ?? result.plugin.displayName,
            description: row.description ?? result.plugin.manifest.description,
            resources: await collectPluginResources(result.plugin),
          };
        } catch {
          return { ...row, resources: emptyResources };
        }
      }),
    );
  }
}
