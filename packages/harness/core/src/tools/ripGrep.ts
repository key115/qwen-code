/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { Kind, type GrepResult, type ToolResult } from './tools.js';
import { grepContract } from '../codemode/contracts.js';
import { ToolErrorType } from './tool-error.js';
import { makeRelative, shortenPath } from '../utils/paths.js';
import { isFsTouchUnsafePath } from '../utils/pathShape.js';
import { getErrorMessage, isNodeError } from '../utils/errors.js';
import type { Config } from '../config/config.js';
import { resolveSearchRoot } from '../utils/searchPaths.js';
import { getCwd } from '../utils/Shell.js';
import {
  permissionRuleValueFromString,
  toolNameMatchesRule,
} from '../permissions/manager/decision/index.js';
import {
  GREP_TOOL_NAME,
  GREP_DISPLAY_NAME,
  READ_FILE_TOOL_NAME,
} from './tool-names.js';
import { runLogger } from '../utils/runLogger.js';
import { CORE_TOOL_SET } from './definitions/coreTools.js';
import { ripGrep, RipgrepTimeoutError } from '../utils/ripgrep.js';
import { defineDeclarativeTool } from './define-tool.js';
import type { ToolUseContext } from './tool-types.js';
import { createReadDenyResultFilter } from './filesystem-permissions/filesystem.js';
import { confirmManagedSearchRead } from './filesystem-permissions/search-permissions.js';
import { safeJsonStringify } from '../utils/safeJsonStringify.js';
import {
  decodeSearchContent,
  decodeSearchCounts,
  decodeSearchPaths,
} from '../utils/searchOutput.js';
import { truncateString } from '../utils/textUtils.js';
import { DEFAULT_GREP_HEAD_LIMIT } from './search-result-limits.js';

// 【補足】このファイルの役割: Grep ツール（モデルがファイル内容を正規表現で検索するためのツール）の実装。
// 内部では高速検索ツール ripgrep（rg）を子プロセスとして実行する（utils/ripgrep.ts の ripGrep()）。
// 処理の流れ（executeGrep）:
//   1. 検索ルートを解決し、存在・種類（ファイル/ディレクトリ）を確認
//   2. モデルの引数（pattern / glob / type / output_mode / -A,-B,-C など）を rg のコマンドライン引数に変換
//   3. 管理者ポリシーで Read に「ask（確認）」ルールがある場合は、内容を読む前に対象ファイル一覧の読み取りを確認
//   4. rg を実行し、結果を絶対パスに揃え、Read の deny ルールに当たるファイルの結果を除外
//   5. 出力モード別（files_with_matches / content / count）に整形し、head_limit / offset でページング
// ツール定義は末尾の RipGrepTool（defineDeclarativeTool で宣言的に定義）。ツールレジストリから登録される。
// 結果件数の既定上限は search-result-limits.ts の DEFAULT_GREP_HEAD_LIMIT（250）。

// VCS directories to exclude from searches
// 検索から除外するバージョン管理システム（VCS）のディレクトリ
const VCS_DIRECTORIES_TO_EXCLUDE = [
  '.git',
  '.svn',
  '.hg',
  '.bzr',
  '.jj',
  '.sl',
];

// 【補足】構造化結果（toolUseResult。UI や SDK 向けの JSON）の最大文字数と、余裕を持たせた目標文字数。
// 数値リテラルの `_` は桁区切り（Java と同じ）。
const GREP_STRUCTURED_RESULT_MAX_CHARS = 20_000;
const GREP_STRUCTURED_RESULT_TARGET_CHARS =
  GREP_STRUCTURED_RESULT_MAX_CHARS - 512;

// 【補足】ToolResult を組み立てる共通関数。llmContent はモデルに返すテキスト、returnDisplay は UI 表示用、
// toolUseResult はサイズ制限をかけた構造化データ。limit/offset が適用されていれば truncated=true にする。
function grepToolResult(
  llmContent: string,
  toolUseResult: GrepResult,
): ToolResult {
  toolUseResult = {
    ...toolUseResult,
    truncated: Boolean(
      toolUseResult.appliedLimit || toolUseResult.appliedOffset,
    ),
  };
  return {
    llmContent,
    returnDisplay: toolUseResult,
    toolUseResult: boundGrepToolUseResult(toolUseResult),
  };
}

