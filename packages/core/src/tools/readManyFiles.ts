/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Part, PartListUnion } from '@google/genai';
import type { Config } from '../config/config.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import { getErrorMessage, isAbortError } from '../utils/errors.js';
import type {
  FileType,
  ProcessedFileReadResult,
  ProcessSingleFileContentOptions,
} from '../utils/fileUtils.js';
import {
  detectFileType,
  isCacheableReadResult,
  processSingleFileContent,
} from '../utils/fileUtils.js';
import { hasVerifiableInode } from '../utils/file-identity.js';
import { getFolderStructure } from '../utils/getFolderStructure.js';
import { openNoFollow } from '../utils/no-follow-open.js';

// 【補足】このファイルの役割:
// - ユーザーがプロンプト内で `@path` と書いて添付したファイル/ディレクトリをまとめて読み込み、
//   LLM に渡す Part（@google/genai の内容片）の配列を組み立てるユーティリティ（readManyFiles）。
//   名前に反して LLM 用ツールではなく、ユーザー操作起点の読み取り専用である（下記 NOTE 参照）。
// - 主な呼び出し元: packages/cli/src/ui/hooks/atCommandProcessor.ts（対話 UI の @ 解決）、
//   packages/cli/src/acp-integration/session/Session.ts（ACP 連携のセッション）。
// - 呼び出し側が検証済みのファイル同一性（dev/inode）を渡した場合、読み取り直前・直後に同一性を再確認し、
//   シンボリックリンク差し替え等の競合（TOCTOU）で別ファイルがモデルのコンテキストに入るのを防ぐ。
// - 読み取り結果は FileReadCache に記録され、@ 添付したファイルを続けて Edit/WriteFile できるようにする。

/**
 * Options for reading multiple files.
 * （複数ファイル読み込みのオプション）
 */
export interface ReadManyFilesOptions {
  /**
   * An array of file or directory paths to read.
   * Paths are relative to the project root.
   * （読み込むファイルまたはディレクトリのパスの配列。パスはプロジェクトルートからの相対パス）
   */
  paths: string[];

  /**
   * Optional AbortSignal for cancellation support.
   * （キャンセルに対応するための任意の AbortSignal）
   */
  signal?: AbortSignal;

  /**
   * When true and the vision bridge is enabled, keep images inline for a
   * text-only model (instead of an "unsupported" note) so the bridge can
   * transcribe them. Set only by the interactive `@`-resolution path, not by
   * the agent `read_many_files` tool.
   *
   * 日本語
   * true かつ vision bridge が有効なとき、テキスト専用モデル向けでも画像を（「未対応」の注記に
   * 置き換えずに）インラインのまま保持し、bridge が文字起こしできるようにする。設定するのは対話的な
   * `@` 解決経路だけで、エージェントの `read_many_files` ツールは設定しない。
   */
  preserveUnsupportedImageForBridge?: boolean;

  /**
   * File identities captured after caller-side workspace/ignore validation.
   * Matching paths are rechecked immediately before and after reading so a
   * replaced symlink or file is dropped instead of entering model context.
   *
   * 日本語
   * 呼び出し側でワークスペース/無視設定の検証を済ませた後に取得したファイル同一性。一致するパスは
   * 読み取りの直前と直後に再確認され、差し替えられたシンボリックリンクやファイルはモデルのコンテキストに
   * 入らず破棄される。
   * 【補足】このマップが渡された場合、マップに無いパスは読み込まれずスキップされる（許可リストとして働く）。
   */
  validatedPathIdentities?: ReadonlyMap<string, ReadManyFilesPathIdentity>;

  /**
   * User-facing labels for canonical paths. Callers that validate a realpath'd
   * target can keep the original @ reference in content delimiters.
   *
   * 日本語
   * 正規化（canonical）パスに対するユーザー向けの表示名。realpath 解決後の対象を検証した呼び出し元は、
   * 内容の区切り表示に元の @ 参照を残せる。
   */
  displayPaths?: ReadonlyMap<string, string>;
}

// 【補足】ファイルの同一性: デバイス番号（dev）と inode 番号（ino）の組。パス名ではなく実体を識別する。
export interface ReadManyFilesPathIdentity {
  dev: number;
  ino: number;
}

/**
 * Information about a single file that was read.
 * （読み込んだ 1 ファイル分の情報）
 */
