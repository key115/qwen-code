/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview File-related attachment generators.
 *
 * Generators:
 *   - processAtMentionedFiles(): Parse @path mentions from user input
 *   - generateFileAttachment(): Decision tree for file→Attachment mapping
 *   - getChangedFiles(): Detect externally-modified files via readFileState LRU
 *
 * 日本語
 * ファイル関連の添付ジェネレーター群。
 *
 * ジェネレーター:
 *   - processAtMentionedFiles(): ユーザー入力中の @path メンションを解析する
 *   - generateFileAttachment(): ファイル → 添付（Attachment）の対応を決める判定木
 *   - getChangedFiles(): readFileState の LRU キャッシュを使い、外部で変更されたファイルを検出する
 */

// 【補足】このファイルの役割:
// - ユーザーが入力に書いた `@path/to/file`（`#L10-L20` で行範囲指定可）を読み込み、
//   テキスト・画像・PDF・ディレクトリ一覧などの添付に変換してモデルへ渡す。
// - モデルが以前読んだファイルがエディタ等で外部変更された場合に、差分スニペットを
//   edited_text_file / edited_image_file 添付として通知する（getChangedFiles）。
// - processAtMentionedFiles() / getChangedFiles() は attachments/get-attachments.ts の
//   getAttachments()（それぞれ Layer 1 / Layer 2）から呼ばれる。
// - 読み込んだ内容は ctx.readFileState / ctx.fileReadState に記録され、
//   Edit/Write ツールの「事前に Read 済みか」チェックや変更検出の基準として使われる。
// - ユーザーが設定した Read 拒否ルール（例: `.env`）はここでも尊重される（セキュリティ上重要）。

import { FileAttachment } from '../models/file-attachments.js';
import { AlreadyReadFileAttachment } from '../models/file-attachments.js';
import { InvalidImageFileAttachment } from '../models/file-attachments.js';
import { CompactFileReferenceAttachment } from '../models/file-attachments.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { expandTilde } from '../../utils/expandTilde.js';
import { parseAtMentions } from '../at-mentions.js';
import type { Dirent, Stats } from 'node:fs';
import { makeRelative } from '../../utils/paths.js';
import { getDiffContextSnippet } from '../../tools/diff-utils.js';
import {
  IMAGE_EXTENSIONS,
  MaxFileReadTokenExceededError,
  readTextFileWithLimits,
  validateContentTokens,
} from '../../tools/read-file.js';
import { isFileReadDenied } from '../../tools/filesystem-permissions/filesystem.js';
import { pathPermissionContextOf } from '../path-permission.js';
import { runLogger } from '../../utils/runLogger.js';
import {
  ImageResizeError,
  maybeResizeAndDownsampleImageBuffer,
  readImageWithMediaLimits,
} from '../../utils/imageReader.js';
import { extractPDFPages, getPDFPageCount } from '../../utils/pdf.js';
import {
  API_MAX_MEDIA_PER_REQUEST,
  MAX_OUTPUT_SIZE,
  MAX_READ_TOKENS,
  PDF_AT_MENTION_INLINE_THRESHOLD,
} from '../../utils/constants.js';
import { mapWithConcurrency } from '../../utils/generators.js';
import {
  FileTooLargeError,
  type ReadFileRangeResult,
  readFileInRange,
} from '../../utils/readFileInRange.js';
import { BINARY_EXTENSIONS } from '../../utils/ignorePatterns.js';
import type { FileState } from '../../utils/fileStateCache.js';
import type { ModelImageBlock } from '../../provider/modelStreamRequest.js';
import {
  type AttachmentToolUseContext,
  DirectoryAttachment,
  EditedTextFileAttachment,
  EditedImageFileAttachment,
  ImageFileAttachment,
  type Attachment,
  PDFFileAttachment,
  PDFReferenceAttachment,
} from '../types.js';
import { prepareImageBlocks } from '../../hooks/imagePrepare.js';
import {
  CHANGED_FILE_SNIPPET_MAX_BYTES,
  CHANGED_FILES_TOTAL_MAX_BYTES,
  truncateChangedFileSnippet,
} from '../changed-file-limits.js';

/**
 * PDF file extension (case-insensitive).
 *
 * 日本語
 * PDF ファイルの拡張子（大文字・小文字は区別しない）。
 */
const PDF_EXTENSION = 'pdf';

/**
 * SVG is text-like even though it appears in the shared media extension list.
 *
 * 日本語
 * SVG は共有のメディア拡張子リストに含まれているが、実態はテキスト（XML）として扱う。
 */
const SVG_EXTENSION = 'svg';

/**
 * Maximum number of directory entries to include in a DirectoryAttachment.
 * Entries beyond this limit are truncated with a summary line.
 *
 * 日本語
 * DirectoryAttachment に含めるディレクトリエントリ数の上限。
 * これを超えるエントリは切り捨て、要約行を 1 行付ける。
 */
const MAX_DIR_ENTRIES = 1000;

