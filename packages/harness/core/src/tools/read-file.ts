/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Read ツール（モデルがファイルを読むためのツール）の実装。
// テキストだけでなく、画像（png/jpg/gif/webp）、PDF、Jupyter ノートブック（.ipynb）、SVG も扱う。
// 主な責務:
//   - パスの解決と検証（存在確認、デバイスファイルやバイナリの拒否、似た名前のファイルの提案）
//   - offset / limit による部分読み取り、サイズ・トークン数の上限チェックと自動的な部分表示（auto partial）
//   - 読んだファイルの状態を FileStateCache に記録（Edit ツールが「読まずに編集」を防ぐため、
//     また shell-file-state.ts が変更検知に使うため）
//   - 同じ内容の再読み込みを「変更なし」スタブで返してトークンを節約
//   - 読んだパスに応じた JIT コンテキスト（サブディレクトリの指示ファイル）や条件付きスキルの有効化
// 登録元: config/config.ts で `registry.registerTool(new ReadFileTool(this))`。
// readTextFileWithLimits() は attachments/generators/file-generators.ts（@ メンションの添付）からも使われる。
import {
  trackFileStateResult,
  createFileStateCacheWithSizeLimit,
  type FileStateCache,
} from '../utils/fileStateCache.js';
import {
  runReadFileExecution,
  readFileStage,
  ReadFileTimeoutError,
} from '../utils/readFileExecution.js';
import path from 'node:path';
import fs from 'node:fs';
import {
  resolveReadPartialGate,
} from '../config-service/features/readPartial.js';




import { makeRelative, shortenPath, expandPath } from '../utils/paths.js';
import {
  inferEntrySurface,
  isLocalCliHost,
} from '../utils/entry-surface.js';
import { getSessionCwd } from '../utils/Shell.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolLocation,
  type FileReadResult,
  type ToolResult,
} from './tools.js';
import type { ToolUseContext } from './tool-types.js';
import { readContract } from '../codemode/contracts.js';
import { ToolErrorType } from './tool-error.js';

import type { PartListUnion, PartUnion } from '@google/genai';
import type { Config } from '../config/config.js';

import {
  READ_FILE_TOOL_NAME,
  READ_FILE_DISPLAY_NAME,
  GREP_TOOL_NAME,
} from './tool-names.js';
import { CORE_TOOL_SET } from './definitions/coreTools.js';
import { BINARY_EXTENSIONS } from '../utils/ignorePatterns.js';
import {
  findSimilarFile,
  suggestPathUnderCwd,
  getAlternateScreenshotPath,
  FILE_NOT_FOUND_CWD_NOTE,
} from '../utils/fileSuggestions.js';
import {
  readImageWithMediaLimits,
  maybeResizeAndDownsampleImageBuffer,
} from '../utils/imageReader.js';
import {
  ASCII_TOKENS_PER_CHAR,
  estimateTextTokens,
} from '../utils/tokenCalculation.js';
import { addLineNumbers } from '../utils/lineNumbers.js';
import {
  readFileInRange,
  FileTooLargeError,
} from '../utils/readFileInRange.js';
import { notTextReadNote } from '../utils/fileWriteUtils.js';
import {
  DEFAULT_MAX_LINES_TEXT_FILE,
  MAX_OUTPUT_SIZE,
  MAX_READ_TOKENS,
  PDF_MAX_PAGES_PER_READ,
  PDF_AT_MENTION_INLINE_THRESHOLD,
} from '../utils/constants.js';
import { isNodeError } from '../utils/errors.js';
import {
  readNotebook,
  cellContentToText,
  cellOutputToText,
  getNotebookImageParts,
} from '../utils/notebook.js';
import { parsePDFPageRange } from '../utils/pdfUtils.js';
import { getPDFPageCount, extractPDFPages } from '../utils/pdf.js';
import {
  activateConditionalSkillsForPath,
  discoverJitContext,
} from './jit-context.js';
import { isAutoMemoryFile } from '../memory/structured-memory-store.js';
import { memoryFreshnessNote } from '../memory/memory-age.js';
import { isVisionSupportedModel } from '../config/models.js';
import { resolvePromptBundleForModel } from '../prompts/bundle-resolver.js';
import { getReadFileDescription } from './definitions/tool-prompts/read-file.js';

// 【補足】エラー時の構造化結果（toolUseResult）を作る小さなヘルパー。
function readFileErrorToolUseResult(errorType: ToolErrorType): {
  errorType: ToolErrorType;
} {
  return { errorType };
}

// 【補足】テキスト読み取り成功時の構造化結果（FileReadResult の 'text' 形式）を作る。
// startLine は 1 始まりの開始行、numLines は返した行数、totalLines はファイル全体の行数。
function textReadToolUseResult(
  filePath: string,
  content: string,
  numLines: number,
  startLine: number,
  totalLines: number,
): FileReadResult {
  return {
    type: 'text',
    file: {
      filePath,
      content,
      numLines,
      startLine,
      totalLines,
    },
  };
}

// 【補足】ファイルの更新時刻（ミリ秒、整数に切り捨て）を取得する。readFileStage() は処理段階名を付けて
// タイムアウト・計測の対象にするラッパー（utils/readFileExecution.ts）。失敗時は undefined。
async function getFileMtimeMs(filePath: string): Promise<number | undefined> {
  try {
    const stats = await readFileStage('stat', () => fs.promises.stat(filePath));
    return Math.floor(stats.mtimeMs);
  } catch {
    // Let the normal read path report file access errors.
    // ファイルアクセスのエラーは、通常の読み取り処理の側に報告させる。
    return undefined;
  }
}

/**
 * Device files that would hang the process: infinite output or blocking input.
 * Checked by path only (no I/O).
 *
 * 日本語
 * プロセスを固まらせてしまうデバイスファイル: 無限に出力が続くもの、または入力待ちでブロックするもの。
 * パスだけで判定する（I/O は行わない）。
 * 【補足】例: /dev/zero を読むと終わりなくゼロが返り、/dev/stdin や /dev/tty は入力待ちで止まる。
 */
const BLOCKED_DEVICE_PATHS = new Set([
  '/dev/zero',
  '/dev/random',
  '/dev/urandom',
  '/dev/full',
  '/dev/stdin',
  '/dev/tty',
  '/dev/console',
  '/dev/stdout',
  '/dev/stderr',
  '/dev/fd/0',
  '/dev/fd/1',
  '/dev/fd/2',
]);

// 【補足】上の一覧に加え、/proc/<pid>/fd/0〜2（各プロセスの標準入出力）も拒否する。
function isBlockedDevicePath(filePath: string): boolean {
  if (BLOCKED_DEVICE_PATHS.has(filePath)) return true;
  if (
    filePath.startsWith('/proc/') &&
    (filePath.endsWith('/fd/0') ||
      filePath.endsWith('/fd/1') ||
      filePath.endsWith('/fd/2'))
  ) {
    return true;
  }
  return false;
}

/** Image extensions handled natively by this tool (and the attachment pipeline). （このツール（および添付処理）がネイティブに扱う画像の拡張子。） */
export const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);

/**
 * Check if a file has a known binary extension (excluding images/PDF/SVG
 * which this tool handles natively).
 *
 * 日本語
 * ファイルが既知のバイナリ拡張子を持つかを確認する（このツールがネイティブに扱う画像/PDF/SVG は除く）。
 */
function hasBinaryExtension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  if (!ext) return false;
  if (IMAGE_EXTENSIONS.has(ext.slice(1))) return false;
  if (ext === '.pdf' || ext === '.svg') return false;
  return BINARY_EXTENSIONS.includes(ext);
}

