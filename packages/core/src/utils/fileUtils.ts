/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import {
  readFileHandleBytes,
  type DescriptorFileReadSource,
  type FileReadSource,
} from './file-read-source.js';
import type { ReadTextFileResponse } from '../services/fileSystemService.js';
import path from 'node:path';
import type { Part, PartListUnion } from '@google/genai';
import mime from 'mime/lite';
import { isUtf8CompatibleEncoding } from './encoding.js';
import { loadIconvLite } from './load-iconv-lite.js';
import { ToolErrorType } from './tool-error-type.js';
import { BINARY_EXTENSIONS } from './ignorePatterns.js';
import type { Config } from '../config/config.js';
import { createDebugLogger } from './debugLogger.js';
import { getErrorMessage, isAbortError, isNodeError } from './errors.js';
import type { InputModalities } from '../core/contentGenerator.js';
import { detectEncodingFromBuffer } from './systemEncoding.js';
import {
  base64ByteLength,
  readFileWithinBase64Limit,
  type ReadFileMediaLimits,
} from './inline-media.js';
import type { PDFRenderedImage } from './pdf.js';
import {
  buildLargePDFGuidance,
  buildPDFTextTooLargeGuidance,
  estimatePDFTextOutputTokens,
  extractPDFText,
  getPDFPageCount,
  isPdftotextAvailable,
  parsePDFPageRange,
  PDF_MAX_PAGES_PER_READ,
  PDF_TEXT_EXTRACTION_UNAVAILABLE_MESSAGE,
  PDF_TEXT_RESULT_MAX_TOKENS,
  renderPDFPagesToImages,
  shouldRequirePDFPageRange,
} from './pdf.js';
import { VISION_BRIDGE_MAX_IMAGES } from './vision-bridge-constants.js';
import type { VisionBridgePdfContinuation } from '../services/visionBridge/vision-bridge-service.js';
import {
  extensionForMimeType,
  looksLikeText,
  sniffFileKind,
} from './binary-content.js';
import {
  formatNotebookWithMetadata,
  readNotebookWithMetadata,
} from './notebook.js';
import {
  readTextRange,
  readTextContentRangeFromHandle,
  type ReadTextRangeResult,
  detectLineEndingFromContent,
} from './read-text-range.js';
import {
  DEFAULT_RANGE_READ_BYTES,
  TEXT_RANGE_FAST_PATH_MAX_SIZE,
} from './text-range-constants.js';
import {
  IMAGE_MAX_SOURCE_BYTES,
  ImageViewError,
  renderImageOverview,
  renderImageBufferOverview,
} from './image-view.js';
import { PIPELINE_IMAGE_MIME_TYPES } from './request-tokenizer/supportedImageFormats.js';

// 【補足】このファイルの役割: ファイル読み込みの中核ユーティリティ群。
// - 文字コード判定とデコード（BOM 検出、UTF-8 検証、chardet + iconv-lite による GBK/Shift_JIS 等の判定）
// - ファイル種別判定 detectFileType()（text / image / pdf / audio / video / binary / svg / notebook）
// - LLM に渡す形への変換 processSingleFileContent()（テキストの行範囲読み、画像の inline data 化、
//   PDF のテキスト抽出・ページ画像化、ノートブックの整形、未対応モダリティの案内文など）
// 主な呼び出し元: packages/core/src/tools/read-file.ts（read_file ツール）、
// packages/core/src/tools/readManyFiles.ts、packages/core/src/utils/pathReader.ts（@ 参照の読み込み）、
// packages/core/src/tools/edit.ts / services/fileSystemService.ts（エンコーディング保持のための読み書き）。
// 読み込み結果は ProcessedFileReadResult（llmContent = モデルへ渡す内容、returnDisplay = UI 表示用）で返る。

const debugLogger = createDebugLogger('FILE_UTILS');
// 【補足】画像の概要描画（image-view.ts）がそのまま扱える「正規」の画像 MIME 型。
const CANONICAL_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
]);
// Magic-matched canonical images may be valid even when their image extension
// differs. GIF is intentionally excluded because the canonical overview path
// cannot render it and must not forward it under a mismatched image MIME.
//
// 日本語
// マジックバイト（ファイル先頭のシグネチャ）が正規画像に一致したものは、拡張子が別の画像形式でも
// 有効な画像でありうる。GIF は意図的に除外している。正規画像の概要描画経路は GIF を描画できず、
// 食い違った画像 MIME のまま転送してはならないため。
const CANONICAL_IMAGE_EXTENSIONS = new Set(
  [...CANONICAL_IMAGE_MIME_TYPES].map((mimeType) =>
    extensionForMimeType(mimeType),
  ),
);
// Every entry must have a magic signature in sniffFileKind (binary-content.ts)
// AND a MIME_EXTENSIONS entry (same file) mapping the mime to the exact
// extension string the magic branch returns; missing either classifies every
// valid image of that format as 'binary'.
// Other image MIME types intentionally retain extension-only behavior until
// their magic signatures and safe rendering paths are added here.
//
// 日本語
// ここに載せる各エントリは、sniffFileKind（binary-content.ts）にマジックシグネチャがあり、かつ
// 同ファイルの MIME_EXTENSIONS に「その MIME → マジック判定分岐が返す拡張子文字列とまったく同じ値」の
// 対応が必要である。どちらかが欠けると、その形式の正しい画像がすべて 'binary' に分類されてしまう。
// その他の画像 MIME 型は、マジックシグネチャと安全な描画経路がここに追加されるまで、
// 意図的に拡張子のみによる判定のままにしている。
const SNIFFABLE_IMAGE_MIME_TYPES = new Set([
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/webp',
]);
// 【補足】画像の中身を嗅ぎ分ける（sniff）ために先頭から読むバイト数。
const IMAGE_SNIFF_BYTES = 8192;

// Image MIME types a model endpoint can safely consume as-is. Anything else
// (image/heic, image/tiff, ...) must never be forwarded verbatim: providers
// reject the unknown media during request validation, and the resulting 400
// aborts the whole session instead of surfacing a recoverable result (#9291).
// Derived from PIPELINE_IMAGE_MIME_TYPES in
// request-tokenizer/supportedImageFormats.ts so the read-path gate and the
// contract advertised to users cannot drift apart.
//
// 日本語
// モデルのエンドポイントがそのまま安全に受け取れる画像 MIME 型。それ以外（image/heic、image/tiff など）は
// 決してそのまま転送してはならない: プロバイダーはリクエスト検証の段階で未知のメディアを拒否し、
// その 400 エラーは回復可能な結果として表面化するのではなくセッション全体を中断させてしまう（#9291）。
// request-tokenizer/supportedImageFormats.ts の PIPELINE_IMAGE_MIME_TYPES から導出しているので、
// 読み込み経路での判定とユーザーに提示している対応形式がずれることはない。
const PROVIDER_SAFE_IMAGE_MIME_TYPES = new Set<string>(
  PIPELINE_IMAGE_MIME_TYPES,
);

// Default values for encoding and separator format
// エンコーディングと区切り形式のデフォルト値
export const DEFAULT_ENCODING: BufferEncoding = 'utf-8';

// Upper bounds on the on-disk size of PDFs we will hand to pdftotext.
// The 10MB inline-data cap is bypassed for this path, so keep explicit
// ceilings before spawning poppler. Full reads are tighter because they
// are the path that triggered context overflows; page-range reads get a
// larger ceiling so legitimate large documents can still be sampled.
//
// 日本語
// pdftotext に渡す PDF のディスク上サイズの上限。この経路では 10MB の inline データ上限が
// 適用されないため、poppler（pdftotext を含む PDF ツール群）を起動する前に明示的な上限を設ける。
// 全文読み込みの方が上限は厳しい（コンテキスト溢れを引き起こしたのがこの経路だったため）。
// ページ範囲指定の読み込みには大きめの上限を与え、正当な大きな文書でも一部を取り出せるようにする。
const PDF_FULL_TEXT_EXTRACTION_MAX_MB = 100;
const PDF_PAGED_TEXT_EXTRACTION_MAX_MB = 512;

// --- Unicode BOM detection & decoding helpers --------------------------------
// --- Unicode BOM の検出とデコードの補助関数 ---------------------------------

// 【補足】BOM で判別できる Unicode エンコーディング（文字列リテラルのユニオン型 = Java の enum 相当）。
export type UnicodeEncoding =
  | 'utf8'
  | 'utf16le'
  | 'utf16be'
  | 'utf32le'
  | 'utf32be';

export interface BOMInfo {
  encoding: UnicodeEncoding;
  bomLength: number;
}

/**
 * Detect a Unicode BOM (Byte Order Mark) if present.
 * Reads up to the first 4 bytes and returns encoding + BOM length, else null.
 *
 * 日本語
 * Unicode の BOM（バイト順マーク）があれば検出する。
 * 先頭最大 4 バイトを調べ、エンコーディングと BOM の長さを返す。無ければ null。
 * 【補足】UTF-32 LE（FF FE 00 00）は UTF-16 LE（FF FE）と先頭が同じなので、長いものから先に判定する。
 */
export function detectBOM(buf: Buffer): BOMInfo | null {
  if (buf.length >= 4) {
    // UTF-32 LE: FF FE 00 00
    if (
      buf[0] === 0xff &&
      buf[1] === 0xfe &&
      buf[2] === 0x00 &&
      buf[3] === 0x00
    ) {
      return { encoding: 'utf32le', bomLength: 4 };
    }
    // UTF-32 BE: 00 00 FE FF
    if (
      buf[0] === 0x00 &&
      buf[1] === 0x00 &&
      buf[2] === 0xfe &&
      buf[3] === 0xff
    ) {
      return { encoding: 'utf32be', bomLength: 4 };
    }
  }
  if (buf.length >= 3) {
    // UTF-8: EF BB BF
    if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      return { encoding: 'utf8', bomLength: 3 };
    }
  }
  if (buf.length >= 2) {
    // UTF-16 LE: FF FE  (but not UTF-32 LE already matched above)
    // UTF-16 LE: FF FE（ただし上で判定済みの UTF-32 LE は除く）
    if (
      buf[0] === 0xff &&
      buf[1] === 0xfe &&
      (buf.length < 4 || buf[2] !== 0x00 || buf[3] !== 0x00)
    ) {
      return { encoding: 'utf16le', bomLength: 2 };
    }
    // UTF-16 BE: FE FF
    if (buf[0] === 0xfe && buf[1] === 0xff) {
      return { encoding: 'utf16be', bomLength: 2 };
    }
  }
  return null;
}

/**
 * Convert a UTF-16 BE buffer to a JS string by swapping to LE then using Node's decoder.
 * (Node has 'utf16le' but not 'utf16be'.)
 *
 * 日本語
 * UTF-16 BE のバッファを、バイト順を LE に入れ替えてから Node のデコーダで JS 文字列に変換する。
 * （Node には 'utf16le' はあるが 'utf16be' は無いため。）
 */
function decodeUTF16BE(buf: Buffer): string {
  if (buf.length === 0) return '';
  const swapped = Buffer.from(buf); // swap16 mutates in place, so copy （swap16 はその場で書き換えるのでコピーする）
  swapped.swap16();
  return swapped.toString('utf16le');
}

/**
 * Decode a UTF-32 buffer (LE or BE) into a JS string.
 * Invalid code points are replaced with U+FFFD, partial trailing bytes are ignored.
 *
 * 日本語
 * UTF-32 のバッファ（LE または BE）を JS 文字列にデコードする。
 * 不正なコードポイントは U+FFFD（置換文字）に置き換え、末尾の中途半端なバイトは無視する。
 * 【補足】Node.js 標準では UTF-32 をデコードできないため、4 バイトずつ手動で組み立てている。
 */
function decodeUTF32(buf: Buffer, littleEndian: boolean): string {
  if (buf.length < 4) return '';
  const usable = buf.length - (buf.length % 4);
  let out = '';
  for (let i = 0; i < usable; i += 4) {
    const cp = littleEndian
      ? (buf[i] |
          (buf[i + 1] << 8) |
          (buf[i + 2] << 16) |
          (buf[i + 3] << 24)) >>>
        0
      : (buf[i + 3] |
          (buf[i + 2] << 8) |
          (buf[i + 1] << 16) |
          (buf[i] << 24)) >>>
        0;
    // Valid planes: 0x0000..0x10FFFF excluding surrogates
    // 有効な範囲: 0x0000..0x10FFFF（サロゲート領域 0xD800..0xDFFF を除く）
    if (cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
      out += String.fromCodePoint(cp);
    } else {
      out += '\uFFFD';
    }
  }
  return out;
}

/**
 * Check whether a buffer is valid UTF-8 by attempting a strict decode.
 * If any invalid byte sequence is encountered, TextDecoder with `fatal: true` throws.
 *
 * 日本語
 * 厳格なデコードを試みて、バッファが正しい UTF-8 かどうかを確認する。
 * 不正なバイト列があると、`fatal: true` を指定した TextDecoder が例外を投げる。
 */
export function isValidUtf8(buffer: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    return true;
  } catch {
    return false;
  }
}

/**
 * Result of reading a file with encoding detection.
 *
 * 日本語
 * エンコーディング判定付きでファイルを読み込んだ結果。
 * 【補足】edit / write_file ツールは encoding と bom を保存時に再利用し、元のファイル形式を保つ。
 */
export interface FileReadResult {
  /** Decoded text content of the file (BOM stripped if present). （デコード済みのテキスト内容。BOM があれば除去済み。） */
  content: string;
  /** Detected encoding name (e.g. 'utf-8', 'gb18030', 'utf-16le'). （検出したエンコーディング名。） */
  encoding: string;
  /**
   * Whether the file had a Unicode BOM (UTF-8, UTF-16 LE/BE, or UTF-32 LE/BE).
   * When true, the same BOM should be re-written on save to preserve the file's
   * original byte-order mark.
   *
   * 日本語
   * ファイルに Unicode BOM（UTF-8、UTF-16 LE/BE、UTF-32 LE/BE）があったかどうか。
   * true の場合、ファイル本来のバイト順マークを保つため、保存時に同じ BOM を書き戻すべきである。
   */
  bom: boolean;
}