export interface FileReadInfo {
  /** Absolute path to the file （ファイルの絶対パス） */
  filePath: string;
  /** Content of the file (string for text, Part for images/PDFs) （ファイルの内容。テキストなら文字列、画像/PDF なら Part） */
  content: PartListUnion;
  /** Whether this is a directory listing rather than file content （ファイル内容ではなくディレクトリ一覧かどうか） */
  isDirectory: boolean;
  /**
   * Error message when the read failed (e.g. missing pdftotext,
   * password-protected PDF, file too large). When present, `content`
   * holds the user-facing guidance string that was surfaced to the LLM,
   * and callers should render this entry as a failed read rather than a
   * successful one.
   *
   * 日本語
   * 読み取りに失敗した場合のエラーメッセージ（例: pdftotext が無い、パスワード保護された PDF、
   * ファイルが大きすぎる）。これがある場合、`content` には LLM に示したユーザー向けの案内文が入っており、
   * 呼び出し元はこのエントリを成功ではなく失敗した読み取りとして表示すべきである。
   */
  error?: string;
}

/**
 * Result from reading multiple files.
 * （複数ファイル読み込みの結果）
 */
export interface ReadManyFilesResult {
  /**
   * Content parts ready for LLM consumption.
   * For text files, content is concatenated with separators.
   * For images/PDFs, includes inline data parts.
   *
   * 日本語
   * LLM がそのまま消費できる内容パートの配列。テキストファイルは区切り付きで連結される。
   * 画像/PDF はインラインデータのパートを含む。
   */
  contentParts: PartListUnion;

  /**
   * Individual file results with paths and content.
   * Used for recording each file read as a separate tool result.
   *
   * 日本語
   * パスと内容を持つファイルごとの結果。各ファイルの読み取りを個別のツール結果として記録するのに使う。
   */
  files: FileReadInfo[];

  /**
   * Error message if an error occurred during file search.
   * （ファイル探索中にエラーが起きた場合のエラーメッセージ）
   */
  error?: string;
}

// 【補足】LLM に渡す内容全体を囲む見出しと終端の区切り文字列。
const DEFAULT_OUTPUT_HEADER = '\n--- Content from referenced files ---';
const DEFAULT_OUTPUT_TERMINATOR = '\n--- End of content ---';

/**
 * Upper bound on the size of a file we will snapshot-copy for a validated
 * read. Files larger than this are always rejected by the downstream
 * `processSingleFileContent` inline-data caps (100 MB for images, ≤ 10 MB
 * for other binary types), so copying them to a temp file is wasted I/O.
 *
 * 日本語
 * 検証済み読み取りのためにスナップショットコピーするファイルサイズの上限。これより大きいファイルは
 * 後段の `processSingleFileContent` のインラインデータ上限（画像は 100 MB、その他のバイナリは ≤ 10 MB）で
 * 必ず拒否されるので、一時ファイルにコピーするのは I/O の無駄である。
 */
const SNAPSHOT_MAX_SIZE_BYTES = 100 * 1024 * 1024; // 100 MB （つまり 100 メガバイト）

/**
 * Reads content from multiple files and directories specified by paths.
 *
 * For directories, returns the folder structure.
 * For text files, concatenates their content into a single string with separators.
 * For image and PDF files, returns base64-encoded data.
 *
 * @param config - The runtime configuration
 * @param options - Options for file reading (paths, filters, signal)
 * @returns Result containing content parts and processed files
 *
 * NOTE: This utility is invoked only by explicit user-triggered file reads.
 * Do not apply workspace filters or path restrictions here.
 *
 * 日本語
 * パスで指定された複数のファイルとディレクトリから内容を読み込む。
 *
 * ディレクトリの場合はフォルダ構造を返す。
 * テキストファイルの場合は区切り付きで 1 つの文字列に連結する。
 * 画像や PDF ファイルの場合は base64 エンコードしたデータを返す。
 *
 * @param config - 実行時設定
 * @param options - 読み込みのオプション（パス、フィルタ、シグナル）
 * @returns 内容パートと処理済みファイルを含む結果
 *
 * 注意: このユーティリティはユーザーが明示的に起こしたファイル読み取りでのみ呼ばれる。
 * ここでワークスペースのフィルタやパス制限を適用しないこと（呼び出し元で検証済みのため）。
 *
 * 【補足】処理の流れ（パスごと）:
 *   1. パスを正規化（\ → /）してプロジェクトルート基準で絶対パス化
 *   2. 検証済み同一性が渡されていれば: マップに無いパスはスキップ、inode=0 ならエラー、同一性不一致ならスキップ
 *   3. ディレクトリ → フォルダ構造を出力（読み取り後に同一性を再確認）
 *   4. ファイル → 種類に応じて次のいずれかで読み込む:
 *      - 通常のファイルシステムのテキスト: no-follow で開いたハンドルから直接読む（readValidatedTextFileContent）
 *      - それ以外（バイナリ等）でサイズ上限内: 一時ディレクトリへスナップショットコピーしてから読む（snapshotValidatedFile）
 *      - 上限超過・非標準ファイルシステム上のテキスト: 元パスを直接読み、読み取り後に同一性を再確認する
 *      - 検証なし: そのまま読む
 *   5. 全体を見出し/終端で囲む。何も無ければ「該当なし」メッセージを返す。
 */