// 【補足】構造化結果を JSON 化したときの長さが上限に収まるよう段階的に縮める。手順:
//   1. そのまま収まればそのまま返す
//   2. content を上限の半分に切り詰め、収まれば返す
//   3. まだ大きければ、filenames の件数を半分ずつ減らし、それが 0 になったら content の長さを半分ずつ減らす
//   4. それでも収まらなければ content を空、filenames を空にした最小形を返す
// モデルに渡す llmContent とは別物で、こちらは UI や記録用のデータが肥大化しないための保険。
function boundGrepToolUseResult(result: GrepResult): GrepResult {
  if (safeJsonStringify(result).length <= GREP_STRUCTURED_RESULT_MAX_CHARS) {
    return result;
  }

  const originalContent = result.content;
  const boundedContent =
    originalContent === undefined
      ? undefined
      : truncateString(
          originalContent,
          Math.floor(GREP_STRUCTURED_RESULT_MAX_CHARS / 2),
        );
  let bounded: GrepResult = {
    ...result,
    truncated: true,
    ...(boundedContent !== undefined && { content: boundedContent }),
    filenames: [...result.filenames],
  };
  if (
    safeJsonStringify(bounded).length <= GREP_STRUCTURED_RESULT_TARGET_CHARS
  ) {
    return bounded;
  }

  let filenameCount = bounded.filenames.length;
  let contentLimit =
    bounded.content && bounded.content !== originalContent
      ? Math.floor(GREP_STRUCTURED_RESULT_MAX_CHARS / 2)
      : undefined;

  while (filenameCount > 0 || contentLimit !== undefined) {
    if (filenameCount > 0) {
      filenameCount = Math.floor(filenameCount / 2);
    } else if (contentLimit !== undefined) {
      contentLimit = Math.floor(contentLimit / 2);
      if (contentLimit <= 0) {
        contentLimit = 0;
      }
    }

    bounded = {
      ...result,
      truncated: true,
      ...(originalContent !== undefined && {
        content:
          contentLimit === undefined
            ? boundedContent
            : truncateString(originalContent, contentLimit),
      }),
      filenames: result.filenames.slice(0, filenameCount),
    };
    if (
      safeJsonStringify(bounded).length <= GREP_STRUCTURED_RESULT_TARGET_CHARS
    ) {
      return bounded;
    }

    if (contentLimit === 0) {
      contentLimit = undefined;
    }
  }

  bounded = {
    ...result,
    truncated: true,
    ...(result.content !== undefined && { content: '' }),
    filenames: [],
  };
  return bounded;
}

/**
 * Parameters for the GrepTool.
 *
 * 日本語
 * GrepTool のパラメータ。モデルが JSON で渡してくる引数の型。
 * 【補足】'-B' のようにハイフン付きのプロパティ名は、ripgrep / Claude Code 互換の引数名に合わせたもの。
 * 実際の JSON スキーマは definitions/coreTools.ts の CORE_TOOL_SET.GrepRipgrep に定義されている。
 */
export interface RipGrepToolParams {
  /**
   * The regular expression pattern to search for in file contents
   * （ファイル内容から検索する正規表現パターン）
   */
  pattern: string;

  /**
   * File or directory to search in (rg PATH). Defaults to the current working directory.
   * （検索対象のファイルまたはディレクトリ（rg の PATH 引数）。省略時は現在の作業ディレクトリ）
   */
  path?: string;

  /**
   * Glob pattern to filter files (e.g. "*.js", "*.{ts,tsx}") - maps to rg --glob
   * （対象ファイルを絞り込むグロブパターン。rg の --glob に対応）
   */
  glob?: string;

  /**
   * Output mode: "content" shows matching lines, "files_with_matches" shows file paths,
   * "count" shows match counts. Defaults to "files_with_matches".
   * （出力モード: "content"＝一致した行を表示、"files_with_matches"＝一致したファイルのパスを表示、
   *   "count"＝ファイルごとの一致数を表示。省略時は "files_with_matches"）
   */
  output_mode?: 'content' | 'files_with_matches' | 'count';

  /**
   * Number of lines to show before each match (rg -B).
   * Requires output_mode: "content", ignored otherwise.
   * （各一致の前に表示する行数（rg -B）。output_mode が "content" のときのみ有効、それ以外では無視）
   */
  '-B'?: number;

  /**
   * Number of lines to show after each match (rg -A).
   * Requires output_mode: "content", ignored otherwise.
   * （各一致の後に表示する行数（rg -A）。output_mode が "content" のときのみ有効）
   */
  '-A'?: number;

  /**
   * Alias for context.
   * （context の別名）
   */
  '-C'?: number;

  /**
   * Number of lines to show before and after each match (rg -C).
   * Requires output_mode: "content", ignored otherwise.
   * （各一致の前後に表示する行数（rg -C）。output_mode が "content" のときのみ有効）
   */
  context?: number;

  /**
   * Show line numbers in output (rg -n).
   * Requires output_mode: "content", ignored otherwise. Defaults to true.
   * （出力に行番号を表示する（rg -n）。output_mode が "content" のときのみ有効。省略時は true）
   */
  '-n'?: boolean;

  /**
   * Case insensitive search (rg -i)
   * （大文字小文字を区別しない検索（rg -i））
   */
  '-i'?: boolean;

  /**
   * File type to search (rg --type). Common types: js, py, rust, go, java, etc.
   * （検索するファイル種別（rg --type）。よく使う種別: js, py, rust, go, java など）
   */
  type?: string;

  /**
   * Limit output to first N lines/entries.
   * Defaults to 250 when unspecified. Pass 0 for unlimited.
   * （出力を先頭 N 行/件に制限する。省略時は 250。0 を渡すと無制限）
   */
  head_limit?: number;

  /**
   * Skip first N lines/entries before applying head_limit. Defaults to 0.
   * （head_limit を適用する前に先頭 N 行/件を読み飛ばす。省略時は 0。ページングに使う）
   */
  offset?: number;