/** Token estimation error. （トークン数の見積もりが上限を超えたことを表すエラー。） */
// 【補足】メッセージはモデルにそのまま返り、「offset/limit で範囲を絞るか検索を使え」と次の行動を促す。
// `public tokenCount: number` のようにコンストラクタ引数に public を付けると、同名のフィールド宣言と代入を
// 兼ねる（TypeScript のパラメータプロパティ。Java の「フィールド＋コンストラクタ代入」の省略形）。
export class MaxFileReadTokenExceededError extends Error {
  constructor(
    public tokenCount: number,
    public maxTokens: number,
  ) {
    super(
      `File content (${tokenCount} tokens) exceeds maximum allowed tokens (${maxTokens}). Use offset and limit parameters to read specific portions of the file, or search for specific content instead of reading the whole file.`,
    );
    this.name = 'MaxFileReadTokenExceededError';
  }
}

// 【補足】トークン上限に対して実際に使う割合（85%）。行番号や続きの案内文の分の余白を残す。
const READ_TOKEN_TRUNCATION_MARGIN = 0.85;

/**
 * Trim text to complete lines below the token budget. The margin leaves room
 * for line numbers and the PARTIAL-view continuation note added to the result.
 *
 * 日本語
 * テキストを、トークン予算に収まる「完全な行」単位で切り詰める。余白（margin）は、結果に付け足す
 * 行番号と PARTIAL 表示（部分表示）の続き案内のための分。
 * 【補足】先頭から 1 行ずつトークン数を見積もって積み上げ、予算を超える直前で止める。
 * 1 行も収まらなければ null（呼び出し側は元のエラーを投げる）。
 */
function truncateToTokenBudget(
  content: string,
  maxTokens: number,
): { content: string; lineCount: number } | null {
  const availableTokens = maxTokens * READ_TOKEN_TRUNCATION_MARGIN;
  const lines = content.split('\n');
  const selectedLines: string[] = [];
  let selectedTokens = 0;

  for (const line of lines) {
    const lineTokens =
      estimateTextTokens(line) +
      (selectedLines.length ? ASCII_TOKENS_PER_CHAR : 0);
    if (selectedTokens + lineTokens > availableTokens) break;
    selectedLines.push(line);
    selectedTokens += lineTokens;
  }

  return selectedLines.length > 0
    ? {
        content: selectedLines.join('\n'),
        lineCount: selectedLines.length,
      }
    : null;
}

// 【補足】見積もりトークン数が上限を超えたら MaxFileReadTokenExceededError を投げる。
function checkReadTokenBudget(estimate: number, maxTokens: number): void {
  if (estimate > maxTokens) {
    throw new MaxFileReadTokenExceededError(estimate, maxTokens);
  }
}

// 【補足】内容全体のトークン数が上限以内かを検証する公開関数（_ext は現在未使用。先頭の _ は未使用引数の慣習）。
export async function validateContentTokens(
  content: string,
  _ext: string,
  maxTokens: number,
): Promise<void> {
  checkReadTokenBudget(Math.ceil(estimateTextTokens(content)), maxTokens);
}

/** Shared bounded text read. Whole-file consumers must never diff a partial page. （上限付きテキスト読み取りの共通処理。ファイル全体を必要とする利用者が、部分ページを差分比較してはならない。） */
// 【補足】options の意味:
//   - offset / limit: 1 始まりの開始行と行数（limit 省略時は DEFAULT_MAX_LINES_TEXT_FILE 行まで）
//   - wholeFile: true ならファイル全体を読む（offset/limit は無視、自動部分表示もしない）
//   - maxTokens: トークン上限（MAX_READ_TOKENS を超える値は MAX_READ_TOKENS に丸める）
//   - allowAutoPartial: 上限を超えたとき、エラーにせず収まる分だけ返すことを許可する
// 処理の流れ:
//   1. readFileInRange() で指定範囲を読む（limit 未指定ならバイト数上限 MAX_OUTPUT_SIZE も適用）
//   2. バイト数上限で切られた場合、自動部分表示が許されていなければ FileTooLargeError
//   3. トークン数を見積もり、上限超過なら自動部分表示が許されていれば truncateToTokenBudget() で切り詰め、
//      許されていなければ MaxFileReadTokenExceededError
//   4. 元の結果に、切り詰め後の内容・元トークン数・自動部分表示フラグなどを加えて返す
export async function readTextFileWithLimits(
  filePath: string,
  _ext: string,
  options: {
    offset?: number;
    limit?: number;
    signal?: AbortSignal;
    wholeFile?: boolean;
    maxTokens?: number;
    allowAutoPartial?: boolean;
  } = {},
) {
  const { signal } = options;
  const maxTokens =
    options.maxTokens !== undefined &&
    Number.isFinite(options.maxTokens) &&
    options.maxTokens > 0
      ? Math.min(options.maxTokens, MAX_READ_TOKENS)
      : MAX_READ_TOKENS;
  const limit = options.wholeFile ? undefined : options.limit;
  const allowAutoPartial =
    options.allowAutoPartial === true && !options.wholeFile;
  const rangeResult = await readFileInRange(
    filePath,
    options.wholeFile ? 0 : Math.max(options.offset ?? 1, 1) - 1,
    options.wholeFile ? undefined : (limit ?? DEFAULT_MAX_LINES_TEXT_FILE),
    limit === undefined ? MAX_OUTPUT_SIZE : undefined,
    signal,
    !options.wholeFile && limit === undefined
      ? { truncateOnByteLimit: true }
      : undefined,
  );
  let { content, lineCount } = rangeResult;
  const { totalBytes, truncatedByBytes } = rangeResult;
  const originalTokens = Math.ceil(estimateTextTokens(content));
  const retainedBytesBeforeTokens = Buffer.byteLength(content);
  if (truncatedByBytes && (!allowAutoPartial || lineCount === 0)) {
    throw new FileTooLargeError(totalBytes, MAX_OUTPUT_SIZE);
  }
  let truncatedByTokens = false;
  try {
    await readFileStage('content_processing', async () =>
      checkReadTokenBudget(originalTokens, maxTokens),
    );
  } catch (error) {
    if (
      !allowAutoPartial ||
      !(error instanceof MaxFileReadTokenExceededError)
    ) {
      throw error;
    }
    const truncated = truncateToTokenBudget(content, maxTokens);
    if (!truncated) throw error;
    content = truncated.content;
    lineCount = truncated.lineCount;
    truncatedByTokens = true;
  }
  return {
    ...rangeResult,
    content,
    lineCount,
    originalTokens,
    retainedBytesBeforeTokens,
    truncatedByTokens,
    isAutoPartial: Boolean(truncatedByBytes || truncatedByTokens),
  };
}

/**
 * Parameters for the ReadFile tool.
 *
 * 日本語
 * ReadFile ツールのパラメータ（モデルが渡す引数）。
 */
export interface ReadFileToolParams {
  /** The path to the file to read. （読み込むファイルのパス。） */
  file_path: string;
  /** The line number to start reading from (1-based, optional). （読み始める行番号。1 始まり、省略可。） */
  offset?: number;
  /** The maximum number of text lines to read (defaults to 2000). （読み込む最大行数。省略時は 2000。） */
  limit?: number;
  /** Page range for PDF files (e.g., "1-5", "3", "10-20"). （PDF のページ範囲。例: "1-5"、"3"、"10-20"。） */
  pages?: string;
}