/** Max concurrent fs.lstat calls when building a directory listing. （ディレクトリ一覧を作るときに同時実行する fs.lstat 呼び出しの最大数） */
const DIR_STAT_CONCURRENCY = 16;

/**
 * Placeholder for permission bits in ls-style output.
 * We intentionally skip reading mode bits to avoid extra syscalls.
 *
 * 日本語
 * ls 形式の出力でパーミッションビットの代わりに表示するプレースホルダー。
 * 余計なシステムコールを避けるため、あえてモードビットは読まない。
 */
const UNKNOWN_PERMISSIONS = '?????????';

/** Month abbreviations for ls-style mtime formatting. （ls 形式で更新日時を整形するための月名の略称） */
const MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

interface MentionedFile {
  filename: string;
  offset?: number;
  limit?: number;
}

// 【補足】入力文字列から @メンションを取り出し、絶対パスと（あれば）行範囲に変換する。
// 処理の流れ:
//   1. at-mentions.ts の parseAtMentions() で `@...` トークンを抽出する（クォート付きかどうかも得る）。
//   2. クォートなしなら末尾の句読点（英語・日本語/中国語の「。！？、」等）を取り除く。
//      例: 「@src/a.ts を見て。」の「。」は除外される。
//   3. 登録済みエージェント名と一致するクォートなしメンションはファイルとして扱わない。
//   4. 末尾の `#L10` / `#L10-L20` / `#L10-20` を行範囲（offset=開始行、limit=行数）に変換する。
//      不正な範囲（0 以下、終了 < 開始 など）のメンションは捨てる。
//   5. `~` / `~/` はホームディレクトリに展開し、cwd 基準で絶対パスにする。
// flatMap で「0 件 or 1 件」を返すことで、filter と map を同時に行っている。
function parseMentionedFiles(
  input: string,
  cwd: string,
  agentNames: ReadonlySet<string> = new Set(),
): MentionedFile[] {
  return parseAtMentions(input).flatMap(({ value: rawValue, quoted }) => {
    const value = quoted
      ? rawValue
      : rawValue.replace(/[.,;:!?)}\]。！？、]+$/u, '');
    // Keep the existing bare @AgentName syntax. Quoting or ./ selects a file.
    // 既存の素の @AgentName 構文はそのまま維持する。クォートするか ./ を付ければファイルとして選択される。
    if (!quoted && agentNames.has(value)) return [];
    const range = /#L(\d+)(?:-L?(\d+))?$/.exec(value);
    let lineRange: { offset: number; limit: number } | undefined;
    if (range) {
      const offset = Number(range[1]);
      const end = Number(range[2] ?? range[1]);
      if (
        !Number.isSafeInteger(offset) ||
        offset < 1 ||
        !Number.isSafeInteger(end) ||
        end < offset
      )
        return [];
      lineRange = { offset, limit: end - offset + 1 };
    }
    const rawPath = range ? value.slice(0, range.index) : value;
    if (!rawPath) return [];
    const expanded =
      rawPath === '~' || rawPath.startsWith('~/')
        ? expandTilde(rawPath)
        : rawPath;
    return [
      {
        filename: path.resolve(cwd, expanded),
        ...lineRange,
      },
    ];
  });
}

/** Resolve exact paths only. Existence is checked when generating attachments. （正確なパスの解決のみを行う。存在確認は添付生成時に行う） */
export function parseAtMentionedPaths(input: string, cwd: string): string[] {
  return parseMentionedFiles(input, cwd).map(({ filename }) => filename);
}

/**
 * Generate file attachments for @-mentioned files in user input.
 *
 * Layer 1 generator — runs first, before parallel generators, because
 * @file mentions update readFileState which affects Layer 2 dedup logic.
 *
 * 日本語
 * ユーザー入力中で @ メンションされたファイルの添付を生成する。
 *
 * Layer 1 のジェネレーター。並列実行されるジェネレーターより先に実行される。
 * @file メンションが readFileState を更新し、それが Layer 2 の重複排除ロジックに影響するため。
 *
 * 【補足】ファイルは 1 件ずつ順番に（for...of + await）処理する。各ファイルの読み込み失敗は
 * ログに残してスキップし、全体は失敗させない。ただし中断シグナル（AbortSignal）が
 * 立っていれば throwIfAborted() で例外を投げて処理全体を打ち切る。
 * 同じパス＋同じ行範囲の重複メンションは JSON 文字列をキーにした Set で除外する。
 * 呼び出し元: get-attachments.ts の getAttachments()（withTimeout で時間制限付き）。
 */
