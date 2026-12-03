/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Glob ツール（`**/*.ts` のようなパターンでファイル名を検索する
// LLM 向けツール）の実装。LLM がツール呼び出しで pattern/path を渡すと、executeGlob() が
// ファイル一覧を検索し、作業ディレクトリ（targetDir）からの相対パス一覧を返す。
// defineDeclarativeTool() でツール定義を作り、ツールレジストリ（tool-registry.ts）に登録される。
// 関連: utils/glob.ts（実際の検索処理）、filesystem-permissions/*（読み取り権限による結果の絞り込み）。

import { stat } from 'node:fs/promises';
import nodePath from 'node:path';
import { Kind, type GlobResult, type ToolResult } from './tools.js';
import { globContract } from '../codemode/contracts.js';
import { shortenPath, makeRelative } from '../utils/paths.js';
import type { Config } from '../config/config.js';
import { resolveSearchRoot } from '../utils/searchPaths.js';
import { getCwd } from '../utils/Shell.js';
import { ToolErrorType } from './tool-error.js';
import { GLOB_TOOL_NAME, GLOB_DISPLAY_NAME } from './tool-names.js';
import { getErrorMessage, isNodeError } from '../utils/errors.js';
import { runLogger } from '../utils/runLogger.js';
import { CORE_TOOL_SET } from './definitions/coreTools.js';
import { glob as globSearch } from '../utils/glob.js';
import { defineDeclarativeTool } from './define-tool.js';
import type { ToolUseContext } from './tool-types.js';
import { createReadDenyResultFilter } from './filesystem-permissions/filesystem.js';
import { confirmManagedSearchRead } from './filesystem-permissions/search-permissions.js';
import { DEFAULT_GLOB_RESULT_LIMIT } from './search-result-limits.js';

/**
 * Parameters for the GlobTool.
 *
 * 日本語
 * GlobTool のパラメータ（LLM がツール呼び出し時に渡す引数）。
 */
export interface GlobToolParams {
  /**
   * The glob pattern to match files against
   *
   * 日本語
   * ファイルに照合する glob パターン（例: `src/**` 配下の `*.ts`）。
   */
  pattern: string;

  /**
   * The directory to search in. If not specified, the current working directory will be searched.
   *
   * 日本語
   * 検索するディレクトリ。指定しない場合は現在の作業ディレクトリを検索する。
   */
  path?: string;
}

/** Resolve the search root without modifying the model input. （モデルの入力値を書き換えずに検索ルートを解決する） */
// 【補足】path 未指定なら cwd、パターンが絶対パスならそこから検索ルートを決める（utils/searchPaths.ts）。
// 実行時と権限チェック・getDescription() の両方で使い、同じルートを指すようにしている。
export function globGetPath(params: GlobToolParams): string {
  return resolveSearchRoot(params.path, getCwd(), params.pattern);
}

