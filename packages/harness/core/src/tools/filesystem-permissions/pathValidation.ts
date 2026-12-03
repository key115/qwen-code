/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { homedir } from 'node:os';
import { dirname } from 'node:path';

import { getPlatform } from '../../utils/platform.js';
import { isNetworkShapedPath } from '../../utils/pathShape.js';
import { expandTilde } from '../../utils/expandTilde.js';
export { expandTilde };
import type { PermissionAttribution } from '../tool-checkers/checker-reasons.js';

// 【補足】このファイルの役割: パス文字列の安全性を検査する純粋関数（副作用なし）の集まり。
// グロブ判定、パストラバーサル（../）検出、シェル展開構文（$VAR 等）検出、UNC/ネットワークパス検出、
// rm で消すと危険なパスの判定などを提供する。
// 主な呼び出し元: tools/shell-permissions/shellPathConstraints.ts と shellPermissions.ts
// （シェルコマンド中のパス引数が許可ディレクトリ内か、危険でないかを判定する処理）。
// 【補足】`export { expandTilde }` は import した関数をこのモジュールからも再公開している（互換性のため）。

// ============================================================================
// Constants
// 定数の定義
// ============================================================================

/** Maximum directories to show in formatted lists before truncating （一覧表示で省略せずに表示するディレクトリの最大数） */
const MAX_DIRS_TO_LIST = 5;

/** Regex for detecting glob special characters （グロブの特殊文字を検出する正規表現） */
const GLOB_PATTERN_REGEX = /[*?[\]{}]/;

/** Windows drive root pattern: C:\ or C:/ （Windows のドライブルートのパターン: C:\ または C:/） */
const WINDOWS_DRIVE_ROOT_REGEX = /^[A-Za-z]:\/?$/;

/** Windows drive direct child: C:\Windows, D:\Users （Windows のドライブ直下の子: C:\Windows, D:\Users など） */
const WINDOWS_DRIVE_CHILD_REGEX = /^[A-Za-z]:\/[^/]+$/;

// ============================================================================
// Types
// 型定義
// ============================================================================

/**
 * The type of file operation being validated.
 * Determines which permission rules apply (read is more permissive than write/create).
 *
 * 日本語
 * 検証対象のファイル操作の種類。どの権限ルールを適用するかを決める（read は write/create より緩い）。
 * 【補足】文字列リテラルのユニオン型で、Java の enum に相当する使い方をしている。
 */
export type FileOperationType = 'read' | 'write' | 'create';

/**
 * Result of a path permission check.
 *
 * 日本語
 * パス権限チェックの結果。allowed が可否、decisionReason が判定理由（どのルールによるか）。
 */
export type PathCheckResult = {
  allowed: boolean;
  decisionReason?: PermissionAttribution;
};

/**
 * Path check result with the resolved (canonicalized) path included.
 *
 * 日本語
 * 解決済み（正規化済み）のパスを含めたパスチェック結果。
 * 【補足】`A & B` は交差型（intersection type）で、両方のプロパティを併せ持つ型（Java でいう継承による拡張に近い）。
 */
export type ResolvedPathCheckResult = PathCheckResult & {
  resolvedPath: string;
};

// ============================================================================
// Directory Formatting
// ディレクトリ一覧の整形
// ============================================================================

/**
 * Format a list of directories for display, truncating if too many.
 * Caps at MAX_DIRS_TO_LIST (5) directories before showing "and N more".
 *
 * @example
 * formatDirectoryList(['/a', '/b']) // => "'/a', '/b'"
 * formatDirectoryList(['/a','/b','/c','/d','/e','/f']) // => "'/a', '/b', '/c', '/d', '/e', and 1 more"
 *
 * 日本語
 * ディレクトリの一覧を表示用に整形し、多すぎる場合は省略する。
 * MAX_DIRS_TO_LIST（5）件を超えたら「and N more」と表示する（上の例を参照）。
 * 【補足】権限拒否メッセージで「許可されているディレクトリ」を列挙するときに使う。
 */
export function formatDirectoryList(directories: string[]): string {
  const dirCount = directories.length;

  if (dirCount <= MAX_DIRS_TO_LIST) {
    return directories.map((dir) => `'${dir}'`).join(', ');
  }

  const firstDirs = directories
    .slice(0, MAX_DIRS_TO_LIST)
    .map((dir) => `'${dir}'`)
    .join(', ');

  return `${firstDirs}, and ${dirCount - MAX_DIRS_TO_LIST} more`;
}

// ============================================================================
// Glob Utilities
// グロブ関連のユーティリティ
// ============================================================================

