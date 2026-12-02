/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Product-facing installation boundary. Native program mutations go through
 * NativeInstallationService; version-store, extraction and entry-switching
 * primitives are deliberately not exported here.
 *
 * New cross-package exports are private by default: reviewers must identify a
 * real caller, check existing entries and ensure it cannot bypass the service.
 * Source facts, PATH tools and an externally held lock remain independent.
 * These comments express intent; they do not enforce package access.
 *
 * 日本語
 * 製品向けのインストール境界。ネイティブプログラムの変更（インストール/更新）は必ず
 * NativeInstallationService を経由する。バージョンストア、展開、エントリー切り替えといった低レベルの
 * 基本操作は、意図的にここからは export しない。
 *
 * 新しいパッケージ横断の export は既定で非公開とする: レビュアーは実際の呼び出し元を特定し、
 * 既存のエントリーを確認し、サービスを迂回できないことを確かめなければならない。
 * インストール元の情報（source facts）、PATH ツール、外部で保持されるロックは独立したままとする。
 * これらのコメントは意図を表すもので、パッケージへのアクセスを強制するものではない。
 * 【補足】このファイルの役割: package.json の exports "./installation" の実体。
 * 製品のインストーラー/自己更新コマンドが使う API（マニフェスト取得、バージョン比較、更新ロック、
 * PATH 設定（Unix のシェル rc ファイル / Windows レジストリ）、システム情報検出）を公開する。
 * 実体は src/installation/ 配下。バイナリの差し替えなど危険な操作はサービス内に閉じ込める設計。
 */

export { createNativeInstallation } from './src/installation/nativeInstallationService.js';
export { createManualUpdateProgress } from './src/installation/manualUpdateProgress.js';
export type {
  NativeOperation,
  NativeStage,
  NativeEvent,
  NativeInstallationResult,
  NativeInstallationService,
  NativeInstallationDependencies,
  NativeInstallOptions,
  NativeReleaseSelection,
  ReleasePolicy,
} from './src/installation/nativeInstallationService.js';
// Finite layout input to the service; the store implementing it stays internal.
// サービスに渡す有限のディレクトリ配置情報（パス群）。それを実装するストア自体は内部に留める。
export type { NativePaths } from './src/installation/nativeVersionStore.js';
// Source facts are usable before product plugins initialize.
// インストール元の情報は、製品プラグインの初期化前から利用できる。
export {
  createInstallationSource,
  getInstallationIdentity,
  readInstallSourceMarker,
  PackageManager,
} from './src/installation/source.js';
export type {
  InstallationInfo,
  InstallationIdentity,
} from './src/installation/source.js';
// The CLI holds one lock across selection, native execution and product bookkeeping.
// CLI はバージョン選択・ネイティブ実行・製品側の記帳処理をまたいで 1 つのロックを保持する。
// 【補足】複数プロセスが同時に更新して壊れた状態になるのを防ぐための排他ロック（src/installation/update/updateLock.ts）。
export { createUpdateLock } from './src/installation/update/updateLock.js';
export { compareVersions } from './src/installation/versions.js';
// Product release selection reads metadata; artifact execution stays in the service.
// 製品のリリース選択はメタデータ（マニフェスト）だけを読む。成果物の実行はサービス内に留める。
export {
  fetchManifest,
  fetchVersionManifest,
  fetchLatestVersion,
  pickFile,
} from './src/installation/update/manifest.js';
export { checkForUpdates } from './src/installation/update/packageVersion.js';
export {
  AUTO_UPDATE_DELAY_MS,
  AUTO_UPDATE_PAUSE_DURATION_MS,
  LOCAL_VERSION_FILENAME,
  MAX_KEPT_VERSIONS,
} from './src/installation/update/updateTypes.js';
export type {
  BinaryUpdateInfo,
  ManifestFile,
  ManifestJSON,
  UpdateType,
} from './src/installation/update/updateTypes.js';
export {
  readUpdateStage,
  readErrorCode,
  tagUpdateStage,
} from './src/installation/update/updateErrors.js';
export type { UpdateStage } from './src/installation/update/updateErrors.js';
export {
  classifyError,
  extractErrorInfo,
} from './src/installation/install/installTypes.js';
export type {
  InstallErrorCategory,
  InstallPathKind,
  InstallStep,
  PathConfigResult,
} from './src/installation/install/installTypes.js';
// Dispatcher history belongs to the server; these tools only manage shell/registry PATH.
// ディスパッチャーの履歴はサーバー側の管轄。これらのツールはシェル設定/レジストリの PATH 管理だけを行う。
export {
  configurePATHUnix,
  selectRCFile,
} from './src/installation/install/pathConfig.js';
export {
  configurePATHWindows,
  MAX_USER_PATH_LENGTH,
  readRegistryPath,
  writeRegistryPath,
  broadcastSettingChange,
} from './src/installation/install/pathConfigWindows.js';
export {
  detectExistingVersion,
  detectDiskSpace,
  detectShell,
} from './src/installation/install/systemInfo.js';
