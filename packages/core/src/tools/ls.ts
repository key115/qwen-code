/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { ToolInvocation, ToolResult } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import {
  makeRelative,
  shortenPath,
  unescapePath,
  isSubpaths,
  isSubpath,
} from '../utils/paths.js';
import type { Config } from '../config/config.js';
import type { PermissionDecision } from '../permissions/types.js';
import { DEFAULT_FILE_FILTERING_OPTIONS } from '../utils/file-filtering-options.js';
import { ToolErrorType } from './tool-error.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { Storage } from '../config/storage.js';
import { getMemoryBaseDir } from '../memory/paths.js';
import { raceWithAbort } from '../utils/race-with-abort.js';

// 【補足】このファイルの役割: LLM 向けの LS ツール（指定ディレクトリ直下のファイル・サブディレクトリ
// 一覧を返す）の実装。.gitignore / .qwenignore によるフィルタ、ignore 用 glob パターン、
// 表示件数上限（最大 100 件）を適用し、ディレクトリを先頭にした名前順の一覧テキストを返す。
// 登録: packages/core/src/config/config.ts（new LSTool(this)）と
// packages/core/src/services/local-execution-environment.ts で生成される。
// 型 LSToolParams / FileEntry は packages/core/src/index.ts から公開されている。

const debugLogger = createDebugLogger('LS');

// 【補足】一覧に表示するエントリ数の上限。設定の出力行数上限と小さい方が使われる。
const MAX_ENTRY_COUNT = 100;

/**
 * Parameters for the LS tool
 *
 * 日本語
 * LS ツールのパラメータ（LLM から渡される JSON 引数。キー名は snake_case）。
 */
export interface LSToolParams {
  /**
   * The absolute path to the directory to list
   *
   * 日本語
   * 一覧表示するディレクトリの絶対パス。
   */
  path: string;

  /**
   * Array of glob patterns to ignore (optional)
   *
   * 日本語
   * 無視する glob パターンの配列（省略可）。
   */
  ignore?: string[];

  /**
   * Whether to respect .gitignore and Qwen/agent ignore patterns (optional, defaults to true)
   *
   * 日本語
   * .gitignore や Qwen/エージェント用の ignore パターンに従うかどうか（省略可、既定は true）。
   */
  file_filtering_options?: {
    respect_git_ignore?: boolean;
    respect_qwen_ignore?: boolean;
  };
}

/**
 * File entry returned by LS tool
 *
 * 日本語
 * LS ツールが返すファイルエントリ。
 * 【補足】このファイル内の listDirectory() は同じ形のオブジェクトを作るが、この型を明示的には
 * 使っていない（packages/core/src/index.ts から型として公開されているのみ）。
 */
export interface FileEntry {
  /**
   * Name of the file or directory
   *
   * 日本語
   * ファイルまたはディレクトリの名前。
   */
  name: string;

  /**
   * Absolute path to the file or directory
   *
   * 日本語
   * ファイルまたはディレクトリの絶対パス。
   */
  path: string;

  /**
   * Whether this entry is a directory
   *
   * 日本語
   * このエントリがディレクトリかどうか。
   */
  isDirectory: boolean;

  /**
   * Size of the file in bytes (0 for directories)
   *
   * 日本語
   * ファイルサイズ（バイト単位。ディレクトリは 0）。
   */
  size: number;

  /**
   * Last modified timestamp
   *
   * 日本語
   * 最終更新日時（タイムスタンプ）。
   */
  modifiedTime: Date;
}

// 【補足】1 回の LS ツール呼び出しの実行単位。LSTool.createInvocation() で生成される。
class LSToolInvocation extends BaseToolInvocation<LSToolParams, ToolResult> {
  constructor(
    private readonly config: Config,
    params: LSToolParams,
  ) {
    super(params);
  }