// 【補足】Glob ツールの本体処理。手順:
// 1. 検索ルートを解決し、存在するディレクトリか stat で確認（無ければ分かりやすいエラーに変換）。
// 2. 直接 Read したら拒否されるファイルを結果から除くフィルタを作る。
// 3. utils/glob.ts の glob で検索（最大 DEFAULT_GLOB_RESULT_LIMIT 件）。
// 4. 管理者（managed）ルールで保護されたパスが含まれていれば確認/拒否（confirmManagedSearchRead）。
// 5. 相対パスに変換し、件数が上限を超えていれば「残り何件あるか」の注記を付けて返す。
// 例外はすべて catch して、エラー情報付きの ToolResult として返す（ツールは例外を投げない約束）。
// ctx.signal はユーザーの中断（Ctrl+C 等）を伝える AbortSignal。要所で throwIfAborted() を呼ぶ。
async function executeGlob(
  params: GlobToolParams,
  ctx: ToolUseContext,
  config: Config,
): Promise<ToolResult> {
  try {
    const startTime = Date.now();

    const searchDirectory = globGetPath(params);
    // Directory probes belong after permission approval, never in build/validation.
    // ディレクトリの存在確認は権限の承認後に行うべきで、ツール呼び出しの構築/検証段階では行わない。
    // 【補足】承認前にファイルシステムへ触れると、許可されていない場所の存在有無が漏れるため。
    ctx.signal.throwIfAborted();
    const directory = await stat(searchDirectory).catch((error: unknown) => {
      if (
        isNodeError(error) &&
        (error.code === 'ENOENT' || error.code === 'ENOTDIR')
      ) {
        throw new Error(`Search path does not exist: ${searchDirectory}`);
      }
      throw error;
    });
    if (!directory.isDirectory()) {
      throw new Error(`Search path is not a directory: ${searchDirectory}`);
    }
    ctx.signal.throwIfAborted();
    const ignorePatterns = config.getCustomExcludes?.() ?? [];

    // Hide files a direct Read would deny. This is result filtering, not a
    // permission verdict: the directory-level search itself stays allowed.
    // The filter runs inside the collector, before offset/limit slicing, so
    // denied files do not consume the visible result quota.
    // 直接 Read したら拒否されるファイルを結果から隠す。これは結果のフィルタリングであって
    // 権限判定ではない（ディレクトリ単位の検索自体は許可されたまま）。フィルタは収集処理の中で、
    // offset/limit による切り出しより前に実行されるので、拒否されたファイルが表示件数の枠を消費しない。
    // 【補足】`config.permission && {...}` は permission が無ければ undefined/false を渡す書き方。
    const denyResultFilter = createReadDenyResultFilter(
      config.permission && {
        rules: config.permission.getRules(),
        additionalDirectories: config.permission.getAdditionalDirectories(),
        globalRules:
          config.permission.getManagedRules(),
      },
      config.getTargetDir(),
    );

    // 【補足】分割代入（destructuring）で戻り値の各プロパティを取り出す。`files: allFiles` は
    // 名前の付け替え、`countIsComplete = true` は値が undefined の場合の既定値。
    const {
      files: allFiles,
      truncated,
      totalMatches,
      countIsComplete = true,
    } = await globSearch(
      params.pattern,
      searchDirectory,
      { limit: DEFAULT_GLOB_RESULT_LIMIT, offset: 0 },
      ctx.signal,
      ignorePatterns,
      denyResultFilter,
    );

    const denied = await confirmManagedSearchRead(
      allFiles,
      GLOB_TOOL_NAME,
      params as unknown as Record<string, unknown>,
      ctx,
      config,
    );
    if (denied) return denied;

    if (allFiles.length === 0) {
      const toolUseResult: GlobResult = {
        durationMs: Date.now() - startTime,
        numFiles: 0,
        filenames: [],
        truncated,
        totalMatches,
        countIsComplete,
      };
      return {
        llmContent: 'No files found',
        returnDisplay: toolUseResult,
        toolUseResult,
      };
    }

    // Convert absolute paths to relative paths for display
    // 表示用に絶対パスを相対パスへ変換する
    const relativePaths = allFiles.map((absolutePath) =>
      nodePath.relative(config.getTargetDir(), absolutePath),
    );

    const fileCount = relativePaths.length;
    const fileListDescription = relativePaths.join('\n');

    // 【補足】LLM 向けの本文。上限で打ち切られた場合は、総件数が確定していれば「N 件中 M 件表示」、
    // 確定していなければ「先頭 M 件のみ」と伝え、パターンや path を絞るよう促す。
    let resultContent = fileListDescription;
    if (truncated) {
      const remaining = totalMatches - fileCount;
      resultContent += countIsComplete
        ? `\n(Showing ${fileCount} of ${totalMatches} matching files; ${remaining} more are not listed. Narrow the pattern or path to see the rest.)`
        : `\n(Showing the first ${fileCount} files; the search returned incomplete results. Narrow the pattern or path to see the rest.)`;
    }

    const toolUseResult: GlobResult = {
      durationMs: Date.now() - startTime,
      numFiles: fileCount,
      filenames: relativePaths,
      truncated,
      totalMatches,
      countIsComplete,
    };

    // 【補足】llmContent は LLM に渡す文字列、returnDisplay は UI 表示用、toolUseResult は構造化結果。
    return {
      llmContent: resultContent,
      returnDisplay: toolUseResult,
      toolUseResult,
    };
  } catch (error) {
    runLogger.warn(`GlobLogic execute Error`, error);
    const errorMessage = getErrorMessage(error);
    const rawError = `Error during glob search operation: ${errorMessage}`;
    return {
      llmContent: rawError,
      returnDisplay: `Error: An unexpected error occurred.`,
      error: {
        message: rawError,
        type: ToolErrorType.GLOB_EXECUTION_ERROR,
      },
    };
  }
}

/**
 * Implementation of the Glob tool logic using defineDeclarativeTool.
 *
 * 日本語
 * defineDeclarativeTool を使った Glob ツールロジックの実装。
 * 【補足】各プロパティの意味:
 * - description / parameterSchema: LLM に提示するツール説明と JSON Schema（coreTools.ts で一元定義）。
 * - kind: Kind.Search（読み取り専用の検索系。権限の扱いなどに使われる）。
 * - programmatic: コードモード（スクリプトからツールを呼ぶ仕組み）用の契約定義。
 * - isConcurrencySafe: 読み取りのみなので他ツールと並行実行してよい。
 * - validateParams: 実行前の引数検証。エラーなら文字列、問題なければ null を返す。
 *   NUL 文字（\0）はパス処理で予期しない切り詰めを起こすため拒否する。
 * - getDescription: UI に表示する「何をしているか」の短い説明（例: `'*.ts' within ./`）。
 */
export const GlobTool = defineDeclarativeTool<GlobToolParams, ToolResult, Config>({
  name: GLOB_TOOL_NAME,
  displayName: GLOB_DISPLAY_NAME,
  description: CORE_TOOL_SET.Glob.description!,
  kind: Kind.Search,
  programmatic: globContract,
  parameterSchema: CORE_TOOL_SET.Glob.parametersJsonSchema,

  isConcurrencySafe: () => true,

  validateParams: (params: GlobToolParams): string | null => {
    if (params.pattern?.includes('\0') || params.path?.includes('\0'))
      return 'Search parameters cannot contain null bytes.';
    if (params.path !== undefined && typeof params.path !== 'string') {
      return 'params/path must be string';
    }

    if (
      !params.pattern ||
      typeof params.pattern !== 'string' ||
      params.pattern.trim() === ''
    ) {
      return "The 'pattern' parameter cannot be empty.";
    }

    return null;
  },

  execute: executeGlob,

  getDescription: (params: GlobToolParams, config: Config): string => {
    const searchDir = globGetPath(params);
    const scope =
      searchDir === config.getTargetDir()
        ? './'
        : shortenPath(makeRelative(searchDir, config.getTargetDir()));
    return `'${params.pattern}' within ${scope}`;
  },
});
