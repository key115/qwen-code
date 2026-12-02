/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import * as fsPromises from 'node:fs/promises';

// 【補足】このファイルの役割: ファイルパスを「プロジェクトルートからの相対パス（区切りは常に '/'）」に
// 変換し、条件付きルール／条件付きスキルの `paths:` グロブと照合できる形にする。
// 主な呼び出し元: packages/core/src/config/rulesDiscovery.ts（ConditionalRulesRegistry）、
// packages/core/src/skills/skill-activation.ts（SkillActivationRegistry）。
// プロジェクト外のパスは null / 空配列を返し、グロブに誤一致しないようにしている。

/**
 * Compute a project-relative, forward-slash-normalized path for matching
 * against `paths:` globs in conditional rules and conditional skills, or
 * `null` if the input falls outside the project root.
 *
 * Pure (no I/O), and parameterized over a `path` module so unit tests
 * can pin the Windows-specific `path.win32` cross-drive case (where
 * `path.relative('C:\\proj', 'D:\\elsewhere')` returns an absolute
 * string that, after normalizing backslashes, would otherwise
 * false-match a broad glob like `**\/*.ts`).
 *
 * Shared by `ConditionalRulesRegistry` and `SkillActivationRegistry`
 * so the two registries cannot drift on path validation.
 *
 * 日本語
 * 条件付きルールや条件付きスキルの `paths:` グロブと照合するための、プロジェクト相対かつ
 * スラッシュ区切りに正規化したパスを計算する。入力がプロジェクトルートの外にあれば `null` を返す。
 *
 * 純粋関数（I/O なし）であり、`path` モジュールを引数で差し替えられるようにしている。これにより
 * ユニットテストで Windows 固有の `path.win32` におけるドライブ跨ぎのケースを固定できる
 * （`path.relative('C:\\proj', 'D:\\elsewhere')` は絶対パス文字列を返し、バックスラッシュを
 * 正規化すると `**\/*.ts` のような広いグロブに誤って一致してしまう）。
 *
 * `ConditionalRulesRegistry` と `SkillActivationRegistry` で共有し、両レジストリのパス検証が
 * ずれないようにしている。
 */
// 【補足】`pathModule: typeof path = path` は「path モジュールと同じ型」の引数で、既定値は本物の path。
// Java で言えば依存性注入（DI）のための差し替え可能な引数に相当する。
export function resolveProjectRelativePath(
  filePath: string,
  projectRoot: string,
  pathModule: typeof path = path,
): string | null {
  const absolutePath = pathModule.isAbsolute(filePath)
    ? filePath
    : pathModule.resolve(projectRoot, filePath);
  const rawRelativePath = pathModule.relative(projectRoot, absolutePath);
  // 【補足】次のいずれかならプロジェクト外と判定する:
  // 1. '..' そのもの（親ディレクトリ）／'..' + 区切り文字で始まる（親方向へ出る）
  // 2. relative が絶対パスを返した（Windows で別ドライブの場合）
  if (
    rawRelativePath === '..' ||
    rawRelativePath.startsWith(`..${pathModule.sep}`) ||
    rawRelativePath.startsWith('../') ||
    pathModule.isAbsolute(rawRelativePath)
  ) {
    return null;
  }
  return rawRelativePath.replace(/\\/g, '/');
}

/**
 * Resolve project-relative paths with symlink awareness.
 *
 * When a file is accessed via a symlinked path (e.g., in a git worktree or
 * monorepo with symlinked directories), this function returns both the
 * original relative path and the realpath-resolved relative path, so that
 * glob patterns like `src/ **\/*.ts` can match either form.
 *
 * Falls back gracefully if `realpath` fails (e.g., ENOENT for non-existent
 * files or permission errors).
 *
 *
 * 日本語
 * シンボリックリンクを考慮してプロジェクト相対パスを解決する。
 *
 * シンボリックリンク経由のパスでファイルにアクセスした場合（例: git worktree や、ディレクトリを
 * シンボリックリンクしているモノレポ）、この関数は元の相対パスと realpath で解決した相対パスの
 * 両方を返す。これにより `src/ **\/*.ts` のようなグロブがどちらの形にも一致できる。
 *
 * `realpath` が失敗した場合（存在しないファイルの ENOENT や権限エラーなど）は穏当にフォールバックする。
 *
 * @param filePath - Absolute or relative path to the file being accessed.（アクセス対象ファイルの絶対または相対パス）
 * @param projectRoot - Absolute path to the project root.（プロジェクトルートの絶対パス）
 * @param realpath - Async realpath function (defaults to `fsPromises.realpath`).（非同期 realpath 関数。既定は `fsPromises.realpath`）
 * @param pathModule - Path module (defaults to `path`, parameterized for testing).（path モジュール。既定は `path`、テスト用に差し替え可能）
 * @returns Array of unique project-relative paths (1 or 2 elements).（重複のないプロジェクト相対パスの配列。要素数は 1 または 2。プロジェクト外なら空配列）
 */
export async function resolveSymlinkAwareRelativePaths(
  filePath: string,
  projectRoot: string,
  realpath: (path: string) => Promise<string> = fsPromises.realpath,
  pathModule: typeof path = path,
): Promise<string[]> {
  const originalRelative = resolveProjectRelativePath(
    filePath,
    projectRoot,
    pathModule,
  );

  // If original path is outside project root, return empty
  // 元のパスがプロジェクトルート外なら空配列を返す。
  if (originalRelative === null) {
    return [];
  }

  const results = [originalRelative];

  // Try to resolve symlinks
  // シンボリックリンクの解決を試みる。
  try {
    const absolutePath = pathModule.isAbsolute(filePath)
      ? filePath
      : pathModule.resolve(projectRoot, filePath);
    const realFilePath = await realpath(absolutePath);

    if (realFilePath !== absolutePath) {
      // Resolve projectRoot too — on macOS, os.tmpdir() returns /tmp/...
      // but realpath resolves it to /private/tmp/..., so both sides must
      // use the same canonical prefix for path.relative to work.
      // projectRoot も解決する — macOS では os.tmpdir() が /tmp/... を返すが realpath は
      // /private/tmp/... に解決するため、path.relative が正しく動くには両側が同じ正規の接頭辞を使う必要がある。
      const realProjectRoot = await realpath(projectRoot);
      const realRelative = resolveProjectRelativePath(
        realFilePath,
        realProjectRoot,
        pathModule,
      );
      if (realRelative !== null && realRelative !== originalRelative) {
        results.push(realRelative);
      }
    }
  } catch {
    // realpath failed (ENOENT, permission error, etc.) — use original only
    // realpath が失敗した（ENOENT、権限エラーなど）— 元のパスのみを使う。
  }

  return results;
}
