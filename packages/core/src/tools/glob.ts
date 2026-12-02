/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: LLM が呼び出す Glob ツール（ファイル名パターン検索）の定義。
// GlobTool（ツールの宣言: 名前・説明・JSON スキーマ・引数検証）と GlobToolInvocation（1 回の呼び出しの実行）からなる。
// 実際の走査は packages/core/src/tools/glob-search.ts の searchGlobDirectory() に委譲し、
// executionTimeoutMs 指定時はワーカースレッド（glob-search-worker.ts）で実行してタイムアウトで強制終了できるようにする。
// 登録元: packages/core/src/config/config.ts（ツールレジストリへの登録）、
// packages/cli/src/serve/managed-runtime-tool-executor.ts（Managed Session 用に containmentRoot とタイムアウト付きで生成）。
// 結果は「最近 24 時間以内に更新されたファイルを新しい順 → それ以外をパス名順」で並べて LLM に返す。

import path from 'node:path';
import { existsSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { resolveBundleDir } from '../utils/bundlePaths.js';
import type { ToolInvocation, ToolResult } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import {
  resolveAndValidatePath,
  formatDisplayPath,
  resolvePath,
  isSubpath,
  unescapePath,
} from '../utils/paths.js';
import { getMemoryBaseDir } from '../memory/paths.js';
import { type Config } from '../config/config.js';
import type { PermissionDecision } from '../permissions/types.js';
import {
  DEFAULT_FILE_FILTERING_OPTIONS,
  type FileFilteringOptions,
} from '../utils/file-filtering-options.js';
import { ToolErrorType } from './tool-error.js';
import { getErrorMessage } from '../utils/errors.js';
import type { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  searchGlobDirectory,
  type GlobDirectorySearch,
  type GlobDirectoryReply,
  type GlobPath,
} from './glob-search.js';
export type { GlobPath } from './glob-search.js';

const debugLogger = createDebugLogger('GLOB');

// 【補足】MAX_FILE_COUNT: LLM に表示する最大件数。MAX_GLOB_COLLECTED_ENTRIES: 並べ替えのために収集する最大件数
// （表示件数の 10 倍まで集めてから新しい順に並べ、上位だけ表示する）。
// normalizePathForComparison: 大文字小文字を区別しないファイルシステム（Windows/macOS）で重複排除するため小文字化する。
const MAX_FILE_COUNT = 100;
const MAX_GLOB_COLLECTED_ENTRIES = MAX_FILE_COUNT * 10;
const normalizePathForComparison = (p: string) =>
  process.platform === 'win32' || process.platform === 'darwin'
    ? p.toLowerCase()
    : p;

/**
 * Sorts file entries based on recency and then alphabetically.
 * Recent files (modified within recencyThresholdMs) are listed first, newest to oldest.
 * Older files are listed after recent ones, sorted alphabetically by path.
 *
 * 日本語
 * ファイルエントリを「新しさ」→「アルファベット順」で並べ替える。
 * 最近のファイル（recencyThresholdMs 以内に更新）を先頭に新しい順で並べ、
 * それより古いファイルはその後にパスのアルファベット順で並べる。
 * 【補足】元の配列は変更せず、スプレッド構文 `[...entries]` で作ったコピーを sort して返す。
 */
export function sortFileEntries(
  entries: GlobPath[],
  nowTimestamp: number,
  recencyThresholdMs: number,
): GlobPath[] {
  const sortedEntries = [...entries];
  sortedEntries.sort((a, b) => {
    const mtimeA = a.mtimeMs ?? 0;
    const mtimeB = b.mtimeMs ?? 0;
    const aIsRecent = nowTimestamp - mtimeA < recencyThresholdMs;
    const bIsRecent = nowTimestamp - mtimeB < recencyThresholdMs;

    if (aIsRecent && bIsRecent) {
      return mtimeB - mtimeA;
    } else if (aIsRecent) {
      return -1;
    } else if (bIsRecent) {
      return 1;
    } else {
      return a.fullpath().localeCompare(b.fullpath());
    }
  });
  return sortedEntries;
}

/**
 * Parameters for the GlobTool
 * （GlobTool の引数）
 * 【補足】LLM がツール呼び出し時に渡す JSON 引数の型。GlobTool コンストラクタの JSON スキーマと対応する。
 */
export interface GlobToolParams {
  /**
   * The glob pattern to match files against
   * （ファイルとの一致判定に使う glob パターン）
   */
  pattern: string;

  /**
   * The directory to search in (optional, defaults to current directory)
   * （検索するディレクトリ。省略可、省略時は現在のディレクトリ＝全ワークスペースディレクトリ）
   */
  path?: string;
}

export interface GlobToolOptions {
  /**
   * A directory the search never leaves: the walk neither enters
   * nor reports anything whose real location is outside it, whatever the
   * pattern's grammar spells. Managed Sessions set it; the ordinary CLI
   * keeps external globs, which ask for permission instead.
   *
   * 日本語
   * 検索が決して外に出ないディレクトリ。パターンの文法でどう書かれていても、実体の場所がこの外にあるものは
   * 走査も報告もしない。Managed Session がこれを設定する。通常の CLI では外部への glob を許し、
   * その代わりに権限確認を求める。
   */
  containmentRoot?: string;
  /** Runs each search in a terminable worker; ordinary CLI callers omit it. （各検索を強制終了可能なワーカーで実行する際のタイムアウト(ms)。通常の CLI 呼び出し元は省略する） */
  executionTimeoutMs?: number;
}

// 【補足】1 回分のツール呼び出しを表すクラス。BaseToolInvocation<引数型, 結果型> はジェネリクスで、
// Java の抽象クラス + 型パラメータと同様。コンストラクタ引数の `private config: Config` は
// TypeScript の「パラメータプロパティ」で、宣言と同時にフィールドへ代入される。
class GlobToolInvocation extends BaseToolInvocation<
  GlobToolParams,
  ToolResult
> {
  private fileService: FileDiscoveryService;

  constructor(
    private config: Config,
    params: GlobToolParams,
    private readonly containmentRoot?: string,
    private readonly executionTimeoutMs?: number,
  ) {
    super(params);
    this.fileService = config.getFileService();
  }

  // 【補足】UI の確認ダイアログやログに表示される、この呼び出しの短い説明（例: `'**/*.ts' in src`）。
  getDescription(): string {
    let description = `'${this.params.pattern}'`;
    if (this.params.path) {
      const displayPath = formatDisplayPath(
        this.params.path,
        this.config.getTargetDir(),
      );
      description += ` in ${displayPath}`;
    }

    return description;
  }

  /**
   * Returns 'ask' for paths outside the workspace, so that external glob
   * searches require user confirmation.
   *
   * 日本語
   * ワークスペース外のパスには 'ask' を返し、外部への glob 検索にはユーザー確認を必須にする。
   * 【補足】path 省略時とメモリのベースディレクトリ（~/.qwen 配下のメモリ）配下は 'allow'。
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    if (!this.params.path) {
      return 'allow'; // Default workspace directory （既定のワークスペースディレクトリ）
    }
    const workspaceContext = this.config.getWorkspaceContext();
    const resolvedPath = resolvePath(
      this.config.getTargetDir(),
      this.params.path,
    );
    if (
      workspaceContext.isPathWithinWorkspace(resolvedPath) ||
      isSubpath(getMemoryBaseDir(), resolvedPath)
    ) {
      return 'allow';
    }
    return 'ask';
  }

  // 【補足】1 ディレクトリ分の検索を実行する。executionTimeoutMs が未指定なら同一スレッドで
  // searchGlobDirectory() を直接呼び、指定されていればワーカースレッドで実行してタイムアウト/中断時に terminate する。
  private async globInDirectory(
    searchDir: string,
    pattern: string,
    signal: AbortSignal,
    entryLimit: number,
  ): Promise<{ entries: GlobPath[]; hitLimit: boolean }> {
    const options: GlobDirectorySearch = {
      searchDir,
      pattern,
      entryLimit,
      projectRoot: this.config.getTargetDir(),
      fileFilteringOptions: this.getFileFilteringOptions(),
      containmentRoot: this.containmentRoot,
    };
    const timeoutMs = this.executionTimeoutMs;
    if (timeoutMs === undefined) {
      return searchGlobDirectory(options, this.fileService, signal);
    }

    signal.throwIfAborted();
    // A timer on the matching thread cannot interrupt a backtracking regexp.
    // マッチングを行っているのと同じスレッド上のタイマーでは、バックトラッキング中の正規表現を中断できない。
    // 【補足】JavaScript はシングルスレッドなので、同期的に重い処理が走るとタイマーのコールバックが実行されない。
    // そのため別スレッド（Worker）で実行し、メインスレッドからスレッドごと終了させる。
    const workerFile = path.join(
      resolveBundleDir(import.meta.url),
      'glob-search-worker.js',
    );
    // tsx must register its loader inside a worker running source files.
    // TypeScript ソースのまま実行しているワーカーでは、ワーカー内で tsx のローダーを登録する必要がある。
    // 【補足】開発時（`npm run dev` で .ts を直接実行し、ビルド済み worker の .js が無い場合）は、
    // tsx を register してから glob-search-worker.ts を import する data: URL のモジュールをワーカーとして起動する。
    const workerEntry =
      import.meta.url.endsWith('.ts') && !existsSync(workerFile)
        ? new URL(
            `data:text/javascript,${encodeURIComponent(
              `import { register } from ${JSON.stringify(import.meta.resolve('tsx/esm/api'))}; register(); await import(${JSON.stringify(new URL('./glob-search-worker.ts', import.meta.url).href)});`,
            )}`,
          )
        : workerFile;
    const worker = new Worker(workerEntry, { workerData: options });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort = () => {};
    // 【補足】ワーカーの結果を Promise に変換する。以下のいずれか最初に起きたもので決着する:
    //  1. 'message' → 結果を GlobPath 形式に戻して resolve
    //  2. 'error' / 'exit'（結果前の終了）→ reject
    //  3. タイムアウト → 絞り込みを促すエラーで reject
    //  4. AbortSignal の中断 → signal.reason で reject
    // finally で必ずタイマー解除・リスナー解除・ワーカー終了を行い、スレッドのリークを防ぐ。
    try {
      return await new Promise<{ entries: GlobPath[]; hitLimit: boolean }>(
        (resolve, reject) => {
          onAbort = () => reject(signal.reason);
          worker.once('message', (reply: GlobDirectoryReply) =>
            resolve({
              entries: reply.entries.map((entry) => ({
                fullpath: () => entry.path,
                mtimeMs: entry.mtimeMs,
              })),
              hitLimit: reply.hitLimit,
            }),
          );
          worker.once('error', () =>
            reject(new Error('Glob search worker failed.')),
          );
          worker.once('exit', () =>
            reject(new Error('Glob search worker exited before a result.')),
          );
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `Glob search exceeded ${timeoutMs / 1000} seconds. Narrow the pattern or path and retry.`,
                ),
              ),
            timeoutMs,
          );
          signal.addEventListener('abort', onAbort, { once: true });
          if (signal.aborted) onAbort();
        },
      );
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      await worker.terminate();
    }
  }

  // 【補足】ツールの実行本体。ツールスケジューラ（packages/core/src/core/coreToolScheduler.ts 等）から
  // 権限確認後に呼ばれる【推測】。エラーは例外にせず ToolResult.error に詰めて返す（LLM にエラー内容を伝えるため）。
  async execute(signal: AbortSignal): Promise<ToolResult> {
    try {
      // Determine which directories to search
      // 検索対象のディレクトリを決める
      const searchDirs: string[] = [];
      let searchLocationDescription: string;

      if (this.params.path) {
        // User specified a path — search only that directory
        // パスが指定された場合 — そのディレクトリだけを検索する
        const searchDirAbs = resolveAndValidatePath(
          this.config,
          this.params.path,
          { allowExternalPaths: true },
        );
        searchDirs.push(searchDirAbs);
        searchLocationDescription = `within ${searchDirAbs}`;
      } else {
        // No path specified — search all workspace directories
        // パス未指定 — すべてのワークスペースディレクトリを検索する
        const workspaceDirs = this.config
          .getWorkspaceContext()
          .getDirectories();
        searchDirs.push(...workspaceDirs);
        searchLocationDescription =
          workspaceDirs.length > 1
            ? `across ${workspaceDirs.length} workspace directories`
            : `in the workspace directory`;
      }

      // Collect entries from all search directories
      // すべての検索ディレクトリからエントリを集める
      // 【補足】合計 MAX_GLOB_COLLECTED_ENTRIES 件に達したら打ち切る。残り枠（remainingEntries）を各ディレクトリの上限として渡す。
      const pattern = this.params.pattern;
      const allFilteredEntries: GlobPath[] = [];
      const seenPaths = new Set<string>();
      let hitCollectionLimit = false;

      for (const searchDir of searchDirs) {
        const remainingEntries =
          MAX_GLOB_COLLECTED_ENTRIES - allFilteredEntries.length;
        if (remainingEntries <= 0) {
          hitCollectionLimit = true;
          break;
        }
        const { entries, hitLimit } = await this.globInDirectory(
          searchDir,
          pattern,
          signal,
          remainingEntries,
        );
        hitCollectionLimit ||= hitLimit;
        for (const entry of entries) {
          // Deduplicate entries that might appear in overlapping directories
          // 重複するディレクトリ（ネストしたワークスペース等）で同じファイルが現れる場合に重複を除く
          const normalized = normalizePathForComparison(entry.fullpath());
          if (!seenPaths.has(normalized)) {
            seenPaths.add(normalized);
            allFilteredEntries.push(entry);
          }
        }
      }

      const filteredEntries = allFilteredEntries;

      if (!filteredEntries || filteredEntries.length === 0) {
        return {
          llmContent: `No files found matching pattern "${this.params.pattern}" ${searchLocationDescription}`,
          returnDisplay: `No files found`,
        };
      }

      // Set filtering such that we first show the most recent files
      // 最近のファイルを先に表示するよう並べ替え条件を設定する
      const oneDayInMs = 24 * 60 * 60 * 1000;
      const nowTimestamp = new Date().getTime();

      // Sort the filtered entries using the new helper function
      // 新しいヘルパー関数で絞り込み済みのエントリを並べ替える
      const sortedEntries = sortFileEntries(
        filteredEntries,
        nowTimestamp,
        oneDayInMs,
      );

      const totalFileCount = sortedEntries.length;
      // 【補足】表示件数は MAX_FILE_COUNT と設定の「ツール出力の最大行数」の小さい方。
      const fileLimit = Math.min(
        MAX_FILE_COUNT,
        this.config.getTruncateToolOutputLines(),
      );
      const truncated = hitCollectionLimit || totalFileCount > fileLimit;

      // Limit to fileLimit if needed
      // 必要なら fileLimit 件に制限する
      const entriesToShow = truncated
        ? sortedEntries.slice(0, fileLimit)
        : sortedEntries;

      const sortedAbsolutePaths = entriesToShow.map((entry) =>
        entry.fullpath(),
      );
      const fileListDescription = sortedAbsolutePaths.join('\n');

      let resultMessage = hitCollectionLimit
        ? `Found at least ${totalFileCount} file(s) matching "${this.params.pattern}" ${searchLocationDescription}`
        : `Found ${totalFileCount} file(s) matching "${this.params.pattern}" ${searchLocationDescription}`;
      resultMessage += `, sorted by modification time (newest first):\n---\n${fileListDescription}`;

      // Add truncation notice if needed
      // 必要なら切り詰めの通知を追加する
      // 【補足】収集上限に達した場合は「総数が不明」なので絞り込みを促し、表示上限だけの場合は省略件数を示す。
      if (hitCollectionLimit) {
        resultMessage += `\n---\n[Results truncated after scanning ${totalFileCount} matching files. Narrow the pattern or path.]`;
      } else if (truncated) {
        const omittedFiles = totalFileCount - fileLimit;
        const fileTerm = omittedFiles === 1 ? 'file' : 'files';
        resultMessage += `\n---\n[${omittedFiles} ${fileTerm} truncated] ...`;
      }

      // 【補足】llmContent は LLM に返す本文、returnDisplay は UI 表示用の短い要約。
      return {
        llmContent: resultMessage,
        returnDisplay: `${hitCollectionLimit ? 'Found at least' : 'Found'} ${totalFileCount} matching file(s)${truncated ? ' (truncated)' : ''}`,
        resultFilePaths: sortedAbsolutePaths,
        // The certified count covers the collected set, not the display
        // slice — containment consumers must check this, never the slice.
        // 保証された件数は表示用のスライスではなく収集した全体を対象とする。
        // 封じ込め（containment）を利用する側は必ずこちらを確認し、スライスを見てはならない。
        collectedFilePaths: sortedEntries.map((entry) => entry.fullpath()),
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      debugLogger.error(`GlobLogic execute Error: ${errorMessage}`, error);
      const rawError = `Error during glob search operation: ${errorMessage}`;
      return {
        llmContent: rawError,
        returnDisplay: `Error: ${errorMessage || 'An unexpected error occurred.'}`,
        error: {
          message: rawError,
          type: ToolErrorType.GLOB_EXECUTION_ERROR,
        },
      };
    }
  }

  // 【補足】設定のファイルフィルタ（gitignore/qwenignore 尊重など）を取得し、未設定の項目は既定値で埋める。
  private getFileFilteringOptions(): FileFilteringOptions {
    const options = this.config.getFileFilteringOptions?.();
    return {
      respectGitIgnore:
        options?.respectGitIgnore ??
        DEFAULT_FILE_FILTERING_OPTIONS.respectGitIgnore,
      respectQwenIgnore:
        options?.respectQwenIgnore ??
        DEFAULT_FILE_FILTERING_OPTIONS.respectQwenIgnore,
      customIgnoreFiles:
        options?.customIgnoreFiles ??
        DEFAULT_FILE_FILTERING_OPTIONS.customIgnoreFiles,
    };
  }
}

/**
 * Implementation of the Glob tool logic
 * （Glob ツールのロジックの実装）
 * 【補足】ツールの宣言（名前・LLM 向けの説明文・引数の JSON スキーマ）を持ち、
 * 呼び出しごとに createInvocation() で GlobToolInvocation を生成する。Kind.Search は読み取り専用の検索系ツールの分類。
 */
export class GlobTool extends BaseDeclarativeTool<GlobToolParams, ToolResult> {
  static readonly Name = ToolNames.GLOB;

  constructor(
    private config: Config,
    private readonly options: GlobToolOptions = {},
  ) {
    super(
      GlobTool.Name,
      ToolDisplayNames.GLOB,
      'Fast file pattern matching tool that works with any codebase size\n- Supports glob patterns like "**/*.js" or "src/**/*.ts"\n- Returns matching file paths sorted by modification time\n- Use this tool when you need to find files by name patterns',
      Kind.Search,
      {
        properties: {
          pattern: {
            description: 'The glob pattern to match files against',
            type: 'string',
          },
          path: {
            description:
              'The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter "undefined" or "null" - simply omit it for the default behavior. Must be a valid directory path if provided.',
            type: 'string',
          },
        },
        required: ['pattern'],
        type: 'object',
      },
    );
  }

  /**
   * Validates the parameters for the tool.
   * （ツールの引数を検証する。問題があればエラーメッセージ文字列、問題なければ null を返す）
   */
  protected override validateToolParamValues(
    params: GlobToolParams,
  ): string | null {
    if (
      !params.pattern ||
      typeof params.pattern !== 'string' ||
      params.pattern.trim() === ''
    ) {
      return "The 'pattern' parameter cannot be empty.";
    }

    // Only validate path if one is provided
    // パスが指定された場合のみ検証する
    // 【補足】ここで params.path をエスケープ解除・トリムした値に書き換えている（引数オブジェクトを直接変更する点に注意）。
    if (params.path) {
      params.path = unescapePath(params.path.trim());
      try {
        resolveAndValidatePath(this.config, params.path, {
          allowExternalPaths: true,
        });
      } catch (error) {
        return getErrorMessage(error);
      }
    }

    return null;
  }

  // 【補足】検証済みの引数から実行用の Invocation を生成する。containmentRoot とタイムアウトはツール生成時のオプションから引き継ぐ。
  protected createInvocation(
    params: GlobToolParams,
  ): ToolInvocation<GlobToolParams, ToolResult> {
    return new GlobToolInvocation(
      this.config,
      params,
      this.options.containmentRoot,
      this.options.executionTimeoutMs,
    );
  }
}