// 【補足】1 回分の Read 実行を表すクラス。ReadFileTool.createInvocation() で毎回生成される。
// 呼び出し経路は 2 つ:
//   - execute(signal): 単純な実行（既定の上限を使う）
//   - executeWithContext(ctx): ツール実行基盤から ToolUseContext 付きで呼ばれる経路（通常はこちら）。
//     ctx から読み取り上限・モデル情報・ファイル状態キャッシュ・重複読み取り抑止の可否などを受け取る
// どちらも executeBounded() → _executeInternal() の順に処理する。
export class ReadFileToolInvocation extends BaseToolInvocation<
  ReadFileToolParams,
  ToolResult
> {
  private readonly resolvedPath: string;
  private readonly cwd: string;
  private maxReadTokens = MAX_READ_TOKENS;
  private defaultLineLimit: number | undefined = DEFAULT_MAX_LINES_TEXT_FILE;
  protected readonly readFileStage = readFileStage;
  /** A CodeMode host delivers the image itself, so the result must carry base64. （Code Mode のホストは画像を自分で届けるので、結果に base64 データを含めなければならない。） */
  protected hostImageRead = false;
  constructor(
    protected readonly config: Config,
    params: ReadFileToolParams,
    _toolName?: string,
    _toolDisplayName?: string,
  ) {
    super(params, _toolName, _toolDisplayName);
    this.cwd = getSessionCwd(this.config);
    this.resolvedPath = expandPath(this.params.file_path, this.cwd);
    // Permission checks and hooks receive this same input object. Pin their
    // target to the path this invocation will actually read.
    // 権限チェックやフックはこれと同じ入力オブジェクトを受け取る。それらの対象を、この呼び出しが
    // 実際に読むパスに固定する（`~/x` や相対パスのまま判定され、実際の読み取り先とずれるのを防ぐ）。
    this.params.file_path = this.resolvedPath;
  }

  getDescription(): string {
    const relativePath = makeRelative(
      this.resolvedPath,
      this.config.getTargetDir(),
    );
    return shortenPath(relativePath);
  }

  // 【補足】このツール呼び出しが対象とするファイル位置（UI でのファイルリンク表示や IDE 連携に使われる）。
  override toolLocations(): ToolLocation[] {
    return [
      {
        path: this.resolvedPath,
        line: this.params.offset,
      },
    ];
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    this.maxReadTokens = MAX_READ_TOKENS;
    this.defaultLineLimit = DEFAULT_MAX_LINES_TEXT_FILE;
    return this.executeBounded(signal);
  }

  // 【補足】ctx の主な使い道:
  //   - fileReadingLimits.wholeFile: true なら行数上限なし、maxTokens: トークン上限の上書き
  //   - resultConsumption === 'programmatic'（Code Mode のスクリプトが結果を受け取る）の場合、
  //     画像（ホストが画像を扱えない場合）・PDF・ノートブックは非対応としてエラーを返す
  //   - mainAgent 判定: サブエージェント（agentId あり）や内部実行でなければメインエージェント
  //   - 重複読み取り抑止: モデル起点の呼び出しで、programmatic でなく、明示的に無効化されていない場合のみ
  override async executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    this.defaultLineLimit =
      ctx.fileReadingLimits?.wholeFile === true
        ? undefined
        : DEFAULT_MAX_LINES_TEXT_FILE;
    const maxTokens = ctx.fileReadingLimits?.maxTokens;
    this.maxReadTokens =
      maxTokens !== undefined && Number.isFinite(maxTokens) && maxTokens > 0
        ? Math.min(maxTokens, MAX_READ_TOKENS)
        : MAX_READ_TOKENS;
    this.hostImageRead = ctx.hostImageRead === true;
    const ext = path.extname(this.resolvedPath).toLowerCase().slice(1);
    if (
      ctx.resultConsumption === 'programmatic' &&
      ((IMAGE_EXTENSIONS.has(ext) && !this.hostImageRead) ||
        ext === 'pdf' ||
        ext === 'ipynb')
    ) {
      const message = 'Programmatic Read supports text files only';
      return {
        llmContent: message,
        returnDisplay: message,
        error: { message, type: ToolErrorType.READ_CONTENT_FAILURE },
      };
    }
    return this.executeBounded(
      ctx.signal,
      ctx.modelKey,
      ctx.fileReadState ?? this.config.fileReadState,
      !ctx.agentId && !ctx.internalExecutionOwner,
      (ctx.invocationOrigin ?? 'model') === 'model' &&
        ctx.resultConsumption !== 'programmatic' &&
        ctx.dedupUnchangedReads !== false,
      ctx.modelEntry,
    );
  }

  // 【補足】タイムアウト管理付きで読み取りを実行する。手順:
  //   1. 自動部分表示（auto partial）を許すか決める（メインエージェント・TUI・ローカル CLI の場合のみ、機能ゲート経由）
  //   2. runReadFileExecution() でタイムアウト付き実行。その中で:
  //      a. 読むパスに応じた条件付きスキルを有効化
  //      b. 一時的なキャッシュ pendingState に結果の状態を書き、_executeInternal() で実際に読む
  //      c. 中断されていなければ JIT コンテキスト（読んだファイル周辺の指示ファイル）を探索
  //      d. 最後まで中断されなかった場合だけ pendingState を本物のキャッシュ fileReadState へ反映
  //   3. 読み取りタイムアウト（ReadFileTimeoutError）はモデル向けのエラー結果に変換する
  // `import('../provider/model/model.js').Model` は型の場所でのインライン import（型だけを参照する書き方）。
  private async executeBounded(
    signal: AbortSignal,
    modelKey = this.config.getModel?.(),
    fileReadState = this.config.fileReadState,
    mainAgent = false,
    dedupUnchangedReads = false,
    modelEntry?: import('../provider/model/model.js').Model,
  ): Promise<ToolResult> {
    // Partial reads are only auto-truncated for local TUI model-facing reads.
    // 部分読み取りの自動切り詰めは、ローカルの TUI でモデル向けに読む場合に限る。
    const allowAutoPartialRead = resolveReadPartialGate(
      mainAgent &&
        inferEntrySurface(this.config) === 'tui' &&
        isLocalCliHost(),
    ).enabled;
    let result: ToolResult;
    try {
      result = await runReadFileExecution(
        signal,
        async (readSignal) => {
          activateConditionalSkillsForPath(this.config, this.resolvedPath);
          // 本次读取先暂存；发现和取消检查结束后才更新会话缓存。
          // （中国語コメントの訳）今回の読み取り結果はいったん一時保存し、コンテキスト探索と中断チェックが
          // 終わってからセッションのキャッシュを更新する。
          // 【補足】途中で中断された読み取りを「読んだ」とキャッシュに記録すると、モデルが実際には内容を
          // 受け取っていないのに Edit が許可されてしまうため。
          const pendingState = createFileStateCacheWithSizeLimit(
            1,
            fileReadState.maxSize,
          );
          const result = await this._executeInternal(
            readSignal,
            modelKey,
            pendingState,
            allowAutoPartialRead,
            dedupUnchangedReads ? fileReadState : undefined,
            modelEntry,
          );
          readSignal.throwIfAborted();
          if (result.error) return result;
          await readFileStage('context_discovery', () =>
            discoverJitContext(this.config, this.resolvedPath, readSignal),
          );
          readSignal.throwIfAborted();
          for (const [filePath, state] of pendingState.entries())
            fileReadState.set(filePath, state);
          return trackFileStateResult(result, fileReadState, this.resolvedPath);
        },
        this.config.getSessionId?.(),
      );
    } catch (error) {
      if (!(error instanceof ReadFileTimeoutError)) throw error;
      result = {
        llmContent: error.message,
        returnDisplay: error.message,
        error: {
          message: error.message,
          type: ToolErrorType.READ_CONTENT_FAILURE,
        },
        toolUseResult: readFileErrorToolUseResult(
          ToolErrorType.READ_CONTENT_FAILURE,
        ),
      };
    }
    return result;
  }

  // 【補足】ファイル種別ごとに読み取り処理を振り分ける中心メソッド。
  // 振り分け順: ノートブック(.ipynb) → 画像 → PDF → その他（テキスト。SVG もテキストとして読む）。
  // ファイルが存在しない（ENOENT）場合は最外側の catch で、macOS スクリーンショットの別名パスを試し、
  // それでも無ければ似た名前のファイルを提案するエラーを返す。
  // previousReadState は重複読み取り抑止用の既存キャッシュ（抑止しない場合は undefined）。
  private async _executeInternal(
    signal: AbortSignal,
    modelKey = this.config.getModel?.(),
    fileReadState = this.config.fileReadState,
    allowAutoPartialRead = false,
    previousReadState?: FileStateCache,
    modelEntry?: import('../provider/model/model.js').Model,
  ): Promise<ToolResult> {
    const { offset = 1, limit, pages } = this.params;
    const fullFilePath = this.resolvedPath;

    // --- Dispatch by file type ---
    // --- ファイル種別による振り分け ---
    const ext = path.extname(fullFilePath).toLowerCase().slice(1);

    try {
      // --- Notebook (.ipynb) ---
      // --- ノートブック（.ipynb）---
      // 【補足】セル一覧を JSON 化してサイズ・トークン数を検査し、超過なら jq での部分読み取り方法を案内する。
      // 問題なければセルのテキストと出力（テキスト・画像）を順に Part 配列に詰めて返す。
      if (ext === 'ipynb') {
        try {
          const cells = await readFileStage('read_file', () =>
            readNotebook(fullFilePath),
          );
          const cellsJson = JSON.stringify(cells);

          const cellsJsonBytes = Buffer.byteLength(cellsJson);
          if (cellsJsonBytes > MAX_OUTPUT_SIZE) {
            const msg =
              `Notebook content (${cellsJsonBytes} bytes) exceeds maximum allowed size (${MAX_OUTPUT_SIZE} bytes). ` +
              `Use the available shell tool with jq to read specific portions:\n` +
              `  cat "${this.params.file_path}" | jq '.cells[:20]' # First 20 cells\n` +
              `  cat "${this.params.file_path}" | jq '.cells[100:120]' # Cells 100-120\n` +
              `  cat "${this.params.file_path}" | jq '.cells | length' # Count total cells\n` +
              `  cat "${this.params.file_path}" | jq '.cells[] | select(.cell_type=="code") | .source' # All code sources`;
            return {
              llmContent: msg,
              returnDisplay: 'Notebook too large.',
              error: { message: msg, type: ToolErrorType.FILE_TOO_LARGE },
            };
          }

          await readFileStage('content_processing', () =>
            validateContentTokens(cellsJson, ext, this.maxReadTokens),
          );

          // Update file state cache — notebooks are always read in full,
          // so record offset/limit as undefined regardless of what was requested.
          // ファイル状態キャッシュを更新する — ノートブックは常に全体を読むので、
          // 要求された内容に関わらず offset/limit は undefined として記録する。
          const stats = await readFileStage('stat', () =>
            fs.promises.stat(fullFilePath),
          );
          fileReadState.set(fullFilePath, {
            content: cellsJson,
            timestamp: Math.floor(stats.mtimeMs),
            offset: undefined,
            limit: undefined,
          });

          // Build output parts: text cells + image parts interleaved
          // 出力パーツを組み立てる: テキストのセルと画像パーツを交互に並べる
          // 【補足】Part は Gemini API 形式のメッセージ部品（{ text } または { inlineData }）。
          // 連続するテキストは直前の text パーツに連結し、パーツ数を減らしている。
          const parts: PartUnion[] = [];
          for (const cell of cells) {
            // Cell content as text
            // セルの内容をテキストとして追加
            const cellText = cellContentToText(cell);
            if (parts.length > 0) {
              const prev = parts[parts.length - 1];
              if (prev && typeof prev === 'object' && 'text' in prev) {
                prev.text += '\n' + cellText;
              } else {
                parts.push({ text: cellText });
              }
            } else {
              parts.push({ text: cellText });
            }

            // Cell outputs: text and images
            // セルの出力: テキストと画像
            if (cell.outputs) {
              for (const output of cell.outputs) {
                const outputText = cellOutputToText(output);
                if (outputText) {
                  const prev = parts[parts.length - 1];
                  if (prev && typeof prev === 'object' && 'text' in prev) {
                    prev.text += outputText;
                  } else {
                    parts.push({ text: outputText });
                  }
                }
              }
              // Append images after text outputs
              // テキスト出力の後に画像を追加する
              const images = getNotebookImageParts(cell);
              for (const img of images) {
                parts.push({
                  inlineData: {
                    data: img.image_data,
                    mimeType: img.media_type,
                  },
                });
              }
            }
          }

          if (offset > 1 || limit !== undefined) {
            parts.unshift({
              text: `Note: offset and limit parameters are not supported for Jupyter notebooks. The entire notebook (${cells.length} cells) has been returned. Use cell IDs shown in the output to reference specific cells.\n\n`,
            });
          }

          const llmContent: PartListUnion =
            parts.length === 1 ? parts[0] : parts;

          return {
            llmContent,
            returnDisplay: `Read notebook (${cells.length} cells)`,
            toolUseResult: {
              type: 'notebook',
              file: {
                filePath: makeRelative(
                  fullFilePath,
                  this.config.getTargetDir(),
                ),
                cells,
              },
            } satisfies FileReadResult,
          };
        } catch (e) {
          if (isNodeError(e) && e.code === 'ENOENT') {
            throw e; // Let outer ENOENT handler provide "Did you mean?" suggestions （外側の ENOENT 処理に「もしかして？」の候補提示を任せる）
          }
          if (e instanceof MaxFileReadTokenExceededError) {
            return {
              llmContent: e.message,
              returnDisplay: 'Notebook too large.',
              error: { message: e.message, type: ToolErrorType.FILE_TOO_LARGE },
            };
          }
          const msg = e instanceof Error ? e.message : String(e);
          return {
            llmContent: msg,
            returnDisplay: msg,
            error: { message: msg, type: ToolErrorType.READ_CONTENT_FAILURE },
          };
        }
      }

      // Image: normalize only for API/media limits, not the text read token budget.
      // 画像: API/メディアの制限に合わせるためだけに正規化する（テキスト読み取りのトークン予算は適用しない）。
      // 【補足】visionGateOrNull() は、モデルが画像入力に対応していない場合にエラー結果を返す（対応なら null）。
      if (IMAGE_EXTENSIONS.has(ext)) {
        const visionGate = await this.visionGateOrNull(
          'read',
          ext,
          modelKey,
          modelEntry,
        );
        if (visionGate) return visionGate;
        try {
          return await readFileStage('content_processing', () =>
            this.readImageFile(fullFilePath, modelKey, signal),
          );
        } catch (e) {
          if (isNodeError(e) && e.code === 'ENOENT') {
            throw e;
          }
          const msg = e instanceof Error ? e.message : String(e);
          return {
            llmContent: msg,
            returnDisplay: msg,
            error: { message: msg, type: ToolErrorType.READ_CONTENT_FAILURE },
          };
        }
      }

      // PDF: all PDFs go through page extraction (pdftoppm → JPEG images).
      //
      // NOTE: Native PDF reading via application/pdf inlineData is disabled.
      // model API's functionResponse does not reliably handle PDF document
      // blocks — inlineData becomes a detached sibling part and the model only
      // sees "Binary content provided" instead of the actual content.
      // All PDF reads use pdftoppm to convert pages to JPEG images.
      //
      // TODO: Re-enable native PDF path when model API supports PDF in
      // functionResponse. See isPDFSupported() in pdfUtils.ts.
      //
      // 日本語
      // PDF: すべての PDF はページ抽出（pdftoppm → JPEG 画像）を経由する。
      //
      // 注意: application/pdf の inlineData によるネイティブな PDF 読み取りは無効化している。
      // モデル API の functionResponse は PDF ドキュメントのブロックを確実には扱えない — inlineData が
      // 切り離された兄弟パーツになり、モデルには実際の内容ではなく "Binary content provided" としか見えない。
      // そのため、すべての PDF 読み取りで pdftoppm を使ってページを JPEG 画像に変換する。
      //
      // TODO: モデル API が functionResponse 内の PDF に対応したら、ネイティブ PDF の経路を再度有効化する。
      // pdfUtils.ts の isPDFSupported() を参照。
      if (ext === 'pdf') {
        const visionGate = await this.visionGateOrNull(
          'read',
          'pdf',
          modelKey,
          modelEntry,
        );
        if (visionGate) return visionGate;
        try {
          // If pages parameter is provided, extract specific pages as images
          // pages パラメータが指定されていれば、特定のページを画像として抽出する
          if (pages) {
            const parsedRange = parsePDFPageRange(pages);
            const extractResult = await readFileStage(
              'content_processing',
              () => extractPDFPages(fullFilePath, parsedRange ?? undefined),
            );
            if (!extractResult.success) {
              const msg = extractResult.error.message;
              return {
                llmContent: msg,
                returnDisplay: msg,
                error: {
                  message: msg,
                  type: ToolErrorType.READ_CONTENT_FAILURE,
                },
              };
            }

            // Read extracted JPEG images, resize, and build inline data parts
            // 抽出された JPEG 画像を読み込み、サイズを調整して inlineData パーツを作る
            // 【補足】Promise.all で全ページの読み込み・縮小を並行実行する。ファイル名でソートしてページ順を保つ。
            const entries = await readFileStage('read_file', () =>
              fs.promises.readdir(extractResult.data.file.outputDir),
            );
            const imageFiles = entries.filter((f) => f.endsWith('.jpg')).sort();
            const imageParts: PartUnion[] = await Promise.all(
              imageFiles.map(async (f) => {
                const imgPath = path.join(extractResult.data.file.outputDir, f);
                const imgBuffer = await readFileStage('read_file', () =>
                  fs.promises.readFile(imgPath),
                );
                const resized = await readFileStage('content_processing', () =>
                  maybeResizeAndDownsampleImageBuffer(
                    imgBuffer,
                    imgBuffer.length,
                    'jpeg',
                  ),
                );
                return {
                  inlineData: {
                    data: resized.buffer.toString('base64'),
                    mimeType: `image/${resized.mediaType}`,
                  },
                };
              }),
            );

            const pdfRelativePath = makeRelative(
              fullFilePath,
              this.config.getTargetDir(),
            );
            const pdfStats = await readFileStage('stat', () =>
              fs.promises.stat(fullFilePath),
            );
            const llmContent: PartListUnion =
              imageParts.length > 0
                ? imageParts
                : `PDF pages ${pages} from ${pdfRelativePath} did not produce page images.`;

            return {
              llmContent,
              returnDisplay: `Read PDF pages ${pages} (${imageFiles.length} pages)`,
              toolUseResult: {
                type: 'parts',
                file: {
                  filePath: pdfRelativePath,
                  originalSize: pdfStats.size,
                  count: imageFiles.length,
                  outputDir: extractResult.data.file.outputDir,
                },
              } satisfies FileReadResult,
            };
          }

          // No pages parameter: check page count threshold
          // pages パラメータなし: ページ数がしきい値を超えていないか確認する
          // （多すぎる場合は全ページを画像化せず、pages 指定での再実行を促す）
          const pageCount = await readFileStage('content_processing', () =>
            getPDFPageCount(fullFilePath),
          );
          if (
            pageCount !== null &&
            pageCount > PDF_AT_MENTION_INLINE_THRESHOLD
          ) {
            const msg =
              `This PDF has ${pageCount} pages, which is too many to read at once. ` +
              `Use the pages parameter to read specific page ranges (e.g., pages: "1-5"). ` +
              `Maximum ${PDF_MAX_PAGES_PER_READ} pages per request.`;
            return {
              llmContent: msg,
              returnDisplay: 'PDF too large.',
              error: { message: msg, type: ToolErrorType.FILE_TOO_LARGE },
            };
          }

          // Extract all pages as JPEG images via pdftoppm.
          // The original conditional logic is:
          //   shouldExtractPages = !isPDFSupported() || stats.size > <inline size threshold>
          // Currently isPDFSupported() always returns false, so all PDFs
          // go through extraction. When native PDF is re-enabled, restore
          // the conditional logic here.
          // pdftoppm で全ページを JPEG 画像として抽出する。
          // 元々の条件分岐のロジックは:
          //   shouldExtractPages = !isPDFSupported() || stats.size > <インライン化するサイズのしきい値>
          // 現在 isPDFSupported() は常に false を返すので、すべての PDF が抽出処理を通る。
          // ネイティブ PDF を再度有効にするときは、ここの条件分岐を復元すること。
          const extractResult = await readFileStage('content_processing', () =>
            extractPDFPages(fullFilePath),
          );
          if (extractResult.success) {
            const entries = await readFileStage('read_file', () =>
              fs.promises.readdir(extractResult.data.file.outputDir),
            );
            const imageFiles = entries.filter((f) => f.endsWith('.jpg')).sort();
            const extractedImageParts: PartUnion[] = await Promise.all(
              imageFiles.map(async (f) => {
                const imgPath = path.join(extractResult.data.file.outputDir, f);
                const imgBuffer = await readFileStage('read_file', () =>
                  fs.promises.readFile(imgPath),
                );
                const resized = await readFileStage('content_processing', () =>
                  maybeResizeAndDownsampleImageBuffer(
                    imgBuffer,
                    imgBuffer.length,
                    'jpeg',
                  ),
                );
                return {
                  inlineData: {
                    data: resized.buffer.toString('base64'),
                    mimeType: `image/${resized.mediaType}`,
                  },
                };
              }),
            );
            const pdfStats = await readFileStage('stat', () =>
              fs.promises.stat(fullFilePath),
            );
            const extractRelativePath = makeRelative(
              fullFilePath,
              this.config.getTargetDir(),
            );
            const llmContent: PartListUnion =
              extractedImageParts.length > 0
                ? extractedImageParts
                : `PDF ${extractRelativePath} (${Math.round(pdfStats.size / 1024)}KB) did not produce page images.`;

            return {
              llmContent,
              returnDisplay: `Read PDF as images (${imageFiles.length} pages, ${Math.round(pdfStats.size / 1024)}KB)`,
              toolUseResult: {
                type: 'parts',
                file: {
                  filePath: extractRelativePath,
                  originalSize: pdfStats.size,
                  count: imageFiles.length,
                  outputDir: extractResult.data.file.outputDir,
                },
              } satisfies FileReadResult,
            };
          }

          // Extraction failed (e.g. poppler-utils not installed).
          // 抽出に失敗した（例: poppler-utils がインストールされていない）。
          const msg =
            'Reading full PDFs is not supported with the current configuration. ' +
            `Use the pages parameter to read specific page ranges (e.g., pages: "1-5", maximum ${PDF_MAX_PAGES_PER_READ} pages per request). ` +
            'Page extraction requires poppler-utils: install with `brew install poppler` on macOS or `apt-get install poppler-utils` on Debian/Ubuntu.';
          return {
            llmContent: msg,
            returnDisplay: 'PDF extraction failed.',
            error: { message: msg, type: ToolErrorType.READ_CONTENT_FAILURE },
          };
        } catch (e) {
          if (isNodeError(e) && e.code === 'ENOENT') {
            throw e;
          }
          const msg = e instanceof Error ? e.message : String(e);
          return {
            llmContent: msg,
            returnDisplay: msg,
            error: { message: msg, type: ToolErrorType.READ_CONTENT_FAILURE },
          };
        }
      }

      // --- Text file (and other types via processSingleFileContent) ---
      // --- テキストファイル（およびその他の種別。processSingleFileContent 経由）---
      // 【注意: 実装との差異】現在の実装では processSingleFileContent ではなく this.readTextFile() を呼んでいる。
      try {
        return await this.readTextFile(
          fullFilePath,
          offset,
          limit,
          ext,
          signal,
          fileReadState,
          allowAutoPartialRead,
          previousReadState,
        );
      } catch (error) {
        // File size / token limit exceeded
        // ファイルサイズ / トークン数の上限を超えた
        if (
          error instanceof FileTooLargeError ||
          error instanceof MaxFileReadTokenExceededError
        ) {
          return {
            llmContent: error.message,
            returnDisplay: 'File too large.',
            error: {
              message: error.message,
              type: ToolErrorType.FILE_TOO_LARGE,
            },
          };
        }

        if (isNodeError(error) && error.code === 'ENOENT') {
          throw error;
        }

        const msg = error instanceof Error ? error.message : String(error);
        return {
          llmContent: msg,
          returnDisplay: msg,
          error: { message: msg, type: ToolErrorType.READ_CONTENT_FAILURE },
        };
      }
    } catch (error) {
      signal.throwIfAborted();
      // Handle ENOENT with file suggestions for all file types
      // すべてのファイル種別について、ENOENT（ファイルが存在しない）をファイル候補の提案付きで処理する
      // 【補足】signal.throwIfAborted() を先に呼び、中断による失敗を「ファイルが無い」と誤報告しないようにしている。
      if (isNodeError(error) && error.code === 'ENOENT') {
        // Try alternate macOS screenshot path (thin space vs regular space before AM/PM).
        // Screenshots are always .png, so retry through the image path.
        // macOS のスクリーンショットの別表記パスを試す（AM/PM の前が細いスペース（thin space）か通常のスペースか）。
        // スクリーンショットは常に .png なので、画像の経路で再試行する。
        // 【補足】ファイル名をコピーした際にスペースの種類が変わり、見た目は同じなのに見つからない問題への対策。
        const altPath = getAlternateScreenshotPath(fullFilePath);
        if (altPath) {
          try {
            if (IMAGE_EXTENSIONS.has(ext)) {
              const visionGate = await this.visionGateOrNull(
                'read',
                ext,
                modelKey,
                modelEntry,
              );
              if (visionGate) return visionGate;
              return await readFileStage('content_processing', () =>
                this.readImageFile(altPath, modelKey, signal),
              );
            } else {
              return await this.readTextFile(
                altPath,
                offset,
                limit,
                ext,
                signal,
                fileReadState,
                allowAutoPartialRead,
              );
            }
          } catch (altError) {
            if (!(isNodeError(altError) && altError.code === 'ENOENT')) {
              throw altError;
            }
            // Alt path also missing — fall through to friendly error
            // 別表記のパスも存在しない — 分かりやすいエラーメッセージの処理へ進む
          }
        }

        const similarFile = findSimilarFile(fullFilePath);
        const cwdSuggestion = await readFileStage('path_suggestion', () =>
          suggestPathUnderCwd(fullFilePath, this.cwd),
        );
        let message = `File does not exist. ${FILE_NOT_FOUND_CWD_NOTE} ${this.cwd}.`;
        if (cwdSuggestion) {
          message += ` Did you mean ${cwdSuggestion}?`;
        } else if (similarFile) {
          message += ` Did you mean ${similarFile}?`;
        }
        return {
          llmContent: message,
          returnDisplay: 'File not found.',
          toolUseResult: readFileErrorToolUseResult(
            ToolErrorType.FILE_NOT_FOUND,
          ),
          error: { message, type: ToolErrorType.FILE_NOT_FOUND },
        };
      }

      const msg = error instanceof Error ? error.message : String(error);
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg, type: ToolErrorType.READ_CONTENT_FAILURE },
      };
    }
  }

  /**
   * Returns an informational `ToolResult` (not an error) when the active
   * model lacks the `is_vl` capability, or `null` when the read may proceed.
   * Centralised so both the primary image branch and the screenshot retry
   * path share identical messaging.
   *
   * The result is intentionally NOT marked as a tool error: the agent
   * receives a normal informational reply describing why the image could not
   * be ingested, so it can choose an alternative approach (e.g. ask the user
   * for a description, or suggest switching to a vision-capable model)
   * instead of surfacing a hard failure.
   *
   * 日本語
   * 現在のモデルが `is_vl`（画像入力）能力を持たない場合は（エラーではない）情報提供用の `ToolResult` を、
   * 読み取りを続けてよい場合は `null` を返す。主たる画像の経路とスクリーンショットの再試行経路が
   * 同じ文言を使うよう、ここに集約している。
   *
   * 結果は意図的にツールエラーとしてはマークしない: エージェントは画像を取り込めなかった理由を説明する
   * 通常の情報応答を受け取り、致命的な失敗として扱うのではなく、別の手段（例: ユーザーに説明を求める、
   * 画像対応モデルへの切り替えを提案する）を選べるようにするため。
   * 【補足】モデル情報が何も無い場合（currentModel も modelEntry も無く、ホスト画像読み取りでもない）は判定できないので null。
   *
   * @param mode 'read' for FileRead-direct image paths.（FileRead から直接画像を読む場合は 'read'）
   * @param ext The image extension (without leading dot), e.g. 'png'.（画像の拡張子。先頭のドットなし。例: 'png'）
   */
  private async visionGateOrNull(
    _mode: 'read',
    ext: string,
    currentModel: string | undefined,
    modelEntry?: import('../provider/model/model.js').Model,
  ): Promise<ToolResult | null> {
    if (
      currentModel === undefined &&
      modelEntry === undefined &&
      !this.hostImageRead
    )
      return null;
    const model =
      modelEntry ??
      (this.hostImageRead || currentModel === undefined
        ? undefined
        : await this.config.getModelProviderManager().getModel(currentModel));
    if (isVisionSupportedModel(model)) return null;
    const msg =
      ext === 'pdf'
        ? `This file is a PDF document. The current model does not support processing PDF page images. ` +
          `You can suggest the user switch to a vision-capable model, or try extracting text content using other tools.`
        : `This file is an image (${ext}). The current model does not support reading image files. ` +
          `You can describe what you need from this image, and the user can switch to a vision-capable model, ` +
          `or you can suggest an alternative approach.`;
    return {
      llmContent: msg,
      returnDisplay: msg,
    };
  }

  /**
   * Read an image file and return a ToolResult with inline image data.
   *
   * 日本語
   * 画像ファイルを読み込み、インライン画像データ（base64）を含む ToolResult を返す。
   * 【補足】readImageWithMediaLimits() が API のサイズ制限に収まるよう必要に応じて縮小する。
   * protected なのはサブクラスでの上書きを可能にするため（このリポジトリ内に上書きしているクラスは見当たらない）。
   * @param filePath - The actual path to read from disk（ディスクから実際に読むパス）
   */
  protected async readImageFile(
    filePath: string,
    _modelKey: string | undefined,
    _signal: AbortSignal,
  ): Promise<ToolResult> {
    const imageResult = await readFileStage('read_file', () =>
      readImageWithMediaLimits(filePath),
    );
    const sizeKB = Math.round(imageResult.originalSize / 1024);
    const imageParts: PartUnion[] = [
      {
        inlineData: {
          data: imageResult.base64,
          mimeType: imageResult.mediaType,
        },
      },
    ];
    return {
      llmContent: imageParts,
      returnDisplay: `Read image (${sizeKB}KB)`,
      toolUseResult: {
        type: 'image',
        file: {
          base64: imageResult.base64,
          type: imageResult.mediaType,
          originalSize: imageResult.originalSize,
          ...(imageResult.dimensions && { dimensions: imageResult.dimensions }),
        },
      } satisfies FileReadResult,
    };
  }

  /**
   * Core text file reading path using readFileInRange.
   *
   * 日本語
   * readFileInRange を使った、テキストファイル読み取りの中核処理。
   * 【補足】処理の流れ:
   *   1. 重複読み取りの抑止: 前回と同じ範囲（offset/limit）で、前回が部分表示でなく、内容がまだモデルの
   *      コンテキストにあり、mtime も変わっていなければ、内容を返さず「前回の結果を参照せよ」と返す（トークン節約）
   *   2. readTextFileWithLimits() で読む（自動部分表示は先頭から limit なしで読む場合だけ許可）
   *   3. FileStateCache に記録（Edit ツールの「先に読んだか」チェックや変更検知に使われる）
   *   4. 出力を組み立てる: 空ファイル・offset がファイル末尾を超える場合は警告、通常は行番号を付与し、
   *      部分表示なら次のページの読み方を <system-reminder> で案内
   *   5. 自動メモリ（auto memory）ファイルが古ければ鮮度の警告を前置
   */
  private async readTextFile(
    filePath: string,
    offset: number,
    limit: number | undefined,
    ext: string,
    signal?: AbortSignal,
    fileReadState = this.config.fileReadState,
    allowAutoPartialRead = false,
    previousReadState?: FileStateCache,
  ): Promise<ToolResult> {
    const startLine = Math.max(offset, 1);
    const effectiveLimit = limit ?? this.defaultLineLimit;
    const previousRead = previousReadState?.get(filePath);
    if (
      previousRead?.readMtimeMs !== undefined &&
      previousRead.offset === startLine &&
      (previousRead.limit ?? DEFAULT_MAX_LINES_TEXT_FILE) === effectiveLimit &&
      !previousRead.isPartialView &&
      !previousRead.contentNotInModelContext &&
      (await getFileMtimeMs(filePath)) === previousRead.readMtimeMs
    ) {
      signal?.throwIfAborted();
      return {
        llmContent:
          'Wasted call — file unchanged since your last Read. Refer to that earlier tool_result instead.',
        returnDisplay: 'File unchanged since last Read',
        toolUseResult: {
          type: 'file_unchanged',
          file: { filePath },
        } satisfies FileReadResult,
      };
    }
    const lineOffset = startLine - 1;
    const allowAutoPartial =
      allowAutoPartialRead && startLine === 1 && limit === undefined;

    const {
      content,
      lineCount,
      totalLines,
      mtimeMs,
      truncatedByBytes,
      truncatedByTokens,
      notText,
      isAutoPartial,
    } = await readTextFileWithLimits(filePath, ext, {
      offset: startLine,
      limit,
      wholeFile: this.defaultLineLimit === undefined,
      maxTokens: this.maxReadTokens,
      signal,
      allowAutoPartial,
    });
    const defaultPageTruncated =
      limit === undefined && lineOffset + lineCount < totalLines;
    const isPartialView = isAutoPartial || defaultPageTruncated;

    // Keep a completed default read unbounded in the baseline even after its
    // body is compacted; an implicit page must never look like a full read.
    // 既定範囲で最後まで読み切った読み取りは、本文がコンパクション（会話圧縮）された後でも
    // ベースライン上は範囲制限なし（limit 未指定）のままにする。暗黙のページ（既定行数で切れた部分）が
    // ファイル全体を読んだように見えてはならない。
    // 【補足】部分表示のときは limit に実際の行数を記録し、Edit 側が「全体を読んでいない」と判断できるようにする。
    const fileStateCache = fileReadState;
    fileStateCache.set(filePath, {
      content,
      timestamp: Math.floor(mtimeMs),
      offset: startLine,
      limit: isPartialView ? lineCount : limit,
      ...(previousReadState &&
        !notText && { readMtimeMs: Math.floor(mtimeMs) }),
      ...(isPartialView && { isPartialView: true }),
    });

    // Build output
    // 出力を組み立てる
    let llmContent: PartListUnion;

    if (totalLines <= 1 && content === '') {
      // Empty file
      // 空のファイル
      llmContent =
        '<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>';
    } else if (lineCount === 0 && lineOffset >= totalLines) {
      // Offset beyond file end
      // offset がファイル末尾を超えている
      llmContent = `<system-reminder>Warning: the file exists but is shorter than the provided offset (${offset}). The file has ${totalLines} lines.</system-reminder>`;
    } else {
      // Normal content: add line numbers
      // 通常の内容: 行番号を付ける（モデルが Edit や引用で行を特定しやすくするため）
      llmContent = addLineNumbers({
        content,
        startLine,
      });

      if (isAutoPartial) {
        const reason =
          truncatedByBytes && truncatedByTokens
            ? 'file-size and token budgets'
            : truncatedByBytes
              ? 'file-size budget'
              : 'token budget';
        const nextOffset = startLine + lineCount;
        llmContent +=
          `\n\n<system-reminder>PARTIAL view: showing lines ${startLine}-${nextOffset - 1} of ${totalLines} because the default read range exceeded the ${reason}. ` +
          `Call ${READ_FILE_TOOL_NAME} with offset=${nextOffset} limit=${lineCount} for the next page, or ${GREP_TOOL_NAME} to find a specific section. ` +
          `Do NOT answer from this page alone if the answer may be further in the file.</system-reminder>`;
      } else if (defaultPageTruncated) {
        llmContent +=
          `\n\n<system-reminder>Showing lines ${startLine}-${startLine + lineCount - 1} of ${totalLines} using the default ${DEFAULT_MAX_LINES_TEXT_FILE}-line limit. ` +
          `Call ${READ_FILE_TOOL_NAME} with offset=${startLine + lineCount} limit=${lineCount} for the next page, or ${GREP_TOOL_NAME} to find a specific section. ` +
          `Do NOT answer from this page alone if the answer may be further in the file.</system-reminder>`;
      }
    }

    if (notText) {
      llmContent += `\n\n${notTextReadNote(notText)}`;
    }

    // Auto-memory staleness prefix: when reading a memory file >1 day old,
    // prepend a <system-reminder> warning. Memories are point-in-time
    // observations and stale file:line citations get asserted as fact
    // otherwise. Fresh memories (≤1 day) return an empty string here.
    // 自動メモリの鮮度に関する前置き: 1 日より古いメモリファイルを読むときは、<system-reminder> の警告を先頭に付ける。
    // メモリはある時点での観察記録であり、そうしないと古い「ファイル:行」の引用が事実として断定されてしまう。
    // 新しいメモリ（1 日以内）の場合、ここでは空文字列が返る。
    if (
      typeof llmContent === 'string' &&
      this.config.isAutoMemoryEnabled() &&
      isAutoMemoryFile(filePath, this.config)
    ) {
      const prefix = memoryFreshnessNote(mtimeMs);
      if (prefix) {
        llmContent = prefix + llmContent;
      }
    }

    const returnDisplay =
      lineOffset > 0 || lineOffset + lineCount < totalLines
        ? `Read lines ${startLine}-${startLine + lineCount - 1} of ${totalLines}`
        : '';

    return {
      llmContent,
      returnDisplay,
      toolUseResult: textReadToolUseResult(
        makeRelative(filePath, this.config.getTargetDir()),
        content,
        lineCount,
        startLine,
        totalLines,
      ),
    };
  }
}