export async function readManyFiles(
  config: Config,
  options: ReadManyFilesOptions,
): Promise<ReadManyFilesResult> {
  const {
    paths: inputPatterns,
    preserveUnsupportedImageForBridge,
    signal,
    validatedPathIdentities,
    displayPaths,
  } = options;

  // 【補足】同じファイルが複数回指定されても 1 回しか読まないための既読集合。
  const seenFiles = new Set<string>();
  const contentParts: Part[] = [];
  const files: FileReadInfo[] = [];

  try {
    const projectRoot = config.getProjectRoot();

    for (const rawPattern of inputPatterns) {
      signal?.throwIfAborted();
      const normalizedPattern = rawPattern.replace(/\\/g, '/');
      const fullPath = path.resolve(projectRoot, normalizedPattern);
      const displayPath = displayPaths?.get(fullPath) ?? fullPath;
      const validatedIdentity = validatedPathIdentities?.get(fullPath);
      if (validatedPathIdentities && !validatedIdentity) continue;
      if (validatedIdentity && !hasVerifiableInode(validatedIdentity.ino)) {
        if (!seenFiles.has(fullPath)) {
          seenFiles.add(fullPath);
          const { contentParts: errorParts, info } = createFileReadErrorResult(
            displayPath,
            'Validated file identity is unavailable on this filesystem (inode is 0).',
          );
          contentParts.push(...errorParts);
          files.push(info);
        }
        continue;
      }
      if (
        validatedIdentity &&
        !(await matchesValidatedPathIdentity(fullPath, validatedIdentity))
      ) {
        continue;
      }
      const stats = fs.existsSync(fullPath) ? fs.statSync(fullPath) : null;

      if (stats?.isDirectory()) {
        const { contentParts: dirParts, info } = await readDirectory(
          config,
          fullPath,
          displayPath,
          signal,
        );
        if (
          validatedIdentity &&
          !(await matchesValidatedPathIdentity(fullPath, validatedIdentity))
        ) {
          continue;
        }
        contentParts.push(...dirParts);
        files.push(info);
        continue;
      }

      if (stats?.isFile() && !seenFiles.has(fullPath)) {
        seenFiles.add(fullPath);
        let shouldUseTextHandle = false;
        let shouldSnapshot = false;
        let validatedFileType: FileType | undefined;
        // 【補足】読み方の選択（検証済み同一性がある場合のみ）: 標準ファイルシステム上のテキストはハンドル直読み。
        // それ以外は、非標準ファイルシステム上のテキストを除き、サイズ上限内ならスナップショット経由で読む。
        // どちらにも当たらなければ元パスを直接読む。スナップショットが必要なのに作れなかった
        // （同一性不一致など）ファイルはスキップする。
        // validateAfterRead はスナップショットもハンドルも使わない場合に、読み取り後の同一性再確認を行う関数。
        if (validatedIdentity) {
          const standardFileSystem =
            config.getFileSystemService() instanceof StandardFileSystemService;
          const fileType = await detectFileType(fullPath);
          validatedFileType = fileType;
          shouldUseTextHandle = standardFileSystem && fileType === 'text';
          shouldSnapshot =
            !shouldUseTextHandle &&
            (standardFileSystem || fileType !== 'text') &&
            stats.size <= SNAPSHOT_MAX_SIZE_BYTES;
        }
        const snapshot = shouldSnapshot
          ? await snapshotValidatedFile(fullPath, validatedIdentity!, signal)
          : undefined;
        if (shouldSnapshot && !snapshot) continue;
        let readResult;
        const validateAfterRead =
          validatedIdentity && !snapshot && !shouldUseTextHandle
            ? () => matchesValidatedPathIdentity(fullPath, validatedIdentity)
            : undefined;
        if (shouldUseTextHandle) {
          try {
            readResult = await readValidatedTextFileContent(
              config,
              fullPath,
              validatedIdentity!,
              preserveUnsupportedImageForBridge,
              signal,
              displayPath,
            );
          } catch (error) {
            if (signal?.aborted || isAbortError(error)) throw error;
            const errorMessage = getErrorMessage(error);
            readResult = createFileReadErrorResult(displayPath, errorMessage);
          }
        } else {
          try {
            readResult = await readFileContent(
              config,
              snapshot?.filePath ?? fullPath,
              preserveUnsupportedImageForBridge,
              signal,
              displayPath,
              snapshot?.stats,
              validateAfterRead,
              !snapshot && validatedFileType
                ? { fileType: validatedFileType }
                : undefined,
              fullPath,
            );
          } finally {
            await snapshot?.cleanup();
          }
        }
        if (readResult) {
          contentParts.push(...readResult.contentParts);
          files.push(readResult.info);
        }
      }
    }
  } catch (error) {
    // 【補足】中断（キャンセル）は呼び出し元へ伝播させ、それ以外の予期しないエラーは結果オブジェクトに詰めて返す。
    if (signal?.aborted || isAbortError(error)) {
      throw error;
    }
    const errorMessage = `Error during file search: ${getErrorMessage(error)}`;
    return {
      contentParts: [errorMessage],
      files: [],
      error: errorMessage,
    };
  }

  if (contentParts.length > 0) {
    contentParts.unshift({ text: DEFAULT_OUTPUT_HEADER });
    contentParts.push({ text: DEFAULT_OUTPUT_TERMINATOR });
  } else {
    contentParts.push({
      text: 'No files matching the criteria were found or all were skipped.',
    });
  }

  return { contentParts: contentParts as PartListUnion, files };
}

