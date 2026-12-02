/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import ignore from 'ignore';
import { createDebugLogger } from './debugLogger.js';
import { isPathWithinRoot } from './workspaceContext.js';

// 【補足】このファイルの役割: プロジェクトルートの `.qwenignore`（および追加の ignore ファイル。既定は
// `.agentignore` / `.aiignore` で、設定 customIgnoreFiles で変更できる）を gitignore 構文で読み込み、エージェントに読ませない・検索させない
// ファイルを判定する。`.gitignore` とは独立した、AI 向けの除外リスト。
// 主な呼び出し元: packages/core/src/services/fileDiscoveryService.ts（ファイル探索時のフィルタ）、
// tools/ripGrep.ts（grep 検索の除外）、utils/filesearch/ignore.ts、services/ssh-workspace.ts。

const QWEN_IGNORE_FILE_NAME = '.qwenignore';
const debugLogger = createDebugLogger('QWEN_IGNORE');

// 【補足】`as const` を付けると、配列が readonly かつ要素がリテラル型（'.agentignore' | '.aiignore'）として
// 推論される。Java の不変リスト（List.of）＋定数に近い。
export const DEFAULT_QWEN_CUSTOM_IGNORE_FILE_NAMES = [
  '.agentignore',
  '.aiignore',
] as const;

// 【補足】ユーザー指定の追加 ignore ファイル名を検証・正規化する（前後空白除去、'\' → '/'、重複除去）。
// 不正なもの（空・絶対パス・NUL 文字・'..' を含む・.qwenignore 自身）はログを出して読み飛ばす。
// '..' や絶対パスを拒否するのは、プロジェクト外のファイルを ignore 定義として読ませないため（パストラバーサル対策）。
export function normalizeQwenCustomIgnoreFileNames(
  ignoreFileNames: readonly string[] = DEFAULT_QWEN_CUSTOM_IGNORE_FILE_NAMES,
): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();

  for (const ignoreFileName of ignoreFileNames) {
    const candidate = ignoreFileName.trim().replace(/\\/g, '/');
    const skipReason = getCustomIgnoreFileNameSkipReason(candidate);
    if (skipReason) {
      debugLogger.debug(
        `Skipping customIgnoreFiles entry "${ignoreFileName}": ${skipReason}`,
      );
      continue;
    }
    if (seen.has(candidate)) {
      debugLogger.debug(
        `Skipping customIgnoreFiles entry "${ignoreFileName}": duplicate`,
      );
      continue;
    }
    normalized.push(candidate);
    seen.add(candidate);
  }

  return normalized;
}

function getCustomIgnoreFileNameSkipReason(candidate: string): string | null {
  if (candidate === '') {
    return 'empty path';
  }
  if (path.isAbsolute(candidate) || candidate.startsWith('/')) {
    return 'absolute paths are not allowed';
  }
  if (candidate.includes('\0')) {
    return 'null bytes are not allowed';
  }
  if (candidate === QWEN_IGNORE_FILE_NAME) {
    return '.qwenignore is always included';
  }
  if (candidate.split('/').includes('..')) {
    return 'parent directory segments are not allowed';
  }
  return null;
}

// 【補足】実際に読み込む ignore ファイル名の一覧。`.qwenignore` は常に先頭に含まれる。
export function getQwenIgnoreFileNames(
  customIgnoreFileNames?: readonly string[],
): string[] {
  return [
    QWEN_IGNORE_FILE_NAME,
    ...normalizeQwenCustomIgnoreFileNames(customIgnoreFileNames),
  ];
}

export function formatQwenIgnoreFileNames(
  customIgnoreFileNames?: readonly string[],
): string {
  return getQwenIgnoreFileNames(customIgnoreFileNames).join(', ');
}

// 【補足】ignore 判定の抽象インターフェース。isIgnored: 除外対象か、getIgnoreFileNameForPath: どの ignore
// ファイルのルールで除外されたか（ユーザーへの説明用）、getPatterns: 読み込んだ全パターン。
export interface QwenIgnoreFilter {
  isIgnored(filePath: string): boolean;
  getIgnoreFileNameForPath(filePath: string): string | undefined;
  getPatterns(): string[];
}

// 【補足】QwenIgnoreFilter の実装。コンストラクタで ignore ファイルを同期的に読み込み、以後は
// メモリ上のパターンで判定する（ファイル変更は再生成しない限り反映されない）。
// ignore ファイルごとに別々の ignorer（`ignore` ライブラリのインスタンス）を持つため、
// 「どのファイルで除外されたか」を特定できる。
export class QwenIgnoreParser implements QwenIgnoreFilter {
  private projectRoot: string;
  private patterns: string[] = [];
  private readonly ignoreFileNames: string[];
  private readonly sourceIgnorers: Array<{
    ignoreFileName: string;
    ignorer: ReturnType<typeof ignore>;
  }> = [];

