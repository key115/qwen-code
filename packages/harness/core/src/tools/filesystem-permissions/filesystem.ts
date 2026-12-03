/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import ignore from 'ignore';
import { lstatSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, posix } from 'node:path';
import {
  classifyPathShape,
  isFsTouchUnsafePath,
  isLocallySuspiciousPath,
  isNetworkPathEnforced,
  isNetworkShapedPath,
} from '../../utils/pathShape.js';
import {
  PermissionModes,
  permissionRuleValueFromString,
  toolNameMatchesRule,
  type PermissionBehavior,
  type PermissionRule,
  type PermissionRuleSource,
} from '../../permissions/manager/decision/index.js';
import {
  createReadRuleSuggestion,
  type PathPermissionContext,
  type PermissionUpdate,
} from '../tool-checkers/checker-reasons.js';
import {
  applyManagedRuleResult,
  checkManagedContentRules,
  checkManagedToolRules,
  type ToolPermissionResult,
} from '../tool-checkers/rule-precedence.js';
import { expandTilde } from './pathValidation.js';
import {
  EDIT_TOOL_NAME,
  NOTEBOOK_EDIT_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
} from '../tool-names.js';
import { expandPath, resolveToRealPath } from '../../utils/paths.js';
import { getPlatform } from '../../utils/platform.js';
import { toPosixPath } from './pathRules.js';
import {
  checkEditableInternalPath,
  checkReadableInternalPath,
  isProjectInternalPath,
  isSessionPlanFile,
} from './internalPaths.js';
import { isAutoMemoryPath } from './filesystem-helpers.js';
import { qwenInternalPathDeps } from './internal-path-deps.js';

// 【補足】このファイルの役割: ファイル系ツール（Read / Edit / Write / NotebookEdit）の
// 「パスに基づく権限判定」の中核。主な責務は次のとおり。
// 1. パスの正規化（~ 展開、Windows→POSIX 変換、cwd 基準の絶対化、シンボリックリンクの実パス解決）
// 2. 危険なファイル/ディレクトリ（.bashrc、.git、.qwen 等）の検出（自動編集させない）
// 3. 権限ルール（例: `Read(//etc/**)`, `Edit(src/**)`）とパスの照合（gitignore 形式のマッチング）
// 4. 作業ディレクトリ（cwd + 追加ディレクトリ）内かどうかの判定
// 5. 上記を組み合わせた最終判定 checkReadPermissionForPath / checkWritePermissionForPath 等
//    （戻り値は allow / ask / deny のいずれかを表す ToolPermissionResult）
// 主な呼び出し元: tools/tool-checkers/ 配下の各ツール用チェッカー、search-permissions.ts、
// permissions/manager 配下の権限マネージャー。内部パスの免除は internalPaths.ts、
// パス形状（UNC 等）の判定は utils/pathShape.ts に委ねている。

// ============================================================================
// Constants
// 定数の定義
// ============================================================================

/**
 * Files that should be protected from auto-editing because they can
 * enable code execution or data exfiltration when modified.
 *
 * Security rationale:
 * - Shell configs (.bashrc, .zshrc, etc.) execute on shell start
 * - Git configs (.gitconfig, .gitmodules) can execute hooks and redirect
 * - Ripgrep config can influence tool behavior
 * - MCP/project configs can redirect tool execution
 *
 * 日本語
 * 変更されるとコード実行やデータ持ち出し（exfiltration）につながり得るため、
 * 自動編集から保護すべきファイル。
 *
 * セキュリティ上の理由:
 * - シェル設定（.bashrc, .zshrc など）はシェル起動時に実行される
 * - Git 設定（.gitconfig, .gitmodules）はフックを実行したり、取得先を差し替えたりできる
 * - Ripgrep の設定はツールの挙動に影響し得る
 * - MCP/プロジェクト設定はツールの実行先を差し替えられる
 * 【補足】`as const` を付けると配列が読み取り専用のタプル型になり、要素がリテラル型として扱われる。
 */
export const DANGEROUS_FILES = [
  '.gitconfig',
  '.gitmodules',
  '.bashrc',
  '.bash_profile',
  '.zshrc',
  '.zprofile',
  '.profile',
  '.ripgreprc',
  '.mcp.json',
] as const;

/**
 * Directories that should be protected from auto-editing.
 * Editing files within these directories could compromise security.
 *
 * - .git: hooks, config, objects manipulation
 * - .vscode/.idea: launch configs, tasks, debugger settings
 * - .husky: git hooks
 * - The configured project directory: project configuration and settings
 *
 * 日本語
 * 自動編集から保護すべきディレクトリ。これらの中のファイルを編集するとセキュリティが損なわれ得る。
 *
 * - .git: フック、設定、オブジェクトの改ざん
 * - .vscode/.idea: 起動構成、タスク、デバッガ設定
 * - .husky: git フック
 * - 設定されたプロジェクトディレクトリ（.qwen）: プロジェクトの構成と設定
 */
export const DANGEROUS_DIRECTORIES = [
  '.git',
  '.vscode',
  '.idea',
  '.husky',
  '.qwen',
] as const;

/**
 * The project configuration directory name.
 * Shared Core default; checks use the injected project configuration path.
 * Used for permission checks involving project-level settings.
 *
 * 日本語
 * プロジェクト設定ディレクトリの名前。Core 共通の既定値で、実際のチェックでは注入された
 * プロジェクト設定パスを使う。プロジェクトレベルの設定に関わる権限チェックで使われる。
 */
export const PROJECT_CONFIG_DIR_NAME = '.qwen';

/**
 * Subdirectories under the configured project directory that are
 * user/project-extensible and safe to edit without treating the whole config
 * directory as protected.
 *
 * 日本語
 * 設定されたプロジェクトディレクトリ配下のうち、ユーザー/プロジェクトが拡張する用途のサブディレクトリ。
 * 設定ディレクトリ全体を保護対象として扱わずに、これらは安全に編集できる。
 * 【補足】例: .qwen/commands（カスタムコマンド）、.qwen/skills（スキル）はエージェントに作らせてよい。
 */
export const SAFE_CONFIG_SUBDIRS = [
  'commands',
  'agents',
  'skills',
  'worktrees',
] as const;

/**
 * Internal project directory name.
 * The project-local internal files live under the same .qwen directory name
 * as project configuration files. The actual allow-list and matching logic
 * lives in internalPaths.ts (isProjectInternalPath).
 *
 * 日本語
 * プロジェクト内部ディレクトリの名前。プロジェクトローカルの内部ファイルは、
 * プロジェクト設定ファイルと同じ .qwen ディレクトリ名の下に置かれる。
 * 実際の許可リストと照合ロジックは internalPaths.ts（isProjectInternalPath）にある。
 */
export const INTERNAL_DIR_NAME = '.qwen';

/**
 * Always use POSIX separator for gitignore-style pattern matching.
 *
 * 日本語
 * gitignore 形式のパターン照合では常に POSIX の区切り文字（/）を使う。
 */
const DIR_SEP = posix.sep;

/** Matches POSIX-style Windows drive paths like `/c/` or `/D/`. （`/c/` や `/D/` のような、POSIX 形式に変換した Windows ドライブパスにマッチする） */
const POSIX_DRIVE_PATH_RE = /^\/[a-z]\//i;

/**
 * Normalized global plans directory prefix for plan-file detection.
 * Lazy-initialized: getConfigHomeDir() reads env vars at call time.
 *
 * 日本語
 * 計画ファイル検出用に正規化した、グローバルな plans ディレクトリのプレフィックス。
 * 遅延初期化: getConfigHomeDir() は呼び出し時点で環境変数を読む。
 * 【注意: 実装との差異】この JSDoc の直後に対応する宣言が無い（以前あった変数が削除され、
 * コメントだけが残っている）。計画ファイルの判定は現在 internalPaths.ts の isSessionPlanFile が担う。
 */
// ============================================================================
// Path Normalization
// パスの正規化
// ============================================================================

/**
 * Normalizes a path to lowercase for case-insensitive comparison.
 * Always lowercases regardless of platform to prevent mixed-case bypasses.
 *
 * 日本語
 * 大文字小文字を区別しない比較のため、パスを小文字に正規化する。
 * 大文字小文字を混ぜた表記でのすり抜けを防ぐため、プラットフォームに関係なく常に小文字化する。
 * 【補足】macOS / Windows の既定ファイルシステムは大文字小文字を区別しないため、`.BASHRC` で
 * `.bashrc` の保護を回避される、といったことを防ぐ。
 */
export function normalizeCaseForComparison(path: string): string {
  return path.toLowerCase();
}

export { toPosixPath } from './pathRules.js';

// 【補足】権限判定用にパスを正規化する: ~ を展開し、POSIX 形式にし、相対パスなら cwd 基準で絶対化する。
// シンボリックリンクは解決しない（実パスは getPathsForPermissionCheck で別途追加する）。
function resolvePermissionPath(inputPath: string, cwd?: string): string {
  const expandedPath = toPosixPath(expandTilde(inputPath));

  // SECURITY: posix.resolve collapses `//srv/share` to `/srv/share` and mangles
  // device-namespace prefixes, either of which would hide the real shape from
  // every check downstream. Leave such paths unanchored.
  //
  // 日本語
  // セキュリティ: posix.resolve は `//srv/share` を `/srv/share` に潰してしまい、デバイス名前空間の
  // プレフィックス（\\?\ 等）も壊す。どちらも後続のすべてのチェックから本当の形を隠してしまうので、
  // そうしたパスは cwd に結合しない（そのまま返す）。
  if (
    !cwd ||
    isFsTouchUnsafePath(expandedPath) ||
    posix.isAbsolute(expandedPath)
  ) {
    return expandedPath;
  }

  return posix.resolve(toPosixPath(expandTilde(cwd)), expandedPath);
}

// 【補足】cwd が実在するかの結果をプロセス内でキャッシュする（lstat の繰り返しを避けるため）。
// 権限チェックはツール呼び出しのたびに何度も走るので、同期 I/O を減らす目的。
const _cwdExistsCache = new Map<string, boolean>();

function cwdExistsOnDisk(cwd?: string): boolean {
  if (!cwd) {
    return true;
  }

  const key = resolvePermissionPath(cwd);
  const cached = _cwdExistsCache.get(key);
  if (cached !== undefined) {
    return cached;
  }

  let result: boolean;
  try {
    lstatSync(key);
    result = true;
  } catch {
    result = false;
  }
  _cwdExistsCache.set(key, result);
  return result;
}

/**
 * Computes a relative path from `from` to `to` using POSIX conventions.
 * Always returns forward-slash paths regardless of platform.
 *
 * 日本語
 * POSIX の規則で `from` から `to` への相対パスを求める。
 * プラットフォームに関係なく常にスラッシュ区切りのパスを返す。
 */
export function relativePath(from: string, to: string): string {
  return posix.relative(toPosixPath(from), toPosixPath(to));
}

// ============================================================================
// Dangerous File/Directory Detection
// 危険なファイル/ディレクトリの検出
// ============================================================================

/** Pre-computed lowercase sets for O(1) dangerous-name lookups. （危険な名前を O(1) で引けるよう、事前に小文字化して Set にしておく） */
const DANGEROUS_FILES_LOWER = new Set(
  DANGEROUS_FILES.map((f) => f.toLowerCase()),
);
const DANGEROUS_DIRS_LOWER = new Set(
  DANGEROUS_DIRECTORIES.map((d) => d.toLowerCase()),
);