async function readValidatedTextFileContent(
  config: Config,
  filePath: string,
  expected: ReadManyFilesPathIdentity,
  preserveUnsupportedImage = false,
  signal: AbortSignal | undefined,
  displayPath: string,
): ReturnType<typeof readFileContent> {
  // Where O_NOFOLLOW does not exist (Windows) the helper compensates with
  // an lstat/open/fstat identity check instead of collapsing to a plain
  // open that follows symlinks (#8227); the validated-identity re-check
  // below remains the second layer.
  // O_NOFOLLOW が存在しない環境（Windows）では、ヘルパーはシンボリックリンクを辿る通常の open に
  // 落とすのではなく、lstat/open/fstat による同一性チェックで補う（#8227）。下の検証済み同一性の
  // 再確認は第 2 の防御層として残る。
  // 【補足】開いたハンドルの fstat で同一性を確かめ、同じハンドルから内容を読むので、確認と読み取りの間に
  // パスが差し替えられても影響を受けない（TOCTOU 対策）。一致しなければ null（＝スキップ）。
  const source = await openNoFollow(filePath);
  try {
    const stats = await source.stat();
    if (!fileStatsMatchValidatedIdentity(stats, expected)) {
      return null;
    }
    return await readFileContent(
      config,
      filePath,
      preserveUnsupportedImage,
      signal,
      displayPath,
      stats,
      undefined,
      {
        textFileHandle: source,
        textFileStats: stats,
        textFileMaxScanBytes: Math.max(1, stats.size),
      },
      filePath,
    );
  } finally {
    await source.close();
  }
}

// 【補足】パスの realpath が自分自身と一致し（途中にシンボリックリンクが無い）、かつ stat の dev/ino が
// 期待値と一致するかを確認する。例外時は false（安全側）。
async function matchesValidatedPathIdentity(
  filePath: string,
  expected: ReadManyFilesPathIdentity,
): Promise<boolean> {
  try {
    const canonicalPath = await fs.promises.realpath(filePath);
    if (canonicalPath !== filePath) return false;
    const stats = await fs.promises.stat(canonicalPath);
    return statsMatchValidatedIdentity(stats, expected);
  } catch {
    return false;
  }
}