/**
 * Implementation of the ReadFile tool logic.
 *
 * 日本語
 * ReadFile ツールのロジックの実装（ツール定義クラス）。
 * 【補足】BaseDeclarativeTool を継承し、名前・説明・スキーマ・引数検証・Invocation 生成を担う。
 * config 無しで生成された共有の宣言（shared declaration）の場合は ContextReadFileInvocation を返し、
 * 実行時にツールコンテキスト（ctx.config）のセッション設定に結び付け直す。
 */
export class ReadFileTool extends BaseDeclarativeTool<
  ReadFileToolParams,
  ToolResult
> {
  static readonly Name = READ_FILE_TOOL_NAME;
  override get programmatic() {
    return readContract;
  }

  // 【補足】結果サイズの上限を無限大にしている。Read は自前でトークン/バイト上限を管理しており、
  // 共通の結果切り詰め（大きな結果をファイルに退避する等）を適用すると読み取りの意味が崩れるため【推測】。
  override get maxResultSizeChars(): number {
    return Infinity;
  }

  constructor(protected readonly config?: Config) {
    super(
      ReadFileTool.Name,
      READ_FILE_DISPLAY_NAME,
      CORE_TOOL_SET.Read.description!,
      Kind.Read,
      CORE_TOOL_SET.Read.parametersJsonSchema,
      // 【補足】true: 出力を Markdown として扱う（isOutputMarkdown）、false: 出力の逐次更新なし（canUpdateOutput）
      true,
      false,
    );
  }

  // 【補足】モデルごとのプロンプト集（prompt bundle）に応じて、ツール説明文をモデル向けに差し替える。
  override getSchema(modelId?: string) {
    return {
      ...CORE_TOOL_SET.Read,
      description: getReadFileDescription(resolvePromptBundleForModel(modelId)),
    };
  }

  // 【補足】実行前の引数検証（I/O なしの文字列チェックのみ）。エラー文字列を返すとモデルにそのまま返る。
  // 検証内容: 空パス、ブロックするデバイスファイル、バイナリ拡張子、offset/limit の範囲、pages の形式と上限。
  protected override validateToolParamValues(
    params: ReadFileToolParams,
  ): string | null {
    const filePath = params.file_path.trim();
    if (filePath === '') {
      return "The 'file_path' parameter must be non-empty.";
    }

    const resolvedPath = expandPath(filePath, getSessionCwd(this.config));

    // Must run before validatePathAccess: a device path that hangs the process
    // would produce a misleading workspace-validation error instead of this one.
    // validatePathAccess より前に実行しなければならない: そうしないと、プロセスを固まらせるデバイスパスに対して
    // このエラーではなく、誤解を招くワークスペース検証エラーが出てしまう。
    if (isBlockedDevicePath(resolvedPath)) {
      return `Cannot read '${filePath}': this device file would block or produce infinite output.`;
    }

    // Binary extension pre-check (no I/O, string-only)
    // バイナリ拡張子の事前チェック（I/O なし、文字列のみで判定）
    if (hasBinaryExtension(resolvedPath)) {
      const ext = path.extname(resolvedPath).toLowerCase();
      return `This tool cannot read binary files. The file appears to be a binary ${ext} file. Please use appropriate tools for binary file analysis.`;
    }

    if (params.offset !== undefined && params.offset < 0) {
      return 'offset must be a non-negative integer';
    }
    if (params.limit !== undefined && params.limit < 1) {
      return 'limit must be a positive integer';
    }

    const pages = params.pages?.trim();

    // pages parameter validation: only applicable to PDF files
    // pages パラメータの検証: PDF ファイルにのみ適用できる
    if (pages) {
      const ext = path.extname(resolvedPath).toLowerCase().slice(1);
      if (ext !== 'pdf') {
        return 'The pages parameter is only applicable to PDF files.';
      }
      const parsedRange = parsePDFPageRange(pages);
      if (!parsedRange) {
        return `Invalid pages parameter: "${pages}". Use formats like "5", "1-10", or "3-".`;
      }
      if (
        parsedRange.lastPage !== Infinity &&
        parsedRange.lastPage - parsedRange.firstPage + 1 >
          PDF_MAX_PAGES_PER_READ
      ) {
        return `Page range exceeds maximum of ${PDF_MAX_PAGES_PER_READ} pages per request.`;
      }
    }

    return null;
  }

  // 【補足】指定したセッション設定に結び付いた新しい ReadFileTool を作る。
  // build() で ctx.config があれば、そのセッション用のツールで Invocation を作り直す（セッション間で設定が混ざらないように）。
  protected bindToConfig(config: Config): ReadFileTool {
    return new ReadFileTool(config);
  }

  override build(
    params: ReadFileToolParams,
    context?: ToolUseContext,
  ): ToolInvocation<ReadFileToolParams, ToolResult> {
    if (context?.config) return this.bindToConfig(context.config).build(params);
    return super.build(params, context);
  }

  protected createInvocation(
    params: ReadFileToolParams,
    _toolName?: string,
    _toolDisplayName?: string,
  ): ToolInvocation<ReadFileToolParams, ToolResult> {
    if (!this.config) {
      return new ContextReadFileInvocation(
        params,
        this,
        _toolName,
        _toolDisplayName,
      );
    }
    return new ReadFileToolInvocation(
      this.config,
      params,
      _toolName,
      _toolDisplayName,
    );
  }

  // 【補足】読み取り専用なので、他のツール呼び出しと並行実行してよい。
  override isConcurrencySafe(_input?: ReadFileToolParams): boolean {
    return true;
  }

  // === Permission Pipeline methods ===
  // === 権限パイプライン関連のメソッド（現在このクラスには定義なし）===
}

/** A shared declaration binds its file operations only to the invoking session. （共有の宣言は、ファイル操作を呼び出し元のセッションにだけ結び付ける。） */
// 【補足】config を持たない ReadFileTool（複数セッションで共有される宣言）が返す Invocation。
// 自身では読み取りを行わず、executeWithContext(ctx) で ctx.config を使って本物の ReadFileToolInvocation を
// 作り直して委譲する。ctx.config が無ければ execute() がエラーを投げる。
class ContextReadFileInvocation extends BaseToolInvocation<
  ReadFileToolParams,
  ToolResult
> {
  constructor(
    params: ReadFileToolParams,
    private readonly tool: ReadFileTool,
    name?: string,
    displayName?: string,
  ) {
    super(params, name, displayName);
  }

  getDescription(): string {
    return shortenPath(this.params.file_path);
  }

  override toolLocations(): ToolLocation[] {
    return [{ path: this.params.file_path, line: this.params.offset }];
  }

  async execute(_signal: AbortSignal): Promise<ToolResult> {
    throw new Error('Read requires a tool context with a session config');
  }

  override executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    if (!ctx.config) return this.execute(ctx.signal);
    return this.tool.build(this.params, ctx).executeWithContext!(ctx);
  }
}
