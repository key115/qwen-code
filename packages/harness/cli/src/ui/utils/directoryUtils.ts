/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ディレクトリパスの扱いに関するユーティリティ。
//   - expandHomeDir: "~" や "%userprofile%" をホームディレクトリに展開する
//   - getDirectorySuggestions: 入力途中のパスからディレクトリ名の補完候補を返す
//   - batchAddDirectories: 複数のディレクトリをワークスペース（エージェントが読み書きできる範囲）に追加する
// 主な利用元: hooks/useIncludeDirsTrust.tsx、components/MultiFolderTrustDialog.tsx。
import * as path from 'node:path';
import * as fs from 'node:fs';
import { opendir } from 'node:fs/promises';
import {
  closeDirHandleQuietly,
  homedir,
  type WorkspaceContext,
} from '@qwen-code/core';

// 【補足】候補は最大 50 件。並べ替えてから上位を返すため、列挙はその 3 倍（150 件）まで集めて打ち切る。
const MAX_SUGGESTIONS = 50;
const MATCH_BUFFER_MULTIPLIER = 3;

// 【補足】"~" / "~/..." はホームディレクトリに、Windows 風の "%USERPROFILE%..."（大文字小文字は無視）も展開する。
// 最後に path.normalize で "a/./b" や重複区切りを整える。"~user" のような他ユーザーの表記は展開しない。
export function expandHomeDir(p: string): string {
  if (!p) {
    return '';
  }
  let expandedPath = p;
  if (p.toLowerCase().startsWith('%userprofile%')) {
    expandedPath = homedir() + p.substring('%userprofile%'.length);
  } else if (p === '~' || p.startsWith('~/')) {
    expandedPath = homedir() + p.substring(1);
  }
  return path.normalize(expandedPath);
}

// 【補足】searchDir: 実際に中身を列挙するディレクトリ。filter: 候補を絞り込む名前の先頭部分。
// resultPrefix: 候補を返すときに頭に付ける、ユーザーが入力したままの親パス部分（"~" を展開前の表記で保つため）。
interface ParsedPath {
  searchDir: string;
  filter: string;
  isHomeExpansion: boolean;
  resultPrefix: string;
}

// 【補足】例:
//   "src/co" → searchDir = "src", filter = "co", resultPrefix = "src/"
//   "src/"   → searchDir = "src", filter = "",   resultPrefix = "src/"
//   "~do"    → searchDir = ホーム, filter = "do", resultPrefix = "~/"（Windows では "~\"）
function parsePartialPath(partialPath: string): ParsedPath {
  const isHomeExpansion = partialPath.startsWith('~');
  const expandedPath = expandHomeDir(partialPath || '.');

  let searchDir: string;
  let filter: string;

  if (
    partialPath === '' ||
    partialPath.endsWith('/') ||
    partialPath.endsWith(path.sep)
  ) {
    searchDir = expandedPath;
    filter = '';
  } else {
    searchDir = path.dirname(expandedPath);
    filter = path.basename(expandedPath);

    // Special case for ~ because path.dirname('~') can be '.'
    // path.dirname('~') が . になる場合があるため、~ を個別に扱う。
    if (
      isHomeExpansion &&
      !partialPath.includes('/') &&
      !partialPath.includes(path.sep)
    ) {
      searchDir = homedir();
      filter = partialPath.substring(1);
    }
  }

  // Calculate result prefix
  // 結果に付ける接頭辞を求める。
  let resultPrefix = '';
  if (
    partialPath === '' ||
    partialPath.endsWith('/') ||
    partialPath.endsWith(path.sep)
  ) {
    resultPrefix = partialPath;
  } else {
    const lastSlashIndex = Math.max(
      partialPath.lastIndexOf('/'),
      partialPath.lastIndexOf(path.sep),
    );
    if (lastSlashIndex !== -1) {
      resultPrefix = partialPath.substring(0, lastSlashIndex + 1);
    } else if (isHomeExpansion) {
      resultPrefix = `~${path.sep}`;
    }
  }

  return { searchDir, filter, isHomeExpansion, resultPrefix };
}

/**
 * Gets directory suggestions based on a partial path.
 * Uses async iteration with fs.opendir for efficient handling of large directories.
 *
 * @param partialPath The partial path typed by the user.
 * @returns A promise resolving to an array of directory path suggestions.
 */
// ユーザーが途中まで入力した partialPath からディレクトリ候補を求める。
// 大きなディレクトリにも効率よく対応するため fs.opendir の非同期反復を使い、候補パスの配列に解決する Promise を返す。
export async function getDirectorySuggestions(
  partialPath: string,
): Promise<string[]> {
  try {
    const { searchDir, filter, resultPrefix } = parsePartialPath(partialPath);

    if (!fs.existsSync(searchDir) || !fs.statSync(searchDir).isDirectory()) {
      return [];
    }

    const matches: string[] = [];
    const filterLower = filter.toLowerCase();
    const showHidden = filter.startsWith('.');
    // 【補足】opendir + for await...of は、ディレクトリの項目を 1 件ずつ非同期に読み出す方法。
    // 全件を一度に配列に読み込む readdir と違い、巨大なディレクトリでも途中で打ち切れる。
    // finally で必ずディレクトリハンドルを閉じる（Java の try-with-resources に相当）。
    const dir = await opendir(searchDir);

    try {
      for await (const entry of dir) {
        if (!entry.isDirectory()) {
          continue;
        }
        if (entry.name.startsWith('.') && !showHidden) {
          continue;
        }

        if (entry.name.toLowerCase().startsWith(filterLower)) {
          matches.push(entry.name);

          // Early termination with buffer for sorting
          // 並べ替え用の余裕を残して、早めに列挙を打ち切る。
          if (matches.length >= MAX_SUGGESTIONS * MATCH_BUFFER_MULTIPLIER) {
            break;
          }
        }
      }
    } finally {
      await closeDirHandleQuietly(dir);
    }

    // Use the separator style from user's input for consistency
    // 一貫した表記にするため、ユーザーの入力と同じパス区切りを使う。
    const userSep = resultPrefix.includes('/') ? '/' : path.sep;

    return matches
      .sort()
      .slice(0, MAX_SUGGESTIONS)
      .map((name) => resultPrefix + name + userSep);
  } catch {
    // 【補足】権限エラーなどが起きても補完機能を止めないよう、例外は握りつぶして空の候補を返す。
    return [];
  }
}

export interface BatchAddResult {
  added: string[];
  errors: string[];
}

/**
 * Helper to batch add directories to the workspace context.
 * Handles expansion and error formatting.
 */
// 複数のディレクトリをワークスペースのコンテキストへまとめて追加する。
// パスの展開とエラーの整形を扱う。
// 【補足】実際の追加と検証（存在確認など）は core の WorkspaceContext.addDirectories が行い、
// 成功したパス（added）と失敗（failed）を返す。ここでは失敗を表示用のエラーメッセージ文字列に変換する。
export function batchAddDirectories(
  workspaceContext: WorkspaceContext,
  paths: string[],
): BatchAddResult {
  const result = workspaceContext.addDirectories(
    paths.map((p) => expandHomeDir(p.trim())),
  );

  const errors: string[] = [];
  for (const failure of result.failed) {
    errors.push(`Error adding '${failure.path}': ${failure.error.message}`);
  }

  return { added: result.added, errors };
}