  /**
   * Checks if a filename matches any of the ignore patterns
   *
   * 日本語
   * ファイル名が ignore パターンのいずれかに一致するか確認する。
   * 【補足】ファイル名（basename）だけを対象にした簡易 glob 判定で、`*` と `?` のみ対応する
   * （`**` やディレクトリ区切りを含むパターンは想定していない）。
   * @param filename Filename to check （確認するファイル名）
   * @param patterns Array of glob patterns to check against （照合する glob パターンの配列）
   * @returns True if the filename should be ignored （無視すべきなら true）
   */
  private shouldIgnore(filename: string, patterns?: string[]): boolean {
    if (!patterns || patterns.length === 0) {
      return false;
    }
    for (const pattern of patterns) {
      // Convert glob pattern to RegExp
      // glob パターンを正規表現に変換する（正規表現の特殊文字をエスケープ → `*` を `.*`、`?` を `.` に置換）
      const regexPattern = pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.');
      const regex = new RegExp(`^${regexPattern}$`);
      if (regex.test(filename)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Gets a description of the file reading operation
   *
   * 日本語
   * ファイル読み取り操作の説明を返す。
   * 【注意: 実装との差異】実際には「一覧表示するディレクトリ」の、作業ディレクトリからの相対パスを
   * 短縮して返している（ファイル読み取りではない。Read ツールからの流用文言と思われる【推測】）。
   * @returns A string describing the file being read （読み取り対象ファイルを表す文字列）
   */
  getDescription(): string {
    const relativePath = makeRelative(
      this.params.path,
      this.config.getTargetDir(),
    );
    return shortenPath(relativePath);
  }

  /**
   * Returns 'ask' for paths outside the workspace/userSkills directories,
   * so that external directory listings require user confirmation.
   *
   * 日本語
   * ワークスペースやユーザースキルのディレクトリの外にあるパスなら 'ask' を返し、
   * 外部ディレクトリの一覧表示にはユーザー確認を必須にする。
   * 【補足】許可（'allow'）対象: ワークスペース内、ユーザースキルディレクトリ、
   * ユーザー拡張機能ディレクトリ、メモリ保存ディレクトリの配下。
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    const dirPath = path.resolve(this.params.path);
    const workspaceContext = this.config.getWorkspaceContext();
    const userSkillsDirs = this.config.storage.getUserSkillsDirs();
    const userExtensionsDir = Storage.getUserExtensionsDir();

    if (
      workspaceContext.isPathWithinWorkspace(dirPath) ||
      isSubpaths(userSkillsDirs, dirPath) ||
      isSubpath(userExtensionsDir, dirPath) ||
      isSubpath(getMemoryBaseDir(), dirPath)
    ) {
      return 'allow';
    }
    return 'ask';
  }

  // Helper for consistent error formatting
  // エラー結果の形式を統一するためのヘルパー
  private errorResult(
    llmContent: string,
    returnDisplay: string,
    type: ToolErrorType,
  ): ToolResult {
    return {
      llmContent,
      // Keep returnDisplay simpler in core logic
      // コアロジックでは returnDisplay（UI 表示用）を簡潔に保つ
      returnDisplay: `Error: ${returnDisplay}`,
      error: {
        message: llmContent,
        type,
      },
    };
  }

  /**
   * Executes the LS operation with the given parameters
   *
   * 日本語
   * 与えられたパラメータで LS 操作を実行する。
   * 【補足】raceWithAbort（../utils/race-with-abort.ts）で、中断シグナルが発火したら
   * listDirectory() の完了を待たずに即座に reject する（ユーザーのキャンセルに素早く応答するため）。
   * @returns Result of the LS operation （LS 操作の結果）
   */
  execute(signal: AbortSignal): Promise<ToolResult> {
    return raceWithAbort(signal, () => this.listDirectory(signal));
  }

  // 【補足】一覧処理の本体。手順:
  //   1. stat でディレクトリであることを確認 → readdir で直下の名前を取得。
  //   2. 作業ディレクトリ（targetDir）からの相対パスに変換し、FileDiscoveryService で
  //      .gitignore / .qwenignore によるフィルタをかける（除外件数も得る）。
  //      フィルタ設定の優先順位: ツール引数 → ユーザー設定 → 既定値（`??` で順に補う）。
  //   3. ignore パターンに一致しないものを stat して情報を集める（失敗したエントリは警告ログのみ）。
  //   4. ディレクトリ優先・名前順にソートし、上限件数で切り詰めて一覧テキストを作る。
  // 各 await の後に signal.throwIfAborted() を呼び、中断を検知したら速やかに抜ける。
  private async listDirectory(signal: AbortSignal): Promise<ToolResult> {
    try {
      const stats = await fs.stat(this.params.path);
      signal.throwIfAborted();
      if (!stats) {
        // fs.statSync throws on non-existence, so this check might be redundant
        // but keeping for clarity. Error message adjusted.
        // 日本語
        // fs.statSync は存在しない場合に例外を投げるので、このチェックは冗長かもしれないが、
        // 分かりやすさのため残している。エラーメッセージは調整済み。
        // 【注意: 実装との差異】実際に使っているのは非同期の fs.stat（Promise 版）で statSync ではない。
        // ただし Promise 版も存在しない場合は reject する（下の catch に入る）ので、冗長である点は同じ。
        return this.errorResult(
          `Error: Directory not found or inaccessible: ${this.params.path}`,
          `Directory not found or inaccessible.`,
          ToolErrorType.FILE_NOT_FOUND,
        );
      }
      if (!stats.isDirectory()) {
        return this.errorResult(
          `Error: Path is not a directory: ${this.params.path}`,
          `Path is not a directory.`,
          ToolErrorType.PATH_IS_NOT_A_DIRECTORY,
        );
      }

      const files = await fs.readdir(this.params.path);
      signal.throwIfAborted();
      if (files.length === 0) {
        // Changed error message to be more neutral for LLM
        // LLM にとってより中立的なメッセージに変更している（エラー扱いにせず通常結果として返す）
        return {
          llmContent: `Directory ${this.params.path} is empty.`,
          returnDisplay: `Directory is empty.`,
        };
      }

      const relativePaths = files.map((file) =>
        path.relative(
          this.config.getTargetDir(),
          path.join(this.params.path, file),
        ),
      );

      const fileDiscovery = this.config.getFileService();
      const { filteredPaths, gitIgnoredCount, qwenIgnoredCount } =
        fileDiscovery.filterFilesWithReport(relativePaths, {
          respectGitIgnore:
            this.params.file_filtering_options?.respect_git_ignore ??
            this.config.getFileFilteringOptions().respectGitIgnore ??
            DEFAULT_FILE_FILTERING_OPTIONS.respectGitIgnore,
          respectQwenIgnore:
            this.params.file_filtering_options?.respect_qwen_ignore ??
            this.config.getFileFilteringOptions().respectQwenIgnore ??
            DEFAULT_FILE_FILTERING_OPTIONS.respectQwenIgnore,
        });

      const entries = [];
      for (const relativePath of filteredPaths) {
        const fullPath = path.resolve(this.config.getTargetDir(), relativePath);

        if (this.shouldIgnore(path.basename(fullPath), this.params.ignore)) {
          continue;
        }

        try {
          const stats = await fs.stat(fullPath);
          const isDir = stats.isDirectory();
          entries.push({
            name: path.basename(fullPath),
            path: fullPath,
            isDirectory: isDir,
            size: isDir ? 0 : stats.size,
            modifiedTime: stats.mtime,
          });
        } catch (error) {
          // Log error internally but don't fail the whole listing
          // 内部ログには残すが、一覧全体は失敗させない
          debugLogger.warn(`Error accessing ${fullPath}: ${error}`);
        }
        signal.throwIfAborted();
      }

      // Sort entries (directories first, then alphabetically)
      // エントリをソートする（ディレクトリが先、その後は名前のアルファベット順）
      entries.sort((a, b) => {
        if (a.isDirectory && !b.isDirectory) return -1;
        if (!a.isDirectory && b.isDirectory) return 1;
        return a.name.localeCompare(b.name);
      });

      const totalEntryCount = entries.length;
      const entryLimit = Math.min(
        MAX_ENTRY_COUNT,
        this.config.getTruncateToolOutputLines(),
      );
      const truncated = totalEntryCount > entryLimit;

      const entriesToShow = truncated ? entries.slice(0, entryLimit) : entries;

      const directoryContent = entriesToShow
        .map((entry) => `${entry.isDirectory ? '[DIR] ' : ''}${entry.name}`)
        .join('\n');

      let resultMessage = `Listed ${totalEntryCount} item(s) in ${this.params.path}:\n---\n${directoryContent}`;

      if (truncated) {
        const omittedEntries = totalEntryCount - entryLimit;
        const entryTerm = omittedEntries === 1 ? 'item' : 'items';
        resultMessage += `\n---\n[${omittedEntries} ${entryTerm} truncated] ...`;
      }

      const ignoredMessages = [];
      if (gitIgnoredCount > 0) {
        ignoredMessages.push(`${gitIgnoredCount} git-ignored`);
      }
      if (qwenIgnoredCount > 0) {
        ignoredMessages.push(`${qwenIgnoredCount} qwen-ignored`);
      }
      if (ignoredMessages.length > 0) {
        resultMessage += `\n\n(${ignoredMessages.join(', ')})`;
      }

      let displayMessage = `Listed ${totalEntryCount} item(s)`;
      if (ignoredMessages.length > 0) {
        displayMessage += ` (${ignoredMessages.join(', ')})`;
      }
      if (truncated) {
        displayMessage += ' (truncated)';
      }

      return {
        llmContent: resultMessage,
        returnDisplay: displayMessage,
      };
    } catch (error) {
      // 【補足】中断が原因なら中断例外として再送出し、それ以外はエラー結果に変換する。
      signal.throwIfAborted();
      const errorMsg = `Error listing directory: ${error instanceof Error ? error.message : String(error)}`;
      return this.errorResult(
        errorMsg,
        'Failed to list directory.',
        ToolErrorType.LS_EXECUTION_ERROR,
      );
    }
  }
}

/**
 * Implementation of the LS tool logic
 *
 * 日本語
 * LS ツールのロジック実装（ツール名・説明文・JSON Schema の宣言と、実行単位の生成）。
 */
export class LSTool extends BaseDeclarativeTool<LSToolParams, ToolResult> {
  static readonly Name = ToolNames.LS;

  constructor(private config: Config) {
    super(
      LSTool.Name,
      ToolDisplayNames.LS,
      'Lists the names of files and subdirectories directly within a specified directory path. Can optionally ignore entries matching provided glob patterns.',
      Kind.Search,
      {
        properties: {
          path: {
            description:
              'The absolute path to the directory to list (must be absolute, not relative)',
            type: 'string',
          },
          ignore: {
            description: 'List of glob patterns to ignore',
            items: {
              type: 'string',
            },
            type: 'array',
          },
          file_filtering_options: {
            description:
              'Optional: Whether to respect ignore patterns from .gitignore, .qwenignore, and configured custom Qwen ignore files',
            type: 'object',
            properties: {
              respect_git_ignore: {
                description:
                  'Optional: Whether to respect .gitignore patterns when listing files. Only available in git repositories. Defaults to true.',
                type: 'boolean',
              },
              respect_qwen_ignore: {
                description:
                  'Optional: Whether to respect .qwenignore and configured custom Qwen ignore file patterns when listing files. Defaults to true.',
                type: 'boolean',
              },
            },
          },
        },
        required: ['path'],
        type: 'object',
      },
    );
  }

  /**
   * Validates the parameters for the tool
   *
   * 日本語
   * ツールのパラメータを検証する。
   * 【補足】path をトリム・アンエスケープして書き換えたうえで、絶対パスであることを要求する。
   * @param params Parameters to validate （検証するパラメータ）
   * @returns An error message string if invalid, null otherwise （不正ならエラーメッセージ、正しければ null）
   */
  protected override validateToolParamValues(
    params: LSToolParams,
  ): string | null {
    params.path = unescapePath(params.path.trim());

    if (!path.isAbsolute(params.path)) {
      return `Path must be absolute: ${params.path}`;
    }

    return null;
  }

  protected createInvocation(
    params: LSToolParams,
  ): ToolInvocation<LSToolParams, ToolResult> {
    return new LSToolInvocation(this.config, params);
  }
}
