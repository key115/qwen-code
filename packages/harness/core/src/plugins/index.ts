/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: plugins モジュールの公開窓口（バレルファイル / barrel）。
// 各サブモジュールの関数・型をここから再エクスポート（re-export）し、外部パッケージ（packages/cli など）は
// `.../plugins/index.js` から import すれば済むようにしている。Java でいうパッケージの公開 API 一覧に近い。
// `export { a, type B } from './x.js'` は「x.js の a（値）と B（型のみ）をこのモジュールからも公開する」という構文。
// `type` が付いたものはコンパイル後の JS には残らない（型専用エクスポート）。

// Types （型定義）
export * from './types.js';

// Plugin loader （プラグインローダー: ディレクトリからプラグインを読み込む）
export {
  loadPluginFromDirectory,
  loadAllPlugins,
  looksLikePluginRoot,
  findManifestPath,
} from './pluginLoader.js';

// Plugin identifier utilities （プラグイン識別子のユーティリティ）
export {
  parsePluginIdentifier,
  buildPluginId,
  sanitizePluginId,
} from './pluginIdentifier.js';

// Installed plugins manager （インストール済みプラグインの管理）
export {
  loadInstalledPluginsFromDisk,
  addPluginInstallation,
  removePluginInstallation,
  getInstalledPluginsForMarketplace,
  isPluginInstalled,
  isPluginInstalledForCwd,
  invalidateInstalledPluginsCache,
  isPluginUserVisibleInList,
  isManagedLocked,
  getManagedShadowedNames,
  type PluginInstallationEntry,
  type InstalledPluginsState,
} from './management/installedPluginsManager.js';

// Plugin cache paths （プラグインキャッシュのパス）
export {
  getPluginCachePath,
  getVersionedCachePath,
} from './pluginDirectories.js';
// Plugin archives (download, verify, extract) （プラグインアーカイブ（ダウンロード・検証・展開））
export {
  downloadVerifiedZip,
  type DownloadResult,
} from './verifiedZipDownload.js';
export { extractZipToDirectory } from './zipCache.js';
export { detectSingleWrapperDir } from './pluginArchiveRoot.js';
export { formatManifestError } from './validation/manifestErrors.js';
export { readInstalledPluginsV2Raw } from './management/installedPluginsRaw.js';

// Legacy plugin identity migration （旧形式のプラグイン識別子（ID）の移行）
export {
  discoverLegacyMarketplaceAliases,
  migrateInstalledPluginIds,
  commitLegacyMarketplaceAliases,
  type LegacyMarketplaceAliases,
} from './legacyPluginIdentityMigration.js';

// Marketplace manager （マーケットプレイス管理）
export {
  loadKnownMarketplacesConfig,
  addMarketplaceSourceFromSource,
  removeMarketplaceSource,
  getMarketplace,
  refreshMarketplace,
  refreshAllMarketplaces,
  setMarketplaceAutoUpdate,
  listKnownMarketplaces,
  getPluginById,
  type KnownMarketplace,
  type PluginMarketplace,
} from './management/marketplaceManager.js';

// Plugin operations (install/uninstall/update) （プラグイン操作（インストール/アンインストール/更新））
export {
  installPluginOp,
  installLocalPluginOp,
  getPluginContentValidationError,
  uninstallPluginOp,
  updatePluginOp,
  type InstallPluginResult,
  type PluginOperationError,
} from './management/pluginOperations.js';

// Plugin commands （プラグイン由来のスラッシュコマンド）
export {
  loadAllPluginCommands,
  type PluginCommandDefinition,
} from './loadPluginCommands.js';

// Schemas & schema-derived types （スキーマとスキーマから導出した型）
export {
  PluginMarketplaceEntrySchema,
  PluginManifestSchema,
  Sha256HexSchema,
  type MarketplaceSource,
} from './schemas.js';

// Plugin → MCP registration identity （プラグイン → MCP 登録時の識別情報）
export { toMcpPluginOwner } from './management/pluginMcpOwner.js';