/**
 * Extracts the base directory from a glob pattern for validation.
 * Everything before the first glob character is treated as the base path.
 *
 * @example
 * getGlobBaseDirectory('/path/to/*.txt')   // => '/path/to'
 * getGlobBaseDirectory('src/**\/*.ts')      // => 'src'
 * getGlobBaseDirectory('*.js')             // => '.'
 * getGlobBaseDirectory('/no/globs/here')   // => '/no/globs/here'
 *
 * 日本語
 * 検証のために、グロブパターンからベースディレクトリを取り出す。
 * 最初のグロブ文字より前の部分をベースパスとして扱う（上の例を参照）。
 * 【補足】`src/**\/*.ts` のようなグロブは実際のパスではないので、権限判定では
 * 「どのディレクトリ以下を探索するか」＝ベースディレクトリが許可範囲内かで判断する。
 */
export function getGlobBaseDirectory(path: string): string {
  const globMatch = path.match(GLOB_PATTERN_REGEX);
  if (!globMatch || globMatch.index === undefined) {
    return path;
  }

  // Get everything before the first glob character
  // 最初のグロブ文字より前を取り出す
  const beforeGlob = path.substring(0, globMatch.index);

  // Find the last directory separator
  // 最後のディレクトリ区切りを探す（Windows では / と \ の両方を区切りとみなす）
  const lastSepIndex =
    getPlatform() === 'windows'
      ? Math.max(beforeGlob.lastIndexOf('/'), beforeGlob.lastIndexOf('\\'))
      : beforeGlob.lastIndexOf('/');
  if (lastSepIndex === -1) return '.';

  return beforeGlob.substring(0, lastSepIndex) || '/';
}

/**
 * Test whether a path string contains glob special characters.
 *
 * 日本語
 * パス文字列にグロブの特殊文字が含まれているかを判定する。
 */
export function isGlobPattern(path: string): boolean {
  return GLOB_PATTERN_REGEX.test(path);
}

// ============================================================================
// Tilde Expansion
// チルダ展開（実装は utils/expandTilde.ts に移動済みで、上で再エクスポートしている）
// ============================================================================


// ============================================================================
// UNC Path Detection
// UNC パス（\\server\share 形式のネットワークパス）の検出
// ============================================================================

/**
 * Detects paths that could reach a remote host, which on Windows discloses the
 * user's NTLM hash during the SMB/WebDAV handshake.
 *
 * @deprecated Use `isNetworkShapedPath` from utils/pathShape.js. This wrapper
 * exists because the symbol is part of the package's public surface.
 *
 * Coverage is wider than the original implementation, which required a
 * non-separator character after the sigil and so missed `\\\\share`, `///x`,
 * mixed sigils, extended UNC (`\\?\UNC\...`) and `/net` automount paths.
 *
 * 日本語
 * リモートホストに到達し得るパスを検出する。Windows ではそうしたパスにアクセスすると、
 * SMB/WebDAV のハンドシェイク中にユーザーの NTLM ハッシュが漏れてしまう。
 *
 * 非推奨（@deprecated）: utils/pathShape.js の `isNetworkShapedPath` を使うこと。このラッパーは、
 * このシンボルがパッケージの公開 API の一部であるために残している。
 *
 * 検出範囲は元の実装より広い。元の実装は先頭記号の後に区切り文字以外の文字を要求していたため、
 * `\\\\share`、`///x`、記号の混在、拡張 UNC（`\\?\UNC\...`）、`/net` の自動マウントパスを見逃していた。
 */
export function containsVulnerableUncPath(path: string): boolean {
  return isNetworkShapedPath(path);
}

// ============================================================================
// Path Traversal Detection
// パストラバーサル（ディレクトリ外への脱出）の検出
// ============================================================================

/**
 * Checks whether a path contains directory traversal sequences (../).
 * Used to detect attempts to escape allowed directories.
 *
 * 日本語
 * パスにディレクトリトラバーサルの並び（../）が含まれているかを判定する。
 * 許可されたディレクトリから抜け出そうとする試みの検出に使う。
 */
export function containsPathTraversal(path: string): boolean {
  // Normalize separators for cross-platform check
  // OS をまたいで判定できるよう、区切り文字を / にそろえる
  const normalized = path.replace(/\\/g, '/');
  return (
    normalized.includes('../') ||
    normalized.includes('/..') ||
    normalized === '..'
  );
}

// ============================================================================
// Shell Expansion Syntax Detection
// シェル展開構文の検出
// ============================================================================