/**
 * Checks if a filename matches a known dangerous file.
 * Case-insensitive comparison to prevent bypasses like ".BaShRc".
 *
 * 日本語
 * ファイル名が既知の危険ファイルに一致するかを判定する。
 * ".BaShRc" のようなすり抜けを防ぐため、大文字小文字を区別せずに比較する。
 */
export function isDangerousFileName(filename: string): boolean {
  return DANGEROUS_FILES_LOWER.has(filename.toLowerCase());
}

/**
 * Checks if a directory segment matches a known dangerous directory.
 * Case-insensitive. Has a special carve-out for worktree subdirectories.
 *
 * 日本語
 * ディレクトリ名の 1 要素が既知の危険ディレクトリに一致するかを判定する。
 * 大文字小文字は区別しない。worktree のサブディレクトリには特別な除外がある。
 * 【補足】実装上は、リテラルの '.qwen' は一律には危険扱いせず、「実際に設定されたプロジェクト設定
 * ディレクトリ名」（QWEN_CONFIG_DIR_NAME で変更可能）と一致する場合に危険とみなす。
 * worktrees 等の除外は呼び出し側 isDangerousFilePathToAutoEdit で SAFE_CONFIG_SUBDIRS を見て行う。
 * internalPaths の既定値は、呼び出し時の process.cwd() から内部パスを解決したもの。
 */
export function isDangerousDirectorySegment(
  segment: string,
  internalPaths = qwenInternalPathDeps.resolve({ cwd: process.cwd() }),
): boolean {
  const configDir = internalPaths.projectConfigDir
    ? posix.basename(toPosixPath(internalPaths.projectConfigDir)).toLowerCase()
    : undefined;
  return (
    (DANGEROUS_DIRS_LOWER.has(segment.toLowerCase()) &&
      segment.toLowerCase() !== '.qwen') ||
    segment.toLowerCase() === configDir
  );
}

/**
 * Checks if a file path points to a dangerous location for auto-editing.
 * Walks the path segments looking for:
 * 1. Dangerous directory names (with a project config worktrees carve-out)
 * 2. Dangerous filenames at the leaf position
 *
 *
 * 日本語
 * ファイルパスが自動編集にとって危険な場所を指しているかを判定する。
 * パスの各要素をたどって次を探す:
 * 1. 危険なディレクトリ名（プロジェクト設定ディレクトリ配下の worktrees 等は除外）
 * 2. 末尾（ファイル名）位置の危険なファイル名
 * 【補足】自動メモリのパスは最初に除外する（エージェント自身が書き込む場所なので）。
 * true の場合、acceptEdits 等の自動許可モードでも確認が求められる。
 *
 * @param expandedPath The fully-expanded, absolute path to check （チェック対象の、完全に展開済みの絶対パス）
 */
export function isDangerousFilePathToAutoEdit(
  expandedPath: string,
  internalPaths = qwenInternalPathDeps.resolve({ cwd: process.cwd() }),
): boolean {
  const posixPath = toPosixPath(expandedPath);
  if (isAutoMemoryPath(posixPath, internalPaths)) {
    return false;
  }

  const segments = posixPath.split('/').filter(Boolean);

  // Check each segment for dangerous directories
  // 各要素が危険なディレクトリかを調べる
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];

    if (isDangerousDirectorySegment(segment, internalPaths)) {
      if (
        segment.toLowerCase() ===
        (internalPaths.projectConfigDir
          ? posix
              .basename(toPosixPath(internalPaths.projectConfigDir))
              .toLowerCase()
          : undefined)
      ) {
        // Carve-outs: user/project-extensible content under the configured
        // project directory is safe to edit without treating the whole config
        // directory as protected.
        // 除外: 設定されたプロジェクトディレクトリ配下で、ユーザー/プロジェクトが拡張する用途の内容は、
        // 設定ディレクトリ全体を保護対象とせずに安全に編集できる（例: .qwen/skills/foo.md）。
        if (
          (SAFE_CONFIG_SUBDIRS as readonly string[]).includes(
            segments[i + 1]?.toLowerCase() ?? '',
          )
        ) {
          continue;
        }
      }

      // If this dangerous directory is not the last segment, the path
      // is within a dangerous directory
      // この危険ディレクトリが最後の要素でなければ、パスは危険ディレクトリの中にある
      // （最後の要素＝ディレクトリ名そのものなら、ここでは危険扱いしない）
      if (i < segments.length - 1) {
        return true;
      }
    }
  }

  // Check the filename (last segment) against dangerous files
  // ファイル名（最後の要素）を危険ファイル一覧と照合する
  const filename = segments[segments.length - 1];
  if (filename && isDangerousFileName(filename)) {
    return true;
  }

  return false;
}

// ============================================================================
// Windows Path Safety
// Windows パスの安全性
// ============================================================================

/**
 * Checks for Windows path spellings that defeat path comparison, so a
 * name-based allow or deny list can be walked around.
 *
 * @deprecated Use `isLocallySuspiciousPath` from utils/pathShape.js. This
 * wrapper exists because the symbol is part of the package's public surface.
 *
 * Coverage differs from the original implementation in both directions:
 * `\\?\C:\x` and `//?/C:/x` are now recognized as local extended-length paths
 * rather than suspicious, while trailing dots and spaces, three or more
 * consecutive dots, reserved device names and the `\??\` prefix are newly
 * covered.
 *
 * 日本語
 * パスの比較を無効化してしまう Windows 特有のパス表記を検出する。こうした表記を使われると、
 * 名前ベースの許可/拒否リストを回避されてしまう。
 *
 * 非推奨（@deprecated）: utils/pathShape.js の `isLocallySuspiciousPath` を使うこと。このラッパーは、
 * このシンボルがパッケージの公開 API の一部であるために残している。
 *
 * 検出範囲は元の実装と両方向で異なる: `\\?\C:\x` と `//?/C:/x` は「疑わしい」ではなく
 * ローカルの拡張長パスとして認識されるようになった一方、末尾のドットや空白、3 つ以上連続するドット、
 * 予約デバイス名（CON, NUL 等）、`\??\` プレフィックスが新たに検出対象になった。
 */
export function hasSuspiciousWindowsPathPattern(path: string): boolean {
  return isLocallySuspiciousPath(path);
}

// ============================================================================
// Symlink Resolution and Path Security
// シンボリックリンクの解決とパスのセキュリティ
// ============================================================================

/**
 * Resolves a file path to its real (symlink-resolved) path.
 * Returns both the original expanded path and the resolved path.
 *
 * This prevents symlink-based path traversal attacks where an attacker
 * creates a symlink inside the working directory that points to a
 * sensitive location outside of it.
 *
 * For non-existent files (common for write operations), resolves the nearest
 * existing ancestor and appends the unresolved tail. This handles writes under
 * symlinked directories even when deeper child directories do not exist yet.
 *
 *
 * 日本語
 * ファイルパスを実パス（シンボリックリンク解決後のパス）に解決する。
 * 元の展開済みパスと解決後のパスの両方を返す。
 *
 * これにより、攻撃者が作業ディレクトリ内に、外部の機密な場所を指すシンボリックリンクを作る
 * 「シンボリックリンク経由のパストラバーサル攻撃」を防ぐ。
 *
 * 存在しないファイル（書き込み操作では普通）の場合は、存在する最も近い祖先を解決し、
 * 未解決の残りの部分を後ろに付け足す。これにより、深い子ディレクトリがまだ存在しなくても、
 * シンボリックリンクされたディレクトリ配下への書き込みを扱える。
 * 【補足】権限ルールは返された全パスに対して評価される（deny はどれか 1 つでも一致すれば拒否、
 * allow は全パスが許可される必要がある、という使い方が後続の関数で行われる）。
 *
 * @param inputPath The file path to resolve （解決するファイルパス）
 * @param cwd The working directory used to resolve relative paths （相対パスの解決に使う作業ディレクトリ）
 * @returns Array of paths to check: [expandedOriginal, resolvedReal?]
 *          Returns a single-element array if no symlink is involved
 *          （チェック対象のパス配列: [展開済みの元パス, 実パス?]。シンボリックリンクが関係しなければ要素は 1 つ）
 */
export function getPathsForPermissionCheck(
  inputPath: string,
  cwd?: string,
): string[] {
  const expandedPath = resolvePermissionPath(inputPath, cwd);
  const paths = [expandedPath];

  // SECURITY: the realpath call below is itself the attack for these shapes —
  // resolving a network path performs the NTLM handshake. Skip it.
  // セキュリティ: これらの形のパスでは、下の realpath 呼び出しそのものが攻撃になる。
  // ネットワークパスを解決すると NTLM ハンドシェイクが走ってしまうので、スキップする。
  if (isFsTouchUnsafePath(expandedPath)) {
    return paths;
  }

  // Unit tests and some pure permission callers use virtual cwd strings.
  // Preserve string-only behavior in that case instead of canonicalizing
  // nonexistent roots against the host filesystem.
  // 単体テストや一部の純粋な権限判定の呼び出し元は、仮想的な cwd 文字列を使う。その場合は、
  // 存在しないルートをホストのファイルシステムに対して正規化せず、文字列だけの挙動を保つ。
  if (!cwdExistsOnDisk(cwd)) {
    return paths;
  }

  try {
    const realPath = toPosixPath(resolveToRealPath(expandedPath));
    if (
      normalizeCaseForComparison(realPath) !==
      normalizeCaseForComparison(expandedPath)
    ) {
      paths.push(realPath);
    }
  } catch {
    // Nothing to resolve. Permission checks still evaluate the expanded path.
    // 解決するものがない。権限チェックは展開済みパスで引き続き評価する。
  }

  return paths;
}

/**
 * Checks if a path is a symlink (does not follow the link).
 * Returns false for non-existent paths or on any error.
 *
 * 日本語
 * パスがシンボリックリンクかを判定する（リンク先はたどらない）。
 * 存在しないパスやエラー時は false を返す。
 */
export function isSymlink(filePath: string): boolean {
  try {
    const stat = lstatSync(filePath);
    return stat.isSymbolicLink();
  } catch {
    return false;
  }
}

// ============================================================================
// Public utility · attachment-channel deny-rule guard
// 公開ユーティリティ · 添付（attachment）チャネル用の deny ルールガード
// ============================================================================

/**
 * Returns true when the given file path is denied by the user's read-deny
 * rules in the current permission context.
 *
 * Designed for the Attachment预读 channel (file-generators):
 * generators short-circuit normally bypass the permission pipeline; calling
 * this guard lets them honor the user's `Read(...)` deny rules without
 * routing through the full pipeline.
 *
 * 日本語
 * 指定されたファイルパスが、現在の権限コンテキストでユーザーの読み取り deny ルールにより
 * 拒否されている場合に true を返す。
 *
 * 添付の先読み（Attachment预读）チャネル（file-generators）向けに設計されている。
 * ジェネレーターは通常、権限パイプラインを短絡して迂回するが、このガードを呼べば、
 * パイプライン全体を通さずにユーザーの `Read(...)` deny ルールを尊重できる。
 * 【補足】例: ユーザーがプロンプトに @path でファイルを添付したとき、内容をモデルへ送る前にここで確認する。
 */