function statsMatchValidatedIdentity(
  stats: fs.Stats,
  expected: ReadManyFilesPathIdentity,
): boolean {
  return (
    hasVerifiableInode(stats.ino) &&
    stats.dev === expected.dev &&
    stats.ino === expected.ino
  );
}

function fileStatsMatchValidatedIdentity(
  stats: fs.Stats,
  expected: ReadManyFilesPathIdentity,
): boolean {
  return stats.isFile() && statsMatchValidatedIdentity(stats, expected);
}

// 【補足】検証済みファイルを no-follow で開き、同一性を確認したうえで、内容を一時ディレクトリ
// （mkdtemp で作る qwen-validated-read-XXXX）内の新規ファイル（権限 0o600、O_EXCL で新規作成のみ）へ 64KB ずつコピーする。
// コピー中にファイルが縮んだ（bytesRead=0）・伸びた（末尾の 1 バイト読みで検出）場合は undefined を返す。
// 成功時はコピー先パス・元の stats・後始末関数（cleanup: 一時ディレクトリ削除）を返す。
// 失敗時は finally で一時ディレクトリを必ず削除する。
async function snapshotValidatedFile(
  filePath: string,
  expected: ReadManyFilesPathIdentity,
  signal?: AbortSignal,
): Promise<
  | {
      filePath: string;
      stats: fs.Stats;
      cleanup: () => Promise<void>;
    }
  | undefined
> {
  let snapshotDir: string | undefined;
  let result:
    | { filePath: string; stats: fs.Stats; cleanup: () => Promise<void> }
    | undefined;
  try {
    signal?.throwIfAborted();
    // See readValidatedTextFileContent: the helper keeps the no-follow
    // guarantee on platforms without O_NOFOLLOW (#8227).
    // readValidatedTextFileContent を参照: このヘルパーは O_NOFOLLOW の無いプラットフォームでも
    // シンボリックリンクを辿らない保証を保つ（#8227）。
    const source = await openNoFollow(filePath);
    try {
      const stats = await source.stat();
      if (!fileStatsMatchValidatedIdentity(stats, expected)) {
        return undefined;
      }
      if (stats.size > SNAPSHOT_MAX_SIZE_BYTES) {
        return undefined;
      }

      snapshotDir = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'qwen-validated-read-'),
      );
      const snapshotPath = path.join(snapshotDir, path.basename(filePath));
      const target = await fs.promises.open(
        snapshotPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
        0o600,
      );
      try {
        const buffer = Buffer.allocUnsafe(64 * 1024);
        let sourcePosition = 0;
        while (sourcePosition < stats.size) {
          signal?.throwIfAborted();
          const remaining = stats.size - sourcePosition;
          const { bytesRead } = await source.read(
            buffer,
            0,
            Math.min(buffer.length, remaining),
            sourcePosition,
          );
          if (bytesRead === 0) return undefined;
          let written = 0;
          while (written < bytesRead) {
            const writeResult = await target.write(
              buffer,
              written,
              bytesRead - written,
            );
            written += writeResult.bytesWritten;
          }
          sourcePosition += bytesRead;
        }
        const growthProbe = Buffer.allocUnsafe(1);
        const { bytesRead: extraBytes } = await source.read(
          growthProbe,
          0,
          1,
          sourcePosition,
        );
        if (extraBytes !== 0) return undefined;
      } finally {
        await target.close();
      }
      result = {
        filePath: snapshotPath,
        stats,
        cleanup: () =>
          fs.promises.rm(snapshotDir!, { recursive: true, force: true }),
      };
      return result;
    } finally {
      await source.close();
    }
  } catch (error) {
    result = undefined;
    if (signal?.aborted || isAbortError(error)) throw error;
    return undefined;
  } finally {
    if (snapshotDir && !result) {
      await fs.promises.rm(snapshotDir, { recursive: true, force: true });
    }
  }
}

// 【補足】ディレクトリの場合は中身を読まず、ファイル無視設定を反映したフォルダ構造（ツリー表示）を返す。
async function readDirectory(
  config: Config,
  directoryPath: string,
  displayPath = directoryPath,
  signal?: AbortSignal,
): Promise<{ contentParts: Part[]; info: FileReadInfo }> {
  signal?.throwIfAborted();
  const structure = await getFolderStructure(directoryPath, {
    fileService: config.getFileService(),
    fileFilteringOptions: config.getFileFilteringOptions(),
  });
  signal?.throwIfAborted();

  const contentParts: Part[] = [
    { text: `\nContent from ${displayPath}:\n` },
    { text: structure },
  ];

  return {
    contentParts,
    info: {
      filePath: displayPath,
      content: structure,
      isDirectory: true,
    },
  };
}

