/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Update subsystem type definitions.
 *
 * Aligned with Go source: cmd/update/common.go (ManifestJSON, UpdateInfo, lockInfo)
 */
// 更新処理の型定義。
// Go の cmd/update/common.go の ManifestJSON、UpdateInfo、lockInfo に合わせる。

// 【補足】このファイルの役割: 自己更新・インストール処理で共有する型と定数をまとめる。
// - ManifestJSON/ManifestFile: 配信元の manifest.json の形。update/manifest.ts が取得し、
//   qwen/releasePolicy.ts と nativeInstallationService.ts が使う。JSON のキー名に合わせて
//   snake_case（published_at など）のプロパティ名になっている。
// - LockInfo と LOCK_STALE_THRESHOLD_MS: update/updateLock.ts のファイルロックが使う。
// - 各種タイムアウト・保持数の定数: manifest.ts、qwen/operations.ts、installation/plugin.ts などが使う。
// - VersionHistory、VersionEntry、LOCK_TIMEOUT_MS はこのパッケージ内で参照が見当たらない
//   （Go 版から移植した名残【推測】）。

// ---------------------------------------------------------------------------
// Manifest (CDN/OSS release metadata)
// ---------------------------------------------------------------------------
// マニフェスト（CDN/OSS が提供するリリースのメタデータ）

/**
 * Release manifest served from CDN/OSS.
 * Aligned with Go `ManifestJSON` struct.
 *
 * URL pattern: `{baseURL}/channels/manifest.json` (latest)
 *              `{baseURL}/channels/{version}/manifest.json` (specific version)
 */
// CDN/OSS で配信するリリースマニフェスト。
// Go の `ManifestJSON` 構造体に合わせる。
// URL は最新版が `{baseURL}/channels/manifest.json`、
// 指定バージョンが `{baseURL}/channels/{version}/manifest.json`。
export interface ManifestJSON {
  /** Latest available version */
  // 利用可能な最新版
  latest: string;
  /** Publish timestamp (ISO 8601) */
  // 公開された日時（ISO 8601）
  published_at: string;
  /** Per-platform binary files */
  // プラットフォーム別の実行ファイル
  files: ManifestFile[];
  /** Versions available for rollback (server-populated) */
  // ロールバックできるバージョン（サーバーが設定）
  rollback_versions?: string[];
}

// 【補足】実行ファイルの種類。'bun' は Bun でビルドした単体実行ファイル、'node-sea' は
// Node.js の Single Executable Application（旧 Windows 向けのレガシー版）。
export type BinaryRuntime = 'bun' | 'node-sea';

/**
 * A single platform binary entry in the manifest.
 */
// マニフェストに含まれる、1 プラットフォーム分の実行ファイルの定義。
export interface ManifestFile {
  /** Target OS: "darwin" | "linux" | "windows" */
  // 対象とする OS。"darwin"、"linux"、"windows" のいずれか。
  os: string;
  /** Target arch: "arm64" | "x64" | "x64-musl" | "arm64-musl" */
  // 対象アーキテクチャ："arm64"、"x64"、"x64-musl"、"arm64-musl"。
  arch: string;
  /** Binary runtime, e.g. "bun" or "node-sea". */
  // 実行ファイルのランタイム。例："bun"、"node-sea"。
  runtime?: BinaryRuntime;
  /** Optional distribution variant, e.g. "standard" or "legacy". */
  // 配布形式の任意の区分。例："standard"、"legacy"。
  variant?: string;
  /** Minimum supported Windows build number, e.g. 17763 for Windows 10 1809. */
  // 対応する Windows の最小ビルド番号。例：Windows 10 1809 は 17763。
  min_windows_build?: number;
  /** Maximum supported Windows build number. */
  // 対応する Windows の最大ビルド番号。
  max_windows_build?: number;
  /** Download URL */
  // ダウンロード URL
  url: string;
  /** Expected SHA256 hex digest */
  // 期待する SHA256 の 16 進数ダイジェスト
  sha256: string;
}

// ---------------------------------------------------------------------------
// Update check result
// ---------------------------------------------------------------------------
// 更新の確認結果

/**
 * Result of checking for a binary update.
 * Aligned with Go `UpdateInfo` struct.
 */
// 実行ファイルの更新を確認した結果。
// Go の `UpdateInfo` 構造体に合わせる。
export interface BinaryUpdateInfo {
  /** Whether a newer version is available */
  // 新しいバージョンを利用できるかどうか。
  available: boolean;
  /** Currently running version */
  // 実行中のバージョン
  currentVersion: string;
  /** Latest version from manifest */
  // マニフェストにある最新版
  latestVersion: string;
  /** Matching file for the current OS/Arch (undefined if no match) */
  // 現在の OS とアーキテクチャに合うファイル（なければ undefined）。
  file?: ManifestFile;
}

// ---------------------------------------------------------------------------
// File lock
// ---------------------------------------------------------------------------
// ファイルロック