  /**
   * Enable multiline mode where . matches newlines and patterns can span lines
   * (rg -U --multiline-dotall). Default: false.
   * （複数行モード: `.` が改行にも一致し、パターンが行をまたげる（rg -U --multiline-dotall）。既定は false）
   */
  multiline?: boolean;
  // 【補足】'-o': 一致した部分だけを出力する（rg -o）。content モードのときだけ有効。
  '-o'?: boolean;
}

// ---------------------------------------------------------------------------
// Helpers
// （補助的な関数）
// ---------------------------------------------------------------------------

// 【補足】offset 件読み飛ばした後、最大 limit 件を取り出す（limit 未指定なら既定 250、0 なら無制限）。
// 実際に切り捨てが起きたときだけ appliedLimit を返し、モデルへの「まだ続きがある」表示に使う。
function applyHeadLimit<T>(
  items: T[],
  limit: number | undefined,
  offset: number = 0,
): { items: T[]; appliedLimit: number | undefined } {
  if (limit === 0)
    return { items: items.slice(offset), appliedLimit: undefined };
  const effectiveLimit = limit ?? DEFAULT_GREP_HEAD_LIMIT;
  const sliced = items.slice(offset, offset + effectiveLimit);
  const wasTruncated = items.length - offset > effectiveLimit;
  return {
    items: sliced,
    appliedLimit: wasTruncated ? effectiveLimit : undefined,
  };
}

// 【補足】ページング情報の文字列を作る。例: "limit: 250, offset: 100"。何も適用されていなければ空文字列。
function formatLimitInfo(
  appliedLimit: number | undefined,
  appliedOffset: number | undefined,
): string {
  const parts: string[] = [];
  if (appliedLimit !== undefined) parts.push(`limit: ${appliedLimit}`);
  if (appliedOffset) parts.push(`offset: ${appliedOffset}`);
  return parts.join(', ');
}

function toRelativePath(absPath: string, basePath: string): string {
  return path.relative(basePath, absPath);
}

// ---------------------------------------------------------------------------
// Result processors (extracted from GrepToolInvocation private methods)
// （結果の整形処理。もとは GrepToolInvocation の private メソッドだったものを切り出した）
// ---------------------------------------------------------------------------

/**
 * Process results for files_with_matches mode (default).
 * Uses Promise.allSettled for concurrent stat to sort by mtime.
 *
 * 日本語
 * files_with_matches モード（既定）の結果を処理する。
 * 更新時刻（mtime）で並べ替えるため、Promise.allSettled で stat を並行実行する。
 * 【補足】最近更新されたファイルほど今の作業に関係が深い可能性が高いので、新しい順に並べてモデルに見せる。
 * Promise.allSettled は Promise.all と違い、一部が失敗しても全体を失敗にせず各結果の成否を返す。
 */
async function processFilesWithMatchesResults(
  results: string[],
  searchDirAbs: string,
  searchDirDisplay: string,
  headLimit: number | undefined,
  offset: number,
): Promise<ToolResult> {
  if (results.length === 0) {
    return grepToolResult('No files found', {
      mode: 'files_with_matches',
      filenames: [],
      numFiles: 0,
    });
  }

  // Convert to absolute paths
  // 絶対パスに変換する
  const absPaths = results.map((resultPath) =>
    path.isAbsolute(resultPath)
      ? resultPath
      : path.resolve(searchDirAbs, resultPath),
  );

  // A single ENOENT (file deleted between ripgrep scan and stat) won't reject the whole batch
  // ripgrep の走査から stat までの間にファイルが削除されて 1 件 ENOENT になっても、全体は失敗させない
  const statResults = await Promise.allSettled(
    absPaths.map((p) => fsPromises.stat(p)),
  );

  const filesWithMtime = absPaths.map((absPath, i) => {
    const result = statResults[i];
    return {
      path: absPath,
      mtime: result.status === 'fulfilled' ? (result.value.mtimeMs ?? 0) : 0,
    };
  });

  // Sort by mtime descending (most recent first)
  // mtime の降順（新しいものが先）に並べる。同時刻ならパス名順で安定させる
  filesWithMtime.sort(
    (a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path),
  );

  const { items: limitedFiles, appliedLimit } = applyHeadLimit(
    filesWithMtime,
    headLimit,
    offset,
  );

  const relativePaths = limitedFiles.map((f) =>
    toRelativePath(f.path, searchDirDisplay),
  );

  const limitInfo = formatLimitInfo(
    appliedLimit,
    offset > 0 ? offset : undefined,
  );

  const llmContent =
    relativePaths.length === 0
      ? `No entries at this offset. [Showing results with pagination = ${limitInfo}]`
      : `Found ${relativePaths.length} file${relativePaths.length === 1 ? '' : 's'}${limitInfo ? ` ${limitInfo}` : ''}\n${relativePaths.join('\n')}`;

  return grepToolResult(llmContent.trim(), {
    mode: 'files_with_matches',
    filenames: relativePaths,
    numFiles: relativePaths.length,
    totalFiles: filesWithMtime.length,
    ...(appliedLimit !== undefined && { appliedLimit }),
    ...(offset > 0 && { appliedOffset: offset }),
  });
}

