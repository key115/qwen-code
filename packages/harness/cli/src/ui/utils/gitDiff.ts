/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  internalGitArgs,
  internalGitEnv,
  resolveGitRepositoryLayout,
} from '@qwen-code/core';
import { execFileSync, type ExecFileSyncOptions } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runLogger } from '@qwen-code/core';

// 【補足】このファイルの役割: /diff コマンド（ui/commands/diffCommand.tsx）の差分ブラウザー
// （components/DiffBrowser.tsx、DiffFileView.tsx）向けに、作業ツリーの変更ファイル一覧と
// ファイルごとの unified diff を git コマンドで取得する。
// git は execFileSync（同期・シェルを介さない）で呼ぶ。シェルを介さないことでファイル名に
// 特殊文字があってもコマンドインジェクションにならない。

// 【補足】一覧の 1 行分。isTruncated は省略可能なフィールドで、このファイル内では設定していない
// （差分本文の切り詰め有無は fetchGitDiffString() の戻り値 truncated で別途返す）。
export interface DiffFile {
  path: string;
  linesAdded: number;
  linesRemoved: number;
  isBinary: boolean;
  isNewFile: boolean;
  isUntracked: boolean;
  isTruncated?: boolean;
}

/** Maximum number of diff lines per file to avoid performance issues. */
// 処理速度への影響を抑えるため、ファイルごとに差分の行数に上限を設ける。
export const MAX_LINES_PER_FILE = 400;

/**
 * Fetches the list of files with changes.
 * Combines unstaged changes (git diff HEAD), staged changes (git diff --cached),
 * and untracked files (git ls-files --others).
 */
// 変更のあるファイルを列挙する。
// ステージ前の変更（git diff HEAD）、ステージ済みの変更（git diff --cached）、未追跡ファイル（git ls-files --others）をまとめる。
export function fetchGitDiffFiles(): DiffFile[] {
  try {
    // Collect all changed paths with their stats, merging staged + unstaged
    // 変更されたすべてのパスと変更量を集め、ステージ済みと未ステージの結果を統合する。
    const fileMap = new Map<string, DiffFile>();

    // Helper: parse numstat output and merge into fileMap.
    // When newFiles is provided, only paths in that set are marked as new.
    // When forceNewFile is true, all paths are marked as new.
    // numstat の出力を解析して fileMap にまとめる。
    // newFiles が指定された場合はその集合のパスだけを新規とし、forceNewFile が true ならすべてのパスを新規とする。
    const parseAndMerge = (
      output: string,
      opts: { forceNewFile?: boolean; newFiles?: Set<string> } = {},
    ) => {
      const lines = output.trim().split('\n').filter(Boolean);
      for (const line of lines) {
        // 【補足】numstat の 1 行は「追加行数<TAB>削除行数<TAB>パス」。バイナリファイルは "-<TAB>-" になる。
        // 削除 0・追加あり の場合も新規ファイルとみなす簡易判定を含む。
        const parts = line.split('\t');
        if (parts.length >= 3) {
          const path = parts[2];
          const isBinary = parts[0] === '-' && parts[1] === '-';
          const linesAdded = isBinary ? 0 : parseInt(parts[0], 10) || 0;
          const linesRemoved = isBinary ? 0 : parseInt(parts[1], 10) || 0;
          const isNewFile =
            opts.forceNewFile ||
            opts.newFiles?.has(path) ||
            (linesAdded > 0 && linesRemoved === 0);

          const existing = fileMap.get(path);
          if (existing) {
            existing.linesAdded += linesAdded;
            existing.linesRemoved += linesRemoved;
            if (isNewFile) existing.isNewFile = true;
          } else {
            fileMap.set(path, {
              path,
              linesAdded,
              linesRemoved,
              isBinary,
              isNewFile,
              isUntracked: false,
            });
          }
        }
      }
    };

    // 1. Unstaged changes (modified tracked files)
    // 1. 未ステージの変更（変更された追跡ファイル）。
    try {
      const unstagedOutput = git(['diff', 'HEAD', '--numstat']);
      parseAndMerge(unstagedOutput);
    } catch {
      // Ignore if HEAD doesn't exist yet (empty repo)
      // 空のリポジトリで HEAD がまだなければ無視する。
    }

    // 2. Staged changes (git add'd files not yet committed)
    // 2. ステージ済みの変更（git add 済みでまだコミットしていないファイル）。
    try {
      const stagedOutput = git(['diff', '--cached', '--numstat']);
      const nameStatusOutput = git(['diff', '--cached', '--name-status']);
      const stagedNewFiles = new Set<string>();
      for (const line of nameStatusOutput.trim().split('\n').filter(Boolean)) {
        const [status, filePath] = line.split('\t');
        if (status === 'A' && filePath) {
          stagedNewFiles.add(filePath);
        }
      }
      parseAndMerge(stagedOutput, { newFiles: stagedNewFiles });
    } catch {
      // Ignore errors from cached diff
      // ステージ済みの差分を取得するときのエラーは無視する。
    }

    const files: DiffFile[] = Array.from(fileMap.values());

    // 3. Untracked files
    // 3. 未追跡のファイル。
    try {
      const untrackedOutput = git(
        ['ls-files', '--others', '--exclude-standard'],
      );

      const untrackedLines = untrackedOutput.trim().split('\n').filter(Boolean);
      for (const path of untrackedLines) {
        if (!fileMap.has(path)) {
          files.push({
            path,
            linesAdded: 0,
            linesRemoved: 0,
            isBinary: false,
            isNewFile: true,
            isUntracked: true,
          });
        }
      }
    } catch {
      // Ignore errors from untracked listing
      // 未追跡ファイルを列挙するときのエラーは無視する。
    }

    return files;
  } catch (error) {
    runLogger.debug('Failed to fetch git diff files:', error);
    return [];
  }
}