// Plugin dependency resolution （プラグイン依存関係の解決）
export {
  autoInstallDependencies,
  verifyAndDemoteDependencies,
  getLoadedPluginId,
  resolveDependencyPluginId,
  dependencyRefToString,
  type DependencyIssue,
} from './management/pluginDependencies.js';

// Plugin auto-update scheduler （プラグイン自動更新スケジューラー）
export {
  startAutoUpdateScheduler,
  stopAutoUpdateScheduler,
} from './management/pluginAutoUpdate.js';

// Plugin policy （プラグインポリシー）
export {
  getEffectiveBlockedMarketplaces,
} from './pluginPolicy.js';

// Plugin Git utilities （プラグイン用 Git ユーティリティ）
export {
  getPluginGitTimeoutMs,
  getPluginTimeoutSeconds,
} from './pluginGit.js';

// Plugin resource collection （プラグインのリソース収集）
export {
  collectPluginResources,
  type PluginResources,
} from './loading/pluginResourceCollector.js';

// Parse marketplace input （マーケットプレイス入力の解析）
export { parseMarketplaceInput } from './parseMarketplaceInput.js';

// Validate plugin （プラグインの検証）
export {
  validatePlugin,
  type PluginValidationReport,
} from './validation/validatePlugin.js';

// Reconciler (marketplace reconciliation) （Reconciler（マーケットプレイスの宣言と実体の突き合わせ））
export {
  type DeclaredMarketplace,
} from './reconciler.js';

export { copyContainedTree } from './pluginTreeCopy.js';

// Headless plugin installation （ヘッドレスでのプラグインインストール）
export {
  formatMissingPluginDiagnostic,
  installPluginsForHeadless,
  reconcilePluginsForStartup,
  type MissingPluginDiagnostic,
} from './headlessPluginInstall.js';

// Plugin options storage （プラグインオプションの保存・変数置換）
export {
  substitutePluginVariables,
} from './configuration/pluginOptionsStorage.js';

// Refresh (Layer-3 reload) （リフレッシュ（Layer 3 の再読み込み））
export {
  clearAllPluginCaches,
} from './refresh.js';

// settings.pluginConfigs substitution （settings.pluginConfigs による置換）
export {
  applyPluginConfigsToPlugins,
  type PluginConfigsRoot,
} from './configuration/pluginConfigSubstitution.js';

// Enable / Disable operations （有効化 / 無効化の操作）
export {
  setPluginEnabledOp,
  type PluginSettingsAccessor,
} from './management/pluginEnableDisable.js';

// User-triggered plugin lifecycle （ユーザー操作起点のプラグインライフサイクル）
export {
  PluginManager,
  PluginManagerError,
  PLUGIN_MANAGEMENT_SCOPES,
  createDefaultPluginManager,
  getPluginDisplayLabel,
  type PluginManagementScope,
  type PluginManagerMergedSettings,
  type PluginManagerSettingsStore,
  type PluginManagerHost,
  type PluginManagerFactory,
  type AdditionalPluginLoadOptions,
  type AdditionalPluginLoadResult,
  type PluginListRow,
  type StaleEnabledPluginSetting,
  type PluginListResult,
  type PluginManagerInstallResult,
  type PluginManagerUninstallResult,
  type PluginManagerUpdateResult,
  type PluginManagerEnableResult,
  type PluginManagerDisableAllResult,
  type PluginSessionLoadOptions,
  type PluginSessionLoadResult,
} from './management/pluginManager.js';

export { refreshActivePlugins } from './management/refreshActivePlugins.js';

export {
  buildPluginRuntimeItems,
  type BuildPluginRuntimeItemsOptions,
  type InstalledPluginItem,
  type FailedPluginItem,
  type PluginMcpServerStatus,
  type PluginMcpServerItem,
  type PendingPluginItem,
  type PluginRuntimeItem,
} from './management/pluginRuntimeState.js';