export function isFileReadDenied(
  inputPath: string,
  context: PathPermissionContext,
  cwd: string,
): boolean {
  // SECURITY: the attachment channel pre-reads files without going through
  // checkPermissions, so there is no prompt to fall back on. On Windows
  // (where enforcement applies) a network path must be refused outright here
  // — the ask that covers the read tool cannot reach this path.
  //
  // 日本語
  // セキュリティ: 添付チャネルは checkPermissions を通らずにファイルを先読みするため、
  // フォールバックとしての確認プロンプトが存在しない。（制限が適用される）Windows では、
  // ネットワークパスはここで即座に拒否しなければならない — Read ツールに対する ask はこの経路には届かない。
  if (isNetworkPathEnforced() && isNetworkShapedPath(inputPath)) {
    return true;
  }
  // Pre-reads cannot ask. Leave a managed ask for an explicit Read call.
  // 先読みでは確認できない。管理者ルールの ask は、明示的な Read 呼び出しに任せる（ここでは拒否扱い）。
  if (checkManagedReadPaths([inputPath], context, cwd)) return true;
  const resolved = resolvePermissionPath(inputPath, cwd);
  return matchingRuleForInput(resolved, context, 'read', 'deny', cwd) !== null;
}

// ============================================================================
// Public utility · search-result deny filter
// 公開ユーティリティ · 検索結果の deny フィルター
// ============================================================================

/**
 * Builds a per-file predicate for directory-level search tools (Glob/Grep)
 * that returns true when a file is hit by the user's Read deny rules.
 *
 * This is a result filter, not a permission decision: the directory-level
 * search itself stays allowed (checkPermissions is untouched); only entries
 * that a direct Read would deny are dropped from the results. Matching is
 * delegated to matchingRuleForInput so hidden entries track the direct-Read
 * deny verdict exactly. Only deny rules feed this filter — ask rules are
 * interactive decisions and must not silently shrink search results.
 *
 * Returns undefined when no Read deny rule exists so callers skip per-file
 * matching entirely on the common no-deny hot path.
 *
 *
 * 日本語
 * ディレクトリ単位の検索ツール（Glob/Grep）向けに、ファイルがユーザーの Read deny ルールに
 * 該当すると true を返す、ファイルごとの判定関数（predicate）を作る。
 *
 * これは結果のフィルターであって権限判定ではない: ディレクトリ単位の検索自体は許可されたまま
 * （checkPermissions には手を加えない）で、直接 Read したら拒否されるエントリだけを結果から落とす。
 * 照合は matchingRuleForInput に委ねるので、隠されるエントリは直接 Read の deny 判定と完全に一致する。
 * このフィルターに使うのは deny ルールだけ — ask ルールは対話的な判断なので、黙って検索結果を
 * 減らしてはならない。
 *
 * Read の deny ルールが 1 つも無ければ undefined を返すので、呼び出し元は deny が無いという
 * よくある高頻度経路（hot path）でファイルごとの照合をまるごと省ける。
 *
 * @param context The permission context (may be undefined before setup) （権限コンテキスト。セットアップ前は undefined の場合がある）
 * @param cwd The working directory used to resolve relative rule patterns （相対ルールパターンの解決に使う作業ディレクトリ）
 */
export function createReadDenyResultFilter(
  context: PathPermissionContext | undefined,
  cwd: string,
): ((filePath: string) => boolean) | undefined {
  if (!context) return undefined;

  // Short-circuit: materialize the rule set once just to detect presence,
  // avoiding per-file matching cost when no read-deny rule is configured.
  // 短絡処理: 読み取り deny ルールが存在するかを知るためだけに、ルール集合を一度だけ展開する。
  // deny ルールが無い場合にファイルごとの照合コストを払わずに済む。
  let hasDenyRules = false;
  for (const patternMap of getPatternsByRoot(
    context,
    'read',
    'deny',
    cwd,
  ).values()) {
    if (patternMap.size > 0) {
      hasDenyRules = true;
      break;
    }
  }
  // 【補足】管理者ルール（globalRules）のうち、Read ツールに該当する deny だけを残したコンテキスト。
  // ask は空にする（検索結果のフィルターで ask を黙って適用してはいけないため。上の JSDoc 参照）。
  const managedContext = {
    ...context,
    globalRules: {
      deny: (context.globalRules?.deny ?? []).filter((rule) =>
        toolNameMatchesRule(
          READ_FILE_TOOL_NAME,
          permissionRuleValueFromString(rule).toolName,
        ),
      ),
      ask: [],
    },
  };
  if (!hasDenyRules && !managedContext.globalRules.deny.length)
    return undefined;

  return (filePath: string) =>
    matchingRuleForInput(filePath, context, 'read', 'deny', cwd) !== null ||
    checkManagedReadPaths([filePath], managedContext, cwd)?.kind === 'deny';
}


// ============================================================================
// Internal Path Exemptions
// 内部パスの免除
// ============================================================================

/**
 * Checks if a file path is within the internal project directory (.qwen/).
 * Files in this directory get special permission exemptions because they are
 * internal tool state files (todo, memory).
 *
 * Implementation delegates to the modular internalPaths sub-domain for the
 * project-internal allowance. Future runtime self-managed paths will be
 * registered as additional sub-domains in internalPaths.ts.
 *
 *
 * 日本語
 * ファイルパスがプロジェクト内部ディレクトリ（.qwen/）内にあるかを判定する。
 * このディレクトリ内のファイルは内部のツール状態ファイル（todo、memory）なので、特別な権限免除を受ける。
 *
 * 実装は、プロジェクト内部の許可について、モジュール化された internalPaths サブドメインに委ねている。
 * 今後、ランタイムが自分で管理するパスは internalPaths.ts に追加のサブドメインとして登録される。
 *
 * @param filePath The expanded, absolute file path to check （チェックする展開済みの絶対パス）
 * @param cwd The current working directory (project root) （現在の作業ディレクトリ＝プロジェクトルート）
 * @returns true if the path is an allowed internal path （許可された内部パスなら true）
 */
export function isInternalPath(
  filePath: string,
  cwd: string,
  internalPaths = qwenInternalPathDeps.resolve({ cwd }),
): boolean {
  return isProjectInternalPath(filePath, cwd, internalPaths);
}

/**
 * Returns true if filePath is a .md file inside the global plans directory.
 *
 * MUST be checked before isDangerousFilePathToAutoEdit: the plans path may sit
 * inside a user config root that is also a DANGEROUS_DIRECTORY.
 *
 * 日本語
 * filePath がグローバルな plans ディレクトリ内の .md ファイルなら true を返す。
 *
 * isDangerousFilePathToAutoEdit より「前」に判定しなければならない: plans のパスは、
 * DANGEROUS_DIRECTORY でもあるユーザー設定ルート（~/.qwen）の中にある可能性があるため。
 * 【補足】順序を逆にすると、プランモードで計画ファイルを書くたびに「危険なパス」として確認が出てしまう。
 */
export function isPlanFile(
  filePath: string,
  internalPaths = qwenInternalPathDeps.resolve({ cwd: process.cwd() }),
): boolean {
  return isSessionPlanFile(filePath, internalPaths);
}

// ============================================================================
// Path Safety for Auto-Edit
// 自動編集のためのパス安全性
// ============================================================================

/**
 * Result of a path safety check for auto-editing.
 *
 * 日本語
 * 自動編集のためのパス安全性チェックの結果。
 * 【補足】`safe` の値で形が分かれる判別可能なユニオン型（discriminated union）。
 * `if (!result.safe)` の分岐内では message 等に型安全にアクセスできる（Java の sealed interface + パターンマッチに近い）。
 */
export type PathSafetyResult =
  | { safe: true }
  | {
      safe: false;
      message: string;
      safetyCheckKind?: 'protectedPath';
      /** Whether the AI classifier can approve this instead of hard-blocking （問答無用でブロックする代わりに、AI 分類器（classifier）が承認してよいか） */
      classifierApprovable: boolean;
    };

/**
 * Comprehensive safety check for auto-editing a file path.
 *
 * Checks (in order):
 * 1. Suspicious Windows path patterns (hard block)
 * 2. Dangerous file/directory paths (classifier-approvable)
 *
 * NOTE: Full implementation would also check symlink resolution and
 * project config paths. Those checks require runtime I/O.
 *
 *
 * 日本語
 * ファイルパスを自動編集してよいかの総合的な安全性チェック。
 *
 * チェック順:
 * 1. 疑わしい Windows パス表記（ハードブロック: 分類器でも承認不可）
 * 2. 危険なファイル/ディレクトリのパス（分類器による承認が可能）
 *
 * 注意: 完全な実装なら、シンボリックリンク解決やプロジェクト設定パスもチェックするはず。
 * それらのチェックには実行時の I/O が必要になる。
 * 【補足】呼び出し側は getPathsForPermissionCheck() の結果を pathsToCheck に渡すことで、
 * シンボリックリンク先も含めて判定できる。
 *
 * @param inputPath The path to check （チェックするパス）
 * @param pathsToCheck Optional pre-resolved paths (original + symlink-resolved).
 *                     If not provided, only the input path is checked.
 *                     （任意。解決済みのパス一覧（元パス + シンボリックリンク解決後）。省略時は入力パスだけをチェックする）
 */
export function checkPathSafetyForAutoEdit(
  inputPath: string,
  pathsToCheck?: readonly string[],
  internalPaths = qwenInternalPathDeps.resolve({ cwd: process.cwd() }),
): PathSafetyResult {
  const paths = pathsToCheck ?? [inputPath];

  for (const pathToCheck of paths) {
    // 1. Suspicious Windows path patterns
    // 1. 疑わしい Windows パス表記
    if (hasSuspiciousWindowsPathPattern(pathToCheck)) {
      return {
        safe: false,
        message: `This path uses suspicious Windows path syntax that could bypass security checks: ${pathToCheck}. Please use a standard path format.`,
        classifierApprovable: false,
      };
    }

    // 2. Dangerous file/directory check
    // 2. 危険なファイル/ディレクトリのチェック
    if (isDangerousFilePathToAutoEdit(pathToCheck, internalPaths)) {
      return {
        safe: false,
        message: `This file path is sensitive and requires explicit approval: ${pathToCheck}`,
        safetyCheckKind: 'protectedPath',
        classifierApprovable: true,
      };
    }
  }

  return { safe: true };
}

// ============================================================================
// Working Directory Checks
// 作業ディレクトリのチェック
// ============================================================================

/**
 * Returns the set of all working directories from the permission context.
 * Includes the provided CWD and all additional working directories.
 *
 * 日本語
 * 権限コンテキストから、すべての作業ディレクトリの集合を返す。
 * 渡された CWD と、すべての追加作業ディレクトリ（/add-dir や --add-dir で追加されたもの）を含む。
 *
 * @param context The permission context （権限コンテキスト）
 * @param cwd The current working directory （現在の作業ディレクトリ）
 */
export function allWorkingDirectories(
  context: PathPermissionContext,
  cwd: string,
): Set<string> {
  const dirs = new Set<string>();
  dirs.add(cwd);
  for (const dir of context.additionalDirectories) {
    dirs.add(dir);
  }
  return dirs;
}

/**
 * Core containment check: is `path` inside `workingPath`?
 *
 * Handles:
 * - macOS symlink normalization (/private/var, /private/tmp)
 * - Case-insensitive comparison
 * - Path traversal detection via relative path computation
 *
 *
 * 日本語
 * 中核となる包含チェック: `path` は `workingPath` の中にあるか？
 *
 * 扱うもの:
 * - macOS のシンボリックリンク正規化（/private/var, /private/tmp）
 * - 大文字小文字を区別しない比較
 * - 相対パスの計算によるパストラバーサル検出
 * 【補足】例: workingPath=/repo のとき、/repo/src/a.ts → true、/repo → true、
 * /repo/../etc → false（相対が '..' から始まる）、/repo2/a → false。
 *
 * @param inputPath The path to check （チェックするパス）
 * @param workingPath The working directory to check against （比較対象の作業ディレクトリ）
 */