// 【補足】バッファをデコードし、内容とエンコーディング情報を返す。判定順:
// 1. 空 → utf-8  2. BOM あり → BOM のエンコーディング  3. 正しい UTF-8 → utf-8（最も一般的な高速経路）
// 4. chardet で統計的に推定し、UTF-8 互換でなければ iconv-lite で（遅延ロードして）デコード
// 5. それでも駄目なら UTF-8 として置換文字入りでデコード
export async function decodeBufferWithEncodingInfoAsync(
  full: Buffer,
): Promise<FileReadResult> {
  if (full.length === 0) {
    return { content: '', encoding: 'utf-8', bom: false };
  }

  const bomInfo = detectBOM(full);
  if (bomInfo) {
    return {
      content: decodeBOMBuffer(full, bomInfo),
      encoding: bomEncodingToName(bomInfo.encoding),
      // Mark bom: true for all Unicode BOM variants (UTF-8/16/32) so that
      // the BOM is re-written on save and the file's original format is preserved.
      // すべての Unicode BOM の種類（UTF-8/16/32）で bom: true にし、保存時に BOM が書き戻されて
      // ファイル本来の形式が保たれるようにする。
      bom: true,
    };
  }

  // No BOM — check if it's valid UTF-8 first (fast path for the common case)
  // BOM なし — まず正しい UTF-8 かを確認する（一般的なケースの高速経路）
  if (isValidUtf8(full)) {
    return { content: full.toString('utf8'), encoding: 'utf-8', bom: false };
  }

  // Not valid UTF-8 — try chardet statistical detection
  // 正しい UTF-8 ではない — chardet による統計的な判定を試みる
  const detected = detectEncodingFromBuffer(full);
  if (detected && !isUtf8CompatibleEncoding(detected)) {
    try {
      const iconvLite = await loadIconvLite();
      if (iconvLite.encodingExists(detected)) {
        return {
          content: iconvLite.decode(full, detected),
          encoding: detected,
          bom: false,
        };
      }
    } catch (e) {
      debugLogger.warn(
        `Failed to decode buffer as ${detected}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  // Final fallback: UTF-8 with replacement characters
  // 最終手段: 置換文字（U+FFFD）を含む UTF-8 としてデコードする
  return { content: full.toString('utf8'), encoding: 'utf-8', bom: false };
}

/**
 * Internal helper: decode a buffer given a BOMInfo.
 * Returns the decoded string for each supported BOM encoding.
 *
 * 日本語
 * 内部用の補助関数: BOMInfo に従ってバッファをデコードする。
 * 対応する各 BOM エンコーディングについて、BOM を除いたデコード済み文字列を返す。
 */
export function decodeBOMBuffer(buf: Buffer, bomInfo: BOMInfo): string {
  const content = buf.subarray(bomInfo.bomLength);
  switch (bomInfo.encoding) {
    case 'utf8':
      return content.toString('utf8');
    case 'utf16le':
      return content.toString('utf16le');
    case 'utf16be':
      return decodeUTF16BE(content);
    case 'utf32le':
      return decodeUTF32(content, true);
    case 'utf32be':
      return decodeUTF32(content, false);
    default:
      // Defensive fallback; should be unreachable
      // 防御的なフォールバック。到達しないはず
      return content.toString('utf8');
  }
}

/**
 * Map a BOMInfo encoding to a canonical encoding name string.
 * （BOMInfo のエンコーディングを、正規のエンコーディング名文字列に対応付ける。）
 */
export function bomEncodingToName(bomEncoding: UnicodeEncoding): string {
  switch (bomEncoding) {
    case 'utf8':
      return 'utf-8';
    case 'utf16le':
      return 'utf-16le';
    case 'utf16be':
      return 'utf-16be';
    case 'utf32le':
      return 'utf-32le';
    case 'utf32be':
      return 'utf-32be';
    default:
      return 'utf-8';
  }
}

/**
 * Read a file as text, honoring BOM encodings (UTF‑8/16/32) and stripping the BOM.
 * For files without BOM, validates UTF-8 first. If invalid UTF-8, uses chardet
 * to detect encoding (e.g. GBK, Big5, Shift_JIS) and iconv-lite to decode.
 * Falls back to utf8 when detection fails.
 *
 * Returns both the decoded content and the detected encoding/BOM information
 * in a single I/O pass, avoiding redundant file reads.
 *
 * 日本語
 * BOM 付きエンコーディング（UTF-8/16/32）を尊重してファイルをテキストとして読み、BOM を取り除く。
 * BOM の無いファイルは、まず UTF-8 として正しいかを検証する。正しくなければ chardet で
 * エンコーディング（例: GBK、Big5、Shift_JIS）を推定し、iconv-lite でデコードする。
 * 推定に失敗した場合は utf8 にフォールバックする。
 *
 * デコード済みの内容と、検出したエンコーディング/BOM 情報の両方を 1 回の I/O で返し、
 * 冗長なファイル読み込みを避ける。
 * 【補足】signal（AbortSignal）を渡すと、読み込み中に中断できる。
 */
export async function readFileWithEncodingInfo(
  filePath: string,
  signal?: AbortSignal,
): Promise<FileReadResult> {
  // Read the file once; detect BOM and decode from the single buffer.
  // ファイルを 1 回だけ読み、その 1 つのバッファから BOM 検出とデコードを行う。
  const full = await fs.promises.readFile(
    filePath,
    signal === undefined ? undefined : { signal },
  );
  return await decodeBufferWithEncodingInfoAsync(full);
}

/**
 * Read a file as text, honoring BOM encodings (UTF‑8/16/32) and stripping the BOM.
 * For files without BOM, validates UTF-8 first. If invalid UTF-8, uses chardet
 * to detect encoding (e.g. GBK, Big5, Shift_JIS) and iconv-lite to decode.
 * Falls back to utf8 when detection fails.
 *
 * 日本語
 * BOM 付きエンコーディング（UTF-8/16/32）を尊重してファイルをテキストとして読み、BOM を取り除く。
 * BOM の無いファイルは、まず UTF-8 として正しいかを検証する。正しくなければ chardet で
 * エンコーディング（例: GBK、Big5、Shift_JIS）を推定し、iconv-lite でデコードする。
 * 推定に失敗した場合は utf8 にフォールバックする。
 * 【補足】readFileWithEncodingInfo() の内容（content）だけを返す簡易版。
 */
export async function readFileWithEncoding(
  filePath: string,
  signal?: AbortSignal,
): Promise<string> {
  const result = await readFileWithEncodingInfo(filePath, signal);
  return result.content;
}

// 【補足】ファイルの行数を数える（全体をデコードして '\n' で分割するので、末尾改行があると +1 になる）。
export async function countFileLines(filePath: string): Promise<number> {
  const result = await readFileWithEncodingInfo(filePath);
  return result.content.split('\n').length;
}

// 【補足】テキストファイルを行範囲指定で読む。
// - line（開始行、0 始まり）が 1 以上、limit が有限、maxOutputBytes が指定済み、のいずれかに当てはまれば、
//   read-text-range.ts の readTextRange() に任せる（大きなファイルでも必要範囲だけ読むストリーム処理）。
// - いずれも無い（全体読み込み）場合は、ファイル全体をデコードしてから行を切り出す。
// 戻り値の originalLineCount は元ファイルの総行数、lineEnding は改行コード（LF/CRLF）の検出結果。
export async function readFileWithLineAndLimit(params: {
  path: string;
  limit: number;
  line?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  stats?: import('node:fs').Stats;
}): Promise<ReadTextRangeResult> {
  const { path: filePath, limit, line, maxOutputBytes, signal } = params;
  const stats = params.stats ?? (await fs.promises.stat(filePath));
  if (
    (line !== undefined && line > 0) ||
    Number.isFinite(limit) ||
    maxOutputBytes !== undefined
  ) {
    return readTextRange({
      path: filePath,
      offset: line || 0,
      limit,
      maxOutputBytes: normalizeRangeReadByteLimit(maxOutputBytes),
      stats,
      ...(signal !== undefined ? { signal } : {}),
    });
  }

  signal?.throwIfAborted();

  const { content, encoding, bom } = await readFileWithEncodingInfo(
    filePath,
    signal,
  );
  signal?.throwIfAborted();
  const lines = content.split('\n');
  const originalLineCount = lines.length;
  const startLine = line || 0;
  // Ensure endLine does not exceed originalLineCount
  // endLine が originalLineCount を超えないようにする
  const endLine = Math.min(startLine + limit, originalLineCount);
  // Ensure selectedLines doesn't try to slice beyond array bounds if startLine is too high
  // startLine が大きすぎる場合に、selectedLines が配列の範囲外を切り出そうとしないようにする
  const actualStartLine = Math.min(startLine, originalLineCount);
  const selectedLines = lines.slice(actualStartLine, endLine);

  const joined = selectedLines.join('\n');
  return {
    content: joined,
    bom,
    encoding,
    originalLineCount,
    originalLineCountExact: true,
    truncatedByBytes: false,
    lineEnding: detectLineEndingFromContent(joined),
  };
}

/**
 * Detect the encoding of a file by reading a sample from its beginning.
 * Returns the encoding name (e.g. 'utf-8', 'gbk', 'shift_jis').
 * Uses BOM detection first, then UTF-8 validation, then chardet as fallback.
 *
 * Accepts an already-open handle so a caller that has pinned an inode can be
 * told the encoding of *that* inode rather than of whatever the path resolves
 * to now. A supplied handle is borrowed: reads go through explicit positions so
 * the caller's file position is untouched, and it is never closed here.
 *
 * 日本語
 * ファイル先頭のサンプルを読んでエンコーディングを判定する。
 * エンコーディング名（例: 'utf-8'、'gbk'、'shift_jis'）を返す。
 * BOM 検出 → UTF-8 検証 → chardet の順に判定する。
 *
 * 既に開いているハンドルも受け付けるので、inode を固定（pin）した呼び出し側は、パスが今指している
 * 何かではなく「その inode」のエンコーディングを知ることができる。渡されたハンドルは借用扱い:
 * 読み込みは明示的な位置指定で行うので呼び出し側のファイル位置は変わらず、ここで閉じることもない。
 * 【補足】inode の固定は、読み込みと書き込みの間にファイルが差し替えられる競合（TOCTOU）を防ぐための手法。
 */
export async function detectFileEncoding(
  source: string | fs.promises.FileHandle,
): Promise<string> {
  let opened: fs.promises.FileHandle | null = null;
  try {
    const fh =
      typeof source === 'string'
        ? (opened = await fs.promises.open(source, 'r'))
        : source;
    const stats = await fh.stat();
    if (stats.size === 0) return 'utf-8';

    // Read a sample (up to 8KB) for detection
    // 判定用のサンプル（最大 8KB）を読む
    const sampleSize = Math.min(8192, stats.size);
    const buf = Buffer.alloc(sampleSize);
    const { bytesRead } = await fh.read(buf, 0, sampleSize, 0);
    if (bytesRead === 0) return 'utf-8';
    const sample = buf.subarray(0, bytesRead);

    // 1. Check for BOM
    // 1. BOM を確認する
    const bom = detectBOM(sample);
    if (bom) return bomEncodingToName(bom.encoding);

    // 2. Validate UTF-8
    // 2. UTF-8 として正しいか検証する
    // 【補足】8KB で切ったサンプルは末尾でマルチバイト文字が途切れうるため、正しい UTF-8 でも
    // ここで不合格になり chardet 判定に進むことがある（chardet が UTF-8 互換と判定すれば最終的に 'utf-8'）。
    if (isValidUtf8(sample)) return 'utf-8';

    // 3. Use chardet for detection
    // 3. chardet で判定する
    const detected = detectEncodingFromBuffer(sample);
    if (detected && !isUtf8CompatibleEncoding(detected)) {
      return detected;
    }

    return 'utf-8';
  } catch (error) {
    // 【補足】借用ハンドルの場合は呼び出し側が状態を把握すべきなので、エラーを握りつぶさず再送出する。
    if (typeof source !== 'string') throw error;
    // If file can't be read, default to UTF-8
    // ファイルが読めない場合は UTF-8 をデフォルトとする
    return 'utf-8';
  } finally {
    // Only what we opened. A borrowed handle outlives this call.
    // 自分で開いたものだけを閉じる。借用したハンドルはこの呼び出しより長く生きる。
    if (opened) {
      try {
        await opened.close();
      } catch {
        // Ignore close errors
        // close のエラーは無視する
      }
    }
  }
}

/**
 * Looks up the specific MIME type for a file path.
 *
 * 日本語
 * ファイルパス（拡張子）から具体的な MIME 型を調べる。
 * @param filePath Path to the file.（ファイルのパス）
 * @returns The specific MIME type string (e.g., 'text/python', 'application/javascript') or undefined if not found or ambiguous.
 * （具体的な MIME 型文字列。見つからない・曖昧な場合は undefined）
 */
export function getSpecificMimeType(filePath: string): string | undefined {
  const lookedUpMime = mime.getType(filePath);
  return typeof lookedUpMime === 'string' ? lookedUpMime : undefined;
}

/**
 * Checks if a path is within a given root directory.
 *
 * 日本語
 * パスが指定されたルートディレクトリ内にあるかを確認する。
 * 【補足】ワークスペース外へのアクセスを防ぐセキュリティ上の境界チェックに使われる。
 * path.resolve で `..` を正規化してから比較するが、シンボリックリンクは解決しない点に注意。
 * @param pathToCheck The absolute path to check.（確認する絶対パス）
 * @param rootDirectory The absolute root directory.（ルートディレクトリの絶対パス）
 * @returns True if the path is within the root directory, false otherwise.（ルート内なら true、そうでなければ false）
 */
export function isWithinRoot(
  pathToCheck: string,
  rootDirectory: string,
): boolean {
  const normalizedPathToCheck = path.resolve(pathToCheck);
  const normalizedRootDirectory = path.resolve(rootDirectory);

  // Ensure the rootDirectory path ends with a separator for correct startsWith comparison,
  // unless it's the root path itself (e.g., '/' or 'C:\').
  //
  // 日本語
  // startsWith で正しく比較できるよう、rootDirectory が区切り文字で終わるようにする
  // （ルートパスそのもの（例: '/' や 'C:\'）の場合を除く）。
  // 【補足】区切り文字を付けないと、'/home/user' に対して '/home/user2/x' が誤って「内側」と判定されてしまう。
  const rootWithSeparator =
    normalizedRootDirectory === path.sep ||
    normalizedRootDirectory.endsWith(path.sep)
      ? normalizedRootDirectory
      : normalizedRootDirectory + path.sep;

  return (
    normalizedPathToCheck === normalizedRootDirectory ||
    normalizedPathToCheck.startsWith(rootWithSeparator)
  );
}

/**
 * Heuristic: determine if a file is likely binary.
 * Now BOM-aware: if a Unicode BOM is detected, we treat it as text.
 * For non-BOM files, retain the existing null-byte and non-printable ratio checks.
 *
 * 日本語
 * ヒューリスティック: ファイルがバイナリらしいかを判定する。
 * BOM を考慮するようになった: Unicode BOM が検出されればテキストとして扱う。
 * BOM の無いファイルには、従来どおり NUL バイトと非印字文字の割合によるチェックを行う。
 * 【補足】source（既に開いたファイルディスクリプタ）があればそれから読み、無ければパスを開いて先頭 4KB を読む。
 * パスから読む場合、読み込みエラー時は false（テキスト扱い）を返す（source 経由の読み込みエラーはそのまま送出される）。
 */
export async function isBinaryFile(
  filePath: string,
  source?: DescriptorFileReadSource,
  signal?: AbortSignal,
): Promise<boolean> {
  if (source) {
    return isBinarySample(
      await readFileHandleBytes(
        source.fileHandle,
        Math.min(4096, source.stats.size),
        signal,
      ),
    );
  }
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(filePath, 'r');
    const stats = await fh.stat();
    const fileSize = stats.size;
    if (fileSize === 0) return false; // empty is not binary （空ファイルはバイナリではない）

    // Sample up to 4KB from the head (previous behavior)
    // 先頭から最大 4KB をサンプリングする（以前からの挙動）
    const sampleSize = Math.min(4096, fileSize);
    const buf = Buffer.alloc(sampleSize);
    const { bytesRead } = await fh.read(buf, 0, sampleSize, 0);
    if (bytesRead === 0) return false;

    return isBinarySample(buf.subarray(0, bytesRead));
  } catch (error) {
    debugLogger.warn(
      `Failed to check if file is binary: ${filePath}`,
      error instanceof Error ? error.message : String(error),
    );
    return false;
  } finally {
    if (fh) {
      try {
        await fh.close();
      } catch (closeError) {
        debugLogger.warn(
          `Failed to close file handle for: ${filePath}`,
          closeError instanceof Error ? closeError.message : String(closeError),
        );
      }
    }
  }
}

// 【補足】バイナリ判定の本体。BOM があればテキスト。NUL バイト（0x00）が 1 つでもあればバイナリ。
// それ以外は、タブ・改行等（9〜13）を除く制御文字の割合が 30% を超えればバイナリとみなす。
function isBinarySample(bytes: Buffer): boolean {
  if (bytes.length === 0 || detectBOM(bytes.subarray(0, 4))) return false;
  let nonPrintableCount = 0;
  for (const byte of bytes) {
    if (byte === 0) return true;
    if (byte < 9 || (byte > 13 && byte < 32)) nonPrintableCount++;
  }
  return nonPrintableCount / bytes.length > 0.3;
}

// 【補足】detectFileType() が返すファイル種別。processSingleFileContent() はこの値で処理を分岐する。
export type FileType =
  | 'text'
  | 'image'
  | 'pdf'
  | 'audio'
  | 'video'
  | 'binary'
  | 'svg'
  | 'notebook';

/**
 * `application/*` mime types that the `mime/lite` registry actually
 * returns for some extension and that name an unambiguously text
 * payload. Trusting these in {@link detectFileType} lets files
 * bearing them skip the content-based `isBinaryFile` heuristic —
 * that 4 KB sample can produce false positives on UTF-16 / UTF-32
 * without BOM and on encrypted / DRM-protected file systems where
 * the OS surfaces encrypted bytes to `fs.open()` reads (the Windows
 * scenario in issue #3964).
 *
 * Scope rule: every entry must be a value `mime/lite` actually emits
 * from `getType()` for some file extension. `application/x-sh`,
 * `application/x-perl`, `application/x-yaml`, `application/x-tex`,
 * `application/x-sql`, `application/graphql`, etc. are real mime
 * names that show up in HTTP `Content-Type` contexts but are not in
 * the lite registry, so listing them here would be dead code that
 * silently activates if the registry is later expanded. The shells /
 * tex / sql / graphql extensions reach the text fallback through
 * {@link KNOWN_TEXT_EXTENSIONS} below instead.
 *
 * Anything not in this set still falls through to the content check.
 * Mimes ending in `+xml` / `+json` are accepted via suffix match
 * rather than enumeration, since structured-data formats keep
 * extending those families.
 *
 * 日本語
 * `mime/lite` のレジストリが実際にいずれかの拡張子に対して返し、かつ明確にテキストの内容を表す
 * `application/*` の MIME 型。{@link detectFileType} でこれらを信頼することで、該当ファイルは
 * 内容ベースの `isBinaryFile` ヒューリスティックを省略できる — あの 4 KB サンプルは、BOM の無い
 * UTF-16 / UTF-32 や、OS が暗号化済みバイトを `fs.open()` の読み込みに返す暗号化 / DRM 保護された
 * ファイルシステム（issue #3964 の Windows のシナリオ）で誤検出（false positive）を起こしうる。
 *
 * 範囲のルール: 各エントリは、`mime/lite` が何らかの拡張子について `getType()` から実際に返す値で
 * なければならない。`application/x-sh`、`application/x-perl`、`application/x-yaml`、`application/x-tex`、
 * `application/x-sql`、`application/graphql` などは HTTP の `Content-Type` で見かける実在の MIME 名だが
 * lite レジストリには無いので、ここに載せても死んだコードになり、後でレジストリが拡張されたときに
 * 黙って有効になってしまう。シェル / tex / sql / graphql の拡張子は、代わりに下の
 * {@link KNOWN_TEXT_EXTENSIONS} 経由でテキストのフォールバックに到達する。
 *
 * このセットに無いものは、引き続き内容チェックに回る。`+xml` / `+json` で終わる MIME は列挙ではなく
 * 接尾辞一致で受け入れる。構造化データ形式はこれらの系統を拡張し続けているためである。
 */
const KNOWN_TEXT_APPLICATION_MIMES: ReadonlySet<string> = new Set([
  'application/javascript',
  'application/ecmascript',
  'application/node',
  'application/json',
  'application/xml',
  'application/toml',
]);

/**
 * Source-code, config, and markup extensions that `mime/lite` either
 * does not register or registers ambiguously, but which are
 * unambiguously text in practice. Trusting the extension here means
 * a file like `Trigger.kt` or `analysis.py` on an encrypted file
 * system whose raw bytes look binary to `isBinaryFile`'s 4 KB
 * sample is still classified as text — the fix for the Windows
 * scenario in issue #3964.
 *
 * Scope: only languages and config formats commonly encountered in
 * codebases that have been reported in the field, plus a few core
 * markup / build formats. Anything more obscure still falls through
 * to the content sampler — the goal is "do not lie about a known
 * source-code extension", not "be exhaustive".
 *
 * Maintenance note: `path.extname()` returns `''` for dotfiles
 * (`.gitignore`, `.editorconfig`), so this set cannot cover those.
 * They go through the content sampler, which handles them fine on
 * non-encrypted file systems. Adding a separate basename allowlist
 * is a possible future extension if needed.
 *
 * 日本語
 * `mime/lite` が登録していない、または曖昧に登録しているが、実際には明確にテキストである
 * ソースコード・設定・マークアップの拡張子。ここで拡張子を信頼することで、生バイトが `isBinaryFile` の
 * 4 KB サンプルではバイナリに見える暗号化ファイルシステム上の `Trigger.kt` や `analysis.py` のような
 * ファイルでもテキストに分類される — issue #3964 の Windows シナリオへの修正である。
 *
 * 範囲: 実際に報告があったコードベースでよく見かける言語と設定形式、および中核的なマークアップ /
 * ビルド形式のみ。それ以外のマイナーなものは引き続き内容サンプラーに回る — 目的は
 * 「既知のソースコード拡張子について誤判定しない」ことであり、「網羅する」ことではない。
 *
 * 保守メモ: `path.extname()` はドットファイル（`.gitignore`、`.editorconfig`）に対して `''` を返すので、
 * このセットではそれらを扱えない。それらは内容サンプラーを通るが、暗号化されていないファイルシステムでは
 * 問題なく処理される。必要なら、別途ファイル名（basename）の許可リストを追加することも将来の拡張として考えられる。
 * 【補足】実際にその basename 許可リストは下の KNOWN_TEXT_BASENAMES として追加済みで、
 * `.gitignore` などのドットファイルもそちらに含まれている。
 */
const KNOWN_TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  // C / C++
  // （C / C++ 系の言語）
  '.c',
  '.cc',
  '.cpp',
  '.cxx',
  '.h',
  '.hh',
  '.hpp',
  '.hxx',
  '.inl',
  '.tpp',
  // Python
  // （Python 系の言語）
  '.py',
  '.pyi',
  '.pyw',
  '.pyx',
  // Rust
  // （Rust）
  '.rs',
  // Go
  // （Go）
  '.go',
  // JVM
  // （JVM 系の言語）
  '.gradle',
  '.groovy',
  '.java',
  '.kt',
  '.kts',
  '.sc',
  '.scala',
  // .NET
  // （.NET 系）
  '.cs',
  '.fs',
  '.fsi',
  '.fsx',
  '.vb',
  // Apple platforms
  // （Apple プラットフォーム）
  '.m',
  '.mm',
  '.swift',
  // Functional
  // （関数型の言語）
  '.cljc',
  '.cljs',
  '.clj',
  '.edn',
  '.erl',
  '.ex',
  '.exs',
  '.hrl',
  '.hs',
  '.lhs',
  '.ml',
  '.mli',
  // Web frontend (`.tsx` is handled by the early-return at the top
  // of detectFileType alongside `.ts` / `.mts` / `.cts` to keep all
  // TypeScript-family extensions in one place).
  // （Web フロントエンド。`.tsx` は TypeScript 系の拡張子を 1 か所にまとめるため、detectFileType 冒頭の
  // `.ts` / `.mts` / `.cts` と並ぶ早期 return で扱っている。）
  '.astro',
  '.jsx',
  '.svelte',
  '.vue',
  // Scripting
  // （スクリプト言語）
  '.bash',
  '.dart',
  '.fish',
  '.lua',
  '.php',
  '.pl',
  '.pm',
  '.ps1',
  '.r',
  '.rb',
  '.sh',
  '.zsh',
  // Newer / niche source languages
  // （新しめ / ニッチなソース言語）
  '.cr',
  '.nim',
  '.sol',
  '.zig',
  // Schema / IDL / queries
  // （スキーマ / IDL / クエリ言語）
  '.gql',
  '.graphql',
  '.proto',
  '.sql',
  '.thrift',
  // Markup / typesetting
  // （マークアップ / 組版）
  '.adoc',
  '.bib',
  '.org',
  '.rst',
  '.tex',
  // Config / build
  // （設定 / ビルド）
  '.cfg',
  '.cmake',
  '.conf',
  '.containerfile',
  '.dockerfile',
  '.hcl',
  '.ini',
  '.mk',
  '.nomad',
  '.properties',
  '.tf',
  '.tfvars',
  '.toml',
]);

/**
 * Basename-only fallback for files whose name carries no extension
 * but is unambiguously text (build / config / lockfile conventions).
 * `path.extname('Dockerfile')` / `path.extname('Makefile')` /
 * `path.extname('go.mod')` return `''` (or just `'.mod'` for go.mod —
 * not enough to disambiguate from binary `.mod` payloads), so the
 * extension-only `KNOWN_TEXT_EXTENSIONS` check above misses them and
 * an encrypted-volume read whose 4 KB sample looks binary would
 * misclassify these as binary.
 *
 * 日本語
 * 名前に拡張子が無いが明確にテキストであるファイル（ビルド / 設定 / ロックファイルの慣習）のための、
 * ファイル名（basename）のみによるフォールバック。`path.extname('Dockerfile')` / `path.extname('Makefile')` /
 * `path.extname('go.mod')` は `''` を返す（go.mod は `'.mod'` を返すが、バイナリの `.mod` と区別するには
 * 不十分）ので、上の拡張子のみの `KNOWN_TEXT_EXTENSIONS` チェックでは見逃してしまい、4 KB サンプルが
 * バイナリに見える暗号化ボリューム上の読み込みではこれらをバイナリと誤分類してしまう。
 */
const KNOWN_TEXT_BASENAMES: ReadonlySet<string> = new Set([
  'Dockerfile',
  'Containerfile',
  'Makefile',
  'GNUmakefile',
  'Jenkinsfile',
  'Vagrantfile',
  'Rakefile',
  'Gemfile',
  'Procfile',
  'BUILD',
  'WORKSPACE',
  'CMakeLists.txt', // also caught by .txt but pin explicitly （.txt でも捕捉されるが明示的に固定する）
  'go.mod',
  'go.sum',
  'go.work',
  'Cargo.lock',
  'Pipfile',
  'Pipfile.lock',
  'poetry.lock',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'requirements.txt',
  '.gitignore',
  '.gitattributes',
  '.dockerignore',
  '.npmignore',
  '.editorconfig',
  '.env',
  '.bashrc',
  '.zshrc',
  '.profile',
  'LICENSE',
  'COPYING',
  'AUTHORS',
  'CHANGELOG',
  'README',
  'NOTICE',
]);

/**
 * Decide whether a mime registry entry is a text payload that the
 * Edit / WriteFile tools can safely mutate as text. Used by {@link
 * detectFileType} to avoid running `isBinaryFile` content sampling
 * on files whose extension is registered as text — the sampling
 * misclassifies UTF-16 without BOM, encrypted / DRM-protected
 * volumes, and other plain-text payloads whose first 4 KB happen to
 * include nulls / non-printables.
 *
 * Tradeoff: returning `true` short-circuits `isBinaryFile` entirely,
 * including the safety net it provides for *corrupted* text files
 * (e.g. a binary blob accidentally saved with a `.txt` / `.md`
 * extension via `cat blob.dat > notes.md`). After this fix the
 * corrupted-text case is misclassified as text and Edit will see
 * garbled string content from `readTextFile`; the corresponding
 * `0 occurrences` failure on Edit's `old_string` match is the
 * fallback for that population. The encrypted-FS population (issue
 * #3964) is the one we are *trying* to serve here, and the
 * extension-declared mime is the strongest signal we have for it.
 *
 * 日本語
 * MIME レジストリのエントリが、Edit / WriteFile ツールがテキストとして安全に書き換えられる
 * テキストの内容かどうかを判断する。{@link detectFileType} が、拡張子がテキストとして登録されている
 * ファイルに対して `isBinaryFile` の内容サンプリングを実行しないために使う — あのサンプリングは、
 * BOM の無い UTF-16、暗号化 / DRM 保護されたボリューム、その他の先頭 4 KB にたまたま NUL や
 * 非印字文字を含むプレーンテキストを誤分類する。
 *
 * トレードオフ: `true` を返すと `isBinaryFile` を完全に素通りするため、*破損した* テキストファイル
 * （例: `cat blob.dat > notes.md` で誤って `.txt` / `.md` 拡張子で保存されたバイナリ）に対する
 * 安全網も失われる。この修正後は、破損テキストのケースはテキストに誤分類され、Edit は `readTextFile` から
 * 文字化けした文字列を受け取ることになる。その集団に対しては、Edit の `old_string` 一致が
 * `0 occurrences`（0 件一致）で失敗することがフォールバックとなる。ここで *救おうとしている* のは
 * 暗号化ファイルシステムの集団（issue #3964）であり、拡張子で宣言された MIME がそれに対して
 * 我々が持つ最も強いシグナルである。
 */
function isTextMime(lookedUpMimeType: string): boolean {
  if (lookedUpMimeType.startsWith('text/')) {
    return true;
  }
  if (lookedUpMimeType.endsWith('+xml') || lookedUpMimeType.endsWith('+json')) {
    return true;
  }
  return KNOWN_TEXT_APPLICATION_MIMES.has(lookedUpMimeType);
}

/**
 * Media containers whose MIME type `mime/lite` does not carry in its default
 * "standard" database (the mappings below live only in the non-default
 * "other" set), so `mime.getType()` returns null and — without this
 * override — {@link detectFileType} falls through to the content sampler and
 * misclassifies a real video/audio file as binary. Scope rule: only list
 * extensions whose bytes the omni recognizer can also sniff-confirm
 * (Matroska/EBML, RIFF/AVI, FLAC, ADTS AAC), so a lie-by-extension still
 * falls back to the legacy path instead of entering media delivery.
 *
 * 日本語
 * `mime/lite` のデフォルトの「standard」データベースに MIME 型が含まれていないメディアコンテナ
 * （下の対応はデフォルト外の「other」セットにしか無い）。そのため `mime.getType()` は null を返し、
 * この上書きが無いと {@link detectFileType} は内容サンプラーに進んで、本物の動画/音声ファイルを
 * バイナリと誤分類してしまう。範囲のルール: omni 認識器がバイト内容でも確認（sniff）できる拡張子
 * （Matroska/EBML、RIFF/AVI、FLAC、ADTS AAC）だけを載せること。こうすれば拡張子を偽ったファイルは、
 * メディア送信経路に入らず従来の経路にフォールバックする。
 * 【補足】ReadonlyMap は読み取り専用ビューの型（Java の Collections.unmodifiableMap に近いが、
 * 実行時ではなくコンパイル時のみの制約）。
 */
const MIME_LITE_MISSING_MEDIA_TYPES: ReadonlyMap<string, string> = new Map([
  ['.m4v', 'video/x-m4v'],
  ['.mkv', 'video/x-matroska'],
  ['.avi', 'video/x-msvideo'],
  ['.flac', 'audio/x-flac'],
  ['.aac', 'audio/x-aac'],
]);

// 【補足】拡張子が画像の場合に、中身（マジックバイト）を確認して本当に画像かを判定する。
// - 嗅ぎ分け対象外の画像 MIME（例: image/bmp）は拡張子どおり 'image'。
// - サイズが IMAGE_MAX_SOURCE_BYTES を超えるものは嗅ぎ分けずに 'image'（後段で「大きすぎる画像」として拒否させる）。
// - 先頭 IMAGE_SNIFF_BYTES を読んで classifyImageSample() で 'image' / 'binary' / 'text' を決める。
// - 読み込みに失敗した場合は拡張子による分類（'image'）を維持する。
// O_NONBLOCK で開くのは、FIFO（名前付きパイプ）等を開いたときにブロックしないためと思われる【推測】。
async function classifyImageContent(
  filePath: string,
  mimeType: string,
  source?: DescriptorFileReadSource,
  signal?: AbortSignal,
): Promise<FileType> {
  if (!SNIFFABLE_IMAGE_MIME_TYPES.has(mimeType)) return 'image';
  if (source) {
    if (source.stats.size > IMAGE_MAX_SOURCE_BYTES) return 'image';
    return classifyImageSample(
      await readFileHandleBytes(
        source.fileHandle,
        Math.min(IMAGE_SNIFF_BYTES, source.stats.size),
        signal,
      ),
      filePath,
      mimeType,
    );
  }

  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(
      filePath,
      (fs.constants?.O_RDONLY ?? 0) | (fs.constants?.O_NONBLOCK ?? 0),
    );
    // Above the image source limit the read is rejected as an oversized image;
    // sniffing anyway would reclassify zero-filled/text payloads and route them
    // past the 100 MB gate.
    //
    // 日本語
    // 画像ソースの上限を超えるものは、大きすぎる画像として読み込みが拒否される。それでも嗅ぎ分けを
    // 行うと、ゼロ埋めやテキストの中身が別の種別に再分類され、100 MB の関門をすり抜けてしまう。
    if ((await handle.stat()).size > IMAGE_MAX_SOURCE_BYTES) return 'image';
    const sample = Buffer.alloc(IMAGE_SNIFF_BYTES);
    const { bytesRead } = await handle.read(sample, 0, sample.length, 0);
    const bytes = sample.subarray(0, bytesRead);
    return classifyImageSample(bytes, filePath, mimeType);
  } catch (error) {
    debugLogger.debug(
      `Unable to sniff image content for ${filePath}; preserving extension classification`,
      error instanceof Error ? error.message : String(error),
    );
    return 'image';
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

// 【補足】画像拡張子のファイル先頭バイトから最終種別を決める。
// - 0 バイト（空）なら拡張子どおり 'image'。
// - マジックバイトが一致: 判定された拡張子が MIME の拡張子と同じか、正規画像（jpg/png/webp）なら 'image'、
//   それ以外（例: .png なのに中身は GIF）なら 'binary'。
// - マジックバイトが不一致: 3 バイト未満、または BOM もテキストらしさも無ければ 'binary'、テキストらしければ 'text'
//   （例: 拡張子だけ .png のテキストファイル）。
// 三項演算子がネストしているので、上記の if/else に読み替えると理解しやすい。
function classifyImageSample(
  bytes: Buffer,
  filePath: string,
  mimeType: string,
): FileType {
  if (bytes.length === 0) return 'image';
  const sniffed = sniffFileKind(bytes, mimeType, '', `file://${filePath}`);
  const result: FileType = sniffed.magicMatched
    ? sniffed.extension === extensionForMimeType(mimeType) ||
      CANONICAL_IMAGE_EXTENSIONS.has(sniffed.extension)
      ? 'image'
      : 'binary'
    : bytes.length < 3 || !(detectBOM(bytes) || looksLikeText(bytes))
      ? 'binary'
      : 'text';
  if (result !== 'image') {
    debugLogger.debug(
      `classifyImageContent: ${filePath} -> ${result} (mime ${mimeType})`,
    );
  }
  return result;
}

/**
 * Detects the type of file based on extension and content.
 *
 * 日本語
 * 拡張子と内容に基づいてファイルの種別を判定する。
 *
 * 【補足】判定順序（上から順に最初に当てはまったもの）:
 * 1. TypeScript 系拡張子 → 'text'、.svg → 'svg'、.ipynb → 'notebook'
 * 2. MIME（mime/lite + 補完表）が image/* → 内容確認付きで 'image' など、audio/* → 'audio'、
 *    video/* → 'video'、application/pdf → 'pdf'、テキスト系 MIME → 'text'
 * 3. BINARY_EXTENSIONS（ignorePatterns.ts）に含まれる → 'binary'
 * 4. KNOWN_TEXT_EXTENSIONS / KNOWN_TEXT_BASENAMES に含まれる → 'text'
 * 5. それ以外は内容サンプリング（isBinaryFile）で 'binary' / 'text'
 * source が指定された場合は、パスではなくそのソース（固定済みディスクリプタ等）から内容を読む。
 * @param filePath Path to the file.（ファイルのパス）
 * @returns Promise that resolves to a FileType string.（FileType 文字列で解決される Promise）
 */
export async function detectFileType(
  filePath: string,
  source?: FileReadSource,
  signal?: AbortSignal,
): Promise<FileType> {
  const ext = path.extname(filePath).toLowerCase();
  const contentPath = source?.kind === 'path' ? source.path : filePath;
  const descriptor = source?.kind === 'descriptor' ? source : undefined;

  // The mimetype for various TypeScript extensions (ts, mts, cts, tsx) can be
  // MPEG transport stream (a video format), but we want to assume these are
  // TypeScript files instead. `.tsx` is currently absent from the mime/lite
  // registry but listed here defensively: if a future registry update mapped
  // it to `video/mp2t` (mirroring `.ts`), the `startsWith('video/')` guard
  // below would fire before reaching the text fallback.
  //
  // 日本語
  // 各種 TypeScript 拡張子（ts、mts、cts、tsx）の MIME 型は MPEG トランスポートストリーム（動画形式）に
  // なりうるが、ここでは TypeScript ファイルとみなしたい。`.tsx` は現在 mime/lite のレジストリに無いが、
  // 防御的にここに載せている: 将来のレジストリ更新で（`.ts` と同様に）`video/mp2t` に対応付けられた場合、
  // 下の `startsWith('video/')` の判定がテキストのフォールバックより先に発動してしまうため。
  if (['.ts', '.mts', '.cts', '.tsx'].includes(ext)) {
    return 'text';
  }

  if (ext === '.svg') {
    return 'svg';
  }

  if (ext === '.ipynb') {
    return 'notebook';
  }

  // Returns null if not found, or the mime type string. `mime/lite` omits a
  // few media containers (see MIME_LITE_MISSING_MEDIA_TYPES), so fall back to
  // that override before giving up — otherwise a real video falls through to
  // the content sampler and is misclassified as binary.
  //
  // 日本語
  // 見つからなければ null、見つかれば MIME 型の文字列を返す。`mime/lite` はいくつかのメディアコンテナを
  // 欠いている（MIME_LITE_MISSING_MEDIA_TYPES 参照）ので、諦める前にその上書き表にフォールバックする —
  // さもないと本物の動画が内容サンプラーに進み、バイナリと誤分類される。
  const lookedUpMimeType =
    mime.getType(filePath) ?? MIME_LITE_MISSING_MEDIA_TYPES.get(ext) ?? null;
  if (lookedUpMimeType) {
    if (lookedUpMimeType.startsWith('image/')) {
      return classifyImageContent(
        contentPath,
        lookedUpMimeType,
        descriptor,
        signal,
      );
    }
    if (lookedUpMimeType.startsWith('audio/')) {
      return 'audio';
    }
    if (lookedUpMimeType.startsWith('video/')) {
      return 'video';
    }
    if (lookedUpMimeType === 'application/pdf') {
      return 'pdf';
    }
    // Trust the registry for declared text payloads. Skipping the
    // `isBinaryFile` content sampler below avoids false positives
    // on UTF-16 / UTF-32 without BOM and on encrypted file systems
    // (issue #3964 Windows scenario): when the extension already
    // declares a text mime, the bytes are text even if the first
    // 4 KB look binary on a raw read.
    //
    // 日本語
    // 宣言されたテキストの内容についてはレジストリを信頼する。下の `isBinaryFile` 内容サンプラーを
    // 省略することで、BOM の無い UTF-16 / UTF-32 や暗号化ファイルシステム（issue #3964 の Windows シナリオ）
    // での誤検出を避けられる: 拡張子が既にテキストの MIME を宣言しているなら、生の読み込みで先頭 4 KB が
    // バイナリに見えても、中身はテキストである。
    if (isTextMime(lookedUpMimeType)) {
      // Log the classification path so future #3964-class
      // troubleshooting can tell mime-trust apart from extension
      // override and the content-sample fallback below — without
      // having to re-derive which fast-path fired by reading the
      // code. Cheap at debug level; off by default.
      //
      // 日本語
      // 分類の経路をログに残し、将来 #3964 のような問題を調査する際に、MIME 信頼・拡張子による上書き・
      // 下の内容サンプルによるフォールバックのどれだったかを、コードを読んでどの高速経路が発動したかを
      // 推理し直すことなく区別できるようにする。debug レベルなので負荷は小さく、デフォルトでは無効。
      debugLogger.debug(
        `detectFileType: ${filePath} → text (mime-trust: ${lookedUpMimeType})`,
      );
      return 'text';
    }
  }

  // Stricter binary check for common non-text extensions before content check
  // These are often not well-covered by mime-types or might be misidentified.
  //
  // 日本語
  // 内容チェックの前に、一般的な非テキスト拡張子について厳格なバイナリ判定を行う。
  // これらは MIME 型で十分にカバーされていないことが多く、誤認される可能性がある。
  if (BINARY_EXTENSIONS.includes(ext)) {
    return 'binary';
  }

  // Curated source-code / config / markup extensions. The `mime/lite`
  // registry omits most languages (`.py`, `.kt`, `.cpp`, `.go`, ...);
  // without this set, an encrypted-volume read whose 4 KB sample
  // looks binary would misclassify these as binary even though the
  // extension is unambiguously text. Issue #3964 reproduced exactly
  // this on `.c` / `.cpp` / `.h` files.
  //
  // 日本語
  // 厳選したソースコード / 設定 / マークアップの拡張子。`mime/lite` のレジストリはほとんどの言語
  // （`.py`、`.kt`、`.cpp`、`.go`、...）を含まないため、このセットが無いと、4 KB サンプルがバイナリに見える
  // 暗号化ボリューム上の読み込みで、拡張子は明確にテキストなのにバイナリと誤分類される。
  // Issue #3964 は `.c` / `.cpp` / `.h` ファイルでまさにこれを再現していた。
  if (KNOWN_TEXT_EXTENSIONS.has(ext)) {
    debugLogger.debug(
      `detectFileType: ${filePath} → text (extension-override, mime ${lookedUpMimeType ?? 'null'})`,
    );
    return 'text';
  }
  // Basename-only allowlist for extensionless build / config / lockfiles
  // (Dockerfile, Makefile, Jenkinsfile, go.mod, package-lock.json, ...)
  // that the extension check above misses. See KNOWN_TEXT_BASENAMES
  // for the full list.
  //
  // 日本語
  // 上の拡張子チェックが見逃す、拡張子の無いビルド / 設定 / ロックファイル（Dockerfile、Makefile、
  // Jenkinsfile、go.mod、package-lock.json、...）のためのファイル名のみの許可リスト。
  // 完全な一覧は KNOWN_TEXT_BASENAMES を参照。
  if (KNOWN_TEXT_BASENAMES.has(path.basename(filePath))) {
    debugLogger.debug(
      `detectFileType: ${filePath} → text (basename-override, mime ${lookedUpMimeType ?? 'null'})`,
    );
    return 'text';
  }

  // Fall back to content-based check if mime type wasn't conclusive for image/pdf
  // and it's not a known binary or known text extension.
  // MIME 型で image/pdf 等と確定できず、既知のバイナリ/テキスト拡張子でもない場合は、内容ベースのチェックにフォールバックする。
  if (await isBinaryFile(contentPath, descriptor, signal)) {
    return 'binary';
  }

  return 'text';
}

// 【補足】processSingleFileContent() の戻り値。read_file ツール等はこれを ToolResult に変換する。
// llmContent はモデルに送る内容、returnDisplay は UI に表示する短い説明文。
// `import('node:fs').Stats` は型だけをその場で参照するインライン import 型（実行時には何も読み込まない）。
export interface ProcessedFileReadResult {
  // string for text; a single Part for image / native-PDF / unreadable binary;
  // an array of image Parts when a PDF is rendered page-by-page (vision
  // fallback / bridge transcription).
  //
  // 日本語
  // テキストなら string。画像 / ネイティブ PDF / 読めないバイナリなら単一の Part。
  // PDF をページごとに描画した場合（vision フォールバック / ブリッジでの文字起こし）は画像 Part の配列。
  // 【補足】Part は @google/genai の型で、テキストや inlineData（base64 のバイナリ）を表すメッセージ部品。
  llmContent: PartListUnion;
  returnDisplay: string;
  error?: string; // Optional error message for the LLM if file processing failed （ファイル処理に失敗した場合の LLM 向けエラーメッセージ（任意））
  errorType?: ToolErrorType; // Structured error type （構造化されたエラー種別）
  originalLineCount?: number; // For text files, the total number of lines in the original file （テキストファイルの場合、元ファイルの総行数）
  originalLineCountExact?: boolean; // False when a large range read stopped before EOF （大きなファイルの範囲読みが EOF 前で止まった場合は false）
  isTruncated?: boolean; // Indicates if displayed content was truncated （表示内容が切り詰められたかどうか）
  linesShown?: [number, number]; // For text files [startLine, endLine] (1-based for display) （テキストファイルの場合の [開始行, 終了行]（表示用に 1 始まり））
  /**
   * The Stats taken at the start of the read pipeline, before the
   * actual content read. Surfaced so the FileReadCache can record
   * a fingerprint that matches the bytes the model actually
   * received — a post-read re-stat would describe a possibly-
   * mutated file rather than the file the read returned.
   *
   * 日本語
   * 実際の内容読み込みより前、読み込みパイプラインの開始時に取得した Stats。
   * FileReadCache が「モデルが実際に受け取ったバイト列」に一致する指紋を記録できるよう公開している —
   * 読み込み後に stat し直すと、読み込みで返したファイルではなく、その後変更されたかもしれないファイルを
   * 表してしまう。
   */
  stats?: import('node:fs').Stats;
  /**
   * Structured context for a PDF rendered specifically for a text-only
   * model's vision bridge. Callers must either replace the image parts with a
   * transcription or restore `fallback`; raw candidate images must never be
   * forwarded to the primary model.
   *
   * 日本語
   * テキスト専用モデルの vision ブリッジ向けに特別に描画した PDF の構造化コンテキスト。
   * 呼び出し側は、画像 Part を文字起こし結果に置き換えるか、`fallback` を復元するかのどちらかを
   * しなければならない。候補の生画像を主モデルに転送してはならない。
   * 【補足】vision ブリッジ = 画像を扱えないモデルの代わりに、別の画像対応モデルに画像を読ませて
   * テキスト化する仕組み（services/visionBridge/）。
   */
  pdfVisionBridgeCandidate?: PDFVisionBridgeCandidate;
  /** User-only disclosure attached after a prepared PDF candidate runs. （準備した PDF 候補の処理後に付ける、ユーザーにだけ見せる告知。） */
  pdfVisionBridgeNotice?: string;
  /**
   * Raw-resource token estimate for omni-delivered media (the single
   * storage location for the estimate — design doc §6.4). Absent for
   * non-omni reads; `status: 'unavailable'` when required metadata was
   * missing. No consumer reads it yet — surfaces (context accounting,
   * telemetry) land with the S4 limits slice.
   *
   * 日本語
   * omni 経路で送るメディアの生リソースに対するトークン見積もり（見積もりを保持する唯一の場所 —
   * 設計ドキュメント §6.4）。omni 以外の読み込みでは存在しない。必要なメタデータが欠けていた場合は
   * `status: 'unavailable'`。まだこれを読む利用者はいない — 利用箇所（コンテキスト計上、テレメトリ）は
   * S4 の上限対応の段階で追加される。
   */
  tokenEstimate?: import('../omni/estimation.js').OmniTokenEstimate;
}

// 【補足】vision ブリッジでの文字起こしに失敗した場合に、代わりに返すテキストのエラー結果。
export interface PDFVisionBridgeFallback {
  llmContent: string;
  returnDisplay: string;
  error: string;
  errorType: ToolErrorType;
}

// 【補足】vision ブリッジ候補の情報。reason は PDF を画像化した理由
// （テキスト抽出不可 / 1 ページのテキストが大きすぎる）、renderedRange は描画したページ範囲、
// continuation は続きのページを読むための情報。
export interface PDFVisionBridgeCandidate {
  reason: 'text_extraction_failed' | 'single_page_text_overflow';
  displayName: string;
  renderedRange: { firstPage: number; lastPage: number };
  continuation?: VisionBridgePdfContinuation;
  fallback: PDFVisionBridgeFallback;
}

/**
 * Whether a {@link ProcessedFileReadResult} may be cached for prior-read
 * enforcement: the payload must be plain text (not an image / PDF `Part`)
 * and carry a known line count. Shared by `read-file.ts` and
 * `readManyFiles.ts` so both read paths derive `cacheable` identically and
 * agree on what Edit / WriteFile may later mutate.
 *
 * 日本語
 * {@link ProcessedFileReadResult} を「事前読み込みの強制（prior-read enforcement）」のために
 * キャッシュしてよいかどうか: 内容がプレーンテキスト（画像 / PDF の `Part` ではない）で、行数が
 * 分かっている必要がある。`read-file.ts` と `readManyFiles.ts` で共有し、両方の読み込み経路が
 * `cacheable` を同じ方法で導出して、Edit / WriteFile が後で書き換えてよいものについて合意できるようにする。
 * 【補足】事前読み込みの強制 = 「モデルが先に read_file で読んだファイルしか編集させない」安全機構。
 */
export function isCacheableReadResult(
  result: ProcessedFileReadResult,
): boolean {
  return (
    typeof result.llmContent === 'string' &&
    result.originalLineCount !== undefined
  );
}

// 【補足】processSingleFileContent() のオプション。
// - offset / limit: テキストの開始行（0 始まり）と行数、pages: PDF のページ範囲指定（例 "1-5"）
// - signal: 中断シグナル、mediaLimits: 画像等を inline で送る際のサイズ上限
// - displayPath: 表示用パス、readSource: 実際の読み込み元（別パス、または開済みハンドル + stat。
//   ハンドルから読めば検査後のファイル差し替え（TOCTOU）の影響を受けない）
// - textFileHandle / textFileStats / textFileMaxScanBytes: テキスト範囲読みで再利用するハンドル等
export interface ProcessSingleFileContentOptions {
  offset?: number;
  limit?: number;
  pages?: string;
  /**
   * When true, keep an image inline for a text-only model instead of replacing
   * it with an "unsupported" note. Vision Bridge callers set this only after
   * confirming that another model can interpret the image.
   *
   * 日本語
   * true の場合、テキスト専用モデルに対しても画像を「未対応」の注記に置き換えず inline のまま残す。
   * Vision Bridge の呼び出し側は、別のモデルがその画像を解釈できることを確認してからのみこれを設定する。
   */
  preserveUnsupportedImage?: boolean;
  /**
   * Prepare PDF page images for `read_file` to transcribe through the vision
   * bridge. Unlike `preserveUnsupportedImage`, this never changes how ordinary
   * image files are handled.
   *
   * 日本語
   * `read_file` が vision ブリッジ経由で文字起こしできるよう、PDF のページ画像を準備する。
   * `preserveUnsupportedImage` と違い、通常の画像ファイルの扱いは決して変えない。
   */
  preparePdfForVisionBridge?: boolean;
  signal?: AbortSignal;
  mediaLimits?: ReadFileMediaLimits;
  /**
   * Large full-PDF text fallback returns a tool error by default. `@`-attached
   * PDFs use `reference` so the model gets guidance without a failed read.
   *
   * 日本語
   * 大きな PDF の全文テキストのフォールバックは、デフォルトではツールエラーを返す。
   * `@` で添付された PDF は `reference` を使い、読み込み失敗にせずにモデルへ案内を渡す。
   */
  largePdfBehavior?: 'error' | 'reference';
  displayPath?: string;
  readSource?: FileReadSource;
  textFileHandle?: FileHandle;
  textFileStats?: import('node:fs').Stats;
  textFileMaxScanBytes?: number;
  /** Reuse a classification already performed by a validated caller. （検証済みの呼び出し側が既に行った分類を再利用する。） */
  fileType?: FileType;
}

/**
 * For media file types, returns the corresponding modality key.
 * Returns undefined for non-media types (text, binary, svg, notebook) which are always supported.
 *
 * 日本語
 * メディア系のファイル種別に対し、対応するモダリティ（入力形式）のキーを返す。
 * メディア以外の種別（text、binary、svg、notebook）は常に対応しているので undefined を返す。
 * 【補足】`keyof InputModalities` は InputModalities 型のプロパティ名のユニオン型（例: 'image' | 'pdf' | ...）。
 */
function mediaModalityKey(
  fileType: FileType,
): keyof InputModalities | undefined {
  if (
    fileType === 'image' ||
    fileType === 'pdf' ||
    fileType === 'audio' ||
    fileType === 'video'
  ) {
    return fileType;
  }
  return undefined;
}

/**
 * Build the same unsupported-modality message used by the converter,
 * so the LLM sees a consistent hint regardless of where the check fires.
 * Note: PDF is handled separately in the switch (pdftotext fallback) and
 * never reaches this function.
 *
 * 日本語
 * コンバーターが使うものと同じ「未対応モダリティ」メッセージを組み立て、どこでチェックが発動しても
 * LLM が一貫したヒントを受け取れるようにする。
 * 注意: PDF は switch 内で別途（pdftotext へのフォールバックで）扱われ、この関数には到達しない。
 */
function unsupportedModalityMessage(
  modality: string,
  displayName: string,
): string {
  const hint = `This model does not support ${modality} input. The read_file tool cannot process this type of file either. To handle this file, try using skills if applicable, or any tools installed at system wide, or let the user know you cannot process this type of file.`;
  return `[Unsupported ${modality} file: "${displayName}". ${hint}]`;
}

/**
 * Reads and processes a single file, handling text, images, PDFs, and notebooks.
 *
 * 日本語
 * 1 つのファイルを読み込んで処理する。テキスト、画像、PDF、ノートブックを扱う。
 * 【補足】関数オーバーロード: 新形式 (filePath, config, options) と旧形式 (filePath, config, offset, limit, pages)
 * の 2 つのシグネチャを宣言し、最後の 1 つが実装本体。Java のオーバーロードと異なり実装は 1 つだけで、
 * 実行時に引数の型（object か number か）を見て振り分ける。
 * 呼び出し元: tools/read-file.ts、tools/readManyFiles.ts、utils/pathReader.ts など。
 * @param filePath Absolute path to the file.（ファイルの絶対パス）
 * @param config Config instance for truncation settings.（切り詰め設定などを持つ Config インスタンス）
 * @param options Optional read behavior controls.（読み込み動作を制御する任意のオプション）
 * @returns ProcessedFileReadResult object.（ProcessedFileReadResult オブジェクト）
 */
export async function processSingleFileContent(
  filePath: string,
  config: Config,
  options?: ProcessSingleFileContentOptions,
): Promise<ProcessedFileReadResult>;
export async function processSingleFileContent(
  filePath: string,
  config: Config,
  offset?: number,
  limit?: number,
  pages?: string,
): Promise<ProcessedFileReadResult>;
export async function processSingleFileContent(
  filePath: string,
  config: Config,
  optionsOrOffset?: ProcessSingleFileContentOptions | number,
  legacyLimit?: number,
  legacyPages?: string,
): Promise<ProcessedFileReadResult> {
  const options =
    typeof optionsOrOffset === 'object' && optionsOrOffset !== null
      ? optionsOrOffset
      : {
          offset: optionsOrOffset,
          limit: legacyLimit,
          pages: legacyPages,
        };
  const {
    offset,
    limit,
    pages,
    preserveUnsupportedImage = false,
    preparePdfForVisionBridge = false,
    signal,
    mediaLimits,
    largePdfBehavior = 'error',
    displayPath = filePath,
  } = options;
  const rootDirectory = config.getTargetDir();
  const source = options.readSource;
  const descriptor = source?.kind === 'descriptor' ? source : undefined;
  const contentPath = source?.kind === 'path' ? source.path : filePath;
  const pdfSource = descriptor?.fileHandle ?? contentPath;
  // 【補足】ファイル全体のバイト列を読む関数。`??=`（null 合体代入）で最初の呼び出し時の Promise を
  // contentBytes に保存し、2 回目以降は同じ Promise を返す（遅延評価 + メモ化。何度呼んでも読み込みは 1 回）。
  let contentBytes: Promise<Buffer> | undefined;
  const readBytes = () =>
    (contentBytes ??= descriptor
      ? readFileHandleBytes(
          descriptor.fileHandle,
          descriptor.stats.size,
          signal,
        )
      : fs.promises.readFile(contentPath, signal ? { signal } : undefined));
  // 【補足】メディア（画像等）用の読み込み。mediaLimits があれば base64 化後のサイズが上限を超えないか確認し、
  // 超える場合は undefined を返す（呼び出し側で mediaTooLarge() のエラー結果に変換する）。
  const readMediaBytes = async () => {
    if (!mediaLimits) return readBytes();
    if (!descriptor) {
      return readFileWithinBase64Limit(
        contentPath,
        mediaLimits.maxInlineMediaBase64Bytes,
        signal,
      );
    }
    if (
      base64ByteLength(descriptor.stats.size) >
      mediaLimits.maxInlineMediaBase64Bytes
    ) {
      return undefined;
    }
    return readBytes();
  };
  // 【補足】表示用のプロジェクトルート相対パス（Windows の `\` は `/` に置換）。
  const relativePathForDisplay = (
    path.isAbsolute(displayPath)
      ? path.relative(rootDirectory, displayPath)
      : displayPath
  ).replace(/\\/g, '/');
  const mediaTooLarge = (
    message = "File exceeds the inline media byte limit. For PDFs, use 'pages' with a narrower range; otherwise use a smaller file.",
  ): ProcessedFileReadResult => ({
    llmContent: message,
    returnDisplay: message,
    error: message,
    errorType: ToolErrorType.FILE_TOO_LARGE,
  });
  try {
    signal?.throwIfAborted();
    let stats: import('node:fs').Stats;
    try {
      // Async stat doubles as the existence check — ENOENT is handled below
      // and surfaces the same FILE_NOT_FOUND error type as the old explicit
      // existsSync gate, with one fewer sync syscall on the hot path.
      //
      // 日本語
      // 非同期の stat が存在確認を兼ねる — ENOENT は下で処理され、以前の明示的な existsSync による
      // 関門と同じ FILE_NOT_FOUND エラー種別を返す。ホットパス上の同期システムコールが 1 回減る。
      stats =
        descriptor?.stats ??
        options.textFileStats ??
        (await fs.promises.stat(contentPath));
    } catch (error: unknown) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        return getFileReadErrorResult(error, displayPath, rootDirectory);
      }
      throw error;
    }
    if (stats.isDirectory()) {
      return {
        llmContent:
          'Could not read file because the provided path is a directory, not a file.',
        returnDisplay: 'Path is a directory.',
        error: `Path is a directory, not a file: ${displayPath}`,
        errorType: ToolErrorType.TARGET_IS_DIRECTORY,
      };
    }

    // Reject FIFOs, sockets, /dev/* devices — stats.size is 0 or
    // meaningless for these, so the size gate below would wave them
    // through, and handing `/dev/zero` to pdftotext would make it stream
    // until the timeout fires. Symlinks to regular files are fine:
    // fs.stat follows them, so `isFile()` here is true.
    //
    // 日本語
    // FIFO、ソケット、/dev/* のデバイスは拒否する — これらの stats.size は 0 か無意味な値なので、
    // 下のサイズ関門を素通りしてしまい、`/dev/zero` を pdftotext に渡すとタイムアウトまで出力し続ける。
    // 通常ファイルへのシンボリックリンクは問題ない: fs.stat はリンクを辿るので、ここでの `isFile()` は true になる。
    if (!stats.isFile()) {
      return {
        llmContent: `Cannot read file: ${path.basename(filePath)} is not a regular file (e.g. device, socket, or pipe).`,
        returnDisplay: 'Not a regular file.',
        error: `Not a regular file: ${displayPath}`,
        errorType: ToolErrorType.READ_CONTENT_FAILURE,
      };
    }

    const mediaMimeType =
      mime.getType(filePath) ??
      MIME_LITE_MISSING_MEDIA_TYPES.get(path.extname(filePath).toLowerCase()) ??
      'application/octet-stream';
    // Bridge callers (`preserveUnsupportedImage`) contract for the raw bytes so
    // a vision model can transcribe them; content sniffing must not reroute
    // text-looking image files to the text path and break that handoff (#9291).
    //
    // 日本語
    // ブリッジの呼び出し側（`preserveUnsupportedImage`）は、vision モデルが文字起こしできるよう生のバイト列を
    // 受け取る約束になっている。内容の嗅ぎ分けによって、テキストに見える画像ファイルをテキスト経路に回して
    // その受け渡しを壊してはならない（#9291）。
    // 【補足】fileType の決定順: テキスト用ハンドル指定 → 'text'、呼び出し側の分類 → それ、
    // ブリッジ用画像 → 'image'、それ以外 → detectFileType()。
    const bridgePreservesImage =
      preserveUnsupportedImage &&
      mediaMimeType.startsWith('image/') &&
      SNIFFABLE_IMAGE_MIME_TYPES.has(mediaMimeType);
    const fileType = options.textFileHandle
      ? 'text'
      : (options.fileType ??
        (bridgePreservesImage
          ? 'image'
          : await detectFileType(filePath, source, signal)));
    // 【補足】シェル実行サンドボックス有効時は、PDF 処理（pdftotext 等の外部コマンド起動）を行わない。
    if (fileType === 'pdf' && config.getShellExecutionSandbox?.()) {
      const message =
        'PDF processing is unavailable in this sandbox mode. Use a PDF utility through the sandboxed Shell tool.';
      return {
        llmContent: message,
        returnDisplay: message,
        error: message,
        errorType: ToolErrorType.READ_CONTENT_FAILURE,
      };
    }
    const shouldRenderImageOverview =
      fileType === 'image' && CANONICAL_IMAGE_MIME_TYPES.has(mediaMimeType);
    const displayName = path.basename(displayPath);
    // An empty effective view is authoritative; only legacy mocks fall back.
    // 空の有効モダリティ（effective view）もそれが正とする。フォールバックするのは旧来のモックだけ。
    // 【補足】modalities は現在のモデルが受け付ける入力形式（image / pdf / audio / video の真偽値）。
    const modalities: InputModalities =
      typeof config.getEffectiveInputModalities === 'function'
        ? config.getEffectiveInputModalities()
        : (config.getContentGeneratorConfig?.()?.modalities ?? {});

    // Vision-capable main model, explicit read (not `@`-reference): when text
    // extraction overflows or fails, render pages to images for the model
    // itself. Deliberately keyed on `modalities.image` (not `!modalities.pdf`)
    // so an image+pdf model's dense `pages` read can still be rescued; the
    // native whole-PDF base64 branch runs earlier and is unaffected.
    //
    // 日本語
    // 画像対応の主モデルで、明示的な読み込み（`@` 参照ではない）の場合: テキスト抽出が溢れる/失敗するときは、
    // ページを画像に描画してモデル自身に読ませる。意図的に（`!modalities.pdf` ではなく）`modalities.image` を
    // 条件にしているので、画像 + PDF 対応モデルでの文字の多い `pages` 読み込みも救済できる。
    // PDF 全体をネイティブに base64 で送る分岐はこれより前に実行されるので影響を受けない。
    const willRenderPdfImages =
      fileType === 'pdf' &&
      !!modalities.image &&
      largePdfBehavior !== 'reference';
    // Text-only main model on a bridge-capable path: prepare bounded PDF page
    // images for the caller to transcribe. `preserveUnsupportedImage` also
    // keeps ordinary images available to a bridge-capable caller, while
    // `preparePdfForVisionBridge` changes PDF handling only.
    //
    // 日本語
    // テキスト専用の主モデルで、ブリッジが使える経路の場合: 呼び出し側が文字起こしできるよう、
    // 枚数を制限した PDF ページ画像を準備する。`preserveUnsupportedImage` はブリッジ対応の呼び出し側に対し
    // 通常の画像も利用可能なまま残すが、`preparePdfForVisionBridge` は PDF の扱いだけを変える。
    const renderForBridge =
      fileType === 'pdf' &&
      !modalities.image &&
      !modalities.pdf &&
      (preserveUnsupportedImage || preparePdfForVisionBridge);

    const fileSizeInMB = stats.size / (1024 * 1024);
    const normalizedPages = pages?.trim();
    let pageRange:
      | NonNullable<ReturnType<typeof parsePDFPageRange>>
      | undefined;
    let pdfPageCount: number | null | undefined;
    // 【補足】PDF の pages パラメータを検証する: 書式不正・終端の無い範囲（'3-'）・
    // 1 回あたりの最大ページ数（PDF_MAX_PAGES_PER_READ）超過は INVALID_TOOL_PARAMS エラーを返す。
    // `NonNullable<ReturnType<typeof parsePDFPageRange>>` は「parsePDFPageRange の戻り値型から null/undefined を除いた型」。
    if (fileType === 'pdf' && normalizedPages !== undefined) {
      const invalidPagesDisplay = `Invalid PDF pages parameter: ${relativePathForDisplay}`;
      const invalidPagesResult = (message: string) => ({
        llmContent: message,
        returnDisplay: invalidPagesDisplay,
        error: message,
        errorType: ToolErrorType.INVALID_TOOL_PARAMS,
      });
      const parsedPageRange = parsePDFPageRange(normalizedPages);
      if (!parsedPageRange) {
        return invalidPagesResult(
          `Invalid pages parameter: '${normalizedPages}'. Use formats like '5' or '1-10'.`,
        );
      }
      if (parsedPageRange.lastPage === Infinity) {
        return invalidPagesResult(
          `Open-ended page ranges (e.g. '3-') are not supported; specify an explicit end page within the ${PDF_MAX_PAGES_PER_READ}-page limit (e.g. '3-22').`,
        );
      }
      if (
        parsedPageRange.lastPage - parsedPageRange.firstPage + 1 >
        PDF_MAX_PAGES_PER_READ
      ) {
        return invalidPagesResult(
          `Pages range exceeds maximum of ${PDF_MAX_PAGES_PER_READ} pages per request.`,
        );
      }
      pageRange = parsedPageRange;
    }

    // The 10MB cap exists for inline-data paths (base64 images / audio /
    // video / PDFs), where the encoded payload must fit in the model's
    // data-URI budget. PDF text extraction streams through pdftotext, so
    // explicit page reads can bypass the inline-data cap but not the
    // pdftotext-specific ceilings above. Use 9.9MB to leave margin for
    // base64 encoding overhead (#1880).
    //
    // 日本語
    // 10MB の上限は inline データの経路（base64 の画像 / 音声 / 動画 / PDF）のためのもので、そこでは
    // エンコード後のペイロードがモデルのデータ URI の予算に収まる必要がある。PDF のテキスト抽出は
    // pdftotext を通してストリーム処理するので、明示的なページ読み込みは inline データの上限を回避できるが、
    // 上で定義した pdftotext 固有の上限は回避できない。base64 エンコードのオーバーヘッドの余裕を残すため
    // 9.9MB を使う（#1880）。
    // 【補足】テキスト抽出を行うのは、ページ範囲指定がある場合、またはモデルが PDF をネイティブに扱えない場合。
    const willExtractPdfText =
      fileType === 'pdf' && (pageRange !== undefined || !modalities.pdf);
    if (
      !pageRange &&
      willExtractPdfText &&
      fileSizeInMB > PDF_FULL_TEXT_EXTRACTION_MAX_MB
    ) {
      return {
        llmContent: `PDF file is too large for full text extraction: ${fileSizeInMB.toFixed(2)}MB exceeds the ${PDF_FULL_TEXT_EXTRACTION_MAX_MB}MB limit. Use the 'pages' parameter to read a narrower range, or split the document into smaller files before retrying.`,
        returnDisplay: `PDF file too large (${fileSizeInMB.toFixed(2)}MB > ${PDF_FULL_TEXT_EXTRACTION_MAX_MB}MB).`,
        error: `PDF exceeds extraction size limit: ${displayPath} (${fileSizeInMB.toFixed(2)}MB)`,
        errorType: ToolErrorType.FILE_TOO_LARGE,
        stats,
      };
    }
    if (pageRange && fileSizeInMB > PDF_PAGED_TEXT_EXTRACTION_MAX_MB) {
      return {
        llmContent: `PDF file is too large for page-range text extraction: ${fileSizeInMB.toFixed(2)}MB exceeds the ${PDF_PAGED_TEXT_EXTRACTION_MAX_MB}MB limit. Split the document into smaller files before retrying.`,
        returnDisplay: `PDF file too large (${fileSizeInMB.toFixed(2)}MB > ${PDF_PAGED_TEXT_EXTRACTION_MAX_MB}MB).`,
        error: `PDF exceeds page-range extraction size limit: ${displayPath} (${fileSizeInMB.toFixed(2)}MB)`,
        errorType: ToolErrorType.FILE_TOO_LARGE,
        stats,
      };
    }
    if (willExtractPdfText && !pageRange) {
      pdfPageCount = await getPDFPageCount(pdfSource, signal);
      signal?.throwIfAborted();
      const requirement = shouldRequirePDFPageRange(pdfPageCount, stats.size);
      // A vision render can hold up to PDF_MAX_PAGES_PER_READ pages, so only
      // require an explicit range past that ceiling; the text path keeps the
      // tighter full-text limit. Below the ceiling we fall through and let the
      // switch try text first, rendering only on overflow/failure.
      //
      // 日本語
      // vision 描画は最大 PDF_MAX_PAGES_PER_READ ページまで扱えるので、その上限を超える場合にのみ明示的な範囲指定を
      // 要求する。テキスト経路ではより厳しい全文の上限を維持する。上限未満ならそのまま進み、switch でまずテキストを
      // 試させ、溢れた/失敗した場合にのみ描画する。
      // 【補足】範囲指定が必要と判断された場合は、ページ範囲を指定するよう促す案内文（guidance）を返す。
      // largePdfBehavior='error' ならツールエラー、'reference'（@ 添付）なら通常の結果として返す。
      const rangeRequired = willRenderPdfImages
        ? requirement.effectivePageCount > PDF_MAX_PAGES_PER_READ
        : requirement.required;
      debugLogger.debug(
        `PDF full-text fallback gate: file=${relativePathForDisplay}, sizeMB=${fileSizeInMB.toFixed(2)}, pageCount=${pdfPageCount ?? 'unknown'}, required=${requirement.required}, rangeRequired=${rangeRequired}, effectivePageCount=${requirement.effectivePageCount}, hadPdfInfo=${requirement.hadPdfInfo}, behavior=${largePdfBehavior}`,
      );
      if (rangeRequired) {
        const textAvailable =
          largePdfBehavior !== 'error' ||
          (await isPdftotextAvailable(descriptor?.fileHandle, signal));
        signal?.throwIfAborted();
        if (largePdfBehavior === 'error' && !textAvailable) {
          return {
            llmContent: `[Cannot extract text from PDF: "${displayName}". ${PDF_TEXT_EXTRACTION_UNAVAILABLE_MESSAGE}]`,
            returnDisplay: `Failed to read pdf: ${relativePathForDisplay}`,
            error: PDF_TEXT_EXTRACTION_UNAVAILABLE_MESSAGE,
            errorType: ToolErrorType.READ_CONTENT_FAILURE,
            stats,
          };
        }
        const guidance = buildLargePDFGuidance(displayName, requirement);
        const returnDisplay =
          largePdfBehavior === 'reference'
            ? `Referenced large PDF: ${relativePathForDisplay}`
            : `PDF requires page range: ${relativePathForDisplay}`;
        return {
          llmContent: guidance,
          returnDisplay,
          ...(largePdfBehavior === 'error'
            ? {
                error: guidance,
                errorType: ToolErrorType.FILE_TOO_LARGE,
              }
            : {}),
          stats,
        };
      }
    }
    // Omni experiment: when active, local media files (image/audio/video)
    // are delivered via the DashScope upload channel instead of inline
    // base64, with a 1 GiB per-file ceiling replacing the 10MB inline cap
    // below. Content is uploaded AS-IS (no resize/transcode — degradation
    // is the job of omni policies, which must disclose). Dynamic import
    // keeps the omni module (which reaches into the provider layer) out of
    // the utility layer's dependency graph. Gated per-modality on the same
    // `modalities` config the converter uses, so the omni path never
    // swallows a file the vision bridge would otherwise transcribe
    // (bridge only activates when modalities.image is false).
    //
    // 日本語
    // Omni の実験機能: 有効な場合、ローカルのメディアファイル（画像/音声/動画）は inline の base64 ではなく
    // DashScope のアップロード経路で送られ、下の 10MB の inline 上限の代わりにファイルあたり 1 GiB の上限が適用される。
    // 内容はそのまま（AS-IS）アップロードする（縮小・変換はしない — 劣化させるのは omni のポリシーの役割であり、
    // その場合は開示が必要）。動的 import によって、omni モジュール（プロバイダー層に依存する）を
    // ユーティリティ層の依存グラフから切り離している。コンバーターが使うのと同じ `modalities` 設定で
    // モダリティごとに制御しているので、omni 経路が vision ブリッジで文字起こしされるはずのファイルを
    // 横取りすることはない（ブリッジは modalities.image が false のときにしか動かない）。
    // 【補足】`typeof import('../omni/index.js')` は「そのモジュールの名前空間オブジェクトの型」を表す。
    // omni に任せる場合のみ omniModule にモジュールが入り、以降の分岐で使われる。
    let omniModule: typeof import('../omni/index.js') | undefined;
    if (
      ((fileType === 'video' && modalities.video) ||
        (fileType === 'audio' && modalities.audio) ||
        (fileType === 'image' && modalities.image)) &&
      // Cheap gate BEFORE the dynamic import: the import itself touches
      // the filesystem (vitest SSR transforms), which breaks mock-fs
      // suites and wastes a module load for every non-omni user.
      //
      // 日本語
      // 動的 import の「前」に置く安価な関門: import 自体がファイルシステムに触れる（vitest の SSR 変換）ため、
      // mock-fs を使うテストスイートを壊し、omni を使わないすべてのユーザーにとって無駄なモジュール読み込みになる。
      config.isOmniEnabled?.()
    ) {
      if (descriptor) {
        throw new Error(
          'Descriptor-bound file reads cannot use Omni pathname delivery.',
        );
      }
      const omni = await config.loadOmniMediaReader();
      if (omni.isOmniDeliveryActive(config)) {
        // Cheap content pre-sniff decides omni-vs-legacy BEFORE committing
        // to the fail-closed pipeline: formats the recognizer does not
        // support (bmp/tiff/heic images, exotic containers) must keep the
        // baseline inline behavior instead of hard-failing, and a file
        // whose bytes sniff as a DIFFERENT modality than its extension
        // suggests also falls back (the legacy path sends it inline under
        // its extension-derived type, exactly as before omni).
        //
        // 日本語
        // 失敗時に閉じる（fail-closed）パイプラインに進む前に、安価な内容の事前判定で omni か従来経路かを決める:
        // 認識器が対応していない形式（bmp/tiff/heic の画像、珍しいコンテナ）は、強制的に失敗させるのではなく
        // 従来の inline の挙動を維持しなければならない。また、バイト内容が拡張子の示すものと「異なる」モダリティと
        // 判定されたファイルもフォールバックする（従来経路は、omni 以前とまったく同じく拡張子由来の型で inline 送信する）。
        const sniffedModality = await omni.sniffFileModality(contentPath);
        if (sniffedModality === fileType) {
          omniModule = omni;
        }
      }
    }

    // 100 MB source cap protects the overview DECODER, so it only applies
    // when the overview will actually decode — i.e. when omni is not taking
    // this file. The omni path uploads original bytes without decoding and
    // enforces its own maxUploadFileBytes ceiling (1 GiB default);
    // gating it here too would reject a 150 MB PNG while delivering a
    // 500 MB GIF, purely on whether the format has an overview renderer.
    //
    // 日本語
    // 100 MB のソース上限は概要描画の「デコーダー」を守るためのものなので、概要描画で実際にデコードする場合
    // — つまり omni がこのファイルを引き受けない場合 — にのみ適用する。omni 経路は元のバイト列をデコードせずに
    // アップロードし、独自の maxUploadFileBytes 上限（デフォルト 1 GiB）を課す。ここでも制限すると、
    // その形式に概要描画器があるかどうかだけの理由で、150 MB の PNG は拒否するのに 500 MB の GIF は送る、
    // ということになってしまう。
    if (
      shouldRenderImageOverview &&
      omniModule === undefined &&
      stats.size > IMAGE_MAX_SOURCE_BYTES
    ) {
      return {
        llmContent: 'Image file exceeds the 100 MB source limit.',
        returnDisplay: 'Image file exceeds the 100 MB source limit.',
        error: `Image file exceeds the 100 MB source limit: ${displayPath}`,
        errorType: ToolErrorType.FILE_TOO_LARGE,
      };
    }

    // 【補足】inline 送信するメディア等の 10MB 上限（base64 の余裕を見て 9.9MB）。テキスト・PDF のテキスト抽出・
    // 概要描画する画像・omni 送信は対象外（それぞれ別の上限がある）。
    if (
      fileSizeInMB > 9.9 &&
      !willExtractPdfText &&
      fileType !== 'text' &&
      !shouldRenderImageOverview &&
      omniModule === undefined
    ) {
      return {
        llmContent: 'File size exceeds the 10MB limit.',
        returnDisplay: 'File size exceeds the 10MB limit.',
        error: `File size exceeds the 10MB limit: ${displayPath} (${fileSizeInMB.toFixed(2)}MB)`,
        errorType: ToolErrorType.FILE_TOO_LARGE,
      };
    }

    // Check modality support for media files using the resolved config
    // (same source of truth the converter uses at API-call time).
    // PDF is handled specially below (fallback to pdftotext), so skip the
    // early rejection for it here.
    //
    // 日本語
    // 解決済みの設定（コンバーターが API 呼び出し時に使うのと同じ信頼できる情報源）を使って、
    // メディアファイルのモダリティ対応を確認する。PDF は下で特別扱い（pdftotext へのフォールバック）
    // されるので、ここでの早期拒否の対象から外す。
    const modality = mediaModalityKey(fileType);
    if (modality && modality !== 'pdf') {
      if (!modalities[modality]) {
        // On the interactive @-resolution path, the caller can keep image parts
        // inline so the vision bridge can transcribe them downstream for a
        // text-only model. Other media (audio/video) are always skipped.
        //
        // 日本語
        // 対話的な @ 解決の経路では、呼び出し側は画像 Part を inline のまま残し、後段の vision ブリッジが
        // テキスト専用モデル向けに文字起こしできるようにできる。その他のメディア（音声/動画）は常にスキップする。
        const bridgeWillHandleImage =
          modality === 'image' && preserveUnsupportedImage;
        if (!bridgeWillHandleImage) {
          const message = unsupportedModalityMessage(modality, displayName);
          debugLogger.warn(
            `Model '${config.getModel()}' does not support ${modality} input. ` +
              `Skipping file: ${relativePathForDisplay}`,
          );
          return {
            llmContent: message,
            returnDisplay: `Skipped ${fileType} file: ${relativePathForDisplay} (model doesn't support ${modality} input)`,
          };
        }
        debugLogger.debug(
          `Preserving unsupported image for vision bridge: ${relativePathForDisplay}`,
        );
      }
    }

    // 【補足】ここからファイル種別ごとの本処理。
    // binary → 読めない旨のメッセージ / svg → テキストとして読む / text → 行範囲・文字数制限付きで読む /
    // image → 概要画像（縮小）または生バイトを inlineData で / pdf → ネイティブ送信・テキスト抽出・ページ画像化 /
    // audio・video → inlineData / notebook → メタデータ付きで整形。
    switch (fileType) {
      case 'binary': {
        return {
          llmContent: `Cannot display content of binary file: ${relativePathForDisplay}`,
          returnDisplay: `Skipped binary file: ${relativePathForDisplay}`,
          stats,
        };
      }
      case 'svg': {
        const SVG_MAX_SIZE_BYTES = 1 * 1024 * 1024;
        if (stats.size > SVG_MAX_SIZE_BYTES) {
          return {
            llmContent: `Cannot display content of SVG file larger than 1MB: ${relativePathForDisplay}`,
            returnDisplay: `Skipped large SVG file (>1MB): ${relativePathForDisplay}`,
            stats,
          };
        }
        const content = descriptor
          ? (await decodeBufferWithEncodingInfoAsync(await readBytes())).content
          : await readFileWithEncoding(contentPath, signal);
        // Populate `originalLineCount` and `isTruncated` so the
        // ReadFile cache treats this exactly like a successful text
        // read: ReadFileToolInvocation derives `cacheable` from
        // those two fields, and an SVG-as-text read needs to be
        // cacheable to keep working as an editable text file. Pre-fix,
        // the absent `originalLineCount` collapsed cacheable to false
        // and a follow-up Edit on the just-read SVG would be rejected
        // as a "non-text payload" — a regression flagged by the
        // independent maintainer review.
        //
        // 日本語
        // `originalLineCount` と `isTruncated` を設定し、ReadFile のキャッシュがこれを成功したテキスト読み込みと
        // まったく同じに扱うようにする: ReadFileToolInvocation はこの 2 つのフィールドから `cacheable` を導出し、
        // SVG をテキストとして読んだ結果は編集可能なテキストファイルとして機能し続けるためにキャッシュ可能である
        // 必要がある。修正前は `originalLineCount` が無いため cacheable が false になり、読んだ直後の SVG に対する
        // Edit が「テキストでない内容」として拒否されていた — 独立したメンテナーのレビューで指摘された退行である。
        return {
          llmContent: content,
          returnDisplay: `Read SVG as text: ${relativePathForDisplay}`,
          originalLineCount: content.split('\n').length,
          isTruncated: false,
          stats,
        };
      }
      case 'text': {
        // Use BOM-aware reader to avoid leaving a BOM character in content and to support UTF-16/32 transparently
        // BOM を考慮するリーダーを使い、内容に BOM 文字が残らないようにし、UTF-16/32 も透過的に扱う
        // 【補足】読み込み元は 3 通り: (1) 固定済みディスクリプタ → readTextContentRangeFromHandle、
        // (2) テキスト用ハンドル → FileSystemService.readTextFileFromHandle、(3) パス → FileSystemService.readTextFile。
        // FileSystemService は ACP（IDE 連携）時に IDE 側のファイル内容を読む実装に差し替わることがある。
        // limit 未指定時は設定の getTruncateToolOutputLines() 行までに制限する。
        const fileSystemService = config.getFileSystemService();
        const maxOutputBytes = getRangeReadByteLimit(config);
        const readTextFileFromHandle = fileSystemService.readTextFileFromHandle;
        let readResult: ReadTextFileResponse;
        if (descriptor) {
          const { content, ...metadata } = await readTextContentRangeFromHandle(
            descriptor.fileHandle,
            {
              fileSize: stats.size,
              offset,
              limit: limit ?? config.getTruncateToolOutputLines(),
              maxOutputBytes,
              maxScanBytes: stats.size,
              signal,
            },
          );
          readResult = { content, _meta: metadata };
        } else if (options.textFileHandle) {
          readResult = await readTextFileFromHandle!.call(fileSystemService, {
            fileHandle: options.textFileHandle,
            fileSize: stats.size,
            limit: limit ?? config.getTruncateToolOutputLines(),
            line: offset,
            maxOutputBytes,
            maxScanBytes: options.textFileMaxScanBytes ?? maxOutputBytes,
            ...(signal !== undefined ? { signal } : {}),
          });
        } else {
          readResult = await fileSystemService.readTextFile({
            path: contentPath,
            limit: limit ?? config.getTruncateToolOutputLines(),
            line: offset,
            maxOutputBytes,
            stats,
            ...(signal !== undefined ? { signal } : {}),
          });
        }
        const { content, _meta } = readResult;
        // 【補足】各行の末尾空白を除去する。総行数が読み込み結果に無い場合、小さいファイルは countFileLines() で
        // 数え直し、大きいファイル（TEXT_RANGE_FAST_PATH_MAX_SIZE 以上）は「少なくとも ○ 行」の概算とする。
        const selectedLines = content.split('\n').map((line) => line.trimEnd());
        const startLine = offset || 0;
        const selectedLineCount =
          content.length === 0 ? 0 : selectedLines.length;
        const hasOriginalLineCount = _meta?.originalLineCount !== undefined;
        const originalLineCount =
          _meta?.originalLineCount ??
          (stats.size >= TEXT_RANGE_FAST_PATH_MAX_SIZE
            ? startLine + selectedLineCount
            : await countFileLines(contentPath));
        const originalLineCountExact =
          _meta?.originalLineCountExact === false
            ? false
            : hasOriginalLineCount ||
              stats.size < TEXT_RANGE_FAST_PATH_MAX_SIZE;
        const configCharLimit = config.getTruncateToolOutputThreshold();

        // Apply character limit truncation
        // 文字数上限による切り詰めを適用する
        // 【補足】上限（getTruncateToolOutputThreshold）を超えた行は残り文字数（最低 10 文字）で切って
        // '... [truncated]' を付け、そこで打ち切る。コンテキストウィンドウを大きなファイルで溢れさせないため。
        let llmContent = '';
        let contentLengthTruncated = false;
        let linesIncluded = 0;

        if (Number.isFinite(configCharLimit)) {
          const formattedLines: string[] = [];
          let currentLength = 0;

          for (const line of selectedLines) {
            const sep = linesIncluded > 0 ? 1 : 0; // newline separator （改行区切りの 1 文字分）
            linesIncluded++;

            const projectedLength = currentLength + line.length + sep;
            if (projectedLength <= configCharLimit) {
              formattedLines.push(line);
              currentLength = projectedLength;
            } else {
              // Truncate the current line to fit
              // 収まるように現在の行を切り詰める
              const remaining = Math.max(
                configCharLimit - currentLength - sep,
                10,
              );
              formattedLines.push(
                line.substring(0, remaining) + '... [truncated]',
              );
              contentLengthTruncated = true;
              break;
            }
          }

          llmContent = formattedLines.join('\n');
        } else {
          // No character limit, use all selected lines
          // 文字数上限なし。選択したすべての行を使う
          llmContent = selectedLines.join('\n');
          linesIncluded = selectedLines.length;
        }

        // 【補足】範囲読み込み側がバイト数上限（maxOutputBytes）で途中打ち切りした場合も、末尾に
        // '... [truncated]' マーカーを付けて切り詰めを明示する（文字数上限内に収まるよう prefix を調整）。
        if (_meta?.truncatedByBytes === true) {
          const marker = '... [truncated]';
          if (!llmContent.endsWith(marker)) {
            const prefix = Number.isFinite(configCharLimit)
              ? llmContent.slice(
                  0,
                  Math.max(configCharLimit - marker.length - 1, 0),
                )
              : llmContent;
            const separator =
              prefix.length === 0 || prefix.endsWith('\n') ? '' : '\n';
            llmContent = prefix + separator + marker;
          }
          contentLengthTruncated = true;
        }

        const actualEndLine = startLine + linesIncluded;
        const contentRangeTruncated =
          startLine > 0 ||
          !originalLineCountExact ||
          actualEndLine < originalLineCount;
        const isTruncated = contentRangeTruncated || contentLengthTruncated;
        const lineCountLabel = originalLineCountExact
          ? `${originalLineCount}`
          : `at least ${originalLineCount}`;

        // By default, return nothing to streamline the common case of a successful read_file.
        // デフォルトでは何も返さず、read_file が成功する一般的なケースの表示を簡潔にする。
        // 【補足】一部だけ読んだ場合のみ「Read lines X-Y of N from <path>」を UI に表示する。
        let returnDisplay = '';
        if (isTruncated) {
          returnDisplay = `Read lines ${
            startLine + 1
          }-${actualEndLine} of ${lineCountLabel} from ${relativePathForDisplay}`;
          if (contentLengthTruncated) {
            returnDisplay += ' (truncated)';
          }
        }

        return {
          llmContent,
          returnDisplay,
          isTruncated,
          originalLineCount,
          originalLineCountExact,
          linesShown: [startLine + 1, actualEndLine],
          stats,
        };
      }
      case 'image': {
        if (omniModule) {
          // Omni: upload the ORIGINAL bytes — no local resize (that is a
          // lossy transform reserved for omni policies with disclosure).
          // renderImageOverview is skipped entirely on this path.
          //
          // 日本語
          // Omni: 「元の」バイト列をアップロードする — ローカルでの縮小はしない（それは開示を伴う omni ポリシー
          // のために取っておく非可逆変換である）。この経路では renderImageOverview を完全に省略する。
          return await omniModule.readMediaViaOmniDelivery({
            filePath: contentPath,
            config,
            displayName,
            relativePathForDisplay,
            expectedModality: 'image',
            signal,
          });
        }
        // 【補足】正規画像（jpeg/png/webp）は概要画像（モデル向けに縮小・向き補正したもの）を作って送る。
        // 送信内容は「サイズ説明テキスト + inlineData（base64）」の 2 Part。zoom_image ツールが使えるなら、
        // 細部を見るために呼ぶよう促すヒントも付ける。
        if (shouldRenderImageOverview) {
          try {
            const viewSignal = signal ?? new AbortController().signal;
            const view = descriptor
              ? await renderImageBufferOverview(
                  await readBytes(),
                  filePath,
                  viewSignal,
                )
              : await renderImageOverview(contentPath, viewSignal);
            signal?.throwIfAborted();
            if (
              mediaLimits &&
              base64ByteLength(view.bytes.length) >
                mediaLimits.maxInlineMediaBase64Bytes
            ) {
              return mediaTooLarge();
            }
            const registry = config.getToolRegistry?.();
            const codeModeOnly = config.getCodeModeOnly?.();
            const declaredTools = new Set(
              registry
                ?.getFunctionDeclarations()
                .map((declaration) => declaration.name),
            );
            const zoomDeclared = declaredTools.has('zoom_image');
            // Reachability, not existence (#12271): advertising a tool the
            // session cannot call costs the model a turn. Checking
            // `tool_search` alone is enough even though invoking a deferred
            // tool also needs `tool_call` — when either bridge tool is
            // unavailable, deferred tools are declared eagerly, which
            // `zoomDeclared` already covers.
            //
            // 日本語
            // 存在ではなく到達可能性を見る（#12271）: セッションが呼べないツールを案内すると、モデルの 1 ターンを
            // 無駄にさせる。遅延（deferred）ツールの呼び出しには `tool_call` も必要だが、`tool_search` だけを
            // 確認すれば十分である — どちらかのブリッジツールが使えない場合、遅延ツールは最初から宣言されるので、
            // それは `zoomDeclared` で既にカバーされる。
            // 【補足】codeModeOnly（コードモードのみ）では、ツールは exec 内の `tools.xxx` バインディングとして呼ぶため、
            // バインディング計画に zoom_image があるかで判定する。
            const zoomAvailable = codeModeOnly
              ? registry
                  ?.getCodeModeBindingPlan()
                  .bindings.some((binding) => binding.name === 'zoom_image')
              : zoomDeclared ||
                (declaredTools.has('tool_search') &&
                  registry
                    ?.getDeferredToolSummary()
                    .some((tool) => tool.name === 'zoom_image'));
            let zoomHint = '';
            if (zoomAvailable) {
              // CodeModeOnly calls zoom_image through `exec`, never `tool_call`;
              // if its schema is deferred, exec's own guidance points the model
              // at tool_search.
              //
              // 日本語
              // CodeModeOnly では zoom_image を `tool_call` ではなく必ず `exec` 経由で呼ぶ。
              // そのスキーマが遅延されている場合は、exec 自身の案内がモデルに tool_search を使うよう指示する。
              const toolName = codeModeOnly ? 'tools.zoom_image' : 'zoom_image';
              zoomHint =
                codeModeOnly || zoomDeclared
                  ? ` If details are too small, call ${toolName} with coordinates normalized from 0 to 1000.`
                  : ' If details are too small, review zoom_image with tool_search and invoke it through tool_call, with coordinates normalized from 0 to 1000.';
            }
            return {
              llmContent: [
                {
                  text:
                    `Image overview: ${view.outputWidth}x${view.outputHeight}; ` +
                    `oriented source: ${view.sourceWidth}x${view.sourceHeight}.` +
                    zoomHint,
                },
                {
                  inlineData: {
                    data: view.bytes.toString('base64'),
                    mimeType: view.mimeType,
                    displayName,
                  },
                },
              ],
              returnDisplay: `Read image file: ${relativePathForDisplay}`,
            };
          } catch (error) {
            signal?.throwIfAborted();
            if (error instanceof ImageViewError) {
              // Size failures stay a hard error: the raw-bytes branch below
              // cannot shrink them either.
              // サイズによる失敗はハードエラーのままにする: 下の生バイトの分岐でも縮小はできないため。
              if (
                error.code === 'source_too_large' ||
                error.code === 'output_too_large'
              ) {
                const userMessage = error.message.replace(`: ${filePath}`, '');
                return {
                  llmContent: userMessage,
                  returnDisplay: userMessage,
                  error: error.message,
                  errorType: ToolErrorType.FILE_TOO_LARGE,
                };
              }
              // Undecodable bytes must NOT fall through to the raw-bytes
              // branch: forwarding corrupt media lets the provider reject the
              // whole request with a 400 that aborts the session. Omit the
              // image and stay in-band instead (#9291).
              //
              // 日本語
              // デコードできないバイト列を生バイトの分岐へ落としてはならない: 破損したメディアを転送すると、
              // プロバイダーがリクエスト全体を 400 で拒否し、セッションが中断してしまう。代わりに画像を省略し、
              // 通常の結果（in-band）として返す（#9291）。
              if (
                (error.code === 'decode_failed' ||
                  error.code === 'unsupported_image') &&
                !preserveUnsupportedImage
              ) {
                const notice =
                  `Image ${relativePathForDisplay} could not be decoded ` +
                  '(corrupt or unsupported encoding), so its data was omitted ' +
                  'from the model request. Ask the user for a readable PNG, ' +
                  'JPEG, or WebP version if the image content matters.';
                return {
                  llmContent: notice,
                  returnDisplay: `Omitted undecodable image: ${relativePathForDisplay}`,
                };
              }
              // Remaining non-size failures (renderer unavailable, animated
              // input) fall through to the legacy inline-bytes branch rather
              // than hard-failing the read, matching main's forward-verbatim
              // behaviour.
              //
              // 日本語
              // サイズ以外の残りの失敗（描画器が使えない、アニメーション画像の入力）は、読み込みを強制的に
              // 失敗させるのではなく、従来の inline バイト送信の分岐へ落とす。main ブランチの「そのまま転送」の
              // 挙動に合わせるため。
            } else {
              throw error;
            }
          }
        }
        if (
          !PROVIDER_SAFE_IMAGE_MIME_TYPES.has(mediaMimeType) &&
          !preserveUnsupportedImage
        ) {
          // The overview renderer never ran for this MIME, and providers
          // reject media they cannot consume with a request-validation 400
          // that aborts the whole session (image/heic on Responses-compatible
          // routes). Omit the unsafe media and deliver an in-band notice so
          // the turn continues and the model can explain the gap (#9291).
          //
          // 日本語
          // この MIME では概要描画器は動いておらず、プロバイダーは受け取れないメディアをリクエスト検証の 400 で
          // 拒否してセッション全体を中断させる（Responses 互換の経路での image/heic など）。安全でないメディアは省略し、
          // 通常の結果として告知を返すことで、ターンを継続させ、モデルが欠落を説明できるようにする（#9291）。
          const notice =
            `Image format ${mediaMimeType} (${relativePathForDisplay}) cannot ` +
            'be safely sent to the model, so its data was omitted from the ' +
            'request. Ask the user for a PNG, JPEG, WebP, or GIF version if ' +
            'the image content matters.';
          return {
            llmContent: notice,
            returnDisplay: `Omitted unsupported image format: ${relativePathForDisplay} (${mediaMimeType})`,
          };
        }
        const contentBuffer = await readMediaBytes();
        if (contentBuffer === undefined) return mediaTooLarge();
        signal?.throwIfAborted();
        if (mediaMimeType === 'image/gif') {
          // GIFs skip the overview renderer, so nothing has validated the
          // bytes yet: a corrupt or mislabeled .gif would reach the provider
          // and trip the same request-validation 400 that aborts the session
          // (#9291). Validate decodability before forwarding; when sharp is
          // unavailable, keep the legacy forward-verbatim behaviour.
          //
          // 日本語
          // GIF は概要描画器を通らないので、まだ誰もバイト列を検証していない: 破損した、またはラベルの誤った .gif が
          // プロバイダーに届くと、セッションを中断させる同じリクエスト検証の 400 を引き起こす（#9291）。
          // 転送前にデコード可能かを検証する。sharp（画像処理のネイティブライブラリ）が使えない場合は、
          // 従来の「そのまま転送」の挙動を維持する。
          // 【補足】`await import('sharp').catch(() => undefined)` は任意依存の動的読み込み。未インストールでも例外にしない。
          const sharpModule = await import('sharp').catch(() => undefined);
          if (sharpModule) {
            try {
              await sharpModule
                .default(contentBuffer, {
                  failOn: 'error',
                })
                .metadata();
            } catch {
              signal?.throwIfAborted();
              if (!preserveUnsupportedImage) {
                const notice =
                  `Image ${relativePathForDisplay} could not be decoded ` +
                  '(corrupt or unsupported encoding), so its data was omitted ' +
                  'from the model request. Ask the user for a readable PNG, ' +
                  'JPEG, WebP, or GIF version if the image content matters.';
                return {
                  llmContent: notice,
                  returnDisplay: `Omitted undecodable image: ${relativePathForDisplay}`,
                };
              }
            }
          }
        }
        const base64Data = contentBuffer.toString('base64');
        const base64SizeInMB = base64Data.length / (1024 * 1024);
        if (base64SizeInMB > 9.9) {
          return {
            llmContent: `File exceeds the 10MB data URI limit after base64 encoding (${base64SizeInMB.toFixed(2)}MB encoded).`,
            returnDisplay: `File exceeds the 10MB data URI limit after base64 encoding.`,
            error: `File exceeds the 10MB data URI limit after base64 encoding: ${displayPath} (${base64SizeInMB.toFixed(2)}MB encoded)`,
            errorType: ToolErrorType.FILE_TOO_LARGE,
          };
        }
        return {
          llmContent: {
            inlineData: {
              data: base64Data,
              mimeType: mediaMimeType,
              displayName,
            },
          },
          returnDisplay: `Read image file: ${relativePathForDisplay}`,
        };
      }
      case 'audio':
      case 'video': {
        if (omniModule) {
          // Delegated to the omni module: fail-closed delivery via the
          // DashScope upload channel; user aborts are rethrown and land in
          // this function's outer abort handling.
          //
          // 日本語
          // omni モジュールに委譲する: DashScope のアップロード経路による、失敗時に閉じる（fail-closed）送信。
          // ユーザーによる中断は再送出され、この関数の外側の中断処理に到達する。
          return await omniModule.readMediaViaOmniDelivery({
            filePath: contentPath,
            config,
            displayName,
            relativePathForDisplay,
            expectedModality: fileType,
            signal,
          });
        }
        const contentBuffer = await readBytes();
        const base64Data = contentBuffer.toString('base64');
        const base64SizeInMB = base64Data.length / (1024 * 1024);
        // Use 9.9MB instead of 10MB to leave margin for small overhead (#1880)
        // 小さなオーバーヘッドの余裕を残すため、10MB ではなく 9.9MB を使う（#1880）
        if (base64SizeInMB > 9.9) {
          return {
            llmContent: `File exceeds the 10MB data URI limit after base64 encoding (${base64SizeInMB.toFixed(2)}MB encoded).`,
            returnDisplay: `File exceeds the 10MB data URI limit after base64 encoding.`,
            error: `File exceeds the 10MB data URI limit after base64 encoding: ${displayPath} (${base64SizeInMB.toFixed(2)}MB encoded)`,
            errorType: ToolErrorType.FILE_TOO_LARGE,
          };
        }
        return {
          llmContent: {
            inlineData: {
              data: base64Data,
              mimeType: mediaMimeType,
              displayName,
            },
          },
          returnDisplay: `Read ${fileType} file: ${relativePathForDisplay}`,
        };
      }
      case 'pdf': {
        // When `pages` is provided, always extract text (even if model supports PDF natively).
        // When model supports PDF modality and no pages requested, send as base64.
        // Otherwise, fall back to pdftotext for text extraction.
        //
        // 日本語
        // `pages` が指定された場合は、（モデルが PDF をネイティブに扱えても）常にテキストを抽出する。
        // モデルが PDF モダリティに対応していてページ指定が無い場合は、base64 で送る。
        // それ以外は、pdftotext によるテキスト抽出にフォールバックする。
        // 【補足】PDF の処理の優先順位: (0) ネイティブ送信 → テキスト抽出が成功しトークン上限内ならテキスト →
        // (1) 画像対応モデルへのページ画像描画 → (2) テキスト専用モデル向け vision ブリッジ候補 →
        // (3) @ 参照なら案内文 → (4) 上限超過エラー → 抽出失敗エラー。
        if (!pageRange && modalities.pdf) {
          // Model supports PDF natively — send as base64
          // モデルが PDF をネイティブに扱える — base64 で送る
          const contentBuffer = await readMediaBytes();
          if (contentBuffer === undefined) return mediaTooLarge();
          signal?.throwIfAborted();
          const base64Data = contentBuffer.toString('base64');
          const base64SizeInMB = base64Data.length / (1024 * 1024);
          if (base64SizeInMB > 9.9) {
            return {
              llmContent: `File exceeds the 10MB data URI limit after base64 encoding (${base64SizeInMB.toFixed(2)}MB encoded).`,
              returnDisplay: `File exceeds the 10MB data URI limit after base64 encoding.`,
              error: `File exceeds the 10MB data URI limit after base64 encoding: ${displayPath} (${base64SizeInMB.toFixed(2)}MB encoded)`,
              errorType: ToolErrorType.FILE_TOO_LARGE,
            };
          }
          return {
            llmContent: {
              inlineData: {
                data: base64Data,
                mimeType: 'application/pdf',
                displayName,
              },
            },
            returnDisplay: `Read pdf file: ${relativePathForDisplay}`,
          };
        }

        // Text-first: extract via pdftotext (for a pages parameter, or models
        // without native PDF support). Only when the text overflows the token
        // budget or extraction fails (scanned / no text layer) do we fall back
        // to rendering pages as images.
        //
        // 日本語
        // テキスト優先: pdftotext で抽出する（pages パラメータがある場合、またはネイティブの PDF 対応が無いモデルの場合）。
        // テキストがトークン予算を超えた場合、または抽出に失敗した場合（スキャン画像 / テキスト層が無い）にのみ、
        // ページを画像として描画する方法にフォールバックする。
        const pdfResult = await extractPDFText(pdfSource, {
          ...pageRange,
          signal,
        });
        signal?.throwIfAborted();
        const estimatedTokens = pdfResult.success
          ? estimatePDFTextOutputTokens(pdfResult.text)
          : 0;
        if (pdfResult.success) {
          if (estimatedTokens <= PDF_TEXT_RESULT_MAX_TOKENS) {
            const pagesLabel = normalizedPages
              ? ` (pages ${normalizedPages})`
              : '';
            return {
              llmContent: pdfResult.text,
              returnDisplay: `Read pdf as text${pagesLabel}: ${relativePathForDisplay}`,
              stats,
            };
          }
        }

        // Extraction overflowed (dense text) or failed (scanned / no text
        // layer). Both converge here, resolved by the ordered, mutually
        // exclusive fallbacks below. Tag each rendered page with its source
        // page number so the model / bridge can cite pages.
        //
        // 日本語
        // 抽出が溢れた（文字が多い）か失敗した（スキャン画像 / テキスト層が無い）。どちらもここに合流し、
        // 下の順序付きで互いに排他的なフォールバックで解決される。モデル / ブリッジがページを引用できるよう、
        // 描画した各ページに元のページ番号を付ける。
        const toImageParts = (
          images: PDFRenderedImage[],
          startPage: number,
        ): Part[] =>
          images.map((image, index) => ({
            inlineData: {
              data: image.data,
              mimeType: image.mimeType,
              displayName: `${displayName} (page ${startPage + index})`,
            },
          }));

        // (1) Render to the vision main model itself (explicit read). With no
        //     page range, render from the start up to the per-read ceiling.
        //
        // 日本語
        // (1) vision 対応の主モデル自身に向けて描画する（明示的な読み込み）。ページ範囲が無い場合は、
        //     先頭から 1 回あたりの上限ページ数まで描画する。
        // 【補足】描画結果がサイズ上限で切られた・要求範囲を描画し切れなかった場合はエラー。
        //     ページを黙って欠落させないよう、途中までしか描画できなかった旨のテキスト Part を付け加える。
        if (willRenderPdfImages) {
          const startPage = pageRange?.firstPage ?? 1;
          const render = await renderPDFPagesToImages(pdfSource, {
            ...(pageRange ?? {
              firstPage: 1,
              lastPage: PDF_MAX_PAGES_PER_READ,
            }),
            signal,
            ...(mediaLimits && {
              maxTotalBase64Bytes: mediaLimits.maxInlineMediaBase64Bytes,
            }),
          });
          signal?.throwIfAborted();
          if (
            (!render.success && render.tooLarge) ||
            (mediaLimits &&
              pageRange &&
              render.success &&
              render.bytesTruncated)
          ) {
            return mediaTooLarge(!render.success ? render.error : undefined);
          }
          if (render.success && render.images.length > 0) {
            if (
              mediaLimits &&
              pageRange &&
              render.images.length !== pageRange.lastPage - startPage + 1
            ) {
              pdfPageCount = await getPDFPageCount(pdfSource, signal);
              signal?.throwIfAborted();
              const lastPage = Math.min(
                pageRange.lastPage,
                pdfPageCount ?? pageRange.lastPage,
              );
              if (render.images.length !== lastPage - startPage + 1) {
                const message =
                  'The requested PDF page range was not fully rendered. Use a range within the document.';
                return {
                  llmContent: message,
                  returnDisplay: message,
                  error: message,
                  errorType: ToolErrorType.READ_CONTENT_FAILURE,
                };
              }
            }
            const parts = toImageParts(render.images, startPage);
            if (
              pageRange &&
              pdfPageCount != null &&
              pageRange.lastPage > pdfPageCount
            ) {
              parts.push({
                text: `[The document has ${pdfPageCount} pages; rendered pages ${startPage}-${startPage + render.images.length - 1}.]`,
              });
            }
            // Never drop pages silently. Two ways a no-page-range read can be
            // partial: the byte cap kicked in, or the render filled the page
            // ceiling (the page count was unknown/underestimated upstream, so
            // more pages may follow).
            //
            // 日本語
            // ページを決して黙って落とさない。ページ範囲指定なしの読み込みが部分的になる理由は 2 つ:
            // バイト数上限が効いた場合と、描画がページ上限まで埋まった場合（ページ数が上流で不明/過小評価されていたので、
            // 続きのページがあるかもしれない）。
            if (render.bytesTruncated) {
              parts.push({
                text: `[Rendered the first ${render.images.length} page(s) of "${displayName}"; later pages were omitted to stay within size limits. Use the 'pages' parameter to read a specific range.]`,
              });
            } else if (
              !pageRange &&
              render.images.length >= PDF_MAX_PAGES_PER_READ
            ) {
              parts.push({
                text: `[Rendered the first ${render.images.length} page(s) (the per-read maximum) of "${displayName}". If the document has more pages, use the 'pages' parameter to read a later range.]`,
              });
            }
            return {
              llmContent: parts,
              returnDisplay: `Read pdf as ${render.images.length} image(s): ${relativePathForDisplay}`,
              stats,
            };
          }
          // Render unavailable/failed — fall through to the text-based
          // guidance / error below so the user still gets an actionable
          // message (e.g. install poppler-utils).
          //
          // 日本語
          // 描画が使えない/失敗した — 下のテキストベースの案内 / エラーへ進み、ユーザーが対処可能なメッセージ
          // （例: poppler-utils をインストールする）を受け取れるようにする。
          const renderError = render.success
            ? 'renderer returned no page images'
            : render.error;
          debugLogger.debug(
            `PDF image render failed, falling back to text outcome: file=${relativePathForDisplay}, error=${renderError}`,
          );
        }

        // (2) Prepare a bounded vision-bridge candidate for a text-only model.
        //     Failed extraction is irreducible. Overflow is only irreducible
        //     when the request already targets a single page; multi-page text
        //     stays text-first and falls through to narrower-range guidance.
        //
        // 日本語
        // (2) テキスト専用モデル向けに、枚数を制限した vision ブリッジ候補を準備する。
        //     抽出の失敗はこれ以上分割しても解決しない。溢れについては、要求が既に 1 ページだけを対象にしている
        //     場合にのみ解決不能とみなす。複数ページのテキストはテキスト優先のままにし、より狭い範囲を指定するよう
        //     案内する処理へ進む。
        // 【補足】一度に描画するのは最大 VISION_BRIDGE_MAX_IMAGES ページ。残りがあれば continuation（続き）情報を作り、
        //     「pages "X-Y" で続きを read_file してください」という指示テキストを付ける。certainty は
        //     総ページ数が分かっている（'known'）か、推測（'possible'）かを表す。
        const isSinglePageRead = pageRange
          ? pageRange.firstPage === pageRange.lastPage
          : pdfPageCount === 1;
        const singlePageTextOverflow =
          pdfResult.success &&
          estimatedTokens > PDF_TEXT_RESULT_MAX_TOKENS &&
          isSinglePageRead;
        if (renderForBridge && (!pdfResult.success || singlePageTextOverflow)) {
          if (pageRange && pdfPageCount === undefined) {
            pdfPageCount = await getPDFPageCount(pdfSource, signal);
            signal?.throwIfAborted();
          }
          const firstPage = pageRange?.firstPage ?? 1;
          const requestedLastPage =
            pageRange?.lastPage ??
            pdfPageCount ??
            firstPage + VISION_BRIDGE_MAX_IMAGES - 1;
          const effectiveRequestedLastPage =
            pdfPageCount == null
              ? requestedLastPage
              : Math.min(requestedLastPage, pdfPageCount);
          const lastPage = Math.min(
            effectiveRequestedLastPage,
            firstPage + VISION_BRIDGE_MAX_IMAGES - 1,
          );
          const render =
            lastPage >= firstPage
              ? await renderPDFPagesToImages(pdfSource, {
                  firstPage,
                  lastPage,
                  signal,
                  ...(mediaLimits && {
                    maxTotalBase64Bytes: mediaLimits.maxInlineMediaBase64Bytes,
                  }),
                })
              : {
                  success: false as const,
                  error: 'The requested page range is outside the PDF.',
                };
          signal?.throwIfAborted();
          if (
            (!render.success && 'tooLarge' in render && render.tooLarge) ||
            (mediaLimits &&
              pageRange &&
              render.success &&
              render.bytesTruncated)
          ) {
            return mediaTooLarge(!render.success ? render.error : undefined);
          }
          if (render.success && render.images.length > 0) {
            const parts = toImageParts(render.images, firstPage);
            const renderedLastPage = firstPage + render.images.length - 1;
            let continuation: VisionBridgePdfContinuation | undefined;
            if (pdfPageCount != null) {
              const actualRequestedLastPage = pageRange
                ? Math.min(pageRange.lastPage, pdfPageCount)
                : pdfPageCount;
              if (actualRequestedLastPage > renderedLastPage) {
                continuation = {
                  certainty: 'known',
                  firstPage: renderedLastPage + 1,
                  lastPage: actualRequestedLastPage,
                };
              }
            } else {
              const renderedRequestedPageCount = lastPage - firstPage + 1;
              const reachedEndOfFile =
                render.images.length < renderedRequestedPageCount &&
                !render.bytesTruncated;
              const requestedHasMore =
                pageRange == null || pageRange.lastPage > renderedLastPage;
              if (
                !reachedEndOfFile &&
                requestedHasMore &&
                (render.bytesTruncated ||
                  render.images.length >= VISION_BRIDGE_MAX_IMAGES)
              ) {
                continuation = {
                  certainty: 'possible',
                  firstPage: renderedLastPage + 1,
                  ...(pageRange && {
                    requestedLastPage: pageRange.lastPage,
                  }),
                };
              }
            }
            if (continuation) {
              const suggestedLast = Math.min(
                (continuation.certainty === 'known'
                  ? continuation.lastPage
                  : continuation.requestedLastPage) ??
                  continuation.firstPage + VISION_BRIDGE_MAX_IMAGES - 1,
                continuation.firstPage + VISION_BRIDGE_MAX_IMAGES - 1,
              );
              const omitted =
                continuation.certainty === 'known'
                  ? `pages ${continuation.firstPage}-${continuation.lastPage} were not included`
                  : continuation.requestedLastPage
                    ? `additional requested pages may exist from page ${continuation.firstPage} through page ${continuation.requestedLastPage}`
                    : `later pages may remain after page ${renderedLastPage}`;
              const instruction =
                continuation.certainty === 'known'
                  ? 'Use'
                  : 'If continuation is needed, use';
              parts.push({
                text: `[Rendered PDF pages ${firstPage}-${renderedLastPage} of ${JSON.stringify(displayName)} for transcription; ${omitted}. ${instruction} read_file on the original PDF with pages "${continuation.firstPage}-${suggestedLast}" to continue.]`,
              });
            }
            // 【補足】read_file から呼ばれた（preparePdfForVisionBridge）場合は、ブリッジでの文字起こしに
            // 失敗したときに代わりに返すエラー結果（fallback）も添えた候補情報を作る。
            let candidate: PDFVisionBridgeCandidate | undefined;
            if (preparePdfForVisionBridge) {
              let fallback: PDFVisionBridgeFallback;
              if (pdfResult.success) {
                const guidance = buildPDFTextTooLargeGuidance(
                  displayName,
                  estimatedTokens,
                  normalizedPages,
                );
                fallback = {
                  llmContent: guidance,
                  returnDisplay: `PDF text too large: ${relativePathForDisplay}`,
                  error: guidance,
                  errorType: ToolErrorType.FILE_TOO_LARGE,
                };
              } else {
                fallback = {
                  llmContent: `[Cannot extract text from PDF: "${displayName}". ${pdfResult.error}]`,
                  returnDisplay: `Failed to read pdf: ${relativePathForDisplay}`,
                  error: pdfResult.error,
                  errorType: ToolErrorType.READ_CONTENT_FAILURE,
                };
              }
              candidate = {
                reason: pdfResult.success
                  ? 'single_page_text_overflow'
                  : 'text_extraction_failed',
                displayName,
                renderedRange: {
                  firstPage,
                  lastPage: renderedLastPage,
                },
                ...(continuation && { continuation }),
                fallback,
              };
            }
            return {
              llmContent: parts,
              returnDisplay: `Rendered ${render.images.length} page(s) for transcription: ${relativePathForDisplay}`,
              stats,
              ...(candidate && { pdfVisionBridgeCandidate: candidate }),
            };
          }
          const renderError = render.success
            ? 'renderer returned no page images'
            : render.error;
          debugLogger.debug(
            `PDF bridge render failed, falling back to text outcome: file=${relativePathForDisplay}, error=${renderError}`,
          );
        }

        if (pdfResult.success) {
          // Overflowed text: guidance to narrow the range.
          // テキストが溢れた: 範囲を狭めるよう案内する。
          const guidance = buildPDFTextTooLargeGuidance(
            displayName,
            estimatedTokens,
            normalizedPages,
          );
          debugLogger.debug(
            `PDF text extraction output exceeds token limit: file=${relativePathForDisplay}, pages=${normalizedPages ?? 'all'}, limit=${PDF_TEXT_RESULT_MAX_TOKENS}`,
          );
          // (3) Reference (no pages, `@`-attached): guidance without a failed read.
          // (3) 参照（ページ指定なし、`@` 添付）: 読み込み失敗にせず案内だけを返す。
          if (!pageRange && largePdfBehavior === 'reference') {
            return {
              llmContent: guidance,
              returnDisplay: `Referenced large PDF: ${relativePathForDisplay}`,
              stats,
            };
          }
          // (4) Text fallback: surface the too-large guidance as an error.
          // (4) テキストのフォールバック: 「大きすぎる」旨の案内をエラーとして返す。
          return {
            llmContent: guidance,
            returnDisplay: `PDF text too large: ${relativePathForDisplay}`,
            error: guidance,
            errorType: ToolErrorType.FILE_TOO_LARGE,
            stats,
          };
        }

        // pdftotext failed or not available and no render path handled it —
        // return a helpful error (scanned PDF on a text-only model without an
        // available bridge, or poppler entirely missing).
        //
        // 日本語
        // pdftotext が失敗したか利用できず、どの描画経路でも処理できなかった — 役立つエラーを返す
        // （利用可能なブリッジの無いテキスト専用モデルでのスキャン PDF、または poppler がまったく無い場合）。
        return {
          llmContent: `[Cannot extract text from PDF: "${displayName}". ${pdfResult.error}]`,
          returnDisplay: `Failed to read pdf: ${relativePathForDisplay}`,
          error: pdfResult.error,
          errorType: ToolErrorType.READ_CONTENT_FAILURE,
        };
      }
      case 'notebook': {
        try {
          const { content, isTruncated } = descriptor
            ? formatNotebookWithMetadata((await readBytes()).toString('utf8'))
            : await readNotebookWithMetadata(contentPath);
          return {
            llmContent: content,
            returnDisplay: `Read notebook: ${relativePathForDisplay}`,
            isTruncated,
            stats,
          };
        } catch (e: unknown) {
          const msg = getErrorMessage(e);
          return {
            llmContent: `Error parsing notebook ${relativePathForDisplay}: ${msg}`,
            returnDisplay: `Error reading notebook: ${relativePathForDisplay}`,
            error: `Error parsing notebook ${displayPath}: ${msg}`,
            errorType: ToolErrorType.READ_CONTENT_FAILURE,
          };
        }
      }
      default: {
        // Should not happen with current detectFileType logic
        // 現在の detectFileType のロジックでは起こらないはず
        // 【補足】網羅性チェック（exhaustive check）: FileType の全ケースを処理していれば fileType は never 型になる。
        // 新しい種別を追加して case を書き忘れると、ここでコンパイルエラーになる（TS 特有のテクニック）。
        const exhaustiveCheck: never = fileType;
        return {
          llmContent: `Unhandled file type: ${exhaustiveCheck}`,
          returnDisplay: `Skipped unhandled file type: ${relativePathForDisplay}`,
          error: `Unhandled file type for ${displayPath}`,
        };
      }
    }
  } catch (error) {
    // 【補足】中断（AbortSignal）は呼び出し側に伝えるため再送出し、それ以外の予期しない例外は
    // READ_CONTENT_FAILURE のツール結果に変換して返す（例外でツール実行全体を落とさない）。
    if (signal?.aborted || isAbortError(error)) {
      throw error;
    }
    const errorMessage = getErrorMessage(error);
    return {
      llmContent: `Error reading file ${relativePathForDisplay}: ${errorMessage}`,
      returnDisplay: `Error reading file ${relativePathForDisplay}: ${errorMessage}`,
      error: `Error reading file ${relativePathForDisplay}: ${errorMessage}`,
      errorType: ToolErrorType.READ_CONTENT_FAILURE,
    };
  }
}

// 【補足】ファイル読み込みエラーをツール結果に変換する。ENOENT（存在しない）は FILE_NOT_FOUND、
// それ以外は READ_CONTENT_FAILURE。戻り値型 `ProcessedFileReadResult & { error: string }` は
// 交差型（intersection type）で、「error が必ず存在する ProcessedFileReadResult」を表す。
export function getFileReadErrorResult(
  error: unknown,
  displayPath: string,
  rootDirectory: string,
): ProcessedFileReadResult & { error: string } {
  if (isNodeError(error) && error.code === 'ENOENT') {
    return {
      llmContent:
        'Could not read file because no file was found at the specified path.',
      returnDisplay: 'File not found.',
      error: `File not found: ${displayPath}`,
      errorType: ToolErrorType.FILE_NOT_FOUND,
    };
  }
  const relativePath = path
    .relative(rootDirectory, displayPath)
    .replace(/\\/g, '/');
  const message = `Error reading file ${relativePath}: ${getErrorMessage(error)}`;
  return {
    llmContent: message,
    returnDisplay: message,
    error: message,
    errorType: ToolErrorType.READ_CONTENT_FAILURE,
  };
}

// 【補足】テキストの範囲読み込みで読むバイト数の上限を、設定の文字数上限から導出する。
// 無制限（Infinity）なら事実上無制限、不正値ならデフォルト値、それ以外は「文字数 × 4」とデフォルトの大きい方。
export function getRangeReadByteLimit(config: Config): number {
  const charLimit = config.getTruncateToolOutputThreshold();
  if (charLimit === Number.POSITIVE_INFINITY) {
    return Number.MAX_SAFE_INTEGER;
  }
  if (!Number.isFinite(charLimit)) {
    return DEFAULT_RANGE_READ_BYTES;
  }
  // Leave enough byte headroom for UTF-8 text so the character budget remains
  // the primary truncation control for normal source/log content.
  // UTF-8 テキスト用に十分なバイト数の余裕を残し、通常のソース/ログの内容では文字数予算が
  // 主な切り詰めの制御であり続けるようにする。
  // 【補足】× 4 は UTF-8 で 1 文字が最大 4 バイトになりうることに対応した係数と思われる【推測】。
  return Math.max(DEFAULT_RANGE_READ_BYTES, Math.floor(charLimit) * 4);
}

// 【補足】readFileWithLineAndLimit() 用に maxOutputBytes を正規化する（Infinity はそのまま、未指定・不正値はデフォルト）。
function normalizeRangeReadByteLimit(maxOutputBytes: number | undefined) {
  if (maxOutputBytes === Number.POSITIVE_INFINITY) {
    return Number.POSITIVE_INFINITY;
  }
  return typeof maxOutputBytes === 'number' && Number.isFinite(maxOutputBytes)
    ? maxOutputBytes
    : DEFAULT_RANGE_READ_BYTES;
}

// 【補足】ファイル（またはディレクトリ）が存在するかを非同期に確認する（F_OK = 存在確認のみ）。
export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fsPromises.access(filePath, fs.constants.F_OK);
    return true;
  } catch (_: unknown) {
    return false;
  }
}