function createFileReadErrorResult(
  displayPath: string,
  errorMessage: string,
): { contentParts: Part[]; info: FileReadInfo } {
  const content = `Error reading ${displayPath}: ${errorMessage}`;
  return {
    contentParts: [
      { text: `\nContent from ${displayPath}:\n` },
      { text: content },
    ],
    info: {
      filePath: displayPath,
      content,
      isDirectory: false,
      error: errorMessage,
    },
  };
}

// 【補足】1 ファイルを processSingleFileContent() で読み込み、`Content from <path>:` の見出しを付けた
// Part 配列と FileReadInfo に変換する。largePdfBehavior: 'reference' は大きな PDF を全文展開せず参照扱いにする指定【推測】。
// validatedStats が渡されれば（スナップショット経由など）キャッシュ記録用の stats を元ファイルのものに差し替える。
// 予期しない例外は null（スキップ）にするが、中断は再 throw する。
async function readFileContent(
  config: Config,
  filePath: string,
  preserveUnsupportedImage = false,
  signal?: AbortSignal,
  displayPath = filePath,
  validatedStats?: fs.Stats,
  validateAfterRead?: () => Promise<boolean>,
  processOptions?: Pick<
    ProcessSingleFileContentOptions,
    'textFileHandle' | 'textFileStats' | 'textFileMaxScanBytes' | 'fileType'
  >,
  canonicalPath?: string,
): Promise<{ contentParts: Part[]; info: FileReadInfo } | null> {
  try {
    const fileReadResult = await processSingleFileContent(filePath, config, {
      preserveUnsupportedImage,
      ...(signal !== undefined ? { signal } : {}),
      largePdfBehavior: 'reference',
      displayPath,
      ...processOptions,
    });
    if (validatedStats && fileReadResult.stats) {
      fileReadResult.stats = validatedStats;
    }
    if (validateAfterRead && !(await validateAfterRead())) {
      return null;
    }

    const prefixText: Part = { text: `\nContent from ${displayPath}:\n` };

    // Surface any error produced by processSingleFileContent instead of
    // silently skipping the file. This preserves actionable guidance
    // (e.g. "pdftotext is not installed, install poppler-utils...",
    // password-protected PDFs, file-too-large) across batch reads.
    // processSingleFileContent が出したエラーは、黙ってファイルをスキップせずに表に出す。これにより
    // まとめて読み込む場合でも、対処可能な案内（例: "pdftotext is not installed, install poppler-utils..."、
    // パスワード保護された PDF、ファイルが大きすぎる）が保たれる。
    if (fileReadResult.error) {
      const errorText =
        typeof fileReadResult.llmContent === 'string'
          ? fileReadResult.llmContent
          : `Failed to read ${displayPath}: ${fileReadResult.error}`;
      return {
        contentParts: [prefixText, { text: errorText }],
        info: {
          filePath: displayPath,
          content: errorText,
          isDirectory: false,
          error: fileReadResult.error,
        },
      };
    }

    // Record the successful read in the session FileReadCache so a later
    // Edit / WriteFile on an `@`-attached file passes prior-read enforcement
    // without a redundant read_file (issue #6289). Key by the canonical
    // (resolved) path — not the display alias — because Edit / WriteFile
    // looks up the cache by canonical path.
    // 成功した読み取りをセッションの FileReadCache に記録し、`@` 添付したファイルへの後続の Edit / WriteFile が
    // 冗長な read_file 無しで事前読み取り強制を通過できるようにする（issue #6289）。キーは表示用の別名ではなく
    // 正規化（解決済み）パスにする。Edit / WriteFile は正規化パスでキャッシュを引くからである。
    recordAttachedFileRead(config, canonicalPath ?? filePath, fileReadResult);

    if (typeof fileReadResult.llmContent === 'string') {
      let fileContentForLlm = '';
      if (
        fileReadResult.isTruncated &&
        fileReadResult.linesShown &&
        fileReadResult.originalLineCount !== undefined
      ) {
        const [start, end] = fileReadResult.linesShown!;
        const total = fileReadResult.originalLineCount!;
        const totalLabel =
          fileReadResult.originalLineCountExact === false
            ? `at least ${total}`
            : total;
        fileContentForLlm = `Showing lines ${start}-${end} of ${totalLabel} total lines.\n---\n${fileReadResult.llmContent}`;
      } else {
        fileContentForLlm = fileReadResult.llmContent;
      }
      const contentParts: Part[] = [prefixText, { text: fileContentForLlm }];
      return {
        contentParts,
        info: {
          filePath: displayPath,
          content: fileContentForLlm,
          isDirectory: false,
        },
      };
    }

    // For binary files (images, PDFs), add prefix text before the media
    // part(s). A page-rendered PDF yields an array of image parts (plus an
    // optional truncation note), so flatten it after the prefix.
    // バイナリファイル（画像、PDF）は、メディアパートの前に見出しテキストを付ける。ページ画像化された PDF は
    // 画像パートの配列（と任意の切り詰め注記）になるので、見出しの後ろに平坦化して並べる。
    const mediaParts = fileReadResult.llmContent;
    const contentParts: Part[] = Array.isArray(mediaParts)
      ? [prefixText, ...(mediaParts as Part[])]
      : [prefixText, mediaParts];
    return {
      contentParts,
      info: {
        filePath: displayPath,
        content: fileReadResult.llmContent,
        isDirectory: false,
      },
    };
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) {
      throw error;
    }
    return null;
  }
}