export function pathInWorkingPath(
  inputPath: string,
  workingPath: string,
): boolean {
  let expandedInput = toPosixPath(expandTilde(inputPath));
  let expandedWork = toPosixPath(expandTilde(workingPath));

  // Resolve relative paths against the working directory before comparison.
  // Without this, posix.relative() resolves relative inputs against
  // process.cwd() which on macOS returns /private/tmp/... while
  // normalizeMacOSPath converts workingPath to /tmp/..., causing mismatch.
  //
  // 日本語
  // 比較の前に、相対パスを作業ディレクトリ基準で解決する。これをしないと posix.relative() は
  // 相対入力を process.cwd() 基準で解決してしまう。macOS では process.cwd() は /private/tmp/... を返す一方、
  // normalizeMacOSPath は workingPath を /tmp/... に変換するため、食い違いが起きる。
  if (!posix.isAbsolute(expandedInput)) {
    expandedInput = posix.resolve(expandedWork, expandedInput);
  }

  // Normalize macOS /private/var and /private/tmp symlinks
  // macOS の /private/var と /private/tmp のシンボリックリンクを正規化する
  expandedInput = normalizeMacOSPath(expandedInput);
  expandedWork = normalizeMacOSPath(expandedWork);

  // Case-insensitive comparison
  // 大文字小文字を区別しない比較
  const normalizedInput = normalizeCaseForComparison(expandedInput);
  const normalizedWork = normalizeCaseForComparison(expandedWork);

  // Same path
  // 同じパス
  if (normalizedInput === normalizedWork) {
    return true;
  }

  // Compute relative path and check for traversal
  // 相対パスを計算し、トラバーサル（親への脱出）がないか調べる
  const rel = posix.relative(normalizedWork, normalizedInput);
  if (!rel) {
    return true; // empty relative = same path （相対パスが空 = 同じパス）
  }

  // If relative path traverses to a true parent directory or is absolute,
  // path escapes working dir. Only '..' or '../...' indicates traversal;
  // a segment like '..cache' is a legitimate directory name, not traversal.
  //
  // 日本語
  // 相対パスが本当の親ディレクトリへたどる、または絶対パスなら、パスは作業ディレクトリから外れている。
  // トラバーサルを示すのは '..' または '../...' だけで、'..cache' のような要素は正当なディレクトリ名であり
  // トラバーサルではない。
  return rel !== '..' && !rel.startsWith('../') && !posix.isAbsolute(rel);
}

/**
 * Checks if a path is within any of the allowed working directories.
 *
 * 日本語
 * パスが、許可された作業ディレクトリのいずれかの中にあるかを判定する。
 *
 * @param inputPath The path to check （チェックするパス）
 * @param context The permission context （権限コンテキスト）
 * @param cwd The current working directory （現在の作業ディレクトリ）
 */
export function pathInAllowedWorkingPath(
  inputPath: string,
  context: PathPermissionContext,
  cwd: string,
): boolean {
  const workDirs = allWorkingDirectories(context, cwd);
  for (const workDir of workDirs) {
    if (pathInWorkingPath(inputPath, workDir)) {
      return true;
    }
  }
  return false;
}

/**
 * Normalizes macOS-specific symlinked paths.
 * /private/var → /var, /private/tmp → /tmp
 *
 * 日本語
 * macOS 固有のシンボリックリンクされたパスを正規化する。
 * /private/var → /var、/private/tmp → /tmp
 * 【補足】macOS では /tmp や /var は /private/... へのシンボリックリンクなので、
 * 同じ場所が 2 通りに表記される。どちらで書かれても同じと判定できるよう片方にそろえる。
 */
function normalizeMacOSPath(path: string): string {
  if (path.startsWith('/private/var/')) {
    return path.slice('/private'.length);
  }
  if (path.startsWith('/private/tmp/')) {
    return path.slice('/private'.length);
  }
  if (path === '/private/var') {
    return '/var';
  }
  if (path === '/private/tmp') {
    return '/tmp';
  }
  return path;
}

// ============================================================================
// gitignore-Style Rule Matching
// gitignore 形式のルール照合
// ============================================================================

/**
 * Prepends the directory separator to a path for gitignore matching.
 *
 * 日本語
 * gitignore 形式の照合のため、パスの先頭にディレクトリ区切り（/）を付ける。
 */
function prependDirSep(path: string): string {
  return DIR_SEP + path;
}

/**
 * Determines the root path for a permission rule source.
 *
 * - userSettings: home directory
 * - projectSettings/localSettings: CWD (project root)
 * - Others: CWD as fallback
 *
 *
 * 日本語
 * 権限ルールの出所（source）ごとに、ルートパスを決める。
 *
 * - userSettings（ユーザー設定 ~/.qwen/settings.json）: ホームディレクトリ
 * - projectSettings/localSettings（プロジェクト設定）: CWD（プロジェクトルート）
 * - その他: フォールバックとして CWD
 * 【補足】ルールの "/path" 形式（単一スラッシュ）は、このルートからの相対として解釈される。
 *
 * @param source The rule source （ルールの出所）
 * @param cwd The current working directory （現在の作業ディレクトリ）
 */
export function rootPathForSource(
  source: PermissionRuleSource,
  cwd: string,
): string {
  switch (source) {
    case 'userSettings':
      return homedir();
    case 'projectSettings':
    case 'localSettings':
      return cwd;
    default:
      return cwd;
  }
}

/**
 * Resolves a pattern's root and relative form based on its prefix.
 *
 * Pattern conventions:
 * - "//path" → absolute path (root = "/")
 * - "~/path" → relative to home directory
 * - "/path"  → relative to the source's root directory
 * - "path"   → rootless pattern (matches anywhere)
 *
 *
 * 日本語
 * パターンのプレフィックスに基づいて、ルートと相対形を求める。
 *
 * パターンの規約:
 * - "//path" → 絶対パス（root = "/"）
 * - "~/path" → ホームディレクトリからの相対
 * - "/path"  → ルールの出所のルートディレクトリからの相対
 * - "path"   → ルート無しパターン（どこにでもマッチ）
 * 【補足】例（プロジェクト設定、cwd=/repo）: "Read(//etc/**)" は /etc 配下、"Edit(/src/**)" は
 * /repo/src 配下、"Read(*.env)" はどのディレクトリの .env にもマッチする。
 *
 * @returns { relativePattern, root } where root is null for rootless patterns
 *          （{ relativePattern, root }。ルート無しパターンでは root は null）
 */
export function patternWithRoot(
  pattern: string,
  source: PermissionRuleSource,
  cwd: string,
): { relativePattern: string; root: string | null } {
  return patternWithBaseRoot(pattern, rootPathForSource(source, cwd));
}

/** The same path syntax with an explicit root, including policies without a local source. （同じパス構文を、明示的なルートで解釈する。ローカルの出所を持たないポリシー（管理者ルール等）にも使う） */
function patternWithBaseRoot(
  pattern: string,
  baseRoot: string,
): { relativePattern: string; root: string | null } {
  // Double-slash: absolute path
  // ダブルスラッシュ: 絶対パス
  if (pattern.startsWith('//')) {
    const patternWithoutDoubleSlash = pattern.slice(1);

    // On Windows, detect POSIX-style drive paths (//c/Users/...) vs UNC paths (//server/share)
    // Windows では、POSIX 形式のドライブパス（//c/Users/...）と UNC パス（//server/share）を区別する
    if (
      getPlatform() === 'windows' &&
      POSIX_DRIVE_PATH_RE.test(patternWithoutDoubleSlash)
    ) {
      const driveLetter = patternWithoutDoubleSlash[1].toUpperCase();
      const driveRoot = `${driveLetter}:\\`;
      // Pattern is /c/path/..., slice(2) gives /path/..., slice(3) gives path/...
      // パターンは /c/path/... の形。slice(2) で /path/...、slice(3) で path/... になる
      const relativeFromDrive = patternWithoutDoubleSlash.slice(3);

      return {
        relativePattern: relativeFromDrive,
        root: driveRoot,
      };
    }

    return {
      relativePattern: patternWithoutDoubleSlash,
      root: '/',
    };
  }

  // Home directory prefix
  // ホームディレクトリのプレフィックス
  if (pattern.startsWith('~/')) {
    return {
      relativePattern: prependDirSep(pattern.slice(2)),
      root: homedir(),
    };
  }

  // Rooted pattern (single leading slash)
  // ルート付きパターン（先頭のスラッシュが 1 つ）
  if (pattern.startsWith('/')) {
    return {
      relativePattern: pattern,
      root: baseRoot,
    };
  }

  // Rootless pattern (matches from any root)
  // ルート無しパターン（どのルートからでもマッチする）
  return {
    relativePattern: prependDirSep(pattern),
    root: null,
  };
}

/**
 * Normalizes a pattern relative to a target root path.
 * Used when checking against a specific root.
 *
 *
 * 日本語
 * パターンを、対象のルートパスからの相対に正規化する。特定のルートに対して照合するときに使う。
 * 【補足】例: パターンのルートが /repo/src、対象ルートが /repo なら、パターン "/*.ts" は "/src/*.ts" になる。
 * 逆に、対象ルートがパターンのルートの配下ならその分を差し引く。どちらでもなければ null。
 *
 * @returns The normalized pattern string, or null if the pattern's root
 *          doesn't match the target root path.
 *          （正規化したパターン文字列。パターンのルートが対象ルートと対応しなければ null）
 */