/**
 * Checks whether a path contains shell expansion syntax that creates TOCTOU
 * vulnerabilities. These are preserved as literal strings during validation
 * but expanded by the shell during execution.
 *
 * Detects:
 * - $VAR, ${VAR}, $(cmd) — Unix environment/command substitution
 * - %VAR% — Windows environment variables
 * - =cmd — Zsh equals expansion (=rg → /usr/bin/rg)
 *
 * 日本語
 * パスに、TOCTOU 脆弱性を生むシェル展開構文が含まれているかを判定する。これらは検証時には
 * ただの文字列として扱われるが、実行時にはシェルによって展開されてしまう。
 *
 * 検出するもの:
 * - $VAR, ${VAR}, $(cmd) — Unix の環境変数展開/コマンド置換
 * - %VAR% — Windows の環境変数
 * - =cmd — Zsh の equals 展開（=rg → /usr/bin/rg）
 * 【補足】TOCTOU（Time-Of-Check to Time-Of-Use）: 検査した時点と実際に使う時点で対象が変わってしまう問題。
 * 例: 権限チェックでは "$HOME/x" という文字列を見て許可しても、実行時にシェルが別の場所に展開する。
 * 判定は意図的に粗く、$ や % を含むだけで true にする（安全側に倒す）。
 */
export function containsShellExpansionSyntax(path: string): boolean {
  return path.includes('$') || path.includes('%') || path.startsWith('=');
}

/**
 * Checks whether a path starts with an unsupported tilde variant.
 * expandTilde handles ~ and ~/, but ~user, ~+, ~- etc. create TOCTOU gaps.
 *
 * Should be called AFTER expandTilde — if the path still starts with ~,
 * it's an unexpanded variant that we cannot safely resolve.
 *
 * 日本語
 * パスがサポート外のチルダ表記で始まっているかを判定する。
 * expandTilde は ~ と ~/ を処理するが、~user、~+、~- などは TOCTOU の隙を生む。
 *
 * expandTilde の「後」に呼ぶこと。それでもまだ ~ で始まっていれば、安全に解決できない
 * 未展開の表記である。
 */
export function isUnsupportedTildeVariant(path: string): boolean {
  return path.startsWith('~');
}

// ============================================================================
// Dangerous Removal Path Detection
// 削除すると危険なパスの検出
// ============================================================================

/**
 * Checks if a resolved path is dangerous for removal operations (rm/rmdir).
 *
 * Dangerous paths include:
 * - Wildcard '*' (removes all files in directory)
 * - Any path ending with '/*' or '\*'
 * - Root directory (/)
 * - Home directory (~)
 * - Direct children of root (/usr, /tmp, /etc, etc.)
 * - Windows drive root (C:\, D:\) and direct children (C:\Windows, C:\Users)
 *
 * @example
 * isDangerousRemovalPath('/')           // => true
 * isDangerousRemovalPath('/usr')        // => true
 * isDangerousRemovalPath('C:/')         // => true
 * isDangerousRemovalPath('/usr/local')  // => false
 *
 * 日本語
 * 解決済みのパスが削除操作（rm/rmdir）にとって危険かを判定する。
 *
 * 危険なパス:
 * - ワイルドカード '*'（ディレクトリ内の全ファイルを消す）
 * - '/*' または '\*' で終わるパス
 * - ルートディレクトリ（/）
 * - ホームディレクトリ（~）
 * - ルート直下の子（/usr, /tmp, /etc など）
 * - Windows のドライブルート（C:\, D:\）とその直下の子（C:\Windows, C:\Users）
 * 【補足】シェルツールで rm 系コマンドを評価する際、これらに該当すると自動許可せず強い確認や拒否に回す。
 */
export function isDangerousRemovalPath(resolvedPath: string): boolean {
  // Callers pass both slash forms; collapse runs so C:\\Windows (valid in
  // PowerShell) doesn't bypass the drive-child check.
  // 呼び出し元は両方の区切り文字形式を渡してくるので、連続する区切りを 1 つの / にまとめる。
  // こうしないと C:\\Windows（PowerShell では有効）がドライブ直下の子の判定をすり抜けてしまう。
  const forwardSlashed = resolvedPath.replace(/[\\/]+/g, '/');

  if (forwardSlashed === '*' || forwardSlashed.endsWith('/*')) {
    return true;
  }

  const normalizedPath =
    forwardSlashed === '/' ? forwardSlashed : forwardSlashed.replace(/\/$/, '');

  if (normalizedPath === '/') {
    return true;
  }

  if (WINDOWS_DRIVE_ROOT_REGEX.test(normalizedPath)) {
    return true;
  }

  const normalizedHome = homedir().replace(/[\\/]+/g, '/');
  if (normalizedPath === normalizedHome) {
    return true;
  }

  // Direct children of root: /usr, /tmp, /etc (but not /usr/local)
  // ルート直下の子: /usr, /tmp, /etc（ただし /usr/local は含まない）
  const parentDir = dirname(normalizedPath);
  if (parentDir === '/') {
    return true;
  }

  if (WINDOWS_DRIVE_CHILD_REGEX.test(normalizedPath)) {
    return true;
  }

  return false;
}
