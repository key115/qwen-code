/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import * as crypto from 'node:crypto';
import type { Config } from '../config/config.js';
import { isNodeError } from './errors.js';

// 【補足】このファイルの役割: パス操作の汎用ユーティリティ集。主な機能は次のとおり。
// - ホームディレクトリの `~` 表記との相互変換（tildeifyPath / expandHomeDir）
// - 表示用のパス短縮（shortenPath）、相対パス化（makeRelative）
// - シェル向けのエスケープ/アンエスケープ（escapePath / unescapePath）
// - プロジェクトごとのハッシュ・一時ディレクトリ名の生成
// - ツール引数のパス検証（validatePath / resolvePath）や部分パス判定（isSubpath）
// ファイル操作系ツール（packages/core/src/tools/*.ts）、Config（config/config.ts）、CLI の UI 表示など
// 非常に多くの箇所から import される基盤モジュール。

// 【補足】ユーザー設定やセッションデータを置くディレクトリ名（~/.qwen および <project>/.qwen）。
export const QWEN_DIR = '.qwen';
export const GOOGLE_ACCOUNTS_FILENAME = 'google_accounts.json';

/**
 * Cache for `validatePath`'s isDirectory check. Only positive results are
 * cached — ENOENT and other errors fall through every time so a freshly
 * created file is picked up immediately. Same path validated by back-to-back
 * tool calls (very common: model reads several files in one dir) used to
 * cost one syscall each.
 *
 * **Known tradeoff:** if a path is deleted and recreated as a different
 * type (dir→file or file→dir) within the same process, the cache returns
 * the stale type. The downstream tool will then hit a meaningful error
 * (e.g., "not a directory") instead of a clean "does not exist", but no
 * files are corrupted. This is rare enough in model-driven workflows that
 * we accept the staleness for the common-case perf win.
 *
 * 日本語
 * `validatePath` の isDirectory 判定用キャッシュ。肯定的な結果だけをキャッシュする —
 * ENOENT などのエラーは毎回素通しにするので、新しく作られたファイルは即座に認識される。
 * 連続するツール呼び出しで同じパスが検証されること（非常によくある: モデルが同じディレクトリの
 * 複数ファイルを読む）は、以前はそのたびにシステムコール 1 回ずつのコストがかかっていた。
 *
 * **既知のトレードオフ:** 同じプロセス内でパスが削除され、別の種類（ディレクトリ→ファイル、または
 * ファイル→ディレクトリ）として再作成されると、キャッシュは古い種類を返す。その場合、後段のツールは
 * 素直な「存在しない」ではなく意味のあるエラー（例: "not a directory"）に当たるが、ファイルが
 * 壊れることはない。モデル主導のワークフローではこれは十分まれなので、よくあるケースの性能向上のために
 * この古さを許容している。
 */
const isDirectoryCache = new Map<string, boolean>();
// 【補足】キャッシュの最大件数。上限に達したら最も古いエントリを 1 件削除する（Map は挿入順を保持するので
// keys() の先頭が最古＝簡易的な FIFO 方式）。無制限に増えてメモリを圧迫しないため。
const VALIDATE_PATH_CACHE_MAX = 1024;

/**
 * Test-only: clear the validatePath stat cache. Module-level state would
 * otherwise leak across vitest cases — `beforeEach(() => _resetValidatePathCacheForTest())`.
 *
 * 日本語
 * テスト専用: validatePath の stat キャッシュをクリアする。そうしないとモジュールレベルの状態が
 * vitest のテストケース間で漏れてしまう — `beforeEach(() => _resetValidatePathCacheForTest())` のように使う。
 */
export function _resetValidatePathCacheForTest(): void {
  isDirectoryCache.clear();
}

/**
 * Special characters that need to be escaped in file paths for shell compatibility.
 * Includes: spaces, parentheses, brackets, braces, semicolons, ampersands, pipes,
 * asterisks, question marks, dollar signs, backticks, quotes, hash, and other shell metacharacters.
 *
 * 日本語
 * シェル互換のためにファイルパス中でエスケープが必要な特殊文字。
 * 空白、丸括弧、角括弧、波括弧、セミコロン、アンパサンド、パイプ、アスタリスク、疑問符、ドル記号、
 * バッククォート、引用符、ハッシュ、その他のシェルメタ文字を含む。
 */