export function normalizePatternToPath(opts: {
  patternRoot: string | null;
  pattern: string;
  rootPath: string;
}): string | null {
  const { patternRoot, pattern, rootPath } = opts;

  // Rootless patterns always match
  // ルート無しパターンは常にそのまま使える
  if (patternRoot === null) {
    return pattern;
  }

  const patternRootPosix = toPosixPath(patternRoot);
  const rootPathPosix = toPosixPath(rootPath);

  // If pattern root matches target root, use pattern as-is
  // パターンのルートが対象ルートと一致すれば、パターンをそのまま使う
  if (
    normalizeCaseForComparison(patternRootPosix) ===
    normalizeCaseForComparison(rootPathPosix)
  ) {
    return pattern;
  }

  // If pattern root is within target root, adjust
  // パターンのルートが対象ルートの中にあれば、差分のディレクトリを前に付けて調整する
  const rel = posix.relative(rootPathPosix, patternRootPosix);
  if (!rel.startsWith('..') && !posix.isAbsolute(rel)) {
    return prependDirSep(posix.join(rel, pattern.replace(/^\//, '')));
  }

  // If target root is within pattern root, adjust
  // 対象ルートがパターンのルートの中にあれば、差分を取り除いて調整する
  const rel2 = posix.relative(patternRootPosix, rootPathPosix);
  if (!rel2.startsWith('..') && !posix.isAbsolute(rel2)) {
    const adjustedPattern = posix.relative(prependDirSep(rel2), pattern);
    if (!adjustedPattern.startsWith('..')) {
      return prependDirSep(adjustedPattern);
    }
  }

  return null;
}

/**
 * Normalizes a set of patterns to match against a specific root path.
 *
 * 日本語
 * パターンの集合を、特定のルートパスに対して照合できるよう正規化する（重複は除く）。
 */
export function normalizePatternsToPath(
  patternsByRoot: Map<string | null, string[]>,
  root: string,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();

  for (const [patternRoot, patterns] of patternsByRoot) {
    for (const pattern of patterns) {
      const normalized = normalizePatternToPath({
        patternRoot,
        pattern,
        rootPath: root,
      });
      if (normalized !== null && !seen.has(normalized)) {
        seen.add(normalized);
        result.push(normalized);
      }
    }
  }

  return result;
}

/**
 * Extracts permission rules from context and organizes them by root path.
 *
 *
 * 日本語
 * コンテキストから権限ルールを取り出し、ルートパスごとに整理する。
 * 【補足】例: プロジェクト設定の "Edit(/src/**)" とユーザー設定の "Edit(~/notes/**)" は、
 * Map { '/repo' => { '/src/**' => rule }, '/home/u' => { '/notes/**' => rule } } になる。
 * Edit 系ツール（Write/NotebookEdit 含む）は toolType 'edit' として Edit ルールで判定される。
 *
 * @param context The permission context （権限コンテキスト）
 * @param toolType 'edit' for write tools, 'read' for read tools （書き込み系は 'edit'、読み取り系は 'read'）
 * @param behavior Which rule behavior to extract （取り出すルールの種類: allow / ask / deny）
 * @param cwd The current working directory （現在の作業ディレクトリ）
 * @returns Map from root path (or null) to Map of pattern → PermissionRule
 *          （ルートパス（または null）→「パターン → PermissionRule」の Map）
 */
export function getPatternsByRoot(
  context: PathPermissionContext,
  toolType: 'edit' | 'read',
  behavior: PermissionBehavior,
  cwd: string,
): Map<string | null, Map<string, PermissionRule>> {
  const toolName = toolType === 'edit' ? EDIT_TOOL_NAME : READ_FILE_TOOL_NAME;

  const result = new Map<string | null, Map<string, PermissionRule>>();

  const rulesBySource = context.rules[behavior];
  for (const [source, ruleStrings] of Object.entries(rulesBySource)) {
    if (!ruleStrings) continue;
    const ruleSource = source as PermissionRuleSource;

    for (const ruleString of ruleStrings) {
      const parsed = permissionRuleValueFromString(ruleString);

      // Only include rules that match the target tool
      // Also include tool-wide rules (no content) that match the tool
      // 対象ツールに一致するルールだけを含める。ツールに一致するツール全体ルール（内容なし）も含める
      if (parsed.toolName !== toolName) continue;

      // Tool-wide rules (no content) don't participate in pattern matching
      // ツール全体ルール（例: "Read" のように括弧内の内容が無いもの）はパターン照合には参加しない
      if (!parsed.ruleContent) continue;

      const { relativePattern, root } = patternWithRoot(
        parsed.ruleContent,
        ruleSource,
        cwd,
      );

      if (!result.has(root)) {
        result.set(root, new Map());
      }

      const rule: PermissionRule = {
        source: ruleSource,
        ruleBehavior: behavior,
        ruleValue: parsed,
      };

      result.get(root)!.set(relativePattern, rule);
    }
  }

  return result;
}

/**
 * Finds a matching permission rule for a file path using gitignore-style matching.
 *
 * Uses the `ignore` library (gitignore spec) for pattern matching.
 * The `ignore` library requires patterns without trailing `/**` for directory matching.
 *
 *
 * 日本語
 * gitignore 形式の照合で、ファイルパスに一致する権限ルールを探す。
 *
 * パターン照合には `ignore` ライブラリ（gitignore 仕様）を使う。
 * `ignore` ライブラリでディレクトリを照合するには、末尾の `/**` を外したパターンが必要。
 *
 * @param inputPath The file path to check （チェックするファイルパス）
 * @param context The permission context （権限コンテキスト）
 * @param toolType 'edit' or 'read' （'edit' または 'read'）
 * @param behavior The rule behavior to check （チェックするルールの種類）
 * @param cwd The current working directory （現在の作業ディレクトリ）
 * @returns The matching PermissionRule, or null if no match （一致した PermissionRule。無ければ null）
 */
export function matchingRuleForInput(
  inputPath: string,
  context: PathPermissionContext,
  toolType: 'edit' | 'read',
  behavior: PermissionBehavior,
  cwd: string,
): PermissionRule | null {
  const expandedPath = resolvePermissionPath(inputPath, cwd);
  const patternsByRoot = getPatternsByRoot(context, toolType, behavior, cwd);
  return matchingPathPattern(expandedPath, patternsByRoot);
}

// 【補足】matchingRuleForInput の本体。ジェネリクス T は「パターンに紐づく値」で、通常は PermissionRule、
// 管理者ルールの判定（checkManagedPathRules）では単なる true を入れて再利用している。
// 手順: ルートごとに
// 1. 対象パスをルートからの相対にする（ルート無しパターンならファイル名だけを対象にする）
// 2. ルートの外ならそのルートはスキップ
// 3. 相対パスが空（ルートそのもの）なら、ルート全体を覆うパターンだけを一致とみなす
// 4. それ以外は ignore ライブラリでまとめて判定し、一致したら個別に判定して最初に一致したルールを返す
function matchingPathPattern<T>(
  expandedPath: string,
  patternsByRoot: ReadonlyMap<string | null, ReadonlyMap<string, T>>,
): T | null {
  for (const [root, patternMap] of patternsByRoot) {
    if (patternMap.size === 0) continue;

    // Compute the relative path from the root
    // ルートからの相対パスを計算する
    let targetPath: string;
    if (root === null) {
      const lastSlash = expandedPath.lastIndexOf('/');
      targetPath =
        lastSlash >= 0 ? expandedPath.slice(lastSlash + 1) : expandedPath;
    } else {
      const rel = relativePath(root, expandedPath);
      if (rel.startsWith('..') || posix.isAbsolute(rel)) {
        continue; // Path is not under this root （パスはこのルートの配下にない）
      }
      targetPath = rel;
    }

    // Normalize target path for ignore matching
    // ignore で照合できるよう対象パスを正規化する（ignore は先頭 / 無しの相対パスを要求する）
    const normalizedTarget = prependDirSep(targetPath);
    const matchTarget = normalizedTarget.slice(1);

    // The input IS the rule root itself: the ignore library throws on an
    // empty path. Only a pattern covering the root itself (e.g. `Read(/**)`)
    // can match here — anything else points below the root.
    //
    // 日本語
    // 入力がルールのルートそのものの場合: ignore ライブラリは空パスを渡すと例外を投げる。
    // ここで一致し得るのはルート自身を覆うパターン（例: `Read(/**)`）だけで、それ以外はルートより下を指す。
    if (matchTarget === '') {
      for (const [pattern, rule] of patternMap) {
        const stripped = pattern.endsWith('/**') ? pattern.slice(0, -3) : pattern;
        if (stripped === '' || stripped === '/' || stripped === '.') {
          return rule;
        }
      }
      continue;
    }

    // Build the ignore instance and test
    // ignore のインスタンスを組み立てて判定する
    const ig = ignore();
    const patterns: string[] = [];
    const patternToRule = new Map<string, T>();

    for (const [pattern, rule] of patternMap) {
      // The ignore library handles /** automatically for directory matching
      // Strip trailing /** for the ignore library, then add back for lookup
      // ignore ライブラリはディレクトリ照合で /** を自動的に扱う。
      // ignore 用に末尾の /** を外し、ルール検索用には対応表（patternToRule）で元のルールに戻す。
      let ignorePattern = pattern;
      if (ignorePattern.endsWith('/**')) {
        ignorePattern = ignorePattern.slice(0, -3);
      }
      patterns.push(ignorePattern);
      patternToRule.set(ignorePattern, rule);
    }

    ig.add(patterns);

    if (ig.ignores(normalizedTarget.slice(1))) {
      // Find which pattern matched — return the first match
      // どのパターンが一致したかを探し、最初に一致したものを返す
      // （ignore は「どれが一致したか」を返さないので、パターンごとに再判定している）
      for (const [pattern, rule] of patternToRule) {
        const singleIg = ignore().add(pattern);
        if (singleIg.ignores(normalizedTarget.slice(1))) {
          return rule;
        }
      }
    }
  }

  return null;
}

// ============================================================================
// Permission Check Pipelines
// 権限チェックのパイプライン
// ============================================================================

/** Managed single-slash patterns use the session cwd, without inventing a local source. （管理者ルールの単一スラッシュパターンはセッションの cwd を基準にし、架空のローカル出所は作らない） */
// 【補足】管理者（managed）ルール = 組織が配布するポリシー（globalRules）の deny/ask を、
// パス群に対して評価する。checkManagedContentRules（rule-precedence.ts）にパターン照合関数を渡す形。
function checkManagedPathRules(
  paths: readonly string[],
  context: PathPermissionContext,
  toolType: 'read' | 'edit',
  cwd: string,
): ToolPermissionResult | undefined {
  const toolName = toolType === 'read' ? READ_FILE_TOOL_NAME : EDIT_TOOL_NAME;
  return checkManagedContentRules(toolName, context.globalRules, (content) => {
    const { root, relativePattern } = patternWithBaseRoot(content, cwd);
    // The ignore matcher strips trailing /**. Preserve an entire managed root
    // here, including the root itself, without changing local pattern behavior.
    // ignore の照合器は末尾の /** を外してしまう。ここでは管理者ルールのルート全体（ルート自身も含む）を
    // 保護しつつ、ローカルルールのパターン挙動は変えない。
    if (root !== null && relativePattern === '/**') {
      return paths.some((path) => {
        const relative = relativePath(root, path);
        return (
          relative !== '..' &&
          !relative.startsWith('../') &&
          !posix.isAbsolute(relative)
        );
      });
    }
    if (root === null && relativePattern.indexOf('/', 1) !== -1) {
      // Rootless directory rules match at any depth, using the full path.
      // Keep the existing basename matcher for local rules and file patterns.
      // ルート無しのディレクトリルール（例: "secrets/**"）は、フルパスを使ってどの深さでも一致させる。
      // ローカルルールやファイルパターン用には、既存のファイル名（basename）照合をそのまま使う。
      const pattern = relativePattern.slice(1).replace(/\/\*\*$/, '');
      const matcher = ignore().add(
        pattern.startsWith('**/') ? pattern : `**/${pattern}`,
      );
      return paths.some((p) => {
        const target = toPosixPath(p).replace(/^\/+/, '');
        return target !== '' && matcher.ignores(target);
      });
    }
    const patterns = new Map([[root, new Map([[relativePattern, true]])]]);
    return paths.some((p) => matchingPathPattern(p, patterns) !== null);
  });
}

/** Managed read constraints for channels that do not use the Read tool. （Read ツールを使わない経路（検索結果、添付の先読み等）に対する管理者の読み取り制約） */
// 【補足】戻り値: 管理者ルールに該当しなければ undefined、該当すれば deny または ask の結果。
// 呼び出し元: search-permissions.ts の confirmManagedSearchRead、isFileReadDenied、createReadDenyResultFilter。
export function checkManagedReadPaths(
  inputPaths: readonly string[],
  context: PathPermissionContext,
  cwd: string,
): ToolPermissionResult | undefined {
  if (
    !context.globalRules ||
    (!context.globalRules.deny.length && !context.globalRules.ask.length)
  )
    return undefined;
  const tool = checkManagedToolRules(READ_FILE_TOOL_NAME, context.globalRules);
  if (tool?.kind === 'deny') return tool;
  const content = checkManagedPathRules(
    inputPaths.flatMap((path) => getPathsForPermissionCheck(path, cwd)),
    context,
    'read',
    cwd,
  );
  return content
    ? applyManagedRuleResult(content, tool, PermissionModes.Default)
    : tool;
}

// ============================================================================
// SDK memory root boundary
// SDK のメモリルートの境界
// ============================================================================

/** A memory root an SDK host registered for this session. （SDK のホストアプリがこのセッション用に登録したメモリルート） */
// 【補足】cli/src/sdkMemory.ts で SDK 経由で登録される。access で読み取り専用か読み書き可能かを指定する。
export interface SdkMemoryRoot {
  path: string;
  access: 'read-only' | 'read-write';
}

/**
 * Keeps access through an SDK-registered memory root inside that root, and
 * enforces the root's access mode on writes. Returns null when no registered
 * root claims the input path.
 *
 * 日本語
 * SDK で登録されたメモリルートを通したアクセスをそのルートの中に閉じ込め、書き込み時にはルートの
 * アクセスモードを強制する。入力パスを含む登録済みルートが無ければ null を返す。
 * 【補足】判定の流れ:
 * 1. 入力パス（pathsToCheck[0]）を含むメモリルートを探す。無ければ null（このチェックは無関係）
 * 2. edit 操作で read-only のルートなら deny
 * 3. シンボリックリンク解決後のパスも含め、全候補パスがルート内に収まっていなければ deny（脱出防止）
 * 4. 問題なければ null（後続の通常チェックに任せる）
 */
export function checkSdkMemoryRootBoundary(
  pathsToCheck: readonly string[],
  sdkMemoryRoots: readonly SdkMemoryRoot[] | undefined,
  operation: 'read' | 'edit',
): ToolPermissionResult | null {
  if (!sdkMemoryRoots || sdkMemoryRoots.length === 0) return null;

  const escapesRoot = (relative: string) =>
    relative === '..' || relative.startsWith('../') || posix.isAbsolute(relative);
  const isWithinRoot = (rootPath: string, candidate: string) =>
    !escapesRoot(relativePath(rootPath, candidate));
  const inputPath = pathsToCheck[0];
  const root = sdkMemoryRoots.find(({ path: rootPath }) => {
    const rootPaths = getPathsForPermissionCheck(rootPath);
    return rootPaths.some((candidateRoot) =>
      isWithinRoot(candidateRoot, inputPath),
    );
  });
  if (!root) return null;

  const denyBoundary = (
    decisionPoint: string,
    message: string,
    reason: string,
  ): ToolPermissionResult => ({
    kind: 'deny',
    extra: {
      decisionPoint,
      denialReason: {
        message,
        attribution: { type: 'other', reason },
        denialKind: 'permission-rule',
        decisionPoint,
      },
    },
  });

  if (operation === 'edit' && root.access !== 'read-write') {
    return denyBoundary(
      'fs_write.sdk_memory_readonly.deny',
      `Writing to this SDK memory root is not allowed: ${inputPath}`,
      'SDK memory root is read-only',
    );
  }

  // Compare both the caller-visible root and its real path. On macOS `/tmp`
  // resolves to `/private/tmp`; treating those aliases as different roots
  // blocks legitimate memory access. Requiring every candidate path to stay
  // under one of the equivalent root paths still rejects symlinks that escape
  // the registered root.
  //
  // 日本語
  // 呼び出し元から見えるルートとその実パスの両方で比較する。macOS では `/tmp` は `/private/tmp` に
  // 解決されるので、これらの別名を別ルートとして扱うと正当なメモリアクセスを塞いでしまう。
  // すべての候補パスが「同等なルートパスのいずれか」の配下に留まることを要求すれば、
  // 登録ルートから抜け出すシンボリックリンクは引き続き拒否できる。
  const rootPaths = getPathsForPermissionCheck(root.path);
  const escaped = pathsToCheck.some(
    (candidate) =>
      !rootPaths.some((candidateRoot) =>
        isWithinRoot(candidateRoot, candidate),
      ),
  );
  if (!escaped) return null;

  return denyBoundary(
    `fs_${operation === 'edit' ? 'write' : 'read'}.sdk_memory_root_escape.deny`,
    `Access through an SDK memory root cannot escape that root: ${inputPath}`,
    'Path resolves outside SDK memory root',
  );
}

/**
 * Checks read permission for a file path.
 *
 * Pipeline order:
 * 1. Network-shaped paths and device namespaces → ask (Windows only)
 * 2. Comparison-defeating Windows spellings → ask (defense in depth)
 * 3. Check deny rules
 * 4. Check ask rules
 * 5. Edit-implies-read (full write pipeline → allow)
 * 6. Allow reads in working directories (symlink traversal → ask)
 * 7. InternalPaths read-domain fast-path (after working-dir)
 * 8. Check allow rules
 * 9. Default to ask
 *
 *
 * 日本語
 * ファイルパスの読み取り権限をチェックする。
 *
 * パイプラインの順序:
 * 1. ネットワーク形状のパスとデバイス名前空間 → ask（Windows のみ）
 * 2. 比較を無効化する Windows 表記 → ask（多層防御 / defense in depth）
 * 3. deny ルールをチェック
 * 4. ask ルールをチェック
 * 5. 編集できるなら読める（Edit の書き込みパイプライン全体で allow → allow）
 * 6. 作業ディレクトリ内の読み取りは許可（シンボリックリンクで外へ出るなら → ask）
 * 7. InternalPaths の読み取りドメインによる高速経路（作業ディレクトリ判定の後）
 * 8. allow ルールをチェック
 * 9. 既定は ask
 * 【補足】最初に管理者ルールを評価し、deny ならその場で拒否。それ以外は上記の通常パイプラインの
 * 結果に管理者ルールの結果（ask 等）を applyManagedRuleResult で重ね合わせる。
 * 呼び出し元: tools/tool-checkers/ の Read 用チェッカー、search-permissions.ts など。
 *
 * @param inputPath The file path to read （読み取るファイルパス）
 * @param context The permission context （権限コンテキスト）
 * @param cwd The current working directory （現在の作業ディレクトリ）
 * @returns Permission decision （権限の判定結果）
 */
export function checkReadPermissionForPath(
  inputPath: string,
  context: PathPermissionContext,
  cwd: string,
  sdkMemoryRoots?: readonly SdkMemoryRoot[],
): ToolPermissionResult {
  // Resolve symlinks: check both original and real paths
  // シンボリックリンクを解決する: 元のパスと実パスの両方をチェックする
  const pathsToCheck = getPathsForPermissionCheck(inputPath, cwd);
  const managed = checkManagedPathRules(pathsToCheck, context, 'read', cwd);
  if (managed?.kind === 'deny') return managed;
  return applyManagedRuleResult(
    checkReadPermissionForPaths(
      inputPath,
      context,
      cwd,
      pathsToCheck,
      sdkMemoryRoots,
    ),
    managed,
    PermissionModes.Default,
  );
}

// 【補足】読み取り判定の本体（管理者ルール評価を除いた通常パイプライン）。番号付きコメントが
// checkReadPermissionForPath の JSDoc の手順に対応する。SDK メモリルートの境界チェックは
// 手順 1 と 2 の間で行われる（JSDoc の一覧には載っていない）。
// 戻り値の decisionPoint（例: 'fs_read.rule.deny'）は、どこで判定されたかを示す識別子で、
// テレメトリやデバッグ、テストでの検証に使われる。
function checkReadPermissionForPaths(
  inputPath: string,
  context: PathPermissionContext,
  cwd: string,
  pathsToCheck: readonly string[],
  sdkMemoryRoots?: readonly SdkMemoryRoot[],
): ToolPermissionResult {
  const internalPaths = context.internalPaths ?? qwenInternalPathDeps.resolve({ cwd });
  // 1. Network-shaped paths and device namespaces (check all resolved paths).
  // Windows-only enforcement: ask for confirmation rather than refuse, so the
  // user can allow a legitimate network location per prompt. Touching such a
  // path performs an SMB/WebDAV handshake or reaches a raw device, so this
  // runs before rule matching and offers no suggestions — a persisted rule
  // would permanently authorize the credential-disclosure vector. Local
  // mounts (WSL, extended-length drives, volume GUIDs) classify as local and
  // pass.
  //
  // 日本語
  // 1. ネットワーク形状のパスとデバイス名前空間（解決済みの全パスをチェック）。
  // Windows でのみ強制: 拒否ではなく確認を求めるので、ユーザーは正当なネットワーク上の場所を
  // プロンプトごとに許可できる。こうしたパスに触れると SMB/WebDAV のハンドシェイクが走ったり、
  // 生のデバイスに到達したりするため、ルール照合より前に実行し、ルール提案（suggestions）も出さない —
  // 永続化されたルールは、資格情報漏えいの経路を恒久的に許可してしまうからである。
  // ローカルのマウント（WSL、拡張長ドライブ、ボリューム GUID）はローカルと分類され、ここを通過する。
  if (isNetworkPathEnforced()) {
    for (const p of pathsToCheck) {
      const shape = classifyPathShape(p);
      const isNetwork = shape.network.kind === 'network';
      const isDeviceNamespace =
        shape.local.kind === 'suspicious' &&
        shape.local.reasons.some(
          (r) => r === 'devicePath' || r === 'ntObjectPath',
        );
      if (isNetwork || isDeviceNamespace) {
        const viaAutomount = isNetwork && shape.network.via === 'automount';
        return {
          kind: 'ask',
          reason: {
            message: isDeviceNamespace
              ? `This path names a device or object namespace and requires confirmation: ${inputPath}`
              : viaAutomount
                ? `This path is under an automount map and would trigger a network mount: ${inputPath}`
                : `This path is a network location and requires confirmation: ${inputPath}`,
            attribution: {
              type: 'other',
              reason: isDeviceNamespace
                ? 'Device path requires confirmation'
                : viaAutomount
                  ? 'Automount path requires confirmation'
                  : 'Network path requires confirmation',
            },
            decisionPoint: viaAutomount
              ? 'fs_read.automount_path.ask'
              : 'fs_read.network_path.ask',
          },
        };
      }
    }
  }

  const sdkMemoryBoundary = checkSdkMemoryRootBoundary(
    pathsToCheck,
    sdkMemoryRoots,
    'read',
  );
  if (sdkMemoryBoundary) return sdkMemoryBoundary;

  // 2. Comparison-defeating Windows spellings (check all resolved paths)
  // 2. 比較を無効化する Windows 表記（解決済みの全パスをチェック）
  for (const p of pathsToCheck) {
    if (isLocallySuspiciousPath(p)) {
      return {
        kind: 'ask',
        reason: {
          message: `This path uses suspicious Windows syntax that could bypass security checks: ${inputPath}`,
          attribution: {
            type: 'other',
            reason: 'Suspicious Windows path pattern',
          },
          decisionPoint: 'fs_read.suspicious_pattern.ask',
        },
      };
    }
  }

  // 3. Check deny rules (match against all resolved paths)
  // 3. deny ルールをチェック（解決済みの全パスと照合。1 つでも一致すれば拒否）
  for (const p of pathsToCheck) {
    const denyRule = matchingRuleForInput(p, context, 'read', 'deny', cwd);
    if (denyRule) {
      return {
        kind: 'deny',
        extra: {
          decisionPoint: 'fs_read.rule.deny',
          denialReason: {
            message: `Reading this path is denied by a ${denyRule.source} rule: ${inputPath}`,
            attribution: { type: 'rule', rule: denyRule },
            denialKind: 'permission-rule',
            decisionPoint: 'fs_read.rule.deny',
          },
        },
      };
    }
  }

  // 4. Check ask rules (match against all resolved paths)
  // 4. ask ルールをチェック（解決済みの全パスと照合）
  for (const p of pathsToCheck) {
    const askRule = matchingRuleForInput(p, context, 'read', 'ask', cwd);
    if (askRule) {
      return {
        kind: 'ask',
        reason: {
          message: `Reading this path requires confirmation per ${askRule.source} rule: ${inputPath}`,
          attribution: { type: 'rule', rule: askRule },
          decisionPoint: 'fs_read.rule.ask',
        },
        suggestions: generateReadSuggestions(inputPath, cwd),
      };
    }
  }

  // 5. Edit-implies-read: if the write pipeline would ALLOW editing this path,
  // reading is implied. Runs the full write permission check so edit-allow
  // rules / internal editable paths grant read access before the working-dir
  // and internal-read checks below.
  //
  // 日本語
  // 5. 編集できるなら読める: 書き込みパイプラインがこのパスの編集を「許可」するなら、読み取りも許可される。
  // 書き込み権限チェックをまるごと実行するので、edit の allow ルールや内部の編集可能パスが、
  // 下の作業ディレクトリ判定や内部読み取り判定より前に読み取りアクセスを与える。
  const editResult = checkWritePermissionForPath(
    inputPath,
    { ...context, internalPaths },
    cwd,
  );
  if (editResult.kind === 'allow') {
    return {
      kind: 'allow',
      extra: { decisionPoint: 'fs_read.edit_implies_read.allow' },
    };
  }

  // 6. Allow reads in working directories (ALL resolved paths must be inside)
  // 6. 作業ディレクトリ内の読み取りは許可（解決済みの「全」パスが中にある必要がある）
  const allPathsInWorkDir = pathsToCheck.every((p) =>
    pathInAllowedWorkingPath(p, context, cwd),
  );
  if (allPathsInWorkDir) {
    return {
      kind: 'allow',
      extra: { decisionPoint: 'fs_read.working_dir.allow' },
    };
  }

  // If the original path is in working dir but the resolved path is NOT,
  // this is a symlink traversal attempt — require explicit approval
  // 元のパスは作業ディレクトリ内だが解決後のパスがそうでない場合は、シンボリックリンクによる
  // トラバーサルの試みなので、明示的な承認を求める
  if (
    pathsToCheck.length > 1 &&
    pathInAllowedWorkingPath(pathsToCheck[0], context, cwd) &&
    !pathInAllowedWorkingPath(pathsToCheck[1], context, cwd)
  ) {
    return {
      kind: 'ask',
      reason: {
        message: `This path is a symlink that resolves outside the working directory: ${inputPath} → ${pathsToCheck[1]}`,
        attribution: {
          type: 'other',
          reason: 'Symlink resolves outside working directory',
        },
        decisionPoint: 'fs_read.symlink_escape.ask',
      },
      suggestions: generateReadSuggestions(inputPath, cwd),
    };
  }

  // 7. InternalPaths read-domain fast-path: project-dir / project-temp /
  // user-config / session-plan / auto-memory / etc. Placed AFTER working-dir.
  // Session-scoped
  // sub-domains require ctx; absent ctx they no-op.
  //
  // 日本語
  // 7. InternalPaths の読み取りドメインによる高速経路: project-dir / project-temp / user-config /
  // session-plan / auto-memory など。作業ディレクトリ判定の「後」に置く。
  // セッション単位のサブドメインは ctx が必要で、ctx が無ければ何もしない（false）。
  if (
    pathsToCheck.every((p) => checkReadableInternalPath(p, cwd, internalPaths))
  ) {
    return {
      kind: 'allow',
      extra: { decisionPoint: 'fs_read.internal_path.allow' },
    };
  }

  // 8. Check allow rules
  // 8. allow ルールをチェック（どれか 1 つのパスで一致すれば許可）
  for (const p of pathsToCheck) {
    const allowRule = matchingRuleForInput(p, context, 'read', 'allow', cwd);
    if (allowRule) {
      return {
        kind: 'allow',
        extra: { decisionPoint: 'fs_read.rule.allow' },
      };
    }
  }

  // 9. Default to ask
  // 9. 既定は ask（ワークスペース外なので確認を求める）
  return {
    kind: 'ask',
    reason: {
      message: `Allow reading ${inputPath}?`,
      attribution: {
        type: 'workingDir',
        reason: 'Path is outside allowed working directories',
      },
      decisionPoint: 'fs_read.outside_workspace.ask',
    },
    suggestions: generateReadSuggestions(inputPath, cwd),
  };
}

/**
 * Checks write permission for a file path.
 *
 * Pipeline order:
 * 0. Network-shaped paths and device namespaces → ask (Windows only)
 * 1. Check deny rules
 * 2. InternalPaths edit-domain fast-path (after deny, BEFORE safety+ask)
 * 3. Safety checks (Windows patterns, dangerous files)
 * 4. Check ask rules
 * 5. Check allow rules
 * 6. Path boundary check LAST (mode-agnostic, returns ask with blockedPath if outside)
 * 7. Default to ask
 *
 *
 * 日本語
 * ファイルパスの書き込み権限をチェックする。
 *
 * パイプラインの順序:
 * 0. ネットワーク形状のパスとデバイス名前空間 → ask（Windows のみ）
 * 1. deny ルールをチェック
 * 2. InternalPaths の編集ドメインによる高速経路（deny の後、安全性チェックと ask の「前」）
 * 3. 安全性チェック（Windows 表記、危険なファイル）
 * 4. ask ルールをチェック
 * 5. allow ルールをチェック
 * 6. パス境界チェックは「最後」（モードに依存しない。外なら blockedPath 付きの ask を返す）
 * 7. 既定は ask
 * 【補足】ここでは権限モード（default / acceptEdits / auto 等）を見ない。ask を返したあと、
 * モードに応じて自動承認するかどうかは呼び出し側（権限マネージャー）が決める。
 * 呼び出し元: Edit / Write / NotebookEdit のチェッカー、および上の Read 判定（手順 5）。
 *
 * @param inputPath The file path to write （書き込むファイルパス）
 * @param context The permission context （権限コンテキスト）
 * @param cwd The current working directory （現在の作業ディレクトリ）
 * @returns Permission decision （権限の判定結果）
 */
export function checkWritePermissionForPath(
  inputPath: string,
  context: PathPermissionContext,
  cwd: string,
  sdkMemoryRoots?: readonly SdkMemoryRoot[],
): ToolPermissionResult {
  // Resolve symlinks: check both original and real paths
  // シンボリックリンクを解決する: 元のパスと実パスの両方をチェックする
  const pathsToCheck = getPathsForPermissionCheck(inputPath, cwd);
  const managed = checkManagedPathRules(pathsToCheck, context, 'edit', cwd);
  if (managed?.kind === 'deny') return managed;
  return applyManagedRuleResult(
    checkWritePermissionForPaths(
      inputPath,
      context,
      cwd,
      pathsToCheck,
      sdkMemoryRoots,
    ),
    managed,
    PermissionModes.Default,
  );
}

// 【補足】書き込み判定の本体（管理者ルール評価を除いた通常パイプライン）。番号付きコメントが
// checkWritePermissionForPath の JSDoc の手順に対応する。SDK メモリルートの境界チェックは手順 1 と 2 の間。
function checkWritePermissionForPaths(
  inputPath: string,
  context: PathPermissionContext,
  cwd: string,
  pathsToCheck: readonly string[],
  sdkMemoryRoots?: readonly SdkMemoryRoot[],
): ToolPermissionResult {
  const internalPaths = context.internalPaths ?? qwenInternalPathDeps.resolve({ cwd });
  // 0. Network-shaped paths and device namespaces require confirmation.
  // Windows-only enforcement: ask rather than refuse so the user can allow a
  // legitimate network location per prompt. Runs before rule matching and
  // offers no suggestions. Local mounts (WSL, extended-length drives, volume
  // GUIDs) classify as local and pass.
  //
  // 日本語
  // 0. ネットワーク形状のパスとデバイス名前空間には確認が必要。
  // Windows でのみ強制: 拒否ではなく確認を求めるので、ユーザーは正当なネットワーク上の場所を
  // プロンプトごとに許可できる。ルール照合より前に実行し、ルール提案は出さない。
  // ローカルのマウント（WSL、拡張長ドライブ、ボリューム GUID）はローカルと分類され、ここを通過する。
  if (isNetworkPathEnforced()) {
    for (const p of pathsToCheck) {
      const shape = classifyPathShape(p);
      const isNetwork = shape.network.kind === 'network';
      const isDeviceNamespace =
        shape.local.kind === 'suspicious' &&
        shape.local.reasons.some(
          (r) => r === 'devicePath' || r === 'ntObjectPath',
        );
      if (isNetwork || isDeviceNamespace) {
        return {
          kind: 'ask',
          reason: {
            message: isDeviceNamespace
              ? `Writing to a device or object namespace requires confirmation: ${inputPath}`
              : `Writing to a network location requires confirmation: ${inputPath}`,
            attribution: {
              type: 'other',
              reason: isDeviceNamespace
                ? 'Device path requires confirmation'
                : 'Network path requires confirmation',
            },
            decisionPoint: 'fs_write.network_path.ask',
          },
        };
      }
    }
  }

  // 1. Check deny rules (match against all resolved paths)
  // 1. deny ルールをチェック（解決済みの全パスと照合）
  for (const p of pathsToCheck) {
    const denyRule = matchingRuleForInput(p, context, 'edit', 'deny', cwd);
    if (denyRule) {
      return {
        kind: 'deny',
        extra: {
          decisionPoint: 'fs_write.rule.deny',
          denialReason: {
            message: `Writing to this path is denied by a ${denyRule.source} rule: ${inputPath}`,
            attribution: { type: 'rule', rule: denyRule },
            denialKind: 'permission-rule',
            decisionPoint: 'fs_write.rule.deny',
          },
        },
      };
    }
  }

  const sdkMemoryBoundary = checkSdkMemoryRootBoundary(
    pathsToCheck,
    sdkMemoryRoots,
    'edit',
  );
  if (sdkMemoryBoundary) return sdkMemoryBoundary;

  // 2. InternalPaths edit-domain fast-path: project-dir / project-temp /
  // session-plan / auto-memory / etc. Placed AFTER deny rules (so user deny
  // rules still win) but BEFORE safety+ask — internal paths under .qwen/ would
  // otherwise trip the dangerous-directory safety check. Session-scoped
  // sub-domains require ctx;
  // absent ctx they no-op.
  //
  // 日本語
  // 2. InternalPaths の編集ドメインによる高速経路: project-dir / project-temp / session-plan /
  // auto-memory など。deny ルールの「後」（ユーザーの deny ルールが優先されるように）、かつ
  // 安全性チェックと ask の「前」に置く — そうしないと .qwen/ 配下の内部パスが危険ディレクトリの
  // 安全性チェックに引っかかってしまう。セッション単位のサブドメインは ctx が必要で、ctx が無ければ何もしない。
  if (
    pathsToCheck.every((p) => checkEditableInternalPath(p, cwd, internalPaths))
  ) {
    return {
      kind: 'allow',
      extra: { decisionPoint: 'fs_write.internal_path.allow' },
    };
  }

  // 3. Safety checks for dangerous paths (check all resolved paths)
  // 3. 危険なパスの安全性チェック（解決済みの全パスをチェック）
  const safetyResult = checkPathSafetyForAutoEdit(
    pathsToCheck[0],
    pathsToCheck,
    internalPaths,
  );
  if (!safetyResult.safe) {
    // Return ask with safety check info for ALL modes.
    // auto mode routes safety objections to the classifier rather than
    // denying them here.
    // すべてのモードで、安全性チェック情報付きの ask を返す。
    // auto モードは、安全性の異議をここで拒否せず分類器（classifier）に回す。
    return {
      kind: 'ask',
      reason: {
        message: safetyResult.message,
        attribution: {
          type: 'safetyCheck',
          reason: safetyResult.message,
          safetyCheckKind: safetyResult.safetyCheckKind,
          classifierApprovable: safetyResult.classifierApprovable,
        },
        decisionPoint: 'fs_write.safety_check.ask',
      },
    };
  }

  // 4. Check ask rules (match against all resolved paths)
  // 4. ask ルールをチェック（解決済みの全パスと照合）
  for (const p of pathsToCheck) {
    const askRule = matchingRuleForInput(p, context, 'edit', 'ask', cwd);
    if (askRule) {
      return {
        kind: 'ask',
        reason: {
          message: `Writing to this path requires confirmation per ${askRule.source} rule: ${inputPath}`,
          attribution: { type: 'rule', rule: askRule },
          decisionPoint: 'fs_write.rule.ask',
        },
        suggestions: generateWriteSuggestions(inputPath, context, cwd),
      };
    }
  }

  // 5. Check allow rules (before the boundary check: an explicit edit-allow
  // rule grants the write even for paths outside the workspace).
  // 5. allow ルールをチェック（境界チェックより前: 明示的な edit の allow ルールは、
  // ワークスペース外のパスであっても書き込みを許可する）。
  for (const p of pathsToCheck) {
    const allowRule = matchingRuleForInput(p, context, 'edit', 'allow', cwd);
    if (allowRule) {
      return {
        kind: 'allow',
        extra: { decisionPoint: 'fs_write.rule.allow' },
      };
    }
  }

  // 6. Path boundary check (mode-agnostic). Intrinsic path danger is already
  // handled at step 3 (checkPathSafetyForAutoEdit); this step decides ONLY the
  // workspace-scope question. Placed LAST so deny/ask/allow rules take
  // precedence. The check does NOT decide by mode —
  // it reports the blocked path and the mode decides.
  //
  // 日本語
  // 6. パス境界チェック（モードに依存しない）。パスそのものの危険性は手順 3（checkPathSafetyForAutoEdit）で
  // 処理済みで、この手順は「ワークスペースの範囲内か」だけを判断する。deny/ask/allow ルールが優先されるよう
  // 最後に置く。このチェックはモードで判断しない — ブロックされたパスを報告し、判断はモードに任せる。
  const allPathsInWorkDir = pathsToCheck.every((p) =>
    pathInAllowedWorkingPath(p, context, cwd),
  );
  if (!allPathsInWorkDir) {
    // Symlink traversal: original in working dir, resolved outside → ask.
    // シンボリックリンクによるトラバーサル: 元のパスは作業ディレクトリ内、解決後は外 → ask。
    if (
      pathsToCheck.length > 1 &&
      pathInAllowedWorkingPath(pathsToCheck[0], context, cwd) &&
      !pathInAllowedWorkingPath(pathsToCheck[1], context, cwd)
    ) {
      return {
        kind: 'ask',
        reason: {
          message: `This path is a symlink that resolves outside the working directory: ${inputPath} → ${pathsToCheck[1]}`,
          attribution: {
            type: 'other',
            reason: 'Symlink resolves outside working directory',
          },
          decisionPoint: 'fs_write.symlink_escape.ask',
        },
        suggestions: generateWriteSuggestions(inputPath, context, cwd),
      };
    }

    // Outside the workspace boundary — ask with blockedPath for ALL modes.
    // ワークスペース境界の外 — すべてのモードで blockedPath 付きの ask を返す。
    return {
      kind: 'ask',
      reason: {
        message: `Writing to paths outside the workspace requires confirmation: ${inputPath}`,
        attribution: {
          type: 'other',
          reason: 'Path is outside workspace boundary',
        },
        decisionPoint: 'fs_write.outside_workspace.ask',
        blockedPath: inputPath,
      },
      suggestions: generateWriteSuggestions(inputPath, context, cwd),
    };
  }

  // 7. Default to ask. This ask only says nobody vouched for the write, so a
  //    tool-level allow for the writing tool itself (--allowed-tools Write /
  //    permissions.allow Write) fills it. A shell command that redirects is
  //    judged under Bash: its allow must not stand in for the file-write grant.
  //    Safety, workspace-boundary and explicit ask-rule findings above keep
  //    their own attribution and stay unfillable.
  //
  // 日本語
  // 7. 既定は ask。この ask は「誰もこの書き込みを保証していない」と言っているだけなので、
  //    書き込みツール自身へのツール単位の allow（--allowed-tools Write / permissions.allow Write）で埋められる。
  //    リダイレクトするシェルコマンドは Bash として判定されるので、その allow をファイル書き込みの許可の
  //    代わりにしてはならない。上の安全性・ワークスペース境界・明示的な ask ルールによる判定は、
  //    それぞれ独自の帰属（attribution）を持ち、埋められない（fillable にならない）。
  // 【補足】fillableByAllow: true は「ツール単位の allow ルールがあれば ask を allow に昇格してよい」という印。
  const writeToolVouched =
    context.toolName === WRITE_FILE_TOOL_NAME ||
    context.toolName === EDIT_TOOL_NAME ||
    context.toolName === NOTEBOOK_EDIT_TOOL_NAME;
  return {
    kind: 'ask',
    reason: {
      message: `Allow writing to ${inputPath}?`,
      attribution: { type: 'other', reason: 'No rule covers this write' },
      decisionPoint: 'fs_write.default.ask',
    },
    suggestions: generateWriteSuggestions(inputPath, context, cwd),
    extra: writeToolVouched ? { fillableByAllow: true } : {},
  };
}

// ============================================================================
// Suggestion Generation
// 提案（suggestion）の生成
// ============================================================================

/**
 * Generates permission suggestions for a read permission dialog.
 *
 * 日本語
 * 読み取り権限ダイアログ用の権限提案を生成する。
 * 【補足】確認ダイアログの「今後このディレクトリの読み取りを許可する」のような選択肢の元になる。
 * 対象がディレクトリならそのディレクトリ、ファイルや存在しないパスなら親ディレクトリを提案する
 * （シンボリックリンクならリンク先の実パス基準）。
 */
function generateReadSuggestions(
  filePath: string,
  cwd: string,
): PermissionUpdate[] {
  const suggestions: PermissionUpdate[] = [];

  const pathsToCheck = getPathsForPermissionCheck(filePath, cwd);
  const expandedPath = toPosixPath(pathsToCheck[pathsToCheck.length - 1]);
  let suggestionPath = posix.dirname(expandedPath);
  try {
    const stat = lstatSync(expandedPath);
    if (stat.isDirectory()) {
      suggestionPath = expandedPath;
    } else if (stat.isSymbolicLink()) {
      const realPath = toPosixPath(resolveToRealPath(expandedPath));
      suggestionPath = lstatSync(realPath).isDirectory()
        ? realPath
        : posix.dirname(realPath);
    }
  } catch {
    if (expandedPath.endsWith('/')) {
      suggestionPath = expandedPath.replace(/\/+$/, '');
    }
  }

  // Suggest allowing reads of the target directory, or the containing
  // directory when the target is a file or does not exist.
  // 対象ディレクトリ、または対象がファイルか存在しない場合はそれを含むディレクトリの読み取り許可を提案する。
  const dirPath = suggestionPath;
  const suggestion = createReadRuleSuggestion(dirPath);
  if (suggestion) {
    suggestions.push(suggestion);
  }

  return suggestions;
}

/**
 * Generates permission suggestions for a write permission dialog.
 *
 * 日本語
 * 書き込み権限ダイアログ用の権限提案を生成する。
 */
function generateWriteSuggestions(
  filePath: string,
  context: PathPermissionContext,
  cwd: string,
): PermissionUpdate[] {
  const suggestions: PermissionUpdate[] = [];

  const expandedPath = expandPath(filePath, cwd);
  const inWorkingDir = pathInAllowedWorkingPath(expandedPath, context, cwd);

  // If outside working dir, also suggest adding the directory so that
  // acceptEdits mode covers this path (it only auto-allows within working dirs).
  // 作業ディレクトリ外なら、そのディレクトリを（作業ディレクトリとして）追加する提案もする。
  // acceptEdits モードがこのパスもカバーできるようにするため（acceptEdits は作業ディレクトリ内しか自動許可しない）。
  if (!inWorkingDir) {
    // 授权目录会交给宿主做文件操作，必须先转回原生路径，再判断目录或取父目录。
    // 許可したディレクトリはホスト側のファイル操作に渡されるので、先に OS ネイティブのパスへ戻してから、
    // ディレクトリかどうかの判定や親ディレクトリの取得を行わなければならない。
    let dirPath = dirname(expandedPath);
    try {
      if (statSync(expandedPath).isDirectory()) dirPath = expandedPath;
    } catch {
      // 文件尚未创建或无法读取时，建议授权其父目录。
      // ファイルがまだ作成されていない、または読めない場合は、その親ディレクトリの許可を提案する。
    }
    if (dirPath !== '/') {
      const directories = [dirPath];
      try {
        const realPath = resolveToRealPath(dirPath);
        if (realPath !== dirPath) directories.push(realPath);
      } catch {
        // 无法解析符号链接时，仍保留用户输入对应的原生目录。
        // シンボリックリンクを解決できなくても、ユーザー入力に対応するネイティブのディレクトリは残す。
      }
      suggestions.push({
        type: 'addDirectories',
        destination: 'session',
        directories,
      });
    }
  }

  return suggestions;
}

// ============================================================================
// File Read Ignore Patterns (for UI filtering)
// ファイル読み取りの無視パターン（UI でのフィルタリング用）
// ============================================================================

/**
 * Collects all deny patterns for file read operations.
 * Used to filter out denied files from directory listings and search results.
 *
 *
 * 日本語
 * ファイル読み取り操作に対する deny パターンをすべて集める。
 * ディレクトリ一覧や検索結果から、拒否されたファイルを除外するために使う。
 *
 * @returns Map from root path (or null) to pattern strings （ルートパス（または null）→ パターン文字列の配列 の Map）
 */
export function getFileReadIgnorePatterns(
  context: PathPermissionContext,
  cwd: string,
): Map<string | null, string[]> {
  const patternsByRoot = getPatternsByRoot(context, 'read', 'deny', cwd);
  const result = new Map<string | null, string[]>();

  for (const [root, patternMap] of patternsByRoot) {
    const patterns: string[] = [];
    for (const pattern of patternMap.keys()) {
      patterns.push(pattern);
    }
    if (patterns.length > 0) {
      result.set(root, patterns);
    }
  }

  return result;
}