/**
 * Builds a synthetic unified diff from file content (new-file scenario),
 * pre-truncated to MAX_LINES_PER_FILE to avoid O(file_size) allocations.
 */
// 新規ファイル用に、内容から unified diff を組み立てる。
// ファイルサイズに比例するメモリ確保を防ぐため、あらかじめ MAX_LINES_PER_FILE 行までに制限する。
function buildSyntheticDiffTruncated(
  filePath: string,
  content: string,
): { diffString: string; truncated: boolean } {
  const lines = content.split('\n');
  const limit = Math.min(lines.length, MAX_LINES_PER_FILE);
  const truncated = lines.length > MAX_LINES_PER_FILE;
  const body = lines
    .slice(0, limit)
    .map((l) => `+${l}`)
    .join('\n');
  return {
    diffString: `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${lines.length} @@\n${body}`,
    truncated,
  };
}

/**
 * Truncates a unified diff string so that at most MAX_LINES_PER_FILE content
 * lines (non-header) are kept. Header lines (diff, index, ---, +++, @@) are
 * always preserved.
 */
// unified diff で残す本文を最大 MAX_LINES_PER_FILE 行に制限する。
// diff、index、---、+++、@@ のヘッダー行は必ず残す。
function truncateDiffString(diff: string): {
  diffString: string;
  truncated: boolean;
} {
  const lines = diff.split('\n');
  let contentLines = 0;
  const result: string[] = [];
  for (const line of lines) {
    if (
      line.startsWith('diff ') ||
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line.startsWith('@@ ')
    ) {
      result.push(line);
      continue;
    }
    if (contentLines >= MAX_LINES_PER_FILE) {
      return { diffString: result.join('\n'), truncated: true };
    }
    result.push(line);
    contentLines++;
  }
  return { diffString: result.join('\n'), truncated: false };
}