/**
 * Process results for content mode (raw relativized lines).
 *
 * 日本語
 * content モードの結果を処理する（各行のパスを相対パスにしてそのまま出す）。
 * 【補足】入力の各行は「ファイルパス + '\0' + "行番号:内容" または "行番号-内容"」の形
 * （decodeSearchContent() が rg の --json 出力から生成。':' は一致行、'-' は前後の文脈行）。
 * ディレクトリ検索なら「相対パス:行番号:内容」に、単一ファイル検索ならパスを付けずに出力する。
 * showLineNumbers が false なら行番号部分を取り除く。
 */
function processContentResults(
  results: string[],
  searchDirAbs: string,
  searchDirDisplay: string,
  headLimit: number | undefined,
  offset: number,
  isDirectory: boolean,
  showLineNumbers: boolean,
): ToolResult {
  if (results.length === 0) {
    return grepToolResult('No matches found', {
      mode: 'content',
      numFiles: 0,
      filenames: [],
      content: '',
      numLines: 0,
    });
  }

  // Apply head_limit first — relativize is per-line work, so
  // avoid processing lines that will be discarded.
  // 先に head_limit を適用する — 相対パス化は行ごとの処理なので、捨てられる行を処理しないようにする。
  const { items: limitedResults, appliedLimit } = applyHeadLimit(
    results,
    headLimit,
    offset,
  );

  const finalLines = limitedResults.map((line) => {
    const separator = line.indexOf('\0');
    if (separator < 0) return line;
    const file = line.slice(0, separator);
    const rendered = line.slice(separator + 1);
    const number = /^(\d+)([:-])/.exec(rendered);
    const value =
      !showLineNumbers && number ? rendered.slice(number[0].length) : rendered;
    return isDirectory
      ? toRelativePath(
          path.isAbsolute(file) ? file : path.resolve(searchDirAbs, file),
          searchDirDisplay,
        ) +
          (number?.[2] ?? ':') +
          value
      : value;
  });

  const content = finalLines.join('\n');
  const limitInfo = formatLimitInfo(
    appliedLimit,
    offset > 0 ? offset : undefined,
  );

  const displayContent = content || 'No entries at this offset';
  const finalContent = limitInfo
    ? `${displayContent}\n\n[Showing results with pagination = ${limitInfo}]`
    : displayContent;

  return grepToolResult(finalContent, {
    mode: 'content',
    numFiles: 0,
    filenames: [],
    content,
    numLines: finalLines.length,
    totalLines: results.length,
    ...(appliedLimit !== undefined && { appliedLimit }),
    ...(offset > 0 && { appliedOffset: offset }),
  });
}

/**
 * Process results for count mode (-c flag, parse path:count format).
 *
 * 日本語
 * count モード（-c フラグ）の結果を処理する。"パス:件数" 形式を解析する。
 * 【補足】表示する行は head_limit/offset で絞るが、合計件数（totalMatches / fileCount）は全行から集計する。
 * パスにコロンが含まれうるため、lastIndexOf(':') で最後のコロンを区切りとみなす。
 */
function processCountResults(
  results: string[],
  searchDirAbs: string,
  headLimit: number | undefined,
  offset: number,
): ToolResult {
  if (results.length === 0) {
    return grepToolResult('No matches found', {
      mode: 'count',
      numFiles: 0,
      filenames: [],
      content: '',
      numMatches: 0,
    });
  }

  // Apply head_limit first to avoid relativizing entries that will be discarded
  // 捨てられるエントリを相対パス化しないよう、先に head_limit を適用する
  const { items: limitedResults, appliedLimit } = applyHeadLimit(
    results,
    headLimit,
    offset,
  );

  const finalCountLines = limitedResults.map((line) => {
    // Lines have format: /absolute/path:count
    // 各行の形式: /絶対パス:件数
    const colonIndex = line.lastIndexOf(':');
    if (colonIndex > 0) {
      const filePath = line.substring(0, colonIndex);
      const count = line.substring(colonIndex);
      if (path.isAbsolute(filePath)) {
        return toRelativePath(filePath, searchDirAbs) + count;
      }
    }
    return line;
  });

  let totalMatches = 0;
  let fileCount = 0;
  for (const line of results) {
    const colonIndex = line.lastIndexOf(':');
    if (colonIndex > 0) {
      const countStr = line.substring(colonIndex + 1);
      const count = parseInt(countStr, 10);
      if (!isNaN(count)) {
        totalMatches += count;
        fileCount += 1;
      }
    }
  }

  const rawContent = finalCountLines.join('\n');
  const limitInfo = formatLimitInfo(
    appliedLimit,
    offset > 0 ? offset : undefined,
  );
  const summary = `\n\nFound ${totalMatches} total ${totalMatches === 1 ? 'occurrence' : 'occurrences'} across ${fileCount} ${fileCount === 1 ? 'file' : 'files'}.${limitInfo ? ` with pagination = ${limitInfo}` : ''}`;

  return grepToolResult((rawContent || 'No entries at this offset') + summary, {
    mode: 'count',
    numFiles: fileCount,
    filenames: [],
    content: rawContent,
    numMatches: totalMatches,
    ...(appliedLimit !== undefined && { appliedLimit }),
    ...(offset > 0 && { appliedOffset: offset }),
  });
}

// ---------------------------------------------------------------------------
// Read-deny result filtering
// （Read の deny ルールによる結果の除外）
// ---------------------------------------------------------------------------