export const SHELL_SPECIAL_CHARS = /[ \t()[\]{};|*?$`'"#&<>!~,]/;

// Single shared list of path-argument keys used across file tools.
// file_path (Edit, ReadFile, WriteFile), path (Glob, Grep, Ls, RipGrep),
// filePath (Lsp), notebook_path.
// ファイル系ツール全体で使う、パス引数のキー名の唯一の共有リスト。
// file_path（Edit, ReadFile, WriteFile）、path（Glob, Grep, Ls, RipGrep）、filePath（Lsp）、notebook_path。
export const PATH_ARG_KEYS = [
  'file_path',
  'path',
  'filePath',
  'notebook_path',
] as const;

/** Compiled regex for unescapePath — hoisted to avoid re-compilation per call. （unescapePath 用のコンパイル済み正規表現 — 呼び出しごとの再コンパイルを避けるためモジュール先頭に置いている。） */
// 【補足】SHELL_SPECIAL_CHARS の文字クラス `[...]` の中身を取り出し、「バックスラッシュ + 特殊文字」に
// 一致する正規表現を作る。`(() => {...})()` は即時実行関数（IIFE）で、初期化処理を 1 回だけ行う。
const UNESCAPE_REGEX = (() => {
  const inner = SHELL_SPECIAL_CHARS.source.slice(1, -1);
  return new RegExp(`\\\\([${inner}])`, 'g');
})();

/**
 * Replaces the home directory with a tilde.
 * @param filePath - The path to tildeify.
 * @param homeOverride - Optional home directory override for callers that
 * track home themselves (e.g. memory discovery resolves it at load time so
 * display and discovery agree).
 * @returns The tildeified path.
 *
 * 日本語
 * ホームディレクトリ部分をチルダ（~）に置き換える（表示用）。
 * @param filePath - チルダ化するパス。
 * @param homeOverride - ホームディレクトリを自前で管理している呼び出し元向けの上書き値（任意）
 *   （例: メモリ探索は読み込み時にホームを解決するので、表示と探索の結果を一致させるために渡す）。
 * @returns チルダ化したパス。ホーム配下でなければ元のパスをそのまま返す。
 */
export function tildeifyPath(filePath: string, homeOverride?: string): string {
  const rawHomeDir = homeOverride ?? os.homedir();
  if (!rawHomeDir) {
    return filePath;
  }

  const homeDir = path.normalize(rawHomeDir);
  const normalizedPath = path.normalize(filePath);
  if (normalizedPath === homeDir) {
    return '~';
  }
  if (normalizedPath.startsWith(`${homeDir}${path.sep}`)) {
    return normalizedPath.replace(homeDir, '~');
  }
  return filePath;
}

/**
 * Expands tilde (~) to the full home directory path.
 * Supports both POSIX-style ~/ and Windows-style ~\ home-relative paths.
 * @param p - The path to expand.
 * @returns The expanded path.
 *
 * 日本語
 * チルダ（~）をホームディレクトリのフルパスに展開する。
 * POSIX 形式の ~/ と Windows 形式の ~\ の両方のホーム相対パスに対応する。
 * @param p - 展開するパス。
 * @returns 展開後のパス。末尾の区切り文字は保持する。
 */
function expandTilde(p: string): string {
  if (!p) {
    return '';
  }
  if (p === '~') {
    return os.homedir();
  }
  if (p === '~/' || p === '~\\') {
    return os.homedir() + path.sep;
  }
  if (p.startsWith('~/')) {
    return path.join(os.homedir(), p.substring(2));
  }
  if (p.startsWith('~\\')) {
    const rest = p.substring(2);
    const hasTrailingSep = rest.endsWith('/') || rest.endsWith('\\');
    const expandedPath = path.join(
      os.homedir(),
      ...rest.split(/[/\\]+/).filter(Boolean),
    );
    return hasTrailingSep ? expandedPath + path.sep : expandedPath;
  }
  return p;
}

/**
 * Expands tilde (~) and Windows-style %userprofile% to the full home directory path.
 * @param p - The path to expand.
 * @returns The expanded path.
 *
 * 日本語
 * チルダ（~）と Windows 形式の %userprofile% をホームディレクトリのフルパスに展開する。
 * @param p - 展開するパス（%userprofile% は大文字小文字を区別しない）。
 * @returns 展開・正規化（path.normalize）したパス。
 */
export function expandHomeDir(p: string): string {
  if (!p) {
    return '';
  }
  const userProfilePrefix = '%userprofile%';
  const lowerPath = p.toLowerCase();
  if (lowerPath === userProfilePrefix) {
    return path.normalize(os.homedir());
  }
  if (
    lowerPath === `${userProfilePrefix}/` ||
    lowerPath === `${userProfilePrefix}\\`
  ) {
    return path.normalize(os.homedir() + path.sep);
  }
  if (
    lowerPath.startsWith(`${userProfilePrefix}/`) ||
    lowerPath.startsWith(`${userProfilePrefix}\\`)
  ) {
    const rest = p.substring(userProfilePrefix.length + 1);
    const hasTrailingSep = rest.endsWith('/') || rest.endsWith('\\');
    const expandedPath = path.join(
      os.homedir(),
      ...rest.split(/[/\\]+/).filter(Boolean),
    );
    return path.normalize(
      hasTrailingSep ? expandedPath + path.sep : expandedPath,
    );
  }
  if (lowerPath.startsWith(userProfilePrefix)) {
    return path.normalize(os.homedir() + p.substring(userProfilePrefix.length));
  }
  return path.normalize(expandTilde(p));
}

/**
 * Shortens a path string if it exceeds maxLen, prioritizing the start and end segments.
 * Shows root + first segment + "..." + end segments when middle segments are omitted.
 * Example: /path/to/a/very/long/file.txt -> /path/.../long/file.txt
 *
 * 日本語
 * パス文字列が maxLen を超える場合に、先頭と末尾のセグメントを優先して短縮する。
 * 中間のセグメントを省略するときは「ルート + 最初のセグメント + "..." + 末尾のセグメント群」を表示する。
 * 例: /path/to/a/very/long/file.txt -> /path/.../long/file.txt
 * 【補足】主に UI 表示（ツール実行結果のヘッダーなど）で使われる。
 */
export function shortenPath(filePath: string, maxLen: number = 80): string {
  if (filePath.length <= maxLen) {
    return filePath;
  }

  const separator = path.sep;
  const ellipsis = '...';

  // Simple fallback for very short maxLen
  // maxLen が非常に短い場合の単純なフォールバック（先頭を切り出して "..." を付ける）。
  if (maxLen < 10) {
    return filePath.substring(0, maxLen - 3) + ellipsis;
  }

  const parsedPath = path.parse(filePath);
  const root = parsedPath.root;
  const relativePath = filePath.substring(root.length);
  const segments = relativePath.split(separator).filter((s) => s !== '');

  // Handle edge cases: no segments or single segment
  // 境界ケースを処理する: セグメントが 0 個、または 1 個の場合。
  if (segments.length === 0) {
    return root.length <= maxLen
      ? root
      : root.substring(0, maxLen - 3) + ellipsis;
  }

  if (segments.length === 1) {
    const full = root + segments[0];
    if (full.length <= maxLen) {
      return full;
    }
    const keepLen = Math.floor((maxLen - 3) / 2);
    const start = full.substring(0, keepLen);
    const end = full.substring(full.length - keepLen);
    return `${start}${ellipsis}${end}`;
  }

  // For 2+ segments: build from start and end, insert "..." if there's a gap
  // セグメントが 2 個以上: 先頭と末尾から組み立て、間に隙間があれば "..." を挿入する。
  const startPart = root + segments[0]; // Always include root and first segment （ルートと最初のセグメントは常に含める）

  // Collect segments from the end, working backwards
  // 末尾側から逆順にセグメントを集める。
  const endSegments: string[] = [];

  for (let i = segments.length - 1; i >= 1; i--) {
    const segment = segments[i];

    // Calculate what the total would be if we add this segment
    // このセグメントを追加した場合の全体の長さを計算する。
    const endPart = [segment, ...endSegments].join(separator);
    const needsEllipsis = i > 1; // If we're not at segment[1], there's a gap （segment[1] に達していなければ間に隙間がある）

    let candidateResult: string;
    if (needsEllipsis) {
      candidateResult = startPart + separator + ellipsis + separator + endPart;
    } else {
      candidateResult = startPart + separator + endPart;
    }

    if (candidateResult.length <= maxLen) {
      endSegments.unshift(segment);

      // If we've reached segment[1], we have all segments - return immediately
      // segment[1] まで到達したら全セグメントが収まったので、すぐに返す。
      if (i === 1) {
        return candidateResult;
      }
    } else {
      break; // Can't add more segments （これ以上セグメントを追加できない）
    }
  }

  // Build final result
  // 最終結果を組み立てる。
  if (endSegments.length === 0) {
    // Couldn't fit any end segments - use simple truncation
    // 末尾セグメントが 1 つも収まらなかった — 単純な中央省略を使う。
    const keepLen = Math.floor((maxLen - 3) / 2);
    const start = filePath.substring(0, keepLen);
    const end = filePath.substring(filePath.length - keepLen);
    return `${start}${ellipsis}${end}`;
  }

  // We have some end segments but not all - there's a gap, insert ellipsis
  // 末尾セグメントの一部は収まったが全部ではない — 隙間があるので "..." を挿入する。
  return (
    startPart + separator + ellipsis + separator + endSegments.join(separator)
  );
}

/**
 * Calculates the relative path from a root directory to a target path.
 * Ensures both paths are resolved before calculating.
 * Returns '.' if the target path is the same as the root directory.
 *
 * @param targetPath The absolute or relative path to make relative.
 * @param rootDirectory The absolute path of the directory to make the target path relative to.
 * @returns The relative path from rootDirectory to targetPath.
 *
 * 日本語
 * ルートディレクトリから対象パスへの相対パスを計算する。
 * 計算前に両方のパスを解決（絶対パス化）する。
 * 対象パスがルートディレクトリと同じなら '.' を返す。
 *
 * @param targetPath 相対化する絶対または相対パス。
 * @param rootDirectory 基準とするディレクトリの絶対パス。
 * @returns rootDirectory から targetPath への相対パス。
 *
 * 【注意: 実装との差異】@returns には相対パスとあるが、対象が rootDirectory の外にある場合は
 * 相対パス（'../..' 形式）ではなく、解決済みの絶対パスをそのまま返す（下の isSubpath 判定）。
 * formatDisplayPath はこの挙動を前提にしている。
 */
export function makeRelative(
  targetPath: string,
  rootDirectory: string,
): string {
  const resolvedTargetPath = path.resolve(targetPath);
  const resolvedRootDirectory = path.resolve(rootDirectory);

  if (!isSubpath(resolvedRootDirectory, resolvedTargetPath)) {
    return resolvedTargetPath;
  }

  const relativePath = path.relative(resolvedRootDirectory, resolvedTargetPath);

  // If the paths are the same, path.relative returns '', return '.' instead
  // 2 つのパスが同じなら path.relative は '' を返すので、代わりに '.' を返す。
  return relativePath || '.';
}

/**
 * Formats a file path for terminal display.
 *
 * - Project-internal paths render relative to `rootDirectory` (the root
 *   itself renders as '.').
 * - Paths outside the project stay absolute, with the home directory
 *   shortened to '~'.
 * - Anything longer than `maxLen` is compressed by shortenPath(), which
 *   drops middle segments rather than truncating the file name.
 *
 * Relative and '~'-prefixed inputs are resolved against `rootDirectory`
 * first, so callers can pass raw user-supplied tool params verbatim.
 *
 * @param filePath The path to format (absolute, relative, or tilde-prefixed).
 * @param rootDirectory The absolute path of the project root.
 * @param maxLen Maximum display length before middle-segment compression.
 * @returns The formatted path for display.
 *
 * 日本語
 * ファイルパスを端末表示用に整形する。
 *
 * - プロジェクト内のパスは `rootDirectory` からの相対で表示する（ルート自身は '.'）。
 * - プロジェクト外のパスは絶対パスのままとし、ホームディレクトリ部分を '~' に短縮する。
 * - `maxLen` より長いものは shortenPath() で圧縮する。これはファイル名を切り詰めるのではなく
 *   中間のセグメントを省略する。
 *
 * 相対パスや '~' で始まる入力は最初に `rootDirectory` を基準に解決するので、呼び出し側は
 * ユーザーが与えたツール引数をそのまま渡せる。
 *
 * @param filePath 整形するパス（絶対、相対、またはチルダ始まり）。
 * @param rootDirectory プロジェクトルートの絶対パス。
 * @param maxLen 中間セグメントの圧縮を行う前の最大表示長。
 * @returns 表示用に整形したパス。
 * 【補足】主な呼び出し元: packages/core/src/tools/glob.ts・grep.ts・ripGrep.ts（ツール呼び出しの説明文）。
 */
export function formatDisplayPath(
  filePath: string,
  rootDirectory: string,
  maxLen: number = 80,
): string {
  const resolved = resolvePath(rootDirectory, filePath);
  const relative = makeRelative(resolved, rootDirectory);
  // makeRelative returns the resolved absolute path when the target is
  // outside rootDirectory — only then does the home-dir shorthand apply.
  // makeRelative は対象が rootDirectory の外にあると解決済みの絶対パスを返す — その場合にだけ
  // ホームディレクトリの '~' 短縮を適用する。
  const display = path.isAbsolute(relative) ? tildeifyPath(relative) : relative;
  return shortenPath(display, maxLen);
}

/**
 * Escapes special characters in a file path like macOS terminal does.
 * Escapes: spaces, parentheses, brackets, braces, semicolons, ampersands, pipes,
 * asterisks, question marks, dollar signs, backticks, quotes, hash, and other shell metacharacters.
 *
 * 日本語
 * macOS のターミナルと同じように、ファイルパス中の特殊文字をエスケープする。
 * エスケープ対象: 空白、丸括弧、角括弧、波括弧、セミコロン、アンパサンド、パイプ、アスタリスク、
 * 疑問符、ドル記号、バッククォート、引用符、ハッシュ、その他のシェルメタ文字。
 * 【補足】例: `/My Docs/a(1).txt` → `/My\ Docs/a\(1\).txt`。ドラッグ＆ドロップしたパスや @ 参照の表示に使われる。
 */
export function escapePath(filePath: string): string {
  let result = '';
  for (let i = 0; i < filePath.length; i++) {
    const char = filePath[i];

    // Count consecutive backslashes before this character
    // この文字の直前に連続するバックスラッシュの数を数える。
    let backslashCount = 0;
    for (let j = i - 1; j >= 0 && filePath[j] === '\\'; j--) {
      backslashCount++;
    }

    // Character is already escaped if there's an odd number of backslashes before it
    // 直前のバックスラッシュが奇数個なら、この文字は既にエスケープ済み。
    const isAlreadyEscaped = backslashCount % 2 === 1;

    // Only escape if not already escaped
    // まだエスケープされていない場合のみエスケープする（二重エスケープ防止）。
    if (!isAlreadyEscaped && SHELL_SPECIAL_CHARS.test(char)) {
      result += '\\' + char;
    } else {
      result += char;
    }
  }
  return result;
}

/**
 * Removes backslash escaping from the shared SHELL_SPECIAL_CHARS set, on any
 * platform. Unlike unescapePath this does not skip win32, for callers that
 * receive escaped tokens (e.g. session mentions) which must be normalized
 * regardless of OS. Kept as the single source of truth for the escape set so
 * platform-specific unescapers cannot drift from it.
 *
 * 日本語
 * 共有の SHELL_SPECIAL_CHARS 集合に対するバックスラッシュエスケープを、どのプラットフォームでも除去する。
 * unescapePath と異なり win32 でもスキップしない。OS に関係なく正規化が必要なエスケープ済みトークン
 * （例: セッションメンション）を受け取る呼び出し元向け。エスケープ対象集合の唯一の情報源として保ち、
 * プラットフォーム別のアンエスケープ処理がそこからずれないようにしている。
 * 【補足】呼び出し元: packages/cli/src/ui/hooks/session-mention-ref.ts。
 */
export function unescapeShellSpecials(value: string): string {
  return value.replace(UNESCAPE_REGEX, '$1');
}

/**
 * Unescapes special characters in a file path.
 * Removes backslash escaping from shell metacharacters.
 *
 * On Windows, backslashes are path separators, not shell escape characters
 * (PowerShell uses backtick, cmd.exe uses caret). Skipping unescaping on
 * win32 avoids corrupting valid absolute paths like C:\(v2)\file.txt.
 *
 * 日本語
 * ファイルパス中の特殊文字のエスケープを解除する。
 * シェルメタ文字に付いたバックスラッシュを取り除く。
 *
 * Windows ではバックスラッシュはパス区切り文字であり、シェルのエスケープ文字ではない
 * （PowerShell はバッククォート、cmd.exe はキャレットを使う）。win32 でアンエスケープを
 * スキップすることで、C:\(v2)\file.txt のような正当な絶対パスを壊さずに済む。
 */
export function unescapePath(filePath: string): string {
  if (os.platform() === 'win32') {
    return filePath;
  }
  return unescapeShellSpecials(filePath);
}

/**
 * Generates a unique hash for a project based on its root path.
 * On Windows, paths are case-insensitive, so we normalize to lowercase
 * to ensure the same physical path always produces the same hash.
 * @param projectRoot The absolute path to the project's root directory.
 * @returns A SHA256 hash of the project root path.
 *
 * 日本語
 * プロジェクトのルートパスから一意なハッシュを生成する。
 * Windows ではパスの大文字小文字が区別されないので、同じ物理パスが常に同じハッシュになるよう小文字に正規化する。
 * @param projectRoot プロジェクトのルートディレクトリの絶対パス。
 * @returns プロジェクトルートパスの SHA256 ハッシュ（16 進文字列）。
 * 【補足】~/.qwen 配下にプロジェクトごとのデータを分けて保存するキーとして使われる
 * （例: config/storage.ts の一時ディレクトリ・監査ログ、services/sessionService.ts のセッション記録の照合）。
 */
export function getProjectHash(projectRoot: string): string {
  // On Windows, normalize path to lowercase for case-insensitive matching
  // Windows では大文字小文字を区別しない比較のためにパスを小文字に正規化する。
  const normalizedPath =
    os.platform() === 'win32' ? projectRoot.toLowerCase() : projectRoot;
  return crypto.createHash('sha256').update(normalizedPath).digest('hex');
}

/**
 * Sanitizes a directory path to create a safe project ID.
 *
 * - On Windows: normalizes to lowercase for case-insensitive matching
 * - Replaces all non-alphanumeric characters with hyphens
 *
 * This is used for:
 * - Creating project-specific directories
 * - Generating session IDs for debug logging during startup
 *
 * @param cwd - The directory path to sanitize
 * @returns A sanitized string safe for use as a project identifier
 *
 * 日本語
 * ディレクトリパスを無害化し、安全なプロジェクト ID を作る。
 *
 * - Windows では大文字小文字を区別しない比較のために小文字へ正規化する
 * - 英数字以外の文字をすべてハイフンに置き換える
 *
 * 用途:
 * - プロジェクト固有のディレクトリの作成
 * - 起動時のデバッグログ用セッション ID の生成
 *
 * @param cwd - 無害化するディレクトリパス
 * @returns プロジェクト識別子として安全に使える文字列（例: /home/a/proj → -home-a-proj）
 */
export function sanitizeCwd(cwd: string): string {
  // On Windows, normalize to lowercase for case-insensitive matching
  // Windows では大文字小文字を区別しない比較のために小文字へ正規化する。
  const normalizedCwd = os.platform() === 'win32' ? cwd.toLowerCase() : cwd;
  return normalizedCwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * Checks if a path is a subpath of another path.
 * @param parentPath The parent path.
 * @param childPath The child path.
 * @returns True if childPath is a subpath of parentPath, false otherwise.
 *
 * 日本語
 * あるパスが別のパスの配下（サブパス）かどうかを判定する。
 * @param parentPath 親パス。
 * @param childPath 子パス。
 * @returns childPath が parentPath の配下なら true、そうでなければ false（同一パスも true）。
 * 【補足】文字列の前方一致ではなく path.relative で判定するので、`/a/bc` が `/a/b` の配下と誤判定されない。
 * ただしシンボリックリンクは解決しない（字句的な判定）。リンクを考慮する場合は realpathNearestExisting と併用する。
 */
export function isSubpath(parentPath: string, childPath: string): boolean {
  const isWindows = os.platform() === 'win32';
  const pathModule = isWindows ? path.win32 : path;

  // On Windows, path.relative is case-insensitive. On POSIX, it's case-sensitive.
  // Windows では path.relative は大文字小文字を区別しない。POSIX では区別する。
  const relative = pathModule.relative(parentPath, childPath);

  return (
    !relative.startsWith(`..${pathModule.sep}`) &&
    relative !== '..' &&
    !pathModule.isAbsolute(relative)
  );
}

// 【補足】複数の親パスのいずれかの配下であれば true（マルチディレクトリのワークスペース判定用）。
export function isSubpaths(parentPath: string[], childPath: string): boolean {
  return parentPath.some((p) => isSubpath(p, childPath));
}

/**
 * Follow a leading symlink chain at `inputPath` to its eventual target, even
 * when that target does not exist yet (a dangling link).
 *
 * Security-load-bearing: `fs.existsSync` follows links and reports a dangling
 * symlink as "missing". Relying on it lets an attacker pre-place
 * `decoy -> /outside/secret` (target absent) so the path classifies OUTSIDE the
 * allowed root — while the real operation follows the link INTO it. lstat/readlink
 * (no-follow) resolve the link target so classification matches where the bytes
 * actually come from or land.
 *
 * 日本語
 * `inputPath` の末端にあるシンボリックリンクの連鎖を、最終的なリンク先まで辿る。リンク先がまだ
 * 存在しない場合（ぶら下がりリンク: dangling link）でも辿る。
 *
 * セキュリティ上重要: `fs.existsSync` はリンクを辿るので、ぶら下がりシンボリックリンクを「存在しない」と
 * 報告する。それに頼ると、攻撃者が `decoy -> /outside/secret`（リンク先は不在）を事前に置くことで、
 * パスは許可ルートの「外」と分類される一方、実際の操作はリンクを辿ってその「中」に入ってしまう。
 * lstat/readlink（リンクを辿らない）でリンク先を解決すれば、分類が実際にバイトが読まれる・書かれる場所と一致する。
 */
function resolveLeafSymlink(inputPath: string): string {
  const maxHops = 40; // POSIX SYMLOOP_MAX （POSIX のシンボリックリンク辿り上限。循環リンクでの無限ループ防止）
  let current = path.resolve(inputPath);
  for (let i = 0; i < maxHops; i++) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return current; // missing or unreadable — nothing left to follow （存在しない/読めない — これ以上辿るものがない）
    }
    if (!stat.isSymbolicLink()) {
      return current;
    }
    const target = fs.readlinkSync(current);
    if (path.isAbsolute(target)) {
      current = target;
    } else {
      // Resolve relative targets against the link's real parent so an
      // intermediate directory symlink can't mis-resolve the target.
      // 相対リンク先はリンクの実際の親ディレクトリを基準に解決し、途中のディレクトリがシンボリック
      // リンクであってもリンク先を誤って解決しないようにする。
      let parent: string;
      try {
        parent = fs.realpathSync(path.dirname(current));
      } catch {
        parent = path.dirname(current);
      }
      current = path.resolve(parent, target);
    }
  }
  return current; // chain too deep — caller still range-checks the result （連鎖が深すぎる — 呼び出し側が結果の範囲チェックを行う）
}

/**
 * Canonicalize `inputPath` as far as the filesystem allows: resolve symlinks
 * across the existing prefix, then re-append the segments that do not exist
 * yet. Never throws — an unresolvable path degrades to its lexical form.
 *
 * Callers deciding containment must canonicalize the root the same way unless
 * that root is partly derived from repo-tracked contents, in which case
 * resolving it would let a checked-in symlink relocate the boundary.
 *
 * 日本語
 * ファイルシステムが許す限り `inputPath` を正規化（canonicalize）する: 存在する接頭辞部分については
 * シンボリックリンクを解決し、まだ存在しないセグメントを後ろに付け直す。例外は決して投げない —
 * 解決できないパスは字句的な形に縮退する。
 *
 * 包含関係（ルート配下かどうか）を判定する呼び出し元は、ルートも同じ方法で正規化しなければならない。
 * ただし、そのルートが部分的にリポジトリ管理下の内容から導出される場合は例外で、それを解決すると
 * コミットされたシンボリックリンクによって境界を移動されてしまう。
 *
 * 【補足】処理手順（例: /proj/link/new/file.txt で /proj/link → /real/dir、new 以下が未作成の場合）:
 * 1. 末端のシンボリックリンクを resolveLeafSymlink で辿る。
 * 2. 存在するところまで親方向へ遡り、存在しない部分（new, file.txt）を missingSegments に積む。
 * 3. 存在する部分を realpath で解決し（/real/dir）、missingSegments を再結合（/real/dir/new/file.txt）。
 * 主な呼び出し元: packages/core/src/tools/file-read-permission.ts、permissions/rule-parser.ts、
 * sandbox/sandbox-execution.ts（パスが許可範囲内かの判定）。
 */
export function realpathNearestExisting(inputPath: string): string {
  // Resolve a leading (possibly dangling) symlink first so a dangling link into
  // an allowed root is classified by its target, not treated as a missing file.
  // まず先頭の（ぶら下がりの可能性がある）シンボリックリンクを解決し、許可ルート内を指すぶら下がりリンクが
  // 存在しないファイルとして扱われるのではなく、リンク先によって分類されるようにする。
  const resolved = resolveLeafSymlink(inputPath);
  const missingSegments: string[] = [];
  let current = resolved;

  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      return resolved;
    }
    missingSegments.unshift(path.basename(current));
    current = parent;
  }

  try {
    // 【補足】realpathSync.native は OS ネイティブの realpath を使う実装。存在しない環境では通常版に
    // フォールバックする（`??` は左辺が null/undefined のときだけ右辺を使う）。
    const realpath = fs.realpathSync.native ?? fs.realpathSync;
    return path.join(realpath(current), ...missingSegments);
  } catch {
    return resolved;
  }
}

// 【補足】resolveLeafSymlink の非同期版（ロジックは同一）。同期 I/O でイベントループを塞がないために存在する。
async function resolveLeafSymlinkAsync(inputPath: string): Promise<string> {
  const maxHops = 40; // POSIX SYMLOOP_MAX （POSIX のシンボリックリンク辿り上限）
  let current = path.resolve(inputPath);
  for (let i = 0; i < maxHops; i++) {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(current);
    } catch {
      return current; // missing or unreadable — nothing left to follow （存在しない/読めない — これ以上辿るものがない）
    }
    if (!stat.isSymbolicLink()) {
      return current;
    }
    const target = await fs.promises.readlink(current);
    if (path.isAbsolute(target)) {
      current = target;
    } else {
      let parent: string;
      try {
        parent = await fs.promises.realpath(path.dirname(current));
      } catch {
        parent = path.dirname(current);
      }
      current = path.resolve(parent, target);
    }
  }
  return current; // chain too deep — caller still range-checks the result （連鎖が深すぎる — 呼び出し側が結果の範囲チェックを行う）
}

/**
 * Promise-based {@link realpathNearestExisting} for callers on a shared event
 * loop (the daemon guard evaluates shell calls for every workspace/session).
 *
 * 日本語
 * 共有のイベントループ上で動く呼び出し元向けの、Promise ベース版 {@link realpathNearestExisting}
 * （デーモンのガードは、すべてのワークスペース/セッションのシェル呼び出しを評価するため、同期 I/O で
 * イベントループを止めると他のセッションまで遅延してしまう）。
 * 【補足】existsSync の代わりに fs.promises.access で存在確認する点以外は同期版と同じ手順。
 */
export async function realpathNearestExistingAsync(
  inputPath: string,
): Promise<string> {
  const resolved = await resolveLeafSymlinkAsync(inputPath);
  const missingSegments: string[] = [];
  let current = resolved;

  for (;;) {
    let exists = true;
    try {
      await fs.promises.access(current);
    } catch {
      exists = false;
    }
    if (exists) break;
    const parent = path.dirname(current);
    if (parent === current) {
      return resolved;
    }
    missingSegments.unshift(path.basename(current));
    current = parent;
  }

  try {
    return path.join(await fs.promises.realpath(current), ...missingSegments);
  } catch {
    return resolved;
  }
}

/**
 * Resolves a path with tilde (~) expansion and relative path resolution.
 * Handles tilde expansion for home directory and resolves relative paths
 * against the provided base directory or current working directory.
 *
 * @param baseDir The base directory to resolve relative paths against (defaults to current working directory)
 * @param relativePath The path to resolve (can be relative, absolute, or tilde-prefixed)
 * @returns The resolved absolute path
 *
 * 日本語
 * チルダ（~）展開と相対パス解決を行ってパスを解決する。
 * ホームディレクトリのチルダ展開を行い、相対パスは指定された基準ディレクトリ（または現在の作業ディレクトリ）を
 * 基準に解決する。
 *
 * @param baseDir 相対パスの基準ディレクトリ（既定は現在の作業ディレクトリ）
 * @param relativePath 解決するパス（相対、絶対、チルダ始まりのいずれも可）
 * @returns 解決後の絶対パス
 * 【補足】`baseDir: string | undefined = process.cwd()` は、undefined を渡した場合にも既定値が使われる
 * （JavaScript の既定引数は undefined のときに適用される）。シンボリックリンクは解決しない。
 */
export function resolvePath(
  baseDir: string | undefined = process.cwd(),
  relativePath: string,
): string {
  const expandedPath = expandTilde(relativePath);

  if (path.isAbsolute(expandedPath)) {
    return expandedPath;
  } else {
    return path.resolve(baseDir, expandedPath);
  }
}

// 【補足】validatePath / resolveAndValidatePath の検証オプション。
export interface PathValidationOptions {
  /**
   * If true, allows both files and directories. If false (default), only allows directories.
   * （true ならファイルとディレクトリの両方を許可する。false（既定）ならディレクトリのみ許可する。）
   */
  allowFiles?: boolean;

  /**
   * If true, allows paths outside the workspace boundaries.
   * The caller is responsible for adjusting permissions (e.g. 'ask') for
   * external paths.
   *
   * 日本語
   * true ならワークスペース境界の外のパスも許可する。
   * 外部パスに対する権限の調整（例: 'ask' にしてユーザーに確認する）は呼び出し側の責任である。
   */
  allowExternalPaths?: boolean;
}

/**
 * Validates that a resolved path exists within the workspace boundaries.
 *
 * @param config The configuration object containing workspace context
 * @param resolvedPath The absolute path to validate
 * @param options Validation options
 * @throws Error if the path is outside workspace boundaries, doesn't exist, or is not a directory (when allowFiles is false)
 *
 * 日本語
 * 解決済みのパスがワークスペース境界内に存在することを検証する。
 *
 * @param config ワークスペースコンテキストを保持する設定オブジェクト
 * @param resolvedPath 検証する絶対パス
 * @param options 検証オプション
 * @throws パスがワークスペース境界の外にある、存在しない、または（allowFiles が false のとき）ディレクトリでない場合に Error
 * 【補足】戻り値は無く（void）、問題があれば例外で知らせる（Java の検証メソッドと同じスタイル）。
 * ツール（glob.ts / grep.ts / ripGrep.ts）の引数検証から resolveAndValidatePath 経由で呼ばれ、
 * 例外メッセージは getErrorMessage() で文字列化されて検証エラーとして返される。
 */
export function validatePath(
  config: Config,
  resolvedPath: string,
  options: PathValidationOptions = {},
): void {
  const { allowFiles = false, allowExternalPaths = false } = options;
  const workspaceContext = config.getWorkspaceContext();
  const isWithinWorkspace =
    workspaceContext.isPathWithinWorkspace(resolvedPath);

  if (!allowExternalPaths && !isWithinWorkspace) {
    throw new Error('Path is not within workspace');
  }

  // For external paths where allowExternalPaths is true, skip filesystem checks.
  // The path may not exist locally on the current machine, and permissions for
  // external paths are handled at runtime rather than at validation time.
  // allowExternalPaths が true の外部パスについては、ファイルシステムのチェックを省略する。
  // そのパスは現在のマシンのローカルに存在しないかもしれず、外部パスの権限は検証時ではなく
  // 実行時に扱われる。
  if (allowExternalPaths && !isWithinWorkspace) {
    return;
  }

  // 【補足】キャッシュに無ければ stat し、成功した結果だけをキャッシュする（先頭の isDirectoryCache の説明参照）。
  let isDirectory = isDirectoryCache.get(resolvedPath);
  if (isDirectory === undefined) {
    try {
      isDirectory = fs.statSync(resolvedPath).isDirectory();
    } catch (error: unknown) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        throw new Error(`Path does not exist: ${resolvedPath}`);
      }
      throw error;
    }
    if (isDirectoryCache.size >= VALIDATE_PATH_CACHE_MAX) {
      const oldest = isDirectoryCache.keys().next().value;
      if (oldest !== undefined) isDirectoryCache.delete(oldest);
    }
    isDirectoryCache.set(resolvedPath, isDirectory);
  }
  if (!allowFiles && !isDirectory) {
    throw new Error(`Path is not a directory: ${resolvedPath}`);
  }
}

/**
 * Resolves a path relative to the workspace root and verifies that it exists
 * within the workspace boundaries defined in the config.
 *
 * @param config The configuration object
 * @param relativePath The relative path to resolve (optional, defaults to target directory)
 * @param options Validation options (e.g., allowFiles to permit file paths)
 *
 * 日本語
 * ワークスペースルートを基準にパスを解決し、設定で定義されたワークスペース境界内に存在することを検証する。
 *
 * @param config 設定オブジェクト
 * @param relativePath 解決する相対パス（任意。省略時はターゲットディレクトリ）
 * @param options 検証オプション（例: ファイルパスを許可する allowFiles）
 * 【補足】戻り値は解決済みの絶対パス。検証に失敗すると validatePath が例外を投げる。
 */
export function resolveAndValidatePath(
  config: Config,
  relativePath?: string,
  options: PathValidationOptions = {},
): string {
  const targetDir = config.getTargetDir();

  if (!relativePath) {
    return targetDir;
  }

  const resolvedPath = resolvePath(targetDir, relativePath);
  validatePath(config, resolvedPath, options);
  return resolvedPath;
}
