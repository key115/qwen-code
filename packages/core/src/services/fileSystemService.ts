/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェントのツール（read_file / edit / write_file 等）が使う
// テキストファイル読み書きの抽象インターフェース FileSystemService と、ローカルディスク用の標準実装
// StandardFileSystemService を定義する。
// 【補足】実装の差し替え先:
// - packages/core/src/config/config.ts が既定で new StandardFileSystemService() を使う。
// - packages/cli/src/acp-integration/service/filesystem.ts の AcpFileSystemService は、ACP（Agent Client Protocol）
//   経由で IDE などのクライアント側にファイル I/O を委譲する。
// - packages/cli/src/serve/managed-csi-file-backend.ts の ManagedCsiFileBackend は textFileIo を提供する。
// 【補足】あわせて、改行コード（CRLF/LF）・BOM・非 UTF-8 エンコーディング（GBK, Shift_JIS 等）を
// 元のファイルどおりに保って書き戻すための補助関数（prepareTextFileContent など）もここにある。
import os from 'node:os';
import { constants, type Stats } from 'node:fs';
import { open, stat, type FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import { globSync } from 'glob';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { readFileWithLineAndLimit } from '../utils/fileUtils.js';
import {
  readTextCursorWindowFromHandle,
  readTextRangeFromHandle,
  type ReadTextCursorWindowResult,
} from '../utils/read-text-range.js';
import { isUtf8CompatibleEncoding } from '../utils/encoding.js';
import { loadIconvLite, type IconvLite } from '../utils/load-iconv-lite.js';
import { getSystemEncoding } from '../utils/systemEncoding.js';
import type {
  ReadTextFileRequest,
  WriteTextFileRequest,
  WriteTextFileResponse,
} from '@agentclientprotocol/sdk';
import type { ToolWriteOrigin } from './tool-write-origin.js';
import {
  FileReadOpenError,
  type FileReadRequest,
  type FileReadSource,
} from '../utils/file-read-source.js';

// 【補足】改行コードを表す文字列リテラルのユニオン型（Java の enum に近いが、実体は単なる文字列）。
export type LineEnding = 'crlf' | 'lf';

// 【補足】テキスト読み込みの結果。`_meta` には書き戻し時に元の形式を復元するための情報
// （BOM の有無・エンコーディング・改行コード）と、切り詰め・ページング情報が入る。
export type ReadTextFileResponse = {
  content: string;
  _meta?: {
    bom?: boolean;
    encoding?: string;
    originalLineCount?: number;
    originalLineCountExact?: boolean;
    lineEnding?: LineEnding;
    truncatedByBytes?: boolean;
    /** Byte offset to resume from; absent once the read reached EOF. （続きを読むためのバイトオフセット。EOF に達したら存在しない） */
    nextByteOffset?: number;
  };
};

// 【補足】Omit<T, K> は型 T からプロパティ K を取り除くユーティリティ型。`&` は交差型（intersection type）で、
// ACP SDK の ReadTextFileRequest から sessionId と line を除き、core 内部用のフィールドを足している。
export type CoreReadTextFileRequest = Omit<
  ReadTextFileRequest,
  'sessionId' | 'line'
> & {
  /**
   * Core-local callers use 0-based line offsets. ACP protocol boundaries remain
   * 1-based and convert explicitly before remote calls.
   *
   * 日本語
   * core 内部の呼び出し元は 0 始まりの行オフセットを使う。ACP プロトコルの境界は 1 始まりのままであり、
   * リモート呼び出しの前に明示的に変換する。
   * 【補足】maxOutputBytes: 返す内容のバイト数上限。signal: 中断シグナル（AbortSignal）。
   * stats: 呼び出し側が既に取得した fs.Stats（再取得を省くため）。
   */
  line?: number | null;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  stats?: Stats;
};

export type CoreWriteTextFileRequest = Omit<
  WriteTextFileRequest,
  'sessionId'
> & {
  /**
   * Internal core provenance for a final built-in tool write. This is not part
   * of any tool schema and is serialized only at the ACP boundary.
   *
   * 日本語
   * 組み込みツールによる最終的な書き込みであることを示す、core 内部の出所情報（provenance）。
   * どのツールスキーマにも含まれず、ACP 境界でのみシリアライズされる。
   */
  toolWriteOrigin?: ToolWriteOrigin;
};

/**
 * Handle-bound range read used by filesystem security boundaries. The caller
 * opens the descriptor, keeps it open for the duration, and closes it; this
 * request never transfers ownership.
 *
 * Declared standalone rather than derived from {@link CoreReadTextFileRequest}:
 * a handle-bound read shares only `line` and `signal` with a path-bound one, so
 * an `Omit` chain would strip more than it kept and would keep re-admitting
 * fields that this path has no use for. `fileSize` is the one value retained
 * from the descriptor's opening stat because it bounds reads against appends.
 *
 * Both byte bounds are required rather than optional: what makes a large-file
 * read safe at a boundary is that the *returned* bytes and the *scanned* bytes
 * are each capped. A finite `limit` is not one of those bounds — `limit: 20` at
 * `line: 900_000_000` still walks the whole file — so it stays optional and
 * `maxScanBytes` is what actually keeps the read affordable.
 *
 * 日本語
 * ファイルシステムのセキュリティ境界で使う、ファイルハンドルに束縛された範囲読み込み。呼び出し側が
 * ディスクリプタを開き、読み込みの間ずっと開いたままにし、最後に閉じる。このリクエストは所有権を移さない。
 *
 * {@link CoreReadTextFileRequest} から派生させず独立に宣言している: ハンドル束縛の読み込みとパス束縛の
 * 読み込みが共有するのは `line` と `signal` だけなので、`Omit` を連ねると残すものより削るものの方が多くなり、
 * このパスでは使わないフィールドを何度も再び受け入れてしまう。`fileSize` は、開いた時点の stat から
 * 唯一引き継ぐ値で、（読み込み中の）追記に対して読み込み範囲を制限するために使う。
 *
 * 2 つのバイト上限はどちらもオプションではなく必須: 境界で巨大ファイルの読み込みを安全にしているのは、
 * *返す* バイト数と *走査する* バイト数がそれぞれ上限で抑えられていること。有限の `limit` はその上限には
 * ならない（`line: 900_000_000` で `limit: 20` でもファイル全体を走査する）ので `limit` はオプションのままとし、
 * 実際に読み込みコストを抑えるのは `maxScanBytes` である。
 * 【補足】「境界」とは、パスの付け替え（symlink 差し替え等）による TOCTOU（検査と使用の時間差）攻撃を防ぐため、
 * 一度開いて検査したディスクリプタからだけ読む経路のこと【推測】。
 * 呼び出し元: packages/core/src/utils/fileUtils.ts、packages/cli/src/serve/fs/workspace-file-system.ts。
 */
export interface CoreReadTextFileHandleRequest {
  fileHandle: FileHandle;
  /** File size captured from the opened descriptor before reading. （読み込み前に、開いたディスクリプタから取得したファイルサイズ） */
  fileSize: number;
  /** 0-based start line, matching {@link CoreReadTextFileRequest}. （0 始まりの開始行。{@link CoreReadTextFileRequest} と同じ） */
  line?: number | null;
  limit?: number;
  maxOutputBytes: number;
  maxScanBytes: number;
  signal?: AbortSignal;
}

/**
 * Byte-cursor read used by filesystem security boundaries to page text without
 * re-scanning from byte 0. Same borrowed-descriptor contract as
 * {@link CoreReadTextFileHandleRequest}.
 *
 * 日本語
 * ファイルシステムのセキュリティ境界で、毎回バイト 0 から再走査せずにテキストをページ送りするための
 * バイトカーソル読み込み。ディスクリプタを借用する（所有権を持たない）契約は
 * {@link CoreReadTextFileHandleRequest} と同じ。
 * 【補足】startOffset: 読み始めのバイト位置（前回の nextByteOffset）。maxSnapBytes: 行の途中から始まった場合に
 * 次の行頭まで読み飛ばす（スナップする）際の最大バイト数【推測】。
 */
export interface CoreReadTextCursorRequest {
  fileHandle: FileHandle;
  startOffset: number;
  fileSize: number;
  limit?: number;
  maxOutputBytes: number;
  maxSnapBytes: number;
  signal?: AbortSignal;
}

/**
 * Supported file encodings for new files.
 *
 * 日本語
 * 新規ファイルでサポートするエンコーディング。
 * 【補足】`as const` を付けると各値がリテラル型（'utf-8' など）として固定され、オブジェクトも読み取り専用になる。
 * Java の enum の代わりによく使われるパターン。
 */
export const FileEncoding = {
  UTF8: 'utf-8',
  UTF8_BOM: 'utf-8-bom',
} as const;

/**
 * Type for file encoding values.
 *
 * 日本語
 * ファイルエンコーディング値の型。
 * 【補足】`(typeof X)[keyof typeof X]` は「オブジェクト X の値の型すべてのユニオン」を得る定番の書き方で、
 * ここでは 'utf-8' | 'utf-8-bom' になる。
 */
export type FileEncodingType = (typeof FileEncoding)[keyof typeof FileEncoding];

/**
 * Interface for file system operations that may be delegated to different implementations
 *
 * 日本語
 * 異なる実装に委譲されうるファイルシステム操作のインターフェース
 * 【注意: 実装との差異】このコメントは直後の TextFileObservation 型の上にあるが、内容は下方の
 * FileSystemService インターフェースの説明になっている（型が後から間に挿入されたものと【推測】）。
 * 【補足】TextFileObservation はファイルを観測した結果: 存在しない（missing）か、内容と stats を持つ（file）か。
 */
export type TextFileObservation =
  | { kind: 'missing' }
  | { kind: 'file'; response: ReadTextFileResponse; stats: Stats };

// 【補足】TextFileMutation: 1 回の変更トランザクション内で、変更前の観測結果（original）と
// 書き込み関数 write() を提供する。TextFileIo.withMutation() のコールバックに渡される。
export interface TextFileMutation {
  readonly original: TextFileObservation;
  write(params: CoreWriteTextFileRequest): Promise<Stats>;
}

// 【補足】TextFileIo: 「観測（inspect）→ 変更（withMutation）」をまとめて扱う、より高水準なファイル I/O。
// これが設定されている FileSystemService では、edit / write_file / read_file ツールが独自の処理経路を取る
// （packages/core/src/tools/edit.ts, write-file.ts, read-file.ts の `textFileIo` 判定を参照）。
// 実装例: packages/cli/src/serve/managed-csi-file-backend.ts。
export interface TextFileIo {
  inspect(path: string, signal?: AbortSignal): Promise<TextFileObservation>;
  withMutation<T>(
    path: string,
    signal: AbortSignal,
    operation: (mutation: TextFileMutation) => Promise<T>,
  ): Promise<T>;
}

// 【補足】ファイル I/O の抽象。`?` 付きメソッド（withReadFile?, readTextFileFromHandle?）は実装が任意で、
// 呼び出し側は存在チェックしてから使う（Java の default メソッドとは異なり、未実装なら undefined）。
// - withReadFile: 読み込み用にファイルを安全に開き、パスかディスクリプタかを FileReadSource として渡す。
// - readTextFile: パス指定でテキストを読む（行オフセット・行数・バイト上限付き）。
// - readTextFileFromHandle: 開いたハンドルから範囲読み込み。
// - writeTextFile: テキストを書き込む（_meta に従い改行・BOM・エンコーディングを再現）。
export interface FileSystemService {
  readonly textFileIo?: TextFileIo;
  withReadFile?<T>(
    request: FileReadRequest,
    operation: (source: FileReadSource) => Promise<T>,
  ): Promise<T>;

  readTextFile(params: CoreReadTextFileRequest): Promise<ReadTextFileResponse>;

  readTextFileFromHandle?(
    params: CoreReadTextFileHandleRequest,
  ): Promise<ReadTextFileResponse>;

  writeTextFile(
    params: CoreWriteTextFileRequest,
  ): Promise<WriteTextFileResponse>;

  /**
   * Finds files with a given name within specified search paths.
   *
   * 日本語
   * 指定された検索パス配下から、指定名のファイルを探す。
   *
   * @param fileName - The name of the file to find.（探すファイル名）
   * @param searchPaths - An array of directory paths to search within.（検索対象ディレクトリパスの配列）
   * @returns An array of absolute paths to the found files.（見つかったファイルの絶対パスの配列）
   */
  findFiles(fileName: string, searchPaths: readonly string[]): string[];
}

/**
 * Options for writing text files
 *
 * 日本語
 * テキストファイル書き込みのオプション
 * 【補足】このファイル内では参照されていない（他モジュール向けに公開されている型）。
 */
export interface WriteTextFileOptions {
  /**
   * Whether to write the file with UTF-8 BOM.
   * If true, EF BB BF will be prepended to the content.
   *
   * 日本語
   * UTF-8 BOM 付きで書き込むかどうか。true なら内容の先頭に EF BB BF を付ける。
   * @default false
   */
  bom?: boolean;

  /**
   * The encoding to use when writing the file.
   * If specified and not UTF-8 compatible, iconv-lite will be used to encode.
   * This is used to preserve the original encoding of non-UTF-8 files (e.g. GBK, Big5).
   *
   * 日本語
   * 書き込みに使うエンコーディング。指定されていて UTF-8 互換でなければ、iconv-lite でエンコードする。
   * 非 UTF-8 ファイル（GBK, Big5 など）の元のエンコーディングを保つために使う。
   * @default undefined (writes as UTF-8)（UTF-8 で書き込む）
   */
  encoding?: string;
}

/**
 * File extensions that require CRLF (\r\n) line endings to function correctly.
 * cmd.exe parses .bat/.cmd files using CRLF delimiters; LF-only endings can
 * break multi-line constructs, labels, and goto statements.
 *
 * 日本語
 * 正しく動作するために CRLF（\r\n）改行が必要なファイル拡張子。cmd.exe は .bat/.cmd ファイルを
 * CRLF 区切りで解析するため、LF のみの改行だと複数行構文・ラベル・goto 文が壊れることがある。
 */
const CRLF_EXTENSIONS = new Set(['.bat', '.cmd']);

/**
 * File extensions that need UTF-8 BOM on Windows with a non-UTF-8 code page.
 * PowerShell 5.1 (the version that ships with Windows) reads BOM-less files
 * using the system's ANSI code page. Without a BOM, any non-ASCII characters
 * in the script will be misinterpreted (e.g. on a GBK system). PowerShell 7+
 * defaults to UTF-8 and handles BOM fine, so adding BOM is always safe.
 *
 * 日本語
 * 非 UTF-8 コードページの Windows で UTF-8 BOM が必要なファイル拡張子。PowerShell 5.1（Windows 標準搭載版）は
 * BOM の無いファイルをシステムの ANSI コードページで読む。BOM が無いと、スクリプト内の非 ASCII 文字は
 * 誤って解釈される（例: GBK のシステム）。PowerShell 7 以降は既定が UTF-8 で BOM も問題なく扱えるので、
 * BOM を付けるのは常に安全。
 */
const UTF8_BOM_EXTENSIONS = new Set(['.ps1']);

// Cache so we only call getSystemEncoding() once per process
// getSystemEncoding() をプロセスにつき 1 回だけ呼ぶためのキャッシュ
// 【補足】getSystemEncoding() は Windows では chcp コマンドを子プロセスで実行して重いため、モジュール変数に保持する。
let cachedIsNonUtf8Windows: boolean | undefined;

/**
 * Returns true if a newly created file at the given path should be written
 * with a UTF-8 BOM. Conditions (all must be true):
 * 1. Running on Windows
 * 2. System code page is not UTF-8
 * 3. File extension is in UTF8_BOM_EXTENSIONS (e.g. .ps1)
 *
 * 日本語
 * 指定パスに新規作成するファイルを UTF-8 BOM 付きで書くべきなら true を返す。条件（すべて満たす必要あり）:
 * 1. Windows 上で動作している
 * 2. システムのコードページが UTF-8 ではない
 * 3. 拡張子が UTF8_BOM_EXTENSIONS に含まれる（例: .ps1）
 * 【補足】拡張子チェックを先に行い、該当しないファイルではエンコーディング検出を一切走らせない。
 */
export function needsUtf8Bom(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  if (!UTF8_BOM_EXTENSIONS.has(ext)) {
    return false;
  }
  if (cachedIsNonUtf8Windows === undefined) {
    if (os.platform() !== 'win32') {
      cachedIsNonUtf8Windows = false;
    } else {
      const sysEnc = getSystemEncoding();
      cachedIsNonUtf8Windows = sysEnc !== 'utf-8';
    }
  }
  return cachedIsNonUtf8Windows;
}

/**
 * Reset the UTF-8 BOM cache — useful for testing.
 *
 * 日本語
 * UTF-8 BOM 判定のキャッシュをリセットする（テスト用）。
 */
export function resetUtf8BomCache(): void {
  cachedIsNonUtf8Windows = undefined;
}

/**
 * Returns true if the file at the given path requires CRLF line endings.
 * Only applies on Windows where cmd.exe actually parses these files.
 *
 * 日本語
 * 指定パスのファイルが CRLF 改行を必要とするなら true を返す。
 * 実際に cmd.exe がこれらのファイルを解析する Windows でのみ適用する。
 */
export function needsCrlfLineEndings(filePath: string): boolean {
  if (os.platform() !== 'win32') {
    return false;
  }
  const ext = path.extname(filePath).toLowerCase();
  return CRLF_EXTENSIONS.has(ext);
}

/**
 * Ensures content uses CRLF line endings. First normalizes any existing
 * CRLF to LF to avoid double-conversion, then converts all LF to CRLF.
 *
 * 日本語
 * 内容の改行を CRLF に揃える。二重変換（\r\r\n になること）を避けるため、まず既存の CRLF を LF に
 * 正規化し、その後すべての LF を CRLF に変換する。
 */
export function ensureCrlfLineEndings(content: string): string {
  // First normalize CRLF to LF to avoid double-conversion, then convert all LF to CRLF
  // 二重変換を避けるため、まず CRLF を LF に正規化し、その後すべての LF を CRLF に変換する
  return content.split('\r\n').join('\n').split('\n').join('\r\n');
}

/**
 * Detects whether the content uses CRLF or LF line endings.
 * Returns 'crlf' if the content contains at least one CRLF sequence,
 * 'lf' otherwise (including for content with no line endings).
 *
 * 日本語
 * 内容が CRLF と LF のどちらの改行を使っているか判定する。
 * CRLF が 1 つでもあれば 'crlf'、そうでなければ（改行が無い場合も含め）'lf' を返す。
 */
export function detectLineEnding(content: string): LineEnding {
  return content.includes('\r\n') ? 'crlf' : 'lf';
}

// 【補足】書き込み用に整形済みの内容。data が Buffer ならバイト列をそのまま書き、文字列なら encoding で書く。
export interface PreparedTextFileContent {
  data: string | Buffer;
  encoding?: BufferEncoding;
}

/**
 * Return the BOM byte sequence for a given encoding name, or null if the
 * encoding does not use a standard BOM. Used when writing back a file that
 * originally had a BOM so the BOM is preserved.
 *
 * 日本語
 * 指定エンコーディング名に対応する BOM のバイト列を返す。標準的な BOM を持たないエンコーディングなら null。
 * 元々 BOM 付きだったファイルを書き戻す際に BOM を保つために使う。
 * 【補足】名前は小文字化して英数字以外を除去して比較する（'UTF-16LE' → 'utf16le'）。
 */
function getBOMBytesForEncoding(encoding: string): Buffer | null {
  const lower = encoding.toLowerCase().replace(/[^a-z0-9]/g, '');
  switch (lower) {
    case 'utf8':
      return Buffer.from([0xef, 0xbb, 0xbf]);
    case 'utf16le':
    case 'utf16':
      return Buffer.from([0xff, 0xfe]);
    case 'utf16be':
      return Buffer.from([0xfe, 0xff]);
    case 'utf32le':
    case 'utf32':
      return Buffer.from([0xff, 0xfe, 0x00, 0x00]);
    case 'utf32be':
      return Buffer.from([0x00, 0x00, 0xfe, 0xff]);
    default:
      return null;
  }
}

// 【補足】書き込む内容を、元ファイルの形式（_meta）に合わせたバイト列/文字列に変換する。
// 戻り値が undefined のときは「非 UTF-8 エンコーディングが必要だが iconv-lite がまだ渡されていない」ことを表し、
// 呼び出し側（prepareTextFileContentAsync）が iconv-lite を遅延ロードして再実行する。
// 手順:
// 1. .bat/.cmd（Windows）か、元ファイルが CRLF なら改行を CRLF に揃える。
// 2. 非 UTF-8 エンコーディング（GBK 等）なら iconv-lite でエンコードし、元が BOM 付きならその BOM を付ける。
// 3. UTF-8 で BOM 付きなら EF BB BF を先頭に付ける（内容先頭の U+FEFF は除去して二重 BOM を防ぐ）。
// 4. それ以外は UTF-8 の文字列のまま返す。
// 【補足】iconv-lite が指定エンコーディングを知らない場合（encodingExists が false）は、手順 3/4 の UTF-8 扱いに落ちる。
export function prepareTextFileContent(
  filePath: string,
  content: string,
  meta?: ReadTextFileResponse['_meta'] | null,
  iconvLite?: IconvLite,
): PreparedTextFileContent | undefined {
  const lineEnding = meta?.['lineEnding'] as string | undefined;
  const shouldUseCrlf = needsCrlfLineEndings(filePath) || lineEnding === 'crlf';
  const normalizedContent = shouldUseCrlf
    ? ensureCrlfLineEndings(content)
    : content;
  const bom = meta?.['bom'] ?? (false as boolean);
  const encoding = meta?.['encoding'] as string | undefined;

  // Check if a non-UTF-8 encoding is specified and supported by iconv-lite
  // 非 UTF-8 エンコーディングが指定されていて、iconv-lite がサポートしているか確認する
  // 【補足】ここでは iconv-lite 未ロードの場合に undefined を返し、遅延ロードを呼び出し側に促す。
  if (encoding && !isUtf8CompatibleEncoding(encoding) && !iconvLite) {
    return undefined;
  }

  if (
    encoding &&
    !isUtf8CompatibleEncoding(encoding) &&
    iconvLite?.encodingExists(encoding)
  ) {
    // Non-UTF-8 encoding (e.g. GBK, Big5, Shift_JIS, UTF-16LE, UTF-32BE…)
    // Use iconv-lite to encode the content. When the file originally had a BOM
    // (bom: true), prepend the correct BOM bytes for this encoding so the
    // byte-order mark is preserved on write-back.
    // 非 UTF-8 エンコーディング（GBK, Big5, Shift_JIS, UTF-16LE, UTF-32BE など）。
    // iconv-lite で内容をエンコードする。元ファイルが BOM 付き（bom: true）だった場合は、
    // 書き戻し時にバイト順マーク（BOM）が保たれるよう、このエンコーディング用の正しい BOM バイトを先頭に付ける。
    const encoded = iconvLite.encode(normalizedContent, encoding);
    if (bom) {
      const bomBytes = getBOMBytesForEncoding(encoding);
      return {
        data: bomBytes ? Buffer.concat([bomBytes, encoded]) : encoded,
      };
    }
    return { data: encoded };
  }

  if (bom) {
    // UTF-8 BOM: prepend EF BB BF
    // If content already starts with the BOM character, strip it first to avoid double BOM.
    // UTF-8 BOM: 先頭に EF BB BF を付ける。
    // 内容が既に BOM 文字で始まっていれば、二重 BOM を避けるため先に取り除く。
    const contentWithoutBom =
      normalizedContent.charCodeAt(0) === 0xfeff
        ? normalizedContent.slice(1)
        : normalizedContent;
    const bomBuffer = Buffer.from([0xef, 0xbb, 0xbf]);
    const contentBuffer = Buffer.from(contentWithoutBom, 'utf-8');
    return { data: Buffer.concat([bomBuffer, contentBuffer]) };
  }

  return { data: normalizedContent, encoding: 'utf-8' };
}

// 【補足】prepareTextFileContent() の非同期版。まず iconv-lite なしで試し、必要な場合だけ
// loadIconvLite() で動的にロードしてから再試行する（起動時に iconv-lite を読み込まずに済むようにする遅延ロード）。
// 主な呼び出し元: 本ファイルの writeTextFile()、encodeTextFileContentAsync()。
export async function prepareTextFileContentAsync(
  filePath: string,
  content: string,
  meta?: ReadTextFileResponse['_meta'] | null,
): Promise<PreparedTextFileContent> {
  let prepared = prepareTextFileContent(filePath, content, meta);
  if (!prepared) {
    prepared = prepareTextFileContent(
      filePath,
      content,
      meta,
      await loadIconvLite(),
    );
  }
  if (!prepared) {
    throw new Error('iconv-lite did not prepare non-UTF-8 text content');
  }
  return prepared;
}

// 【補足】整形済み内容を常に Buffer（バイト列）として返す版。バイト単位で比較・書き込みしたい呼び出し元向け。
export async function encodeTextFileContentAsync(
  filePath: string,
  content: string,
  meta?: ReadTextFileResponse['_meta'] | null,
): Promise<Buffer> {
  const prepared = await prepareTextFileContentAsync(filePath, content, meta);
  return Buffer.isBuffer(prepared.data)
    ? prepared.data
    : Buffer.from(prepared.data, prepared.encoding ?? 'utf-8');
}

/**
 * Standard file system implementation
 *
 * 日本語
 * 標準（ローカルディスク）のファイルシステム実装
 */
export class StandardFileSystemService implements FileSystemService {
  async withReadFile<T>(
    request: FileReadRequest,
    operation: (source: FileReadSource) => Promise<T>,
  ): Promise<T> {
    // 【補足】読み込み用にファイルを開き、operation に「パス」か「開いたディスクリプタ」を渡す。
    // - Linux/macOS 以外、または mediaDelivery が 'omni' の場合は、ディスクリプタを使わずパスで渡す。
    // - 通常ファイルでない（FIFO・デバイス等）か、サイズ 0（procfs/sysfs の疑似ファイル等）ならパスで渡す。
    // - O_NONBLOCK: FIFO を開いたときに相手待ちでブロックしない。O_NOCTTY: 端末を制御端末にしない。
    // - 開いた後に fstat し直すのは、stat と open の間にファイルが差し替えられた場合に備えるため。
    // ハンドルは finally で必ず閉じる（operation の外にディスクリプタを持ち出させない）。
    request.signal?.throwIfAborted();
    if (
      !['linux', 'darwin'].includes(os.platform()) ||
      request.mediaDelivery === 'omni'
    ) {
      return operation({ kind: 'path', path: request.path });
    }
    // Classify before open. Opening a fifo, tty, or device is the side
    // effect (rendezvous, controlling terminal, HUPCL), and st_size 0 is
    // not an empty extent for procfs/sysfs. Pathname admission here is
    // not a retry after a failed descriptor owner.
    // open の前に種別を判定する。FIFO・TTY・デバイスを開くこと自体が副作用（rendezvous、制御端末の取得、HUPCL）
    // であり、procfs/sysfs では st_size が 0 でも中身が空とは限らない。ここでのパス名による受け入れ判定は、
    // ディスクリプタ側での失敗後の再試行ではない。
    // 【補足】HUPCL: 最後のクローズ時に回線を切断する端末設定。FIFO の rendezvous は読み手と書き手が揃うまで open が待つ挙動。
    let admission: Stats;
    try {
      admission = await stat(request.path);
    } catch (error) {
      throw new FileReadOpenError(error);
    }
    if (!admission.isFile() || admission.size === 0) {
      return operation({ kind: 'path', path: request.path });
    }
    let fileHandle: FileHandle;
    try {
      fileHandle = await open(
        request.path,
        constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY,
      );
    } catch (error) {
      throw new FileReadOpenError(error);
    }
    try {
      let stats: Stats;
      try {
        stats = await fileHandle.stat();
      } catch (error) {
        throw new FileReadOpenError(error);
      }
      if (!stats.isFile() || stats.size === 0) {
        return await operation({ kind: 'path', path: request.path });
      }
      return await operation({ kind: 'descriptor', fileHandle, stats });
    } finally {
      await fileHandle.close();
    }
  }

  // 【補足】パス指定の読み込み。実処理は utils/fileUtils.ts の readFileWithLineAndLimit() に委譲する。
  async readTextFile(
    params: CoreReadTextFileRequest,
  ): Promise<ReadTextFileResponse> {
    return readTextFileStandard(params);
  }

  async readTextFileFromHandle(
    params: CoreReadTextFileHandleRequest,
  ): Promise<ReadTextFileResponse> {
    // 【補足】セキュリティ境界の読み込みなので、引数を厳密に検証してから utils/read-text-range.ts の
    // readTextRangeFromHandle() に渡す。不正値は RangeError（呼び出し側のプログラミングミス扱い）。
    // `...(cond ? { x } : {})` はプロパティを条件付きで含める書き方で、undefined を明示的に渡さないために使う
    // （exactOptionalPropertyTypes を意識したスタイル【推測】）。
    if (!Number.isSafeInteger(params.fileSize) || params.fileSize < 0) {
      throw new RangeError(
        `handle-bound text reads require a non-negative integer fileSize, got ${params.fileSize}`,
      );
    }
    if (!isPositiveSafeInteger(params.maxOutputBytes)) {
      throw new RangeError(
        `handle-bound text reads require a positive finite maxOutputBytes, got ${params.maxOutputBytes}`,
      );
    }
    if (!isPositiveSafeInteger(params.maxScanBytes)) {
      throw new RangeError(
        `handle-bound text reads require a positive finite maxScanBytes, got ${params.maxScanBytes}`,
      );
    }
    if (
      params.limit !== undefined &&
      params.limit !== Number.POSITIVE_INFINITY &&
      !isPositiveSafeInteger(params.limit)
    ) {
      throw new RangeError(
        `handle-bound text reads require a positive integer limit or Infinity, got ${params.limit}`,
      );
    }
    if (
      params.line !== undefined &&
      params.line !== null &&
      (!Number.isSafeInteger(params.line) || params.line < 0)
    ) {
      throw new RangeError(
        `handle-bound text reads require a non-negative integer line, got ${params.line}`,
      );
    }
    const range = await readTextRangeFromHandle(params.fileHandle, {
      offset: params.line ?? 0,
      limit: params.limit ?? Number.POSITIVE_INFINITY,
      fileSize: params.fileSize,
      maxOutputBytes: params.maxOutputBytes,
      maxScanBytes: params.maxScanBytes,
      ...(params.signal !== undefined ? { signal: params.signal } : {}),
    });
    return toReadTextFileResponse(range);
  }

  // 【補足】バイトカーソル方式のページ読み込み。FileSystemService インターフェースには無い、
  // StandardFileSystemService 固有のメソッド。呼び出し元: packages/cli/src/serve/fs/workspace-file-system.ts。
  async readTextCursorFromHandle(
    params: CoreReadTextCursorRequest,
  ): Promise<ReadTextCursorWindowResult> {
    if (!isPositiveSafeInteger(params.maxOutputBytes)) {
      throw new RangeError(
        `cursor reads require a positive finite maxOutputBytes, got ${params.maxOutputBytes}`,
      );
    }
    if (!isPositiveSafeInteger(params.maxSnapBytes)) {
      throw new RangeError(
        `cursor reads require a positive finite maxSnapBytes, got ${params.maxSnapBytes}`,
      );
    }
    if (
      !Number.isSafeInteger(params.startOffset) ||
      params.startOffset < 0 ||
      !Number.isSafeInteger(params.fileSize) ||
      params.fileSize < 0
    ) {
      throw new RangeError(
        `cursor reads require non-negative integer startOffset and fileSize, got ${params.startOffset}/${params.fileSize}`,
      );
    }
    if (params.limit !== undefined && !isPositiveSafeInteger(params.limit)) {
      throw new RangeError(
        `cursor reads require a positive integer limit, got ${params.limit}`,
      );
    }
    return readTextCursorWindowFromHandle(params.fileHandle, {
      startOffset: params.startOffset,
      fileSize: params.fileSize,
      maxOutputBytes: params.maxOutputBytes,
      maxSnapBytes: params.maxSnapBytes,
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
      ...(params.signal !== undefined ? { signal: params.signal } : {}),
    });
  }

  // 【補足】_meta（元ファイルの改行・BOM・エンコーディング）に従って内容を整形し、atomicWriteFile() で
  // アトミックに書き込む（一時ファイルに書いてからリネームし、途中で落ちても壊れたファイルを残さない）。
  async writeTextFile(
    params: CoreWriteTextFileRequest,
  ): Promise<WriteTextFileResponse> {
    const { path: filePath, _meta } = params;
    const prepared = await prepareTextFileContentAsync(
      filePath,
      params.content,
      _meta,
    );
    if (Buffer.isBuffer(prepared.data)) {
      await atomicWriteFile(filePath, prepared.data);
    } else {
      await atomicWriteFile(filePath, prepared.data, {
        encoding: prepared.encoding ?? 'utf-8',
      });
    }
    return { _meta };
  }

  // 【補足】各検索パスで `<searchPath>/**/<fileName>` の glob を同期実行し、結果を平坦化（flatMap）して返す。
  findFiles(fileName: string, searchPaths: readonly string[]): string[] {
    return searchPaths.flatMap((searchPath) => {
      const pattern = path.posix.join(searchPath, '**', fileName);
      return globSync(pattern, {
        nodir: true,
        absolute: true,
      });
    });
  }
}

// 【補足】`value is number` は型述語（type predicate）。true を返した後、呼び出し側では value が number 型に絞り込まれる。
function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

// 【補足】readTextFile() の実体。CoreReadTextFileRequest を readFileWithLineAndLimit() の引数形に詰め替える。
// limit 未指定は無制限（Infinity）とし、その他の任意項目は値があるときだけ渡す。
async function readTextFileStandard(
  params: CoreReadTextFileRequest,
): Promise<ReadTextFileResponse> {
  const { path, limit, line, maxOutputBytes, signal, stats } = params;
  const readResult = await readFileWithLineAndLimit({
    path,
    limit: limit ?? Number.POSITIVE_INFINITY,
    ...(line !== undefined && line !== null ? { line } : {}),
    ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(stats !== undefined ? { stats } : {}),
  });
  return toReadTextFileResponse(readResult);
}

// 【補足】改行コードが読み込み側で判定されていなければ、読んだ内容から detectLineEnding() で判定する。
/** Shared metadata shaping so both read paths report identically. （パス経由とハンドル経由の両方の読み込みが同じ形で結果を返すよう、メタデータの整形を共通化したもの） */
function toReadTextFileResponse(readResult: {
  content: string;
  bom?: boolean;
  encoding?: string;
  originalLineCount: number;
  originalLineCountExact?: boolean;
  lineEnding?: LineEnding;
  truncatedByBytes?: boolean;
  nextByteOffset?: number;
}): ReadTextFileResponse {
  const detectedLineEnding =
    readResult.lineEnding ?? detectLineEnding(readResult.content);
  return {
    content: readResult.content,
    _meta: {
      bom: readResult.bom,
      encoding: readResult.encoding,
      originalLineCount: readResult.originalLineCount,
      originalLineCountExact: readResult.originalLineCountExact,
      lineEnding: detectedLineEnding,
      ...(readResult.truncatedByBytes !== undefined
        ? { truncatedByBytes: readResult.truncatedByBytes }
        : {}),
      ...(readResult.nextByteOffset !== undefined
        ? { nextByteOffset: readResult.nextByteOffset }
        : {}),
    },
  };
}