/**
 * Record an `@`-attached file read in the session {@link FileReadCache} so a
 * later Edit / WriteFile on the same file passes prior-read enforcement
 * without the model re-reading it via `read_file` (issue #6289). Without
 * this, `@`-mentions loaded content into context but never touched the
 * cache, so `checkPriorRead` saw `unknown` and rejected the edit with
 * `EDIT_REQUIRES_PRIOR_READ`.
 *
 * Although `@`-mentions pass no explicit offset / limit / pages,
 * `processSingleFileContent` applies `config.getTruncateToolOutputLines()`
 * as a default cap, so large attachments can still be truncated and
 * `full` may be `false` — mirroring `read-file.ts` so the two read paths
 * agree on what Edit / WriteFile may mutate. Binary media
 * (image / audio / native PDF) omit `stats` from the read result and are
 * skipped here; a later Edit on them is still correctly rejected as a
 * non-text payload by prior-read enforcement.
 *
 * Guards mirror `grepReadTracking.ts`: no-op when the cache is disabled or
 * unavailable, matching the other utility that records reads outside the
 * `read_file` tool.
 *
 * 日本語
 * `@` 添付によるファイル読み取りをセッションの {@link FileReadCache} に記録し、同じファイルへの後続の
 * Edit / WriteFile が、モデルに `read_file` で読み直させることなく事前読み取り強制を通過できるようにする
 * （issue #6289）。これが無いと、`@` メンションは内容をコンテキストに読み込むのにキャッシュには触れないため、
 * `checkPriorRead` は `unknown` と判定して `EDIT_REQUIRES_PRIOR_READ` で編集を拒否していた。
 *
 * `@` メンションは offset / limit / pages を明示しないが、`processSingleFileContent` は既定の上限として
 * `config.getTruncateToolOutputLines()` を適用するので、大きな添付は切り詰められて `full` が `false` に
 * なりうる — `read-file.ts` と同じ扱いにして、2 つの読み取り経路で Edit / WriteFile が変更してよいものの
 * 判断を一致させる。バイナリのメディア（画像 / 音声 / ネイティブ PDF）は読み取り結果に `stats` が無いので
 * ここではスキップされる。それらへの後続の Edit は、事前読み取り強制によって非テキストのデータとして
 * 正しく拒否される。
 *
 * ガードは `grepReadTracking.ts` と同じ: キャッシュが無効または利用できない場合は何もしない。
 * これは `read_file` ツール以外で読み取りを記録するもう 1 つのユーティリティと揃えたものである。
 */
function recordAttachedFileRead(
  config: Config,
  filePath: string,
  result: ProcessedFileReadResult,
): void {
  if (config.getFileReadCacheDisabled?.()) {
    return;
  }
  const cache = config.getFileReadCache?.();
  if (!cache || !result.stats) {
    return;
  }
  const cacheable = isCacheableReadResult(result);
  cache.recordRead(filePath, result.stats, {
    full: !result.isTruncated,
    cacheable,
  });
}