  constructor(projectRoot: string, customIgnoreFileNames?: readonly string[]) {
    this.projectRoot = path.resolve(projectRoot);
    this.ignoreFileNames = getQwenIgnoreFileNames(customIgnoreFileNames);
    this.loadPatterns();
  }

  private loadPatterns(): void {
    for (const ignoreFileName of this.ignoreFileNames) {
      const patternsFilePath = path.join(this.projectRoot, ignoreFileName);
      let content: string;
      try {
        content = fs.readFileSync(patternsFilePath, 'utf-8');
      } catch (_error) {
        const error = _error as NodeJS.ErrnoException;
        if (error.code !== 'ENOENT') {
          debugLogger.debug(
            `Failed to read ${patternsFilePath}: ${error.message}`,
          );
        }
        continue;
      }

      // These files use gitignore syntax, so they follow gitignore whitespace
      // rules: only a trailing CR is stripped here, leading whitespace is part
      // of the pattern, and unescaped trailing whitespace is dropped by the
      // `ignore` library itself. See the same fix in `gitIgnoreParser.ts` for
      // why `trim()` inverted the match.
      // これらのファイルは gitignore 構文なので、gitignore の空白ルールに従う: ここでは行末の CR だけを除去し、
      // 先頭の空白はパターンの一部として残し、エスケープされていない末尾空白は `ignore` ライブラリ自体が落とす。
      // `trim()` がなぜ一致を反転させてしまったかは、`gitIgnoreParser.ts` の同じ修正を参照。
      // 【補足】空行と '#' で始まるコメント行はここで除外する。
      const patterns = (content ?? '')
        .split('\n')
        .map((p) => (p.endsWith('\r') ? p.slice(0, -1) : p))
        .filter((p) => p.trim() !== '' && !p.startsWith('#'));
      if (patterns.length > 0) {
        const sourceIgnorer = ignore();
        sourceIgnorer.add(patterns);
        this.sourceIgnorers.push({
          ignoreFileName,
          ignorer: sourceIgnorer,
        });
      }
      this.patterns.push(...patterns);
    }
  }

  isIgnored(filePath: string): boolean {
    if (this.patterns.length === 0) {
      return false;
    }

    const normalizedPath = this.normalizePathForIgnore(filePath);
    if (!normalizedPath) {
      return false;
    }

    return this.sourceIgnorers.some(({ ignorer }) =>
      ignorer.ignores(normalizedPath),
    );
  }

  getIgnoreFileNameForPath(filePath: string): string | undefined {
    const normalizedPath = this.normalizePathForIgnore(filePath);
    if (!normalizedPath) {
      return undefined;
    }

    return this.sourceIgnorers.find(({ ignorer }) =>
      ignorer.ignores(normalizedPath),
    )?.ignoreFileName;
  }

  // 【補足】判定対象パスを `ignore` ライブラリが受け付ける形（プロジェクト相対・'/' 区切り）に変換する。
  // プロジェクト外・ルート自身・不正な入力（'\' 始まり、'/'、NUL 文字）の場合は null を返し、
  // 呼び出し側はそれを「除外しない」として扱う。
  private normalizePathForIgnore(filePath: string): string | null {
    if (!filePath || typeof filePath !== 'string') {
      return null;
    }

    if (
      filePath.startsWith('\\') ||
      filePath === '/' ||
      filePath.includes('\0')
    ) {
      return null;
    }

    const isDir = filePath.endsWith('/');
    const resolved = path.resolve(this.projectRoot, filePath);
    const relativePath = path.relative(this.projectRoot, resolved);

    if (relativePath === '' || !isPathWithinRoot(resolved, this.projectRoot)) {
      return null;
    }

    // Even in windows, Ignore expects forward slashes.
    // Windows であっても、ignore ライブラリはスラッシュ区切りを想定している。
    let normalizedPath = relativePath.replace(/\\/g, '/');
    // Preserve trailing '/' so directory-only patterns (e.g. `node_modules/`)
    // are matched correctly by the ignore library.
    // 末尾の '/' を保持し、ディレクトリ専用パターン（例: `node_modules/`）が ignore ライブラリで正しく一致するようにする。
    if (isDir && !normalizedPath.endsWith('/')) {
      normalizedPath += '/';
    }

    if (normalizedPath.startsWith('/') || normalizedPath === '') {
      return null;
    }

    return normalizedPath;
  }

  getPatterns(): string[] {
    return this.patterns;
  }

  getIgnoreFileNames(): string[] {
    return this.ignoreFileNames;
  }
}