export async function processAtMentionedFiles(
  input: string,
  ctx: AttachmentToolUseContext,
  agentNames?: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<Attachment[]> {
  const paths = parseMentionedFiles(input, ctx.cwd, agentNames);
  if (paths.length === 0) return [];

  const pathCtx = pathPermissionContextOf(ctx);
  const seen = new Set<string>();
  const results: Attachment[] = [];

  for (const mention of paths) {
    signal?.throwIfAborted();
    const filePath = mention.filename;
    const key = JSON.stringify(mention);
    if (seen.has(key)) continue;
    seen.add(key);

    // Honor user-configured read-deny rules in the attachment预读 channel.
    // Without this guard the channel short-circuits the permission pipeline
    // and any `Read(.env)` deny configured by the user gets silently bypassed.
    // 添付による先読み経路でも、ユーザーが設定した Read 拒否ルールを尊重する。
    // このガードがないと、この経路は権限チェックの仕組みを素通りしてしまい、ユーザーが
    // 設定した `Read(.env)` などの拒否ルールが黙って迂回されてしまう。
    if (pathCtx && isFileReadDenied(filePath, pathCtx, ctx.cwd)) {
      runLogger.log(
        `[attachment] Skipped @-mention "${filePath}" — blocked by Read deny rule`,
      );
      continue;
    }

    try {
      const attachment = await generateFileAttachment(
        filePath,
        'at-mention',
        ctx,
        mention.offset !== undefined
          ? { offset: mention.offset, limit: mention.limit }
          : undefined,
      );
      if (attachment) results.push(attachment);
    } catch (error) {
      signal?.throwIfAborted();
      runLogger.warn(
        `[attachment] Failed to read @-mention "${filePath}"`,
        error,
      );
    }
  }

  // Enforce per-request image count limit.
  // 1 リクエストあたりの画像数の上限を守る（上限を超えた画像添付は捨てる）。
  let imageCount = 0;
  return results.filter((a) => {
    if (a.type === 'image_file') {
      imageCount++;
      return imageCount <= API_MAX_MEDIA_PER_REQUEST;
    }
    return true;
  });
}

/**
 * Write a FileState to both the attachment cache and the session tool cache,
 * so that Edit/Write tools recognise files read via attachment as already-read.
 *
 * 日本語
 * FileState を添付用キャッシュとセッションのツール用キャッシュの両方に書き込む。
 * これにより、添付経由で読んだファイルも Edit/Write ツールから「読み込み済み」と認識される。
 *
 * 【補足】isPartialView=true（行範囲だけを読んだ等）の場合は、全文を読んだとは
 * みなされない印になる。timestamp はファイルの mtime で、後で getChangedFiles() が
 * 外部変更を検出する基準になる。
 */
function setFileState(
  ctx: AttachmentToolUseContext,
  filename: string,
  content: string,
  timestamp: number,
  isPartialView = false,
  range?: { offset: number; limit?: number },
): void {
  const state = {
    content,
    timestamp,
    offset: range?.offset,
    limit: range?.limit,
    ...(isPartialView ? { isPartialView: true } : {}),
  };
  ctx.readFileState.set(filename, state);
  ctx.fileReadState.set(filename, state);
}

/**
 * Estimate PDF page count from file size when pdftoppm is unavailable.
 * Heuristic: ~100 KB per page.
 *
 * 日本語
 * pdftoppm が使えないとき、ファイルサイズから PDF のページ数を推定する。
 * 経験則: 1 ページあたり約 100 KB。
 */
function estimatePDFPageCount(fileSize: number): number {
  return Math.ceil(fileSize / (100 * 1024));
}

// 【補足】画像・PDF・SVG は専用の処理経路があるため「バイナリ」とはみなさない。
// それ以外で BINARY_EXTENSIONS（.zip, .exe 等）に含まれる拡張子なら true。
function hasBinaryExtension(ext: string): boolean {
  if (!ext) return false;
  if (IMAGE_EXTENSIONS.has(ext)) return false;
  if (ext === PDF_EXTENSION || ext === SVG_EXTENSION) return false;
  return BINARY_EXTENSIONS.includes(`.${ext}`);
}

// 【補足】ページ数が多い PDF（PDF_AT_MENTION_INLINE_THRESHOLD 超）は本文を埋め込まず、
// 「このファイルがある」という参照添付（pdf_reference）だけを返す。コンテキストウィンドウを
// 大量の画像で埋めないため。少ないページ数なら null を返し、呼び出し側が通常の読み込みへ進む。
async function tryGetPDFReference(
  filename: string,
  displayPath: string,
  stats: Stats,
): Promise<PDFReferenceAttachment | null> {
  try {
    const pageCount = await getPDFPageCount(filename);
    const effectivePageCount = pageCount ?? estimatePDFPageCount(stats.size);

    if (effectivePageCount > PDF_AT_MENTION_INLINE_THRESHOLD) {
      return new PDFReferenceAttachment({
        type: 'pdf_reference',
        filename,
        pageCount: effectivePageCount,
        fileSize: stats.size,
        displayPath,
      });
    }
  } catch {
    // Fall through to normal PDF reading behavior.
    // 失敗したら通常の PDF 読み込み処理にそのまま進む。
  }

  return null;
}

// 【補足】PDF の各ページを JPEG 画像として抽出し（extractPDFPages、外部コマンド利用）、
// 必要に応じて縮小したうえで base64 の画像ブロックとして pdf_file 添付に詰める。
// ページ画像は並列（Promise.all）で読み込む。抽出先の一時ディレクトリは finally で削除する。
async function generateInlinePDFAttachment(
  filename: string,
  displayPath: string,
  stats: Stats,
  ctx: AttachmentToolUseContext,
): Promise<PDFFileAttachment | null> {
  const extractResult = await extractPDFPages(filename);
  if (!extractResult.success) return null;

  const outputDir = extractResult.data.file.outputDir;
  try {
    const entries = await fs.readdir(outputDir);
    const imageFiles = entries.filter((f) => f.endsWith('.jpg')).sort();
    const pages = await Promise.all(
      imageFiles.map(async (entry) => {
        const imagePath = path.join(outputDir, entry);
        const imageBuffer = await fs.readFile(imagePath);
        const resized = await maybeResizeAndDownsampleImageBuffer(
          imageBuffer,
          imageBuffer.length,
          'jpeg',
        );
        return {
          base64: resized.buffer.toString('base64'),
          mediaType: `image/${resized.mediaType}`,
        };
      }),
    );
    const pageBlocks: ModelImageBlock[] = pages.map((page) => ({
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        mediaType: page.mediaType,
        data: page.base64,
      },
    }));
    // 【補足】prepareImageBlocks() は設定次第で画像をアップロードし、base64 を URL 参照に
    // 置き換える（リクエストサイズ削減のため）。URL になったページだけ url 形式で保持する。
    const uploadedPageBlocks = await prepareImageBlocks(pageBlocks, { config: ctx.config });
    const uploadedPages = pages.map((page, index) => {
      const block = uploadedPageBlocks[index];
      if (block?.type === 'image' && block.source.type === 'url') {
        return {
          url: block.source.url,
          mediaType: page.mediaType,
        };
      }
      return page;
    });

    return new PDFFileAttachment({
      type: 'pdf_file',
      filename,
      pageCount: pages.length,
      fileSize: stats.size,
      displayPath,
      pages: uploadedPages,
    });
  } finally {
    // Clean up the temporary directory created by extractPDFPages.
    // extractPDFPages が作った一時ディレクトリを後片付けする（削除失敗は無視）。
    await fs.rm(outputDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Decision tree for generating a file attachment from a file path.
 *
 * Priority order:
 *   1. File already in context + mtime unchanged → AlreadyReadFileAttachment
 *   2. @mention file too large + non-PDF → null
 *   3. Large PDF → PDFReferenceAttachment
 *   4. Image file → ImageFileAttachment
 *   5. Compact file too large → CompactFileReferenceAttachment
 *   6. Text/token overflow on a bare mention → first page of complete lines within the Read budget
 *   7. Read error → null (silently skip)
 *
 * Uses a single stat call (before read) to avoid a TOCTOU race between
 * readFile and stat.
 *
 *
 * 日本語
 * ファイルパスからファイル添付を生成するための判定木。
 *
 * 優先順位:
 *   1. すでにコンテキストにあり mtime も変わっていない → AlreadyReadFileAttachment
 *   2. @メンションのファイルが大きすぎ、かつ PDF でない → null
 *   3. 大きな PDF → PDFReferenceAttachment
 *   4. 画像ファイル → ImageFileAttachment
 *   5. compact モードでファイルが大きすぎる → CompactFileReferenceAttachment
 *   6. 行範囲指定のないメンションでサイズ/トークン数が超過 → Read の予算に収まる
 *      完全な行だけで構成した先頭ページ
 *   7. 読み込みエラー → null（黙ってスキップ）
 *
 * readFile と stat の間の TOCTOU 競合（確認してから使うまでの間に状態が変わる問題）を
 * 避けるため、stat は（読み込み前に）1 回だけ呼ぶ。
 *
 * 【補足】実際のコードの判定順は「Read 拒否ルール → stat 失敗 → ディレクトリ → 1 → PDF（3）
 * → 画像（4）→ バイナリ拡張子なら null → 2 → 5 → 読み込み（6/7）」。
 * 【注意: 実装との差異】上の一覧にはディレクトリ（generateDirectoryAttachment）と
 * バイナリ拡張子（null）の分岐が載っていない。また画像は 2 より先に判定されるため、
 * 大きな画像の @メンションは null にならず、メディア上限に合わせて縮小されて添付される。
 * mode: 'at-mention' はユーザーの @メンション（processAtMentionedFiles）からの呼び出し、
 * 'compact' は圧縮後のファイル復元向けのモード。【推測】現時点で 'compact' を渡す本番コードは
 * このパッケージ内に見当たらず、attachments/index.ts から公開 API として export されているのみ。
 *
 * @param filename - Absolute file path （ファイルの絶対パス）
 * @param mode - 'at-mention' or 'compact' (affects fallback behavior for large files) （'at-mention' か 'compact'。大きなファイルのときの代替動作が変わる）
 * @param ctx - Tool use context with readFileState （readFileState を持つツール実行コンテキスト）
 */
export async function generateFileAttachment(
  filename: string,
  mode: 'at-mention' | 'compact',
  ctx: AttachmentToolUseContext,
  range?: { offset: number; limit?: number },
): Promise<Attachment | null> {
  // Honor user-configured read-deny rules at the entry of generic file
  // attachment generation. Ensures no attachment subtype bypasses an
  // explicit `Read deny` rule configured by the user.
  // 汎用のファイル添付生成の入口でも、ユーザーが設定した Read 拒否ルールを尊重する。
  // どの種類の添付であっても、ユーザーが明示した `Read deny` ルールを迂回しないことを保証する。
  const pathCtx = pathPermissionContextOf(ctx);
  if (pathCtx && isFileReadDenied(filename, pathCtx, ctx.cwd)) {
    return null;
  }

  const displayPath = makeRelative(filename, ctx.cwd);
  const ext = path.extname(filename).toLowerCase().slice(1);

  // Single stat call for both staleness check and size/type checks.
  // 鮮度（更新されたか）の確認と、サイズ・種類の確認の両方に 1 回の stat 呼び出しを使う。
  let stats: Stats;
  try {
    stats = await fs.stat(filename);
  } catch {
    return null;
  }

  if (stats.isDirectory()) {
    return generateDirectoryAttachment(filename, displayPath);
  }

  const mtime = Math.floor(stats.mtimeMs);
  const existing = ctx.readFileState.get(filename);
  const toolState = ctx.fileReadState.get(filename);

  // 1. File already in context and unchanged — don't resend.
  // 1. ファイルがすでにコンテキストにあり変更もない — 再送しない。
  // 【補足】部分表示（isPartialView）や「内容がモデルのコンテキストに無い」
  // （contentNotInModelContext）印が付いている場合は、全文を見せ直す必要があるので除外する。
  if (
    existing &&
    !toolState?.isPartialView &&
    !toolState?.contentNotInModelContext &&
    !existing.contentNotInModelContext &&
    !existing.isPartialView &&
    mtime <= existing.timestamp
  ) {
    return new AlreadyReadFileAttachment({
      type: 'already_read_file',
      filename,
      content: existing.content,
      displayPath,
      mtime: existing.timestamp,
    });
  }

  if (ext === PDF_EXTENSION) {
    if (mode === 'at-mention') {
      const pdfReference = await tryGetPDFReference(
        filename,
        displayPath,
        stats,
      );
      if (pdfReference) return pdfReference;
      return generateInlinePDFAttachment(filename, displayPath, stats, ctx);
    }

    return new PDFReferenceAttachment({
      type: 'pdf_reference',
      filename,
      pageCount:
        (await getPDFPageCount(filename)) ?? estimatePDFPageCount(stats.size),
      fileSize: stats.size,
      displayPath,
    });
  }

  // Image file — read as base64 and send as image block.
  // Only normalize to API/media limits; do not apply text token-budget compression.
  // 画像ファイル — base64 で読み込み、画像ブロックとして送る。
  // API／メディアの上限に合わせた正規化だけを行い、テキスト用のトークン予算による圧縮は適用しない。
  if (IMAGE_EXTENSIONS.has(ext)) {
    try {
      const imageResult = await readImageWithMediaLimits(filename);
      const [uploadedBlock] = await prepareImageBlocks<ModelImageBlock>([{
        type: 'image',
        source: {
          type: 'base64',
          mediaType: imageResult.mediaType,
          data: imageResult.base64,
        },
      }], { config: ctx.config });
      const imageAttachment: ImageFileAttachment = new ImageFileAttachment({
        type: 'image_file',
        filename,
        ...(uploadedBlock.source.type === 'url'
          ? { url: uploadedBlock.source.url }
          : { base64: uploadedBlock.source.data }),
        mediaType: imageResult.mediaType,
        displayPath,
        originalSize: imageResult.originalSize,
        mtime,
        dimensions: imageResult.dimensions,
      });
      // Track in readFileState for change detection (store empty string as sentinel).
      // 変更検出のために readFileState で追跡する（内容は番兵値として空文字列を保存）。
      setFileState(ctx, filename, '', mtime);
      return imageAttachment;
    } catch (error) {
      // 【補足】縮小できない画像（破損・形式不正など）は、理由付きの invalid_image_file 添付で
      // モデルに伝える。それ以外のエラーは黙ってスキップ（null）。
      if (error instanceof ImageResizeError) {
        return new InvalidImageFileAttachment({
          type: 'invalid_image_file',
          filename,
          displayPath,
          reason: error.message,
        });
      }
      return null;
    }
  }

  if (hasBinaryExtension(ext)) {
    return null;
  }

  // Gate large text files for @mentions — PDFs and images already returned above
  // via their own size-aware handlers.
  // @メンションの大きなテキストファイルはここで止める — PDF と画像は、それぞれサイズを
  // 考慮した専用の処理で上の段階ですでに return 済み。
  if (mode === 'at-mention' && !range && stats.size > MAX_OUTPUT_SIZE) {
    return null;
  }

  if (mode === 'compact' && stats.size > MAX_OUTPUT_SIZE) {
    return new CompactFileReferenceAttachment({
      type: 'compact_file_reference',
      filename,
      displayPath,
    });
  }

  // 【補足】テキストの読み込み:
  //   - 行範囲指定あり: offset（1 始まり → 0 始まりに変換）から limit 行を読む。
  //   - 指定なし: MAX_OUTPUT_SIZE バイトまでを読み、さらにトークン数を検証する。
  //   - サイズ/トークン超過で、行範囲指定なしの @メンションなら、readTextFileWithLimits の
  //     自動部分読み（allowAutoPartial）で先頭部分だけを読み直し、truncated を立てる。
  //   - それ以外のエラーや行範囲指定ありの超過は null（添付しない）。
  let read: ReadFileRangeResult;
  let truncated = false;
  try {
    read = await readFileInRange(
      filename,
      range ? range.offset - 1 : 0,
      range?.limit,
      range?.limit ? undefined : MAX_OUTPUT_SIZE,
    );
    await validateContentTokens(read.content, ext, MAX_READ_TOKENS);
  } catch (error) {
    if (
      range ||
      !(
        error instanceof FileTooLargeError ||
        error instanceof MaxFileReadTokenExceededError
      )
    ) {
      return null;
    }
    if (mode === 'compact') {
      return new CompactFileReferenceAttachment({
        type: 'compact_file_reference',
        filename,
        displayPath,
      });
    }
    try {
      read = await readTextFileWithLimits(filename, ext, {
        allowAutoPartial: true,
      });
      truncated = read.lineCount < read.totalLines;
    } catch {
      return null;
    }
  }

  const timestamp = Math.floor(read.mtimeMs) || mtime;
  setFileState(
    ctx,
    filename,
    read.content,
    timestamp,
    range !== undefined || truncated,
    range,
  );
  return new FileAttachment({
    type: 'file',
    filename,
    content: read.content,
    truncated: truncated || undefined,
    ...range,
    displayPath,
    mtime: timestamp,
  });
}

/**
 * Generate a DirectoryAttachment for a directory @mention.
 *
 * Reads directory entries, formats them as `ls -la`-style output, and
 * truncates at MAX_DIR_ENTRIES. Uses lstat (not stat) so symlink metadata
 * matches the displayed type character.
 *
 * 日本語
 * ディレクトリへの @メンションに対して DirectoryAttachment を生成する。
 *
 * ディレクトリのエントリを読み、`ls -la` 風の出力に整形し、MAX_DIR_ENTRIES で切り詰める。
 * stat ではなく lstat を使うので、シンボリックリンクのメタデータが表示上の種類文字（l）と一致する。
 * 【補足】lstat は mapWithConcurrency で同時実行数を DIR_STAT_CONCURRENCY に制限して並列に呼ぶ
 * （巨大なディレクトリでファイルディスクリプタを使い切らないため）。
 */
async function generateDirectoryAttachment(
  dirPath: string,
  displayPath: string,
): Promise<DirectoryAttachment | null> {
  const entries = await fs
    .readdir(dirPath, { withFileTypes: true })
    .catch(() => null);
  if (entries === null) return null;

  // Directories first, then alphabetically within each group.
  // ディレクトリを先に、各グループ内ではアルファベット順に並べる。
  entries.sort((a, b) => {
    const aIsDir = a.isDirectory() ? 0 : 1;
    const bIsDir = b.isDirectory() ? 0 : 1;
    if (aIsDir !== bIsDir) return aIsDir - bIsDir;
    return a.name.localeCompare(b.name);
  });

  const truncated = entries.length > MAX_DIR_ENTRIES;
  const visibleEntries = truncated
    ? entries.slice(0, MAX_DIR_ENTRIES)
    : entries;

  // lstat so symlink metadata matches the displayed type character.
  // シンボリックリンクのメタデータが表示上の種類文字と一致するよう lstat を使う。
  const entryLines = await mapWithConcurrency(
    visibleEntries,
    DIR_STAT_CONCURRENCY,
    async (entry: Dirent): Promise<string> => {
      const entryPath = path.join(dirPath, entry.name);
      const isDir = entry.isDirectory();
      const isLink = entry.isSymbolicLink();
      const suffix = isDir ? '/' : isLink ? '@' : '';
      const typeChar = isDir ? 'd' : isLink ? 'l' : '-';
      const { sizeStr, mtimeStr } = await fs
        .lstat(entryPath)
        .then((st) => ({
          sizeStr: String(st.size),
          mtimeStr: formatLsDate(st.mtimeMs),
        }))
        .catch(() => ({ sizeStr: '?', mtimeStr: '?' })); // broken symlink or race （リンク切れのシンボリックリンク、または競合で消えた場合）
      return `${typeChar}${UNKNOWN_PERMISSIONS} 1 - - ${sizeStr.padStart(8)} ${mtimeStr} ${entry.name}${suffix}`;
    },
  );

  const lines = [`total ${entries.length}`, ...entryLines];
  if (truncated) {
    lines.push(
      `... (${entries.length - MAX_DIR_ENTRIES} more entries not shown)`,
    );
  }

  return new DirectoryAttachment({
    type: 'directory',
    path: dirPath,
    content: lines.join('\n'),
    displayPath,
  });
}

/** Format a millisecond timestamp as "MMM DD HH:MM" (ls-style local time). （ミリ秒のタイムスタンプを "MMM DD HH:MM"（ls 風のローカル時刻）に整形する） */
function formatLsDate(ms: number): string {
  const d = new Date(ms);
  const month = MONTH_NAMES[d.getMonth()] ?? '???';
  const day = String(d.getDate()).padStart(2, ' ');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${month} ${day} ${hh}:${mm}`;
}

/**
 * Detect files that were modified externally after being read into context.
 *
 * Runs all file checks in parallel. Returns EditedTextFileAttachment for
 * changed text files and EditedImageFileAttachment for changed image files.
 *
 * Rules:
 *   - offset or limit !== undefined → skip (paginated reads, no change detection)
 *   - mtime <= fileState.timestamp → skip (unchanged)
 *   - text file with empty diff → skip (touch but no content change)
 *   - text file with diff → EditedTextFileAttachment
 *   - image file → EditedImageFileAttachment (re-read)
 *   - size/token overflow → retain baseline and announce the omitted change
 *   - other read errors → remove stale entry from readFileState
 *
 * 日本語
 * コンテキストに読み込まれた後に外部で変更されたファイルを検出する。
 *
 * すべてのファイルの確認を並列に実行する。変更されたテキストファイルには
 * EditedTextFileAttachment、変更された画像ファイルには EditedImageFileAttachment を返す。
 *
 * 規則:
 *   - offset か limit が undefined でない → スキップ（ページ分割された読み込みは変更検出しない）
 *   - mtime <= fileState.timestamp → スキップ（変更なし）
 *   - テキストファイルで差分が空 → スキップ（touch されただけで内容は変わっていない）
 *   - テキストファイルで差分あり → EditedTextFileAttachment
 *   - 画像ファイル → EditedImageFileAttachment（読み直す）
 *   - サイズ/トークン超過 → 基準を保持したまま、変更があったことだけを（内容は省略して）告知する
 *   - その他の読み込みエラー → 古くなったエントリを readFileState から削除する
 *
 * 【補足】ここで言う「外部」とは、ユーザーがエディタで編集した、フォーマッタが走った、
 * 別プロセスが書き換えた、などモデル自身のツール呼び出し以外による変更。
 * 並列確認の後、テキスト差分スニペットは 1 ファイルあたり CHANGED_FILE_SNIPPET_MAX_BYTES、
 * 全体で CHANGED_FILES_TOTAL_MAX_BYTES の予算で順に切り詰める。切り詰め理由は
 * 'file'（1 ファイルの上限）か 'budget'（全体予算の残りが少ない）として添付に記録される。
 * 呼び出し元: get-attachments.ts の getAttachments()（Layer 2、maybe() で例外を握りつぶす）。
 */
export async function getChangedFiles(
  ctx: AttachmentToolUseContext,
): Promise<Array<EditedTextFileAttachment | EditedImageFileAttachment>> {
  const entries = [...ctx.readFileState.entries()].filter(
    ([, fileState]) =>
      fileState.offset === undefined && fileState.limit === undefined,
  );

  const results = await Promise.all(
    entries.map(([filePath, fileState]) =>
      checkFileForChanges(filePath, fileState, ctx),
    ),
  );

  // 【補足】`(r): r is X => ...` は型ガード（type predicate）。filter 後の配列の型から
  // null が除かれることをコンパイラに伝える（Java にはない仕組み）。
  const attachments = results.filter(
    (r): r is EditedTextFileAttachment | EditedImageFileAttachment =>
      r !== null,
  );
  let remaining = CHANGED_FILES_TOTAL_MAX_BYTES;
  for (const attachment of attachments) {
    if (attachment.type !== 'edited_text_file') continue;
    const clipped = truncateChangedFileSnippet(
      attachment.snippet,
      Math.min(CHANGED_FILE_SNIPPET_MAX_BYTES, remaining),
    );
    if (clipped.truncated) {
      attachment.truncationReason =
        remaining < CHANGED_FILE_SNIPPET_MAX_BYTES ? 'budget' : 'file';
    }
    attachment.snippet = clipped.content;
    remaining -= Buffer.byteLength(clipped.content);
  }
  return attachments;
}

// 【補足】1 ファイル分の変更確認。getChangedFiles() から並列に呼ばれる。
// 変更があれば readFileState / fileReadState を新しい内容と mtime で更新するため、
// 同じ変更が次のターンで二重に通知されることはない。
async function checkFileForChanges(
  filePath: string,
  fileState: FileState,
  ctx: AttachmentToolUseContext,
): Promise<EditedTextFileAttachment | EditedImageFileAttachment | null> {
  // Honor user-configured read-deny rules before re-reading changed files.
  // Without this, a deny rule like Read(/.env) is bypassed when .env changes
  // and the change-detection pipeline re-reads it into context.
  // 変更されたファイルを読み直す前に、ユーザーが設定した Read 拒否ルールを尊重する。
  // これがないと、.env が変更されたときに変更検出の処理がそれをコンテキストへ読み直してしまい、
  // Read(/.env) のような拒否ルールが迂回されてしまう。
  const pathCtx = pathPermissionContextOf(ctx);
  if (pathCtx && isFileReadDenied(filePath, pathCtx, ctx.cwd)) {
    return null;
  }

  let stats: { mtimeMs: number };
  try {
    stats = await fs.stat(filePath);
  } catch {
    if (fileState.retainIfMissing) {
      // Some injected entrypoint files, such as auto-memory MEMORY.md, may not
      // exist at startup. Keep watching so their first creation is detected.
      // 自動メモリの MEMORY.md など、注入されるエントリポイントファイルの一部は
      // 起動時にはまだ存在しないことがある。最初に作成されたことを検出できるよう監視を続ける。
      return null;
    }
    ctx.readFileState.delete(filePath);
    return null;
  }

  // 【補足】changeNoticeMtime は「この mtime の版についてはすでに（読み込み上限超過の）
  // 変更通知を出した」という印。同じ版について通知を繰り返さないために比較している。
  const newMtime = Math.floor(stats.mtimeMs);
  if (
    newMtime <= fileState.timestamp ||
    newMtime === fileState.changeNoticeMtime
  ) {
    return null;
  }

  const ext = path.extname(filePath).toLowerCase().slice(1);

  if (IMAGE_EXTENSIONS.has(ext)) {
    try {
      const content = await fs.readFile(filePath, 'base64');
      setFileState(ctx, filePath, content, newMtime);
      return new EditedImageFileAttachment({
        type: 'edited_image_file',
        filename: filePath,
        content,
        mtime: newMtime,
      });
    } catch {
      ctx.readFileState.delete(filePath);
      return null;
    }
  } else {
    try {
      const { content: newContent, mtimeMs } = await readTextFileWithLimits(
        filePath,
        ext,
        { wholeFile: true },
      );
      if (newContent === fileState.content) return null;
      // 【補足】旧内容と新内容から、変更箇所の前後を含む差分スニペットを作る（diff-utils.ts）。
      // 状態は先に更新し、差分が空白だけなら通知はしない。
      const snippet = getDiffContextSnippet(fileState.content, newContent);
      const readMtime = Math.floor(mtimeMs);
      setFileState(ctx, filePath, newContent, readMtime);
      markChangedContentUnseen(ctx, filePath);

      if (snippet.trim().length === 0) return null;

      return new EditedTextFileAttachment({
        type: 'edited_text_file',
        filename: filePath,
        snippet,
        content: newContent,
        mtime: readMtime,
      });
    } catch (error) {
      if (
        error instanceof FileTooLargeError ||
        error instanceof MaxFileReadTokenExceededError
      ) {
        // Keep the last complete diff baseline; a failed read is not a deletion
        // or a new complete view. Notify once for this on-disk version.
        // 最後に完全に読めた差分の基準を保持する。読み込み失敗は削除でも新しい完全な
        // 表示でもないため。ディスク上のこの版については一度だけ通知する。
        ctx.readFileState.set(filePath, {
          ...fileState,
          changeNoticeMtime: newMtime,
          contentNotInModelContext: true,
        });
        markChangedContentUnseen(ctx, filePath);
        return new EditedTextFileAttachment({
          type: 'edited_text_file',
          filename: filePath,
          snippet: '',
          truncationReason: 'read_limit',
        });
      }
      ctx.readFileState.delete(filePath);
      return null;
    }
  }
}

// 【補足】下の関数は両キャッシュに contentNotInModelContext を立て、次に @メンションされた際に
// already_read_file として省略されず、全文が改めて送られるようにする（generateFileAttachment の手順 1 参照）。
/** A diff/notice does not deliver a complete Read result to the model. （差分や通知は、完全な Read 結果をモデルに届けるものではない） */
function markChangedContentUnseen(
  ctx: AttachmentToolUseContext,
  filePath: string,
): void {
  for (const cache of [ctx.readFileState, ctx.fileReadState]) {
    const baseline = cache.get(filePath);
    if (baseline)
      cache.set(filePath, { ...baseline, contentNotInModelContext: true });
  }
}
