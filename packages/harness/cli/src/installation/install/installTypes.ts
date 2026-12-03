/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Type definitions for the `qwen install` self-installation subsystem.
 */
// `qwen install` が自身をインストールする仕組みの型定義。

// 【補足】このファイルの役割: ネイティブ版（単体実行ファイル）のインストール処理で共有する
// 型とエラー分類ユーティリティを置く。
// - PathConfigResult は install/pathConfig.ts（Unix）と install/pathConfigWindows.ts（Windows）の
//   戻り値で、qwen/operations.ts の install()/configurePath() と qwen/commands.ts の表示処理が読む。
// - classifyError()/extractErrorInfo()/InstallStep 等は packages/harness/cli/installation.ts から
//   パッケージ外（製品のインストーラー側）へ公開され、テレメトリーなどの集計に使われる【推測】。
// - 実行時の処理はほぼなく、型（interface / 文字列リテラルのユニオン型）が中心。

// ---------------------------------------------------------------------------
// Command options
// ---------------------------------------------------------------------------
// コマンドのオプション

/**
 * Parsed CLI flags for `qwen install`.
 */
// `qwen install` の解析済み CLI フラグ。
export interface InstallOptions {
  /** Overwrite existing installation without version check */
  // バージョンの確認を省略して既存のインストールを上書きする。
  force: boolean;
  /** Suppress non-error output (for script invocation) */
  // エラー以外の出力を抑える（スクリプトから呼ぶ場合）。
  quiet: boolean;
  /** Skip PATH configuration */
  // PATH の設定を省く。
  skipPath: boolean;
  /** Compatibility no-op retained for older install scripts */
  // 旧インストールスクリプトとの互換性を保つため、何もせず受け付ける。
  skipVerify: boolean;
  /** Target version to install (defaults to latest from manifest) */
  // インストール対象のバージョン。既定はマニフェストの最新版。
  version?: string;
}

// ---------------------------------------------------------------------------
// PATH configuration result
// ---------------------------------------------------------------------------
// PATH の設定結果

/**
 * Result of attempting to configure the system PATH.
 */
// システムの PATH 設定を試みた結果。
export interface PathConfigResult {
  /** Whether the PATH was actually modified */
  // PATH を実際に変更したかどうか。
  modified: boolean;
  /** Reason PATH modification was skipped (if not modified) */
  // PATH を変更しなかった場合の理由。
  // 【補足】TypeScript の文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列で、
  // これ以外の値を代入するとコンパイルエラーになる。'rc_file_configured' の場合は
  // qwen/commands.ts が「新しいターミナルを開いて」と案内する判断に使う。
  skipReason?:
    | 'runtime_path_exists'
    | 'rc_file_configured'
    | 'user_skip'
    | 'error';
  /** Detected user shell */
  // 検出したユーザーのシェル。
  detectedShell: string;
  /** Configuration file that was modified (if any) */
  // 変更した設定ファイル（変更した場合）。
  configFile?: string;
  /** Method used: RC file append (Unix) or Registry (Windows) */
  // 利用した方法。Unix では RC ファイルへの追記、Windows ではレジストリ。
  method?: 'rc_append' | 'registry';
  /** Error message if modification failed */
  // 変更に失敗した場合のエラーメッセージ。
  errorMessage?: string;
}

// ---------------------------------------------------------------------------
// Install step tracking
// ---------------------------------------------------------------------------
// インストール手順の進捗管理

/**
 * Each discrete step in the installation flow, used for step-timing and
 * error-stage attribution.
 */
// インストール中の各工程。工程ごとの所要時間と、エラーが
// 起きた段階の判定に使う。
export type InstallStep =
  | 'resolve_dirs'
  | 'acquire_lock'
  | 'collect_system_info'
  | 'fetch_manifest'
  | 'pick_platform'
  | 'download_archive'
  | 'verify_checksum'
  | 'extract_archive'
  | 'detect_current_version'
  | 'check_already_installed'
  | 'install_versioned_binary'
  | 'write_marker'
  | 'create_entry_point'
  | 'install_dispatcher'
  | 'configure_path'
  | 'cleanup_old_versions'
  | 'cleanup_stale_files'
  | 'cleanup_temp_downloads'
  | 'print_result';

/**
 * What an install did relative to the versioned binaries already in the
 * install dir: `noop` when the target was installed and the run only relinked.
 */
// インストール先にあるバージョン別の実行ファイルに対して行った処理。
// 対象版がすでに存在し、リンクを張り直しただけなら `noop`。
export type InstallPathKind =
  | 'noop'
  | 'fresh'
  | 'upgrade'
  | 'downgrade'
  | 'reinstall';

// ---------------------------------------------------------------------------
// Error classification (avoids raw error strings / PII)
// ---------------------------------------------------------------------------
// エラーの分類（生のメッセージや個人情報は含めない）

/**
 * Categorized error types.
 * Used instead of raw error messages to prevent PII leakage and enable
 * structured analysis.
 */
// 分類済みのエラー種別。
// 生のエラーメッセージの代わりに使い、個人情報の漏洩を防いで構造化した
// 分析を可能にする。
export type InstallErrorCategory =
  | 'network'
  | 'checksum'
  | 'permission'
  | 'timeout'
  | 'disk_space'
  | 'extract'
  | 'lock_conflict'
  | 'platform_unsupported'
  | 'unknown';

/**
 * Classify an error into a safe category.
 * Inspects error codes and message patterns — never exposes raw strings.
 */