/**
 * Drops result entries whose file is hit by a Read deny rule.
 *
 * Path extraction mirrors each mode's result processor (files_with_matches:
 * the whole line; content: prefix before the first colon; count: prefix
 * before the last colon), so an entry is filtered exactly when the tool
 * already treats that prefix as the entry's file path. Lines whose path
 * cannot be determined pass through untouched.
 *
 * 日本語
 * Read の deny（拒否）ルールに該当するファイルの結果エントリを取り除く。
 *
 * パスの取り出し方は各モードの結果処理と同じにしてある（files_with_matches: 行全体、content: 最初のコロンより前、
 * count: 最後のコロンより前）。そのため、ツールが既にその接頭辞をエントリのファイルパスとして扱っているときに
 * 限って、そのエントリが除外される。パスを判定できない行はそのまま通す。
 *
 * 【注意: 実装との差異】content モードでは、実装は最初のコロンではなく区切り文字 '\0'（NUL）の位置で
 * パスを取り出している（decodeSearchContent() の出力形式に合わせたもの）。
 * 【補足】これがないと、例えば `.env` の Read を deny していても Grep 経由で中身が見えてしまう。
 */
function filterDeniedGrepResults(
  results: string[],
  outputMode: 'content' | 'files_with_matches' | 'count',
  searchDirAbs: string,
  isDenied: (absolutePath: string) => boolean,
): string[] {
  const entryPath = (line: string): string | null => {
    if (outputMode === 'files_with_matches') {
      return path.isAbsolute(line) ? line : path.resolve(searchDirAbs, line);
    }
    const colonIndex =
      outputMode === 'count' ? line.lastIndexOf(':') : line.indexOf('\0');
    if (colonIndex <= 0) return null;
    const filePath = line.substring(0, colonIndex);
    return path.isAbsolute(filePath)
      ? filePath
      : path.resolve(searchDirAbs, filePath);
  };

  return results.filter((line) => {
    const filePath = entryPath(line);
    return filePath === null || !isDenied(filePath);
  });
}

// ---------------------------------------------------------------------------
// Core execute function
// （中核となる実行関数）
// ---------------------------------------------------------------------------

/** Resolve the search root without modifying the model input. （モデルの入力を書き換えずに検索ルートを解決する。） */
// 【補足】executeGrep() と getDescription() の両方がこの関数で解決し、表示と実際の検索対象を一致させる。
// 解決規則は utils/searchPaths.ts の resolveSearchRoot()（権限チェック側と共通の方針）。
export function grepGetPath(params: RipGrepToolParams): string {
  return resolveSearchRoot(params.path, getCwd());
}