/**
 * JSON content of the update lock in the selected user data directory.
 * Aligned with Go `lockInfo` struct.
 */
// 選択したユーザーデータディレクトリにある、更新ロックの JSON 本文。
// Go の `lockInfo` 構造体に合わせる。
export interface LockInfo {
  /** PID of the process holding the lock */
  // ロックを保持するプロセスの PID。
  pid: number;
  /** Lock acquisition time (ISO 8601) */
  // ロックの取得時刻（ISO 8601）。
  timestamp: string;
  /** Hostname of the machine holding the lock */
  // ロックを保持するマシンのホスト名。
  hostname: string;
}

// ---------------------------------------------------------------------------
// Version management
// ---------------------------------------------------------------------------
// バージョン管理

/** A locally installed version entry */
// ローカルにインストールしたバージョンのエントリー。
export interface VersionEntry {
  /** Semver version string */
  // semver 形式のバージョン文字列。
  version: string;
  /** Absolute path to the binary */
  // 実行ファイルの絶対パス。
  binaryPath: string;
  /** When this version was installed */
  // このバージョンのインストール日時。
  installedAt: Date;
  /** Binary file size in bytes */
  // 実行ファイルのバイト数。
  size: number;
}

/** Persistent version change history in the selected user data directory. */
// 選択したユーザーデータディレクトリに保存するバージョン変更履歴。
export interface VersionHistory {
  /** Ordered list of version changes (newest first) */
  // バージョン変更の一覧（新しい順）。
  entries: VersionHistoryEntry[];
  /** Currently active version */
  // 現在有効なバージョン。
  currentVersion: string;
  /** The hardcoded safe rollback version */
  // 固定値として定義した、安全にロールバックできるバージョン。
  safeRollbackVersion: string;
}

export interface VersionHistoryEntry {
  /** Target version */
  // 変更先のバージョン。
  version: string;
  /** When the change occurred (ISO 8601) */
  // 変更された日時（ISO 8601）。
  installedAt: string;
  /** Previous version before this change */
  // この変更前のバージョン。
  fromVersion: string;
  /** What triggered this change */
  // 変更のきっかけ。
  action: 'upgrade' | 'rollback' | 'install';
}

// ---------------------------------------------------------------------------
// Update trigger
// ---------------------------------------------------------------------------
// 更新のきっかけ

/** How the update was triggered */
// どのように更新を開始したか。
export type UpdateType = 'manual' | 'auto' | 'rollback';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
// 定数の定義

// 【補足】数値リテラルの `_` は桁区切り（60_000 = 60000）。Java の 60_000 と同じ書き方。
// 単位は名前の末尾 _MS のとおりミリ秒。

/** Lock file timeout: 1 minute (aligned with Go LOCK_TIMEOUT) */
// ロックファイルのタイムアウトは 1 分（Go の LOCK_TIMEOUT に合わせる）。
export const LOCK_TIMEOUT_MS = 60_000;

/** Stale lock threshold: treat unparseable lock files older than this as stale */
// 解析できないロックファイルは、この期間を超えたら古いとみなす。
export const LOCK_STALE_THRESHOLD_MS = 30_000;

/** Auto-update delay after CLI startup: 8 seconds */
// CLI の起動から自動更新までの待ち時間は 8 秒。
export const AUTO_UPDATE_DELAY_MS = 8_000;

/** Maximum versions to keep locally (excluding safe rollback version) */
// ローカルに保持する最大バージョン数。安全なロールバック用の版は件数に含めない。
export const MAX_KEPT_VERSIONS = 3;

/** Manifest fetch timeout */
// マニフェストを取得する際のタイムアウト。
export const MANIFEST_FETCH_TIMEOUT_MS = 20_000;

/** File download timeout: 5 minutes */
// ファイルのダウンロードのタイムアウトは 5 分。
export const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

/** Auto-update pause duration after rollback: 24 hours */
// ロールバック後は自動更新を 24 時間停止する。
export const AUTO_UPDATE_PAUSE_DURATION_MS = 24 * 3600_000;

/** Download stall timeout: abort if no data received for 60 seconds */
// 受信停止のタイムアウト。60 秒間データが届かなければ中止する。
export const DOWNLOAD_STALL_TIMEOUT_MS = 60_000;

/** Maximum number of download retry attempts */
// ダウンロード再試行の最大回数。
export const DOWNLOAD_MAX_RETRIES = 3;

/** Remote latest version file (plain text, no 'v' prefix) */
// リモートの最新版を記録したファイル（'v' 接頭辞のないプレーンテキスト）。
export const LATEST_VERSION_FILENAME = 'latest.txt';

/** Local installed version file (plain text, no 'v' prefix) */
// ローカルのインストール済みバージョンを記録したファイル（'v' 接頭辞のないプレーンテキスト）。
export const LOCAL_VERSION_FILENAME = 'version.txt';