// エラーを外部に示せる安全なカテゴリーに分類する。
// エラーコードとメッセージのパターンを調べる。生の文字列は公開しない。
//
// 【補足】判定は上から順に行い、最初に当たったカテゴリーを返す（順序に意味がある）。
// 例: "download failed: timeout" は network の判定が先に当たるため 'network' になり、
// 'timeout' にはならない。どれにも当たらなければ 'unknown'。
// 'tar' や 'lock' のような短い語は部分一致なので、無関係な語（例: "start" は 'tar' を含む）にも
// 当たり得る。分類はあくまで集計用の目安。
// 引数が unknown 型なのは、JavaScript では Error 以外の値も throw できるため
// （Java の catch (Exception e) と違い、catch 句の変数の型は保証されない）。
export function classifyError(err: unknown): InstallErrorCategory {
  if (!(err instanceof Error)) return 'unknown';

  const msg = err.message.toLowerCase();
  // Child-process errors (execSync/spawn) carry a numeric exit status as
  // `code`; only string codes participate in errno-style classification.
  // execSync/spawn など子プロセスのエラーの `code` は
  // 数値の終了状態。errno 形式の分類には文字列のコードだけを使う。
  const rawCode = (err as { code?: unknown }).code;
  const code = typeof rawCode === 'string' ? rawCode.toLowerCase() : undefined;

  // Permission errors
  // 権限エラー
  if (
    code === 'eacces' ||
    code === 'eperm' ||
    msg.includes('permission denied')
  ) {
    return 'permission';
  }

  // Disk space errors
  // ディスク容量のエラー
  if (
    code === 'enospc' ||
    msg.includes('no space') ||
    msg.includes('disk full')
  ) {
    return 'disk_space';
  }

  // Network / download errors
  // ネットワーク・ダウンロードのエラー
  if (
    code === 'econnreset' ||
    code === 'econnrefused' ||
    code === 'etimedout' ||
    code === 'epipe' ||
    code === 'enotfound' ||
    msg.includes('fetch failed') ||
    msg.includes('network') ||
    msg.includes('socket hang up') ||
    msg.includes('download failed') ||
    msg.includes('download stalled') ||
    msg.includes('manifest fetch failed')
  ) {
    return 'network';
  }

  // Timeout (non-network)
  // ネットワーク以外のタイムアウト
  if (
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    code === 'abort_err'
  ) {
    return 'timeout';
  }

  // Checksum mismatch
  // チェックサムの不一致
  if (
    msg.includes('sha256') ||
    msg.includes('checksum') ||
    msg.includes('hash mismatch')
  ) {
    return 'checksum';
  }

  // Extraction failures
  // 展開の失敗
  if (
    msg.includes('extract') ||
    msg.includes('tar') ||
    msg.includes('unzip') ||
    msg.includes('archive')
  ) {
    return 'extract';
  }

  // Lock conflicts
  // ロックの競合
  if (
    msg.includes('another update process') ||
    msg.includes('lock') ||
    code === 'eexist'
  ) {
    return 'lock_conflict';
  }

  // Platform unsupported
  // 未対応のプラットフォーム
  if (
    msg.includes('no compatible binary') ||
    msg.includes('unsupported platform')
  ) {
    return 'platform_unsupported';
  }

  return 'unknown';
}

// ---------------------------------------------------------------------------
// Error detail capture (message + code)
// ---------------------------------------------------------------------------
// エラー詳細（メッセージとコード）の取得

/** Max reported length of an install error message. */
// インストールエラーのメッセージで報告する最大長。
export const INSTALL_ERROR_MESSAGE_MAX_LENGTH = 512;

export interface InstallErrorInfo {
  /**
   * Truncated raw error message, paired with errorCode so consumers that
   * spread `...extractErrorInfo(err)` keep both fields: returning
   * {message, code} here silently dropped both (object-spread bypasses
   * excess-property checks).
   */
  // 長さを制限した元のエラーメッセージ。呼び出し元が `...extractErrorInfo(err)` で
  // 展開しても両方のフィールドが残るよう、errorCode と組にして返す。以前のように
  // {message, code} を返すと両方とも通知なしで失われた（オブジェクトの展開が
  // 余分なプロパティの型検査を通らないため）。
  errorMessage?: string;
  /** Node/system error code (e.g. EACCES, UNABLE_TO_VERIFY_LEAF_SIGNATURE) */
  // Node またはシステムのエラーコード（例：EACCES、UNABLE_TO_VERIFY_LEAF_SIGNATURE）。
  errorCode?: string;
}

/**
 * Extract safe error detail from an unknown thrown value.
 * The `code` is an enum-like identifier and never carries user data; the
 * message is truncated to bound payload size.
 */
// 例外として投げられた任意の値から、安全に扱えるエラー詳細を取り出す。
// `code` は列挙値のような識別子で、ユーザーのデータを含まない。送信するデータの
// 大きさを制限するため、メッセージは途中で切り詰める。
//
// 【補足】Error 以外が渡されたら空オブジェクトを返すので、呼び出し側は
// `{ ...extractErrorInfo(err) }` のように展開しても余計なキーが増えない。
export function extractErrorInfo(err: unknown): InstallErrorInfo {
  if (!(err instanceof Error)) {
    return {};
  }
  const code = (err as NodeJS.ErrnoException).code;
  return {
    errorMessage: err.message
      ? err.message.slice(0, INSTALL_ERROR_MESSAGE_MAX_LENGTH)
      : undefined,
    errorCode: typeof code === 'string' && code ? code : undefined,
  };
}