// Internal reads must not execute repository-selected fsmonitor helpers.
// 内部の読み取り処理で、リポジトリ側が選んだ fsmonitor ヘルパーを実行しない。
// 【補足】internalGitArgs()/internalGitEnv() は core が提供する「安全な git 実行」用の引数と環境変数。
// 信頼できないリポジトリの .git/config に仕込まれた fsmonitor などの外部プログラムを、
// 差分を見ただけで実行してしまうのを防ぐ（セキュリティ対策）。
function git(
  args: string[],
  options: Pick<ExecFileSyncOptions, 'stdio' | 'timeout' | 'maxBuffer'> = {},
): string {
  return execFileSync('git', [...internalGitArgs(), ...args], {
    ...options,
    shell: false,
    env: internalGitEnv(),
    encoding: 'utf-8',
    cwd: process.cwd(),
  });
}

/**
 * Resolves the raw unified diff string for a file using a 4-tier fallback:
 * 1. Unstaged diff (git diff HEAD -- file)
 * 2. Staged diff (git diff --cached -- file)
 * 3. Staged new file (git show :file → synthetic diff)
 * 4. Untracked file (readFileSync → synthetic diff)
 *
 * Returns null if no diff could be obtained.
 */
// 4 段階でファイルの unified diff 文字列を取得する。
// 順に、未ステージの差分、ステージ済みの差分、インデックス上の新規ファイルから組み立てる差分、未追跡ファイルの内容から組み立てる差分を試す。
// 取得できなければ null を返す。
type RawDiffResult =
  | { kind: 'real'; raw: string }
  | { kind: 'synthetic'; filePath: string; content: string }
  | null;

// 【補足】'real' は git が出した本物の差分、'synthetic' は内容全体を「全行追加」として差分を組み立てる素材。
// --no-ext-diff / --no-textconv は、ユーザー設定の外部 diff ツールや変換フィルターを実行させないため
// （出力形式を安定させるとともに、任意のプログラム実行を避ける）。
function resolveRawDiff(filePath: string): RawDiffResult {
  // 1. Unstaged diff
  // 1. 未ステージの差分。
  try {
    const unstaged = git([
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      'HEAD',
      '--',
      filePath,
    ]);
    if (unstaged.trim()) return { kind: 'real', raw: unstaged };
  } catch {
    // No HEAD (empty repo) — fall through
    // 空のリポジトリで HEAD がない場合は次の方法を試す。
  }

  // 2. Staged diff
  // 2. ステージ済みの差分。
  try {
    const staged = git([
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--cached',
      '--',
      filePath,
    ]);
    if (staged.trim()) return { kind: 'real', raw: staged };
  } catch {
    // Ignore
    // エラーを無視する。
  }

  // 3. Staged new file
  // 3. ステージ済みの新規ファイル。
  try {
    const content = git(['show', `:${filePath}`]);
    return { kind: 'synthetic', filePath, content };
  } catch {
    // Not in index
    // インデックスに存在しない。
  }

  // 4. Untracked file
  // 4. 未追跡ファイル。
  try {
    const content = readFileSync(resolve(process.cwd(), filePath), 'utf-8');
    return { kind: 'synthetic', filePath, content };
  } catch {
    // Cannot read file
    // ファイルを読み取れない。
  }

  return null;
}

/**
 * Fetches the raw unified diff string for a specific file.
 * Returns { diffString, truncated } — content is capped at MAX_LINES_PER_FILE.
 */
// 指定ファイルの unified diff 文字列を取得する。
// diffString と truncated を返し、内容は MAX_LINES_PER_FILE 行までに制限する。
export function fetchGitDiffString(filePath: string): {
  diffString: string;
  truncated: boolean;
} {
  try {
    const result = resolveRawDiff(filePath);
    if (!result) return { diffString: '', truncated: false };
    if (result.kind === 'real') return truncateDiffString(result.raw);
    return buildSyntheticDiffTruncated(result.filePath, result.content);
  } catch (error) {
    runLogger.debug(`Failed to fetch diff string for ${filePath}:`, error);
    return { diffString: '', truncated: false };
  }
}

/**
 * Checks if we're in a git repository
 */
// Git リポジトリ内にいるか調べる。
export async function isGitRepository(cwd = process.cwd()): Promise<boolean> {
  return (await resolveGitRepositoryLayout(cwd)) !== null;
}