// 【補足】Grep ツールの本体。RipGrepTool の execute として登録される。
// ctx（ToolUseContext）には中断シグナル（ctx.signal）や、サブエージェント実行時の権限コンテキスト（agentLoopContext）が入る。
async function executeGrep(
  params: RipGrepToolParams,
  ctx: ToolUseContext,
  config: Config,
): Promise<ToolResult> {
  try {
    // Resolve once for this execution using the same root policy as permission checks.
    // 権限チェックと同じルート解決方針で、この実行用に 1 回だけ解決する。
    const searchDirAbs = grepGetPath(params);
    let isDirectory: boolean | undefined;

    // Check existence and type asynchronously.
    // SECURITY: skipped for network and device shapes — stat on those can block
    // on an SMB timeout, and ripgrep reports an unusable path on its own.
    // 存在と種類を非同期で確認する。
    // セキュリティ: ネットワークパスやデバイスパスの形では省略する — それらへの stat は SMB のタイムアウトで
    // 長時間ブロックしうるし、使えないパスなら ripgrep 自身が報告するため。
    // 【補足】この場合 isDirectory は undefined のまま（種類不明）になり、後段の分岐で扱いが変わる。
    if (!isFsTouchUnsafePath(searchDirAbs)) {
      try {
        const stats = await fsPromises.stat(searchDirAbs);
        isDirectory = stats.isDirectory();
        if (!stats.isDirectory() && !stats.isFile()) {
          return {
            llmContent: `Path is not a valid directory or file: ${searchDirAbs}`,
            returnDisplay: 'Error: Path is not a valid directory or file.',
            error: {
              message: `Path is not a valid directory or file: ${searchDirAbs}`,
              type: ToolErrorType.GREP_EXECUTION_ERROR,
            },
          };
        }
      } catch (error: unknown) {
        if (isNodeError(error) && error.code === 'ENOENT') {
          return {
            llmContent: `Path does not exist: ${searchDirAbs}`,
            returnDisplay: 'Error: Path does not exist.',
            error: {
              message: `Path does not exist: ${searchDirAbs}`,
              type: ToolErrorType.FILE_NOT_FOUND,
            },
          };
        }
        return {
          llmContent: `Failed to access path stats for ${searchDirAbs}: ${getErrorMessage(error)}`,
          returnDisplay: 'Error: Failed to access path.',
          error: {
            message: `Failed to access path stats for ${searchDirAbs}: ${getErrorMessage(error)}`,
            type: ToolErrorType.GREP_EXECUTION_ERROR,
          },
        };
      }
    }

    const searchDirDisplay = config.getTargetDir();

    const outputMode = params.output_mode || 'files_with_matches';
    const headLimit = params.head_limit;
    const offset = params.offset ?? 0;

    if (config.getDebugMode()) {
      runLogger.log(
        `[GrepTool] output_mode: ${outputMode}, head_limit: ${headLimit ?? DEFAULT_GREP_HEAD_LIMIT}, offset: ${offset}`,
      );
    }

    // Build ripgrep arguments
    // ripgrep の引数を組み立てる
    // 【補足】args は本検索用、readListArgs は「検索対象になるファイル一覧」だけを得るための引数（--files）。
    // 両者に同じ除外・絞り込み条件（VCS ディレクトリ、type、glob、カスタム除外）を入れて一致させる。
    // --hidden は隠しファイル（.github 等）も検索対象にする指定。
    const args = ['--hidden'];
    const readListArgs = ['--files', '--hidden', '--null'];

    for (const dir of VCS_DIRECTORIES_TO_EXCLUDE) {
      args.push('--glob', `!${dir}`);
      readListArgs.push('--glob', `!${dir}`);
    }

    // 【補足】1 行が 500 文字を超える行（圧縮済み JS 等）は内容を出力しない。結果の肥大化を防ぐ。
    args.push('--max-columns', '500');

    if (params.multiline) {
      args.push('-U', '--multiline-dotall');
    }

    if (params['-i']) {
      args.push('-i');
    }

    if (outputMode === 'files_with_matches') {
      args.push('-l');
    } else if (outputMode === 'count') {
      args.push('-c', '-H');
    }

    if (params['-o'] && outputMode === 'content') args.push('-o');

    // 【補足】content モードでは --json で構造化出力を受け取り（後で decodeSearchContent() で復号）、
    // 行番号は常に取得しておき、表示するかどうかは showLineNumbers で後から決める。
    // それ以外のモードは --null（パス区切りに NUL を使う）で、パスに改行やコロンが含まれても正しく分割できるようにする。
    const showLineNumbers = params['-n'] !== false;
    args.push(outputMode === 'content' ? '--json' : '--null');
    if (outputMode === 'content') {
      args.push('-n');
    }

    if (outputMode === 'content') {
      if (params.context !== undefined) {
        args.push('-C', params.context.toString());
      } else if (params['-C'] !== undefined) {
        args.push('-C', params['-C'].toString());
      } else {
        if (params['-B'] !== undefined) {
          args.push('-B', params['-B'].toString());
        }
        if (params['-A'] !== undefined) {
          args.push('-A', params['-A'].toString());
        }
      }
    }

    // 【補足】パターンが '-' で始まると rg がオプションと誤解するので、-e で明示的にパターンとして渡す。
    if (params.pattern.startsWith('-')) {
      args.push('-e', params.pattern);
    } else {
      args.push(params.pattern);
    }

    if (params.type) {
      args.push('--type', params.type);
      readListArgs.push('--type', params.type);
    }

    // 【補足】glob は空白区切りで複数指定でき、さらに波括弧を含まないものはカンマでも分割する。
    // 例: "*.ts,*.tsx" → ['*.ts', '*.tsx']、"*.{ts,tsx}" → そのまま（波括弧内のカンマは rg のグロブ構文）。
    if (params.glob) {
      const globPatterns: string[] = [];
      const rawPatterns = params.glob.split(/\s+/);

      for (const rawPattern of rawPatterns) {
        if (rawPattern.includes('{') && rawPattern.includes('}')) {
          globPatterns.push(rawPattern);
        } else {
          globPatterns.push(...rawPattern.split(',').filter(Boolean));
        }
      }

      for (const globPattern of globPatterns.filter(Boolean)) {
        args.push('--glob', globPattern);
        readListArgs.push('--glob', globPattern);
      }
    }

    // 【補足】設定のカスタム除外パターンを rg の否定グロブ（!pattern）に変換する。
    // '/' 始まりはルート相対、それ以外はどの階層にも一致するよう `**/` を前置する。
    // `getCustomExcludes?.()` はメソッドが存在する場合だけ呼ぶオプショナルコール。
    const ignorePatterns = config.getCustomExcludes?.() ?? [];
    for (const ignorePattern of ignorePatterns) {
      const rgIgnorePattern = ignorePattern.startsWith('/')
        ? `!${ignorePattern}`
        : `!**/${ignorePattern}`;
      args.push('--glob', rgIgnorePattern);
      readListArgs.push('--glob', rgIgnorePattern);
    }

    // A literal file name may start with '-', so terminate option parsing.
    // ファイル名が '-' で始まることもあるので、ここでオプション解析を終了させる（`--`）。
    args.push('--');

    // Network/device targets have unknown type: pass them intact to ripgrep
    // rather than assuming a directory and using a possible file as cwd.
    // ネットワーク/デバイスの対象は種類が不明: ディレクトリだと決めつけて、ファイルかもしれないものを cwd に
    // 使うのではなく、そのまま ripgrep に渡す。
    // 【補足】まとめると:
    //   - 種類不明 → cwd は現在の作業ディレクトリ、対象は絶対パスそのもの
    //   - ディレクトリ → cwd をそのディレクトリにし、対象は '.'
    //   - ファイル → cwd を親ディレクトリにし、対象はファイル名
    const executionCwd =
      isDirectory === undefined
        ? getCwd()
        : isDirectory
          ? searchDirAbs
          : path.dirname(searchDirAbs);
    const searchTarget =
      isDirectory === undefined
        ? searchDirAbs
        : isDirectory
          ? '.'
          : path.basename(searchDirAbs);

    // 【補足】管理者（managed）ポリシーに Read ツールの ask ルールがあるかを調べる。
    // ある場合、検索で内容を読む前に「どのファイルを読むことになるか」を列挙してユーザー確認を取る必要がある。
    // サブエージェント実行中は ctx.agentLoopContext の権限設定を優先する。
    const permission = (ctx.agentLoopContext ?? config).permission;
    const readAsk = permission?.getManagedRules()?.ask.some((rule) =>
        toolNameMatchesRule(
          READ_FILE_TOOL_NAME,
          permissionRuleValueFromString(rule).toolName,
        ),
      );
    if (readAsk && permission) {
      // List names using the same type/glob/exclusion filters. Confirm the
      // protected candidates before ripgrep reads any content.
      // 同じ type/glob/除外フィルタでファイル名を列挙する。ripgrep が内容を読む前に、
      // 保護対象の候補について確認を取る。
      // 【補足】手順: (1) rg --files で候補一覧を取得（途中で欠けたら安全のためエラー）
      // (2) deny ルールに当たるものは候補から外す（どうせ結果から除外されるため）
      // (3) confirmManagedSearchRead() で残りを確認し、拒否されたらその結果を返して終了
      let complete = true;
      const candidates =
        isDirectory === false
          ? [searchDirAbs]
          : decodeSearchPaths(
              await ripGrep([...readListArgs, '--'], searchTarget, ctx.signal, {
                cwd: executionCwd,
                outputDelimiter: '\0',
                rejectOnInputError: true,
                onPartialResults: () => {
                  complete = false;
                },
              }),
            ).map((file) =>
              isFsTouchUnsafePath(file)
                ? file
                : path.resolve(executionCwd, file),
            );
      if (!complete) {
        const message =
          'The search file list is incomplete, so protected reads cannot be authorized. Please retry.';
        return {
          llmContent: message,
          returnDisplay: message,
          error: { type: ToolErrorType.PERMISSION_DENIED, message },
        };
      }
      const deniedFile = createReadDenyResultFilter(
        {
          rules: permission.getRules(),
          additionalDirectories: permission.getAdditionalDirectories(),
          globalRules:
            permission.getManagedRules(),
        },
        config.getTargetDir(),
      );
      const readable = deniedFile
        ? candidates.filter((file) => !deniedFile(file))
        : candidates;
      const denied = await confirmManagedSearchRead(
        readable,
        GREP_TOOL_NAME,
        params as unknown as Record<string, unknown>,
        ctx,
        config,
      );
      if (denied) return denied;
    }

    // Execute ripgrep
    // ripgrep を実行する
    // 【補足】files_with_matches モードでは --null を付けているので出力区切りは NUL、それ以外は改行。
    // タイムアウト（RipgrepTimeoutError）はモデル向けのエラー結果に変換し、それ以外の例外は外側の catch へ投げる。
    let results: string[];
    try {
      results = await ripGrep(
        args,
        searchTarget,
        ctx.signal,
        {
          rejectOnInputError: true,
          outputDelimiter: outputMode === 'files_with_matches' ? '\0' : '\n',
          cwd: executionCwd,
        },
      );
    } catch (error) {
      if (error instanceof RipgrepTimeoutError) {
        return {
          llmContent: `Search timed out. ${error.message}`,
          returnDisplay: 'Error: Search timed out.',
          error: {
            message: `Search timed out. ${error.message}`,
            type: ToolErrorType.GREP_EXECUTION_ERROR,
          },
        };
      }
      throw error;
    }

    // 【補足】rg の生出力をモード別に復号する（utils/searchOutput.ts）。content は --json の解析、
    // count は rg の "パス\0件数" を "パス:件数" に変換、files_with_matches は NUL 区切りのパスを分解。
    results =
      outputMode === 'content'
        ? decodeSearchContent(results, {
            context: [
              params.context,
              params['-C'],
              params['-A'],
              params['-B'],
            ].some((value) => value !== undefined && value > 0),
            onlyMatching: params['-o'] === true,
          })
        : outputMode === 'count'
          ? decodeSearchCounts(results)
          : decodeSearchPaths(results);

    // 【補足】各エントリのファイルパス部分を executionCwd 基準の絶対パスに揃える。
    // '--' は content モードで文脈ブロックの区切りを示す行なのでそのまま残す。
    results = results.map((entry) => {
      if (outputMode === 'content' && entry === '--') return entry;
      const separator =
        outputMode === 'content'
          ? entry.indexOf('\0')
          : outputMode === 'count'
            ? entry.lastIndexOf(':')
            : entry.length;
      if (separator < 0) return entry;
      const file = entry.slice(0, separator);
      // Do not collapse a UNC spelling into a local path on POSIX hosts.
      // POSIX ホスト上で UNC 形式のパス（\\server\share）をローカルパスに潰してしまわないようにする。
      const absoluteFile = isFsTouchUnsafePath(file)
        ? file
        : path.resolve(executionCwd, file);
      return absoluteFile + entry.slice(separator);
    });

    // Hide entries a direct Read would deny. This is result filtering, not a
    // permission verdict: the search itself stays allowed. Runs before the
    // per-mode processors so denied entries don't consume the head_limit /
    // offset quota. Only deny rules apply — ask rules are interactive
    // decisions and must not silently shrink search results.
    // 直接 Read したら拒否されるエントリを隠す。これは結果のフィルタリングであって権限の判定ではない:
    // 検索自体は許可されたままである。モード別の整形処理より前に実行し、拒否されたエントリが head_limit /
    // offset の枠を消費しないようにする。適用するのは deny ルールだけ — ask ルールは対話的な判断であり、
    // 黙って検索結果を減らしてはならない。
    // 【補足】除外後、連続したり先頭・末尾に残ったりした '--' 区切り行も取り除いている。
    const denyResultFilter = createReadDenyResultFilter(
      config.permission && {
        rules: config.permission.getRules(),
        additionalDirectories: config.permission.getAdditionalDirectories(),
        globalRules:
          config.permission.getManagedRules(),
      },
      config.getTargetDir(),
    );
    if (denyResultFilter) {
      results = filterDeniedGrepResults(
        results,
        outputMode,
        searchDirAbs,
        denyResultFilter,
      );
      results = results.filter(
        (line, index) =>
          line !== '--' ||
          (index > 0 &&
            index < results.length - 1 &&
            results[index - 1] !== '--'),
      );
    }

    // Process results by output mode
    // 出力モードに応じて結果を整形する
    if (outputMode === 'content') {
      return processContentResults(
        results,
        searchDirAbs,
        searchDirDisplay,
        headLimit,
        offset,
        isDirectory !== false,
        showLineNumbers,
      );
    } else if (outputMode === 'count') {
      return processCountResults(results, searchDirDisplay, headLimit, offset);
    } else {
      return await processFilesWithMatchesResults(
        results,
        searchDirAbs,
        searchDirDisplay,
        headLimit,
        offset,
      );
    }
  } catch (error) {
    runLogger.warn(`Error during GrepLogic execution: ${error}`);
    const errorMessage = getErrorMessage(error);
    return {
      llmContent: `Error during grep search operation: ${errorMessage}`,
      returnDisplay: `Error: ${errorMessage}`,
      error: {
        message: `Error during grep search operation: ${errorMessage}`,
        type: ToolErrorType.GREP_EXECUTION_ERROR,
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Tool definition
// （ツール定義）
// ---------------------------------------------------------------------------

/**
 * Implementation of the Grep tool logic using defineDeclarativeTool.
 *
 * 日本語
 * defineDeclarativeTool を使った Grep ツールの実装。
 * 【補足】クラスを書く代わりに、名前・説明・スキーマ・検証・実行関数をオブジェクトで渡して定義する方式（define-tool.ts）。
 * - description / parameterSchema: definitions/coreTools.ts の定義を共有（`!` は undefined でないことの表明）
 * - programmatic: Code Mode（スクリプトからのツール呼び出し）用の入出力契約
 * - maxResultSizeChars: モデルに返す結果の最大文字数
 * - isConcurrencySafe: 読み取り専用なので他のツールと並行実行してよい
 * - validateParams: NUL 文字を含む文字列引数や、負数・非整数の head_limit / offset を拒否する
 * - getDescription: UI に表示する "'pattern' in glob within path" 形式の説明文
 */
export const RipGrepTool = defineDeclarativeTool<
  RipGrepToolParams,
  ToolResult,
  Config
>({
  name: GREP_TOOL_NAME,
  displayName: GREP_DISPLAY_NAME,
  description: CORE_TOOL_SET.GrepRipgrep.description!,
  kind: Kind.Search,
  programmatic: grepContract,
  parameterSchema: CORE_TOOL_SET.GrepRipgrep.parametersJsonSchema,
  maxResultSizeChars: 20_000,

  isConcurrencySafe: () => true,

  validateParams: (
    params: RipGrepToolParams,
    _config: Config,
  ): string | null => {
    for (const [name, value] of Object.entries(params)) {
      if (typeof value === 'string' && value.includes('\0')) {
        return `${name} cannot contain null bytes.`;
      }
    }
    for (const name of ['head_limit', 'offset'] as const) {
      const value = params[name];
      if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
        return `${name} must be a whole number of 0 or more.${name === 'head_limit' ? ' Pass 0 for unlimited.' : ''}`;
      }
    }

    return null;
  },

  execute: executeGrep,

  getDescription: (params: RipGrepToolParams, config: Config): string => {
    let description = `'${params.pattern}'`;
    if (params.glob) {
      description += ` in ${params.glob}`;
    }
    const resolvedPath = grepGetPath(params);
    if (resolvedPath === config.getTargetDir()) {
      description += ` within ./`;
    } else {
      const relativePath = makeRelative(resolvedPath, config.getTargetDir());
      description += ` within ${shortenPath(relativePath)}`;
    }
    return description;
  },
});
