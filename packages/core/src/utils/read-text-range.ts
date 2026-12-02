/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createReadStream, type Stats } from 'node:fs';
import { stat, type FileHandle } from 'node:fs/promises';
import { TextDecoder } from 'node:util';
import {
  decodeBufferWithEncodingInfoAsync,
  detectFileEncoding,
  readFileWithEncodingInfo,
} from './fileUtils.js';
import { readFileHandleBytes } from './file-read-source.js';
import { isUtf8CompatibleEncoding } from './encoding.js';
import {
  DEFAULT_RANGE_READ_BYTES,
  TEXT_RANGE_FAST_PATH_MAX_SIZE,
} from './text-range-constants.js';

// 【補足】このファイルの役割: テキストファイルの一部（行範囲 or バイト位置から）を、出力サイズとスキャン量に
// 上限を設けて読み取る。巨大なログファイルなどを全体読み込みせずにページ単位で読めるようにするのが目的。
// 読み取り方は 2 系統:
// 1. 行番号指定（offset/limit）: readTextRange（パス）/ readTextRangeFromHandle / readTextContentRangeFromHandle（ハンドル）。
//    小さいファイルは全体を読んで文字コード判定・分割する「高速経路」、大きいファイルは UTF-8 前提でストリーム処理。
// 2. バイトオフセット（カーソル）指定: readTextCursorWindowFromHandle。次ページの開始位置（nextOffset）を返し、
//    ページ送りが O(1) で済む。
// 主な呼び出し元: packages/core/src/utils/fileUtils.ts（read_file ツールの読み取り）、
// services/fileSystemService.ts（ハンドル固定の読み取り）、memory/worktree-migration.ts、
// packages/cli/src/serve/managed-csi-file-backend.ts。

// 【補足】パス指定で行範囲を読む要求。offset は 0 始まりの開始行、limit は行数、maxOutputBytes は返す本文の上限バイト数。
// stats を渡すと stat の再取得を省ける。
export interface ReadTextRangeRequest {
  path: string;
  offset?: number;
  limit?: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
  stats?: Stats;
  /**
   * Upper bound on bytes read off disk while locating the requested window.
   * Line offsets address a byte stream, so a deep `offset` costs a scan from
   * byte 0 — this is what keeps that scan from being unbounded. Defaults to
   * `Infinity` so non-boundary callers (the `read_file` tool) are unchanged;
   * security boundaries must pass a finite value.
   *
   * 日本語
   * 要求されたウィンドウ（読み取り範囲）を探す間にディスクから読むバイト数の上限。
   * 行オフセットはバイトストリームを指すので、深い `offset` は 0 バイト目からのスキャンを必要とする —
   * そのスキャンが無制限にならないようにするのがこの値である。既定は `Infinity` なので、境界を持たない
   * 呼び出し元（`read_file` ツール）の挙動は変わらない。セキュリティ境界では有限の値を渡さなければならない。
   */
  maxScanBytes?: number;
}

/**
 * Request shape for {@link readTextRangeFromHandle}.
 *
 * No `path`: the read is bound to the descriptor, so there is nothing for a
 * path to disambiguate. Both byte bounds are required rather than optional —
 * a handle-bound read exists because some caller pinned an inode at a security
 * boundary, and what makes such a read safe is that the bytes it *returns* and
 * the bytes it *scans* are each capped.
 *
 * 日本語
 * {@link readTextRangeFromHandle} の要求の形。
 *
 * `path` は無い: 読み取りはディスクリプタに束縛されているので、パスで区別すべきものが無い。両方のバイト上限は
 * 任意ではなく必須である — ハンドル束縛の読み取りが存在するのは、ある呼び出し元がセキュリティ境界で inode を
 * 固定したからであり、そうした読み取りを安全にするのは、*返す*バイト数と*スキャンする*バイト数の両方に
 * 上限があることだからだ。
 */
export interface ReadTextRangeFromHandleRequest {
  offset?: number;
  limit?: number;
  /** Upper bound captured from the opened descriptor before reading. （読み取り前に、開いたディスクリプタから取得した上限サイズ。） */
  fileSize: number;
  maxOutputBytes: number;
  maxScanBytes: number;
  signal?: AbortSignal;
}

// 【補足】行範囲読み取りの結果。
// - originalLineCount: ファイル全体の行数（originalLineCountExact=false なら途中で打ち切ったので正確ではない）
// - encoding / bom / lineEnding: 書き戻し時に元の形式を保つためのメタ情報
// - truncatedByBytes: maxOutputBytes で本文を切り詰めたか
export interface ReadTextRangeResult {
  content: string;
  originalLineCount: number;
  /**
   * Byte offset just past the last line the scanner passed, or `undefined` if
   * the stream reached EOF. Lets a line-addressed read hand back a byte cursor
   * so the *next* page costs O(1) instead of another scan from byte 0.
   *
   * 日本語
   * スキャナが通過した最後の行の直後のバイトオフセット。ストリームが EOF に達した場合は `undefined`。
   * 行番号指定の読み取りがバイトカーソルを返せるようにし、*次の*ページを 0 バイト目からの再スキャンではなく
   * O(1) で読めるようにする。
   */
  nextByteOffset?: number;
  encoding?: string;
  bom?: boolean;
  lineEnding?: 'crlf' | 'lf';
  originalLineCountExact: boolean;
  truncatedByBytes: boolean;
}

/**
 * Request for {@link readTextCursorWindowFromHandle}.
 *
 * `startOffset` is a byte offset, which is the whole point: a line offset has
 * to be resolved by scanning from byte 0, so paging by line is O(n²) across
 * pages. A byte offset is O(1), and `maxScanBytes` therefore does not apply.
 *
 * 日本語
 * {@link readTextCursorWindowFromHandle} への要求。
 *
 * `startOffset` がバイトオフセットであることがまさに要点である: 行オフセットは 0 バイト目からのスキャンで
 * 解決する必要があるので、行単位のページ送りはページ全体で O(n²) になる。バイトオフセットなら O(1) であり、
 * したがって `maxScanBytes` は適用されない。
 */
export interface ReadTextCursorWindowRequest {
  /** Byte offset to resume from. Expected to be the start of a line. （再開するバイトオフセット。行頭であることを想定。） */
  startOffset: number;
  /** File size as of the caller's `fstat`; bounds and EOF are relative to it. （呼び出し元の `fstat` 時点のファイルサイズ。範囲と EOF はこれを基準にする。） */
  fileSize: number;
  /** Maximum whole lines to return. （返す完全な行の最大数。） */
  limit?: number;
  maxOutputBytes: number;
  /**
   * Bound on the forward scan used to reach a line boundary when
   * `startOffset` lands mid-line. A cursor this reader minted always points at
   * a line start, so the snap is a single byte comparison; the bound only
   * exists to stop a hand-written offset into a file with one enormous line
   * from scanning without limit.
   *
   * 日本語
   * `startOffset` が行の途中に当たった場合に、行境界まで前方スキャンする量の上限。このリーダーが発行した
   * カーソルは常に行頭を指すので、行頭への補正（snap）は 1 バイトの比較で済む。この上限は、巨大な 1 行しか
   * 無いファイルに手書きのオフセットが渡された場合に、無制限にスキャンするのを止めるためだけにある。
   */
  maxSnapBytes: number;
  signal?: AbortSignal;
}

// 【補足】カーソル読み取りの結果。nextOffset を次回の startOffset に渡せば続きが読める（無ければファイル末尾まで読了）。
export interface ReadTextCursorWindowResult {
  content: string;
  /** Where reading actually began — differs from the request only after a snap. （実際に読み始めた位置 — 行頭への補正があった場合のみ要求と異なる。） */
  startOffset: number;
  /** Byte offset of the next unreturned line. Absent once the file is exhausted. （まだ返していない次の行のバイトオフセット。ファイルを読み切ったら存在しない。） */
  nextOffset?: number;
  encoding: string;
  bom: boolean;
  lineEnding: 'crlf' | 'lf';
  truncatedByBytes: boolean;
}

/**
 * Raised when `startOffset` is not a line boundary and one cannot be reached
 * within `maxSnapBytes`. A malformed request, not an oversized file — the
 * caller supplied an offset this reader never would have.
 *
 * 日本語
 * `startOffset` が行境界ではなく、`maxSnapBytes` 以内に行境界へ到達できない場合に投げられる。
 * ファイルが大きすぎるのではなく不正な要求である — このリーダーなら決して出さないオフセットを呼び出し側が渡した。
 */
export class CursorNotAtLineBoundaryError extends Error {
  // 【補足】コンストラクタ引数の `readonly startOffset: number` はパラメータプロパティ（TypeScript 固有）。
  // 引数宣言と同時に同名の読み取り専用フィールドを定義・代入する（Java ならフィールド宣言 + this.x = x を省略した形）。
  constructor(
    readonly startOffset: number,
    readonly maxSnapBytes: number,
  ) {
    super(
      `Byte offset ${startOffset} is not the start of a line, and no line break was found within ${maxSnapBytes} bytes after it. Resume from a cursor this reader returned.`,
    );
    this.name = 'CursorNotAtLineBoundaryError';
  }
}

// 【補足】ストリーム経路（大きいファイル）は UTF-8 互換の文字コードしか扱えないため、それ以外（GBK や Shift_JIS 等）
// を検出した場合、または先頭サンプル以降で不正な UTF-8 バイト列に出会った場合（reason='invalid-utf8'）に投げる。
export class LargeNonUtf8TextError extends Error {
  constructor(
    readonly encoding: string,
    readonly reason?: 'invalid-utf8',
  ) {
    super(
      reason === 'invalid-utf8'
        ? 'Large text file contains invalid UTF-8 byte sequence beyond the initial encoding sample. Convert or extract a smaller UTF-8 slice and read that instead.'
        : `Large non-UTF-8 text files are not supported for streaming reads (detected ${encoding}). Convert or extract a smaller UTF-8 slice and read that instead.`,
    );
    this.name = 'LargeNonUtf8TextError';
  }
}

/**
 * Raised when locating the requested line window would require reading more
 * than `maxScanBytes`. Distinct from `LargeNonUtf8TextError`: the file is
 * readable, the *offset* is what cannot be reached affordably.
 *
 * 日本語
 * 要求された行ウィンドウを探すのに `maxScanBytes` を超えて読む必要がある場合に投げられる。
 * `LargeNonUtf8TextError` とは別物: ファイル自体は読めるが、*オフセット*に手頃なコストで到達できない。
 */
export class TextScanBudgetExceededError extends Error {
  constructor(
    readonly scannedBytes: number,
    readonly maxScanBytes: number,
  ) {
    super(
      `Locating the requested line window would read more than ${maxScanBytes} bytes (line offsets are resolved by scanning from the start of the file). Use a byte-offset read to reach this part of the file.`,
    );
    this.name = 'TextScanBudgetExceededError';
  }
}

// 【補足】パス指定の行範囲読み取り。呼び出し元: utils/fileUtils.ts（read_file）、memory/worktree-migration.ts。
// 小さいファイル（TEXT_RANGE_FAST_PATH_MAX_SIZE 未満かつスキャン上限以内）は全体を読み、文字コードを自動判定して
// 行分割する（非 UTF-8 も可）。それ以外は readLargeUtf8Range でストリーム処理する（UTF-8 互換のみ）。
export async function readTextRange(
  request: ReadTextRangeRequest,
): Promise<ReadTextRangeResult> {
  request.signal?.throwIfAborted();
  const stats = request.stats ?? (await stat(request.path));
  const maxOutputBytes = normalizeMaxBytes(request.maxOutputBytes);
  const maxScanBytes = request.maxScanBytes ?? Number.POSITIVE_INFINITY;

  // The fast path buffers the whole file, so it reads `stats.size` bytes no
  // matter how small the window is — a budget that only constrained the
  // streaming path would not be a budget. Falling through to streaming lets
  // the same bound apply, and raises `TextScanBudgetExceededError` if the
  // window really is out of reach.
  // 高速経路はファイル全体をバッファに読むので、ウィンドウがどれだけ小さくても `stats.size` バイトを読む —
  // ストリーム経路だけを制約する上限では上限の意味を成さない。ストリーム経路に回せば同じ上限が適用され、
  // ウィンドウが本当に到達不能なら `TextScanBudgetExceededError` が投げられる。
  if (
    stats.size < TEXT_RANGE_FAST_PATH_MAX_SIZE &&
    stats.size <= maxScanBytes
  ) {
    const { content, encoding, bom } = await readFileWithEncodingInfo(
      request.path,
      request.signal,
    );
    request.signal?.throwIfAborted();
    const range = sliceDecodedContent(
      content,
      request.offset,
      request.limit,
      maxOutputBytes,
    );
    return {
      ...range,
      encoding,
      bom,
      lineEnding: detectLineEndingFromContent(content),
    };
  }

  return readLargeUtf8Range(
    request.path,
    request,
    maxOutputBytes,
    maxScanBytes,
    stats.size,
  );
}

/**
 * Range read bound to a caller-owned descriptor.
 *
 * Always streams: the buffering fast path would read the whole file, and a
 * caller reaches for a handle precisely when it needs the read bounded. The
 * handle is borrowed — every read uses an explicit position, and this function
 * never closes it.
 *
 * 日本語
 * 呼び出し元が所有するディスクリプタに束縛された範囲読み取り。
 *
 * 常にストリーム処理する: バッファリングする高速経路はファイル全体を読んでしまうが、呼び出し元がハンドルを
 * 使うのはまさに読み取り量に上限が必要な場合だからである。ハンドルは借用である — すべての読み取りは
 * 明示的な位置を指定して行い、この関数がハンドルを閉じることは決してない。
 * 【補足】呼び出し元: services/fileSystemService.ts。
 */
export async function readTextRangeFromHandle(
  fileHandle: FileHandle,
  request: ReadTextRangeFromHandleRequest,
): Promise<ReadTextRangeResult> {
  request.signal?.throwIfAborted();
  return readLargeUtf8Range(
    fileHandle,
    request,
    normalizeMaxBytes(request.maxOutputBytes),
    request.maxScanBytes,
    request.fileSize,
  );
}

// 【補足】readTextRangeFromHandle と同じだが、小さいファイルなら全体を読んで文字コード自動判定する高速経路を持つ版
// （非 UTF-8 の小さなファイルも読める）。スキャン上限を超えない場合に限り全体読み込みを許す。
// 呼び出し元: utils/fileUtils.ts（固定済みディスクリプタからの read_file 読み取り）、
// packages/cli/src/serve/managed-csi-file-backend.ts。
export async function readTextContentRangeFromHandle(
  fileHandle: FileHandle,
  request: ReadTextRangeFromHandleRequest,
): Promise<ReadTextRangeResult> {
  request.signal?.throwIfAborted();
  if (
    request.fileSize < TEXT_RANGE_FAST_PATH_MAX_SIZE &&
    request.fileSize <= request.maxScanBytes
  ) {
    const bytes = await readFileHandleBytes(
      fileHandle,
      request.fileSize,
      request.signal,
    );
    const { content, encoding, bom } =
      await decodeBufferWithEncodingInfoAsync(bytes);
    request.signal?.throwIfAborted();
    return {
      ...sliceDecodedContent(
        content,
        request.offset,
        request.limit,
        normalizeMaxBytes(request.maxOutputBytes),
      ),
      encoding,
      bom,
      lineEnding: detectLineEndingFromContent(content),
    };
  }
  return readTextRangeFromHandle(fileHandle, request);
}

/**
 * Read whole lines starting at a byte offset, and report where the next line
 * begins.
 *
 * This is the O(1)-per-page counterpart to the line-addressed readers: it seeks
 * rather than counting newlines from byte 0, so paging a large log costs
 * O(file) in total instead of O(file²).
 *
 * 日本語
 * バイトオフセットから始まる完全な行を読み、次の行がどこから始まるかを報告する。
 *
 * これは行番号指定リーダーの「1 ページあたり O(1)」版である: 0 バイト目から改行を数えるのではなく
 * シーク（位置指定読み取り）するので、大きなログをページ送りしても合計コストは O(file²) ではなく O(file) で済む。
 *
 * 【補足】処理の流れ:
 * 1. 文字コード判定（UTF-8 互換以外は拒否）と BOM の有無の確認。
 * 2. startOffset を行頭に補正（snapToLineStart）。
 * 3. チャンクを UTF-8 デコードしながら行に分割し、emit で行を追加。limit か maxOutputBytes に達したら停止。
 *    最初の 1 行すら入らない場合だけは、その行を切り詰めて返し、残りは読み飛ばす（カーソルが進まず無限ループしないため）。
 * 4. 消費バイト数から nextOffset を計算して返す。
 * 呼び出し元: services/fileSystemService.ts。
 */
export async function readTextCursorWindowFromHandle(
  fileHandle: FileHandle,
  request: ReadTextCursorWindowRequest,
): Promise<ReadTextCursorWindowResult> {
  request.signal?.throwIfAborted();

  // Same refusal as the streamed line path. Without it a large GBK file — which
  // that path already rejects — would be byte-paged and decoded as UTF-8
  // garbage, which is worse than the error it replaces.
  // ストリームの行経路と同じ拒否をここでも行う。これが無いと、大きな GBK ファイル — あちらの経路では既に
  // 拒否される — がバイト単位でページ送りされ UTF-8 の文字化けとしてデコードされてしまい、それは
  // 置き換え前のエラーよりも悪い結果になる。
  const encoding = await detectFileEncoding(fileHandle);
  request.signal?.throwIfAborted();
  if (!isUtf8CompatibleEncoding(encoding)) {
    throw new LargeNonUtf8TextError(encoding);
  }

  const bom = await hasUtf8Bom(fileHandle, request.fileSize);
  const maxOutputBytes = normalizeMaxBytes(request.maxOutputBytes);
  const startOffset = await snapToLineStart(fileHandle, request);

  if (startOffset >= request.fileSize) {
    return {
      content: '',
      startOffset,
      encoding: 'utf-8',
      bom,
      lineEnding: 'lf',
      truncatedByBytes: false,
    };
  }

  // 【補足】fatal: true で不正な UTF-8 に出会うと例外を投げる（置換文字 U+FFFD に化けさせない）。
  // ignoreBOM: true は BOM を除去せず文字として残す設定で、BOM は下で自前で処理する。
  // `{ stream: true }` 付きでデコードすると、チャンク境界で分断されたマルチバイト文字を次回に持ち越せる。
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const decode = (chunk?: Buffer, options?: TextDecodeOptions): string => {
    try {
      return decoder.decode(chunk, options);
    } catch {
      throw new LargeNonUtf8TextError(encoding, 'invalid-utf8');
    }
  };

  const lines: string[] = [];
  let contentBytes = 0;
  // Bytes of the file consumed, relative to `startOffset`. Counts the newline
  // that terminates each emitted line, which `contentBytes` does not — the
  // next page begins after that byte, but the returned text carries no
  // trailing newline (matching the line-addressed readers).
  // `startOffset` を基準とした、消費したファイルのバイト数。出力した各行を終端する改行も数える点が
  // `contentBytes` と異なる — 次のページはその改行バイトの後から始まるが、返すテキストには末尾の改行を
  // 含めない（行番号指定リーダーと同じ）。
  let consumedBytes = 0;
  let truncatedByBytes = false;
  let stop = false;
  let skipRestOfLine = false;
  // A CRLF line arrives here as text ending in '\r' with the '\n' consumed as
  // its terminator, so the returned text never contains the pair — testing
  // `content` for '\r\n' would report 'lf' for every single-line page. A
  // window that resumes right after a CRLF terminator carries no evidence of
  // the pair at all — the tail page of a file without a final newline is the
  // case in practice — so seed the flag from the two bytes before the window.
  // CRLF の行はここでは '\r' で終わるテキストとして届き、'\n' は終端として消費されるので、返すテキストに
  // このペアが含まれることは無い — `content` に '\r\n' があるかで判定すると、1 行だけのページはすべて 'lf' と
  // 報告されてしまう。CRLF 終端の直後から再開するウィンドウは、このペアの痕跡を一切持たない — 実際には
  // 最終改行の無いファイルの最終ページがそのケースである — ので、ウィンドウ直前の 2 バイトからフラグの初期値を決める。
  let sawCrlf = await precededByCrlfTerminator(fileHandle, startOffset);

  // 【補足】1 行を結果に追加する。separator は行間の '\n'（結合時に入る）の 1 バイト分。
  // hadNewline はその行が改行で終わっていたか（ファイル末尾の最終行なら false）。
  const emit = (line: string, hadNewline: boolean): void => {
    const separator = lines.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (contentBytes + separator + lineBytes > maxOutputBytes) {
      if (lines.length > 0) {
        // Whole lines only: leave this one for the next page.
        // 完全な行だけを返す: この行は次のページに回す。
        stop = true;
        return;
      }
      // Except when the very first line does not fit. Emitting nothing would
      // return an empty page whose cursor had not advanced, and a client
      // following cursors would loop on it forever.
      // ただし最初の 1 行すら収まらない場合は例外。何も出力しないと、カーソルが進んでいない空のページを返すことになり、
      // カーソルを辿るクライアントはそこで永遠にループしてしまう。
      const cut = truncateUtf8(line, maxOutputBytes);
      lines.push(cut.content);
      if (hadNewline && line.endsWith('\r')) sawCrlf = true;
      contentBytes = Buffer.byteLength(cut.content, 'utf8');
      consumedBytes += contentBytes;
      truncatedByBytes = true;
      // The rest of this line is dropped, and the cursor must skip it: every
      // cursor this reader mints points at a line start, so that resuming
      // never lands mid-line and quietly re-snaps over content.
      // この行の残りは捨て、カーソルもそこを読み飛ばさなければならない: このリーダーが発行するカーソルはすべて
      // 行頭を指すので、再開時に行の途中に着地して黙って内容を飛ばしながら行頭補正することは無い。
      skipRestOfLine = true;
      stop = true;
      return;
    }
    lines.push(line);
    if (hadNewline && line.endsWith('\r')) sawCrlf = true;
    contentBytes += separator + lineBytes;
    consumedBytes += lineBytes + (hadNewline ? 1 : 0);
    if (request.limit !== undefined && lines.length >= request.limit) {
      stop = true;
    }
  };

  // 【補足】pending: まだ改行が来ていない（行として確定していない）デコード済みテキスト。
  // `for await ... of` は非同期イテレータ（ここでは AsyncGenerator）を 1 チャンクずつ await しながら回す構文。
  let pending = '';
  let firstChunk = true;
  let reachedEof = true;

  for await (const raw of chunksFromHandle(
    fileHandle,
    startOffset,
    request.fileSize,
    request.signal,
  )) {
    request.signal?.throwIfAborted();
    let text = decode(raw, { stream: true });
    if (firstChunk) {
      firstChunk = false;
      // A BOM only exists at byte 0, so it is only in our way when the window
      // starts there. Charge its bytes to `consumedBytes` so offsets stay
      // absolute even though the text drops it.
      // BOM は 0 バイト目にしか存在しないので、邪魔になるのはウィンドウがそこから始まる場合だけである。
      // テキストからは除去しても、そのバイト数は `consumedBytes` に計上し、オフセットが絶対位置のまま保たれるようにする。
      if (startOffset === 0 && text.charCodeAt(0) === 0xfeff) {
        text = text.slice(1);
        consumedBytes += UTF8_BOM_BYTES;
      }
    }
    pending += text;

    // 【補足】改行が来る前に未確定の行だけで上限を超えた場合（巨大な 1 行）は、残りを読まずに打ち切る。
    // 何も追加していなければ切り詰めて追加し（emit 内で処理）、追加済みなら次ページに回す。
    let newline = pending.indexOf('\n');
    const pendingLine = newline === -1 ? pending : pending.slice(0, newline);
    const pendingSeparator = lines.length > 0 ? 1 : 0;
    if (
      contentBytes + pendingSeparator + Buffer.byteLength(pendingLine, 'utf8') >
      maxOutputBytes
    ) {
      if (lines.length === 0) {
        emit(pendingLine, newline !== -1);
      } else {
        stop = true;
      }
      reachedEof = false;
      break;
    }
    while (newline !== -1) {
      emit(pending.slice(0, newline), true);
      pending = pending.slice(newline + 1);
      if (stop) break;
      newline = pending.indexOf('\n');
    }
    if (stop) {
      reachedEof = false;
      break;
    }
  }

  if (reachedEof) {
    decode();
    // `pending` is whatever followed the last newline, and under
    // `split('\n')` semantics that is a line even when it is empty — which is
    // how a file ending in a newline keeps it.
    // `pending` は最後の改行の後に続くもので、`split('\n')` の意味論ではたとえ空でも 1 行である —
    // 改行で終わるファイルはこうして末尾の空行を保つ。
    // 【補足】引数なしの decode() はデコーダに残った不完全なバイト列を確定させ、不正なら例外にする。
    if (!stop) emit(pending, false);
  }

  // 【補足】最初の行を切り詰めた場合: 次のカーソルをその行の残りを飛ばした次の行頭に進める。
  if (skipRestOfLine) {
    const resumeAt = await snapToLineStart(
      fileHandle,
      {
        ...request,
        startOffset: startOffset + Math.max(consumedBytes, 1),
        // This offset was produced internally after returning a truncated prefix,
        // so it must advance past the rest of that line. `maxSnapBytes` protects
        // only client-supplied offsets.
        // このオフセットは切り詰めた先頭部分を返した後に内部で生成したものなので、その行の残りを越えて
        // 進まなければならない。`maxSnapBytes` が守るのはクライアントが与えたオフセットだけである。
        maxSnapBytes: request.fileSize,
      },
      true,
    );
    consumedBytes = resumeAt - startOffset;
    // The skip walked over the cut line's terminator without decoding it —
    // the same pair the next page's seed reads — so count it here too or the
    // two pages of one file disagree.
    // 読み飛ばしでは切り詰めた行の終端をデコードせずに越えた — それは次のページの初期値判定が読むのと同じ
    // バイトのペアなので、ここでも数えないと同じファイルの 2 つのページで改行形式の判定が食い違ってしまう。
    if (!sawCrlf) {
      sawCrlf = await precededByCrlfTerminator(fileHandle, resumeAt);
    }
  }

  const content = lines.join('\n');
  const nextOffset = startOffset + consumedBytes;
  return {
    content,
    startOffset,
    ...(nextOffset < request.fileSize ? { nextOffset } : {}),
    encoding: 'utf-8',
    bom,
    lineEnding: sawCrlf ? 'crlf' : 'lf',
    truncatedByBytes,
  };
}

// 【補足】UTF-8 の BOM（EF BB BF）のバイト数。
const UTF8_BOM_BYTES = 3;

/** Byte 0x0A never appears inside a multi-byte UTF-8 sequence. （バイト 0x0A は UTF-8 のマルチバイト列の内部には決して現れない。） */
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;

/**
 * Whether the two bytes just before `startOffset` form a CRLF terminator. A
 * cursor this reader mints always resumes at the line start after a '\n', so
 * this is one bounded two-byte read; it is the only line-ending evidence a
 * window whose own lines carry no terminator can have.
 *
 * 日本語
 * `startOffset` の直前 2 バイトが CRLF 終端かどうか。このリーダーが発行するカーソルは常に '\n' の後の行頭から
 * 再開するので、これは上限のある 2 バイトの読み取り 1 回で済む。自身の行が終端を持たないウィンドウにとっては、
 * これが改行形式を知る唯一の手がかりである。
 */
async function precededByCrlfTerminator(
  fileHandle: FileHandle,
  startOffset: number,
): Promise<boolean> {
  if (startOffset < 2) return false;
  const probe = Buffer.alloc(2);
  const { bytesRead } = await fileHandle.read(probe, 0, 2, startOffset - 2);
  return (
    bytesRead === 2 && probe[0] === CARRIAGE_RETURN && probe[1] === LINE_FEED
  );
}

// 【補足】ファイル先頭 3 バイトが UTF-8 BOM（EF BB BF）かを位置指定読み取りで確認する。
async function hasUtf8Bom(
  fileHandle: FileHandle,
  fileSize: number,
): Promise<boolean> {
  if (fileSize < UTF8_BOM_BYTES) return false;
  const probe = Buffer.alloc(UTF8_BOM_BYTES);
  const { bytesRead } = await fileHandle.read(probe, 0, UTF8_BOM_BYTES, 0);
  return (
    bytesRead === UTF8_BOM_BYTES &&
    probe[0] === 0xef &&
    probe[1] === 0xbb &&
    probe[2] === 0xbf
  );
}

/**
 * Move `startOffset` forward to the beginning of a line.
 *
 * Searching the raw bytes for `0x0A` is safe without decoding: that byte
 * cannot occur inside a multi-byte UTF-8 sequence, so a character split across
 * the boundary cannot be mistaken for a line break.
 *
 * 日本語
 * `startOffset` を行の先頭まで前方へ移動する。
 *
 * 生のバイト列から `0x0A` を探すのはデコードしなくても安全である: そのバイトは UTF-8 のマルチバイト列の
 * 内部に現れ得ないので、境界をまたいで分断された文字が改行と誤認されることはない。
 *
 * 【補足】直前の 1 バイトが '\n' なら既に行頭なのでそのまま返す。そうでなければ maxSnapBytes の範囲で次の '\n' を探し、
 * その直後を返す。見つからなければ allowEof=true ならファイル末尾、false なら CursorNotAtLineBoundaryError。
 */
async function snapToLineStart(
  fileHandle: FileHandle,
  request: ReadTextCursorWindowRequest,
  allowEof = false,
): Promise<number> {
  const { startOffset, fileSize, maxSnapBytes, signal } = request;
  if (startOffset <= 0) return 0;
  if (startOffset >= fileSize) return startOffset;

  const previous = Buffer.alloc(1);
  const { bytesRead } = await fileHandle.read(previous, 0, 1, startOffset - 1);
  if (bytesRead === 1 && previous[0] === LINE_FEED) return startOffset;

  let scanned = 0;
  const snapEnd = Math.min(fileSize, startOffset + maxSnapBytes);
  for await (const chunk of chunksFromHandle(
    fileHandle,
    startOffset,
    snapEnd,
    signal,
  )) {
    const index = chunk.indexOf(LINE_FEED);
    if (index !== -1) return startOffset + scanned + index + 1;
    scanned += chunk.length;
  }
  if (allowEof) return fileSize;
  throw new CursorNotAtLineBoundaryError(startOffset, maxSnapBytes);
}

// 【補足】出力上限の正規化: Infinity はそのまま、NaN などの非有限値は既定値（DEFAULT_RANGE_READ_BYTES）、
// それ以外は 0 以上の整数に丸める。
function normalizeMaxBytes(maxOutputBytes: number): number {
  if (maxOutputBytes === Number.POSITIVE_INFINITY) {
    return Number.POSITIVE_INFINITY;
  }
  if (!Number.isFinite(maxOutputBytes)) {
    return DEFAULT_RANGE_READ_BYTES;
  }
  return Math.max(0, Math.floor(maxOutputBytes));
}

// 【補足】デコード済みの全文から offset〜offset+limit 行を切り出し、maxOutputBytes で切り詰める（高速経路用）。
// 戻り値型 `Pick<T, 'a' | 'b'>` は T から指定したプロパティだけを抜き出した型（呼び出し側で残りを補う）。
function sliceDecodedContent(
  content: string,
  offset: number | undefined,
  limit: number | undefined,
  maxOutputBytes: number,
): Pick<
  ReadTextRangeResult,
  | 'content'
  | 'originalLineCount'
  | 'originalLineCountExact'
  | 'truncatedByBytes'
> {
  const lines = content.split('\n');
  const originalLineCount = lines.length;
  const start = Math.min(Math.max(0, offset ?? 0), originalLineCount);
  const end =
    limit === undefined
      ? originalLineCount
      : Math.min(start + Math.max(0, limit), originalLineCount);
  const selected = lines.slice(start, end).join('\n');
  const truncated = truncateUtf8(selected, maxOutputBytes);

  return {
    content: truncated.content,
    originalLineCount,
    originalLineCountExact: true,
    truncatedByBytes: truncated.truncated,
  };
}

// 【補足】大きいファイル（またはハンドル指定）用のストリーム行範囲読み取り。UTF-8 互換のみ対応。
// 先頭から最大 maxScanBytes まで 512KiB 単位のチャンクで読み、改行を数えながら [offset, offset+limit) 行の
// 部分だけを output に追加する。終了行に達するか出力上限に達したら早期終了（stoppedEarly）し、
// その場合は総行数が不正確（originalLineCountExact=false）になる代わりに、続きのバイト位置（nextByteOffset）を返す
// （ただし出力上限で切り詰めた場合と、ファイル末尾に達していた場合は nextByteOffset を返さない）。
async function readLargeUtf8Range(
  source: string | FileHandle,
  request: { offset?: number; limit?: number; signal?: AbortSignal },
  maxOutputBytes: number,
  maxScanBytes: number,
  sourceSize?: number,
): Promise<ReadTextRangeResult> {
  const encoding = await detectFileEncoding(source);
  // Detection is one bounded 8 KiB read, but check here anyway so an abort
  // that lands during it is still observed before the streaming loop starts.
  // 判定は上限 8KiB の読み取り 1 回だが、それでもここで確認し、その間に起きた中断を
  // ストリーミングループ開始前に検知できるようにする。
  request.signal?.throwIfAborted();
  if (!isUtf8CompatibleEncoding(encoding)) {
    throw new LargeNonUtf8TextError(encoding);
  }

  const offset = Math.max(0, request.offset ?? 0);
  const endLine =
    offset + Math.max(0, request.limit ?? Number.POSITIVE_INFINITY);
  let currentLine = 0;
  let output = '';
  let outputBytes = 0;
  let truncatedByBytes = false;
  let bom = false;
  let firstChunk = true;
  let lineEnding: 'crlf' | 'lf' = 'lf';
  let previousChunkEndedWithCR = false;
  let originalLineCountExact = true;
  let stoppedEarly = false;
  let scannedBytes = 0;
  // Bytes of the file the decoder has walked past. `scannedBytes` is
  // chunk-granular and cannot locate a line boundary, while mapping a decoded
  // string index back into its raw chunk is wrong because streaming decode can
  // hold an incomplete trailing sequence. Re-encoding each decoded fragment is
  // exact here because this path has already refused non-UTF-8.
  // デコーダが通過したファイルのバイト数。`scannedBytes` はチャンク単位なので行境界を特定できず、一方で
  // デコード済み文字列の添字を生のチャンクに対応付けるのは、ストリーミングデコードが末尾の不完全なバイト列を
  // 保持し得るため誤りになる。この経路は既に非 UTF-8 を拒否しているので、デコード済みの断片を
  // 再エンコードしてバイト数を数えるのは正確である。
  let consumedBytes = 0;
  const decoder = new TextDecoder('utf-8', {
    fatal: true,
    ignoreBOM: true,
  });

  // 【補足】入力元に応じてチャンク列を用意する: パスなら fs.createReadStream（end で読み取り範囲を制限）、
  // ハンドルなら chunksFromHandle（位置指定読み取り）。どちらも AsyncIterable<Buffer> として同じように回せる。
  let pathStream: ReturnType<typeof createReadStream> | undefined;
  let chunks: AsyncIterable<Buffer>;
  const sourceEnd = Math.min(
    sourceSize ?? Number.POSITIVE_INFINITY,
    maxScanBytes,
  );
  if (sourceEnd <= 0 && (sourceSize ?? 0) > 0) {
    throw new TextScanBudgetExceededError(0, maxScanBytes);
  }
  if (typeof source === 'string') {
    pathStream = createReadStream(source, {
      highWaterMark: 512 * 1024,
      signal: request.signal,
      ...(Number.isFinite(sourceEnd)
        ? { end: Math.max(0, sourceEnd - 1) }
        : {}),
    });
    chunks = pathStream;
  } else {
    chunks = chunksFromHandle(source, 0, sourceEnd, request.signal);
  }

  // 【補足】選択範囲内のテキスト断片を出力上限内で追加する。上限に達したら truncatedByBytes を立てる。
  function appendSelected(fragment: string): void {
    if (fragment.length === 0 || truncatedByBytes) {
      return;
    }

    const available = maxOutputBytes - outputBytes;
    if (available <= 0) {
      truncatedByBytes = true;
      return;
    }

    const truncated = truncateUtf8(fragment, available);
    output += truncated.content;
    outputBytes += Buffer.byteLength(truncated.content, 'utf8');
    if (truncated.truncated) {
      truncatedByBytes = true;
    }
  }

  function isSelectedLine(): boolean {
    return currentLine >= offset && currentLine < endLine;
  }

  function decodeUtf8Chunk(
    chunk?: Buffer,
    options?: TextDecodeOptions,
  ): string {
    try {
      return decoder.decode(chunk, options);
    } catch {
      throw new LargeNonUtf8TextError(encoding, 'invalid-utf8');
    }
  }

  // 【補足】メインループ。チャンクごとに: デコード → 先頭なら BOM 除去 → チャンク境界をまたぐ CRLF の検出 →
  // チャンク内の各 '\n' で行を確定させ、選択範囲内の行なら出力に追加 → 終了条件を満たしたら break。
  try {
    for await (const rawChunk of chunks) {
      request.signal?.throwIfAborted();
      scannedBytes += (rawChunk as Buffer).length;
      let chunk = decodeUtf8Chunk(rawChunk as Buffer, { stream: true });
      if (firstChunk) {
        firstChunk = false;
        if (chunk.charCodeAt(0) === 0xfeff) {
          chunk = chunk.slice(1);
          bom = true;
          consumedBytes += 3;
        }
      }

      if (
        isSelectedLine() &&
        previousChunkEndedWithCR &&
        chunk.startsWith('\n')
      ) {
        lineEnding = 'crlf';
      }
      previousChunkEndedWithCR = chunk.endsWith('\r');

      let start = 0;
      let newline = chunk.indexOf('\n', start);
      while (newline !== -1) {
        if (isSelectedLine()) {
          const fragment = chunk.slice(start, newline);
          if (fragment.endsWith('\r')) lineEnding = 'crlf';
          appendSelected(fragment);
          if (currentLine + 1 < endLine) {
            appendSelected('\n');
          }
        }
        consumedBytes +=
          Buffer.byteLength(chunk.slice(start, newline), 'utf8') + 1;
        currentLine++;
        start = newline + 1;
        if (currentLine >= endLine || truncatedByBytes) {
          originalLineCountExact = false;
          stoppedEarly = true;
          break;
        }
        newline = chunk.indexOf('\n', start);
      }

      if (!stoppedEarly && start < chunk.length) {
        const tail = chunk.slice(start);
        if (isSelectedLine()) {
          appendSelected(tail);
        }
        consumedBytes += Buffer.byteLength(tail, 'utf8');
      }
      if (currentLine >= endLine || truncatedByBytes) {
        originalLineCountExact = false;
        stoppedEarly = true;
        break;
      }
    }
  } finally {
    // 【補足】早期 break した場合もストリームを確実に破棄し、ファイル記述子をリークさせない。
    if (pathStream !== undefined && !pathStream.destroyed) {
      pathStream.destroy();
    }
  }

  // 【補足】目的の行に到達する前にスキャン上限を使い切った（ファイルはまだ続く）場合はエラーにする。
  const budgetExhausted =
    !stoppedEarly &&
    sourceSize !== undefined &&
    sourceSize > maxScanBytes &&
    scannedBytes >= maxScanBytes;
  if (budgetExhausted) {
    throw new TextScanBudgetExceededError(scannedBytes, maxScanBytes);
  }

  if (!stoppedEarly) {
    decodeUtf8Chunk();
  }

  return {
    content: output,
    originalLineCount: currentLine + 1,
    ...(stoppedEarly &&
    !truncatedByBytes &&
    consumedBytes < (sourceSize ?? Number.POSITIVE_INFINITY)
      ? { nextByteOffset: consumedBytes }
      : {}),
    encoding: 'utf-8',
    bom,
    lineEnding,
    originalLineCountExact,
    truncatedByBytes,
  };
}

/**
 * Sequential chunks off a borrowed descriptor in `[from, toExclusive)`.
 *
 * Reads use explicit positions, so the caller's file position is untouched and
 * two readers can share one handle.
 *
 * 日本語
 * 借用したディスクリプタから `[from, toExclusive)` の範囲を順にチャンクとして取り出す。
 *
 * 読み取りは明示的な位置指定で行うので、呼び出し元のファイル位置は変わらず、2 つのリーダーが 1 つの
 * ハンドルを共有できる。
 * 【補足】`async function*` は非同期ジェネレータ（AsyncGenerator）。`yield` で値を 1 つずつ返し、
 * 呼び出し側は `for await` で受け取る（Java の Iterator を非同期化したもの）。
 */
async function* chunksFromHandle(
  fileHandle: FileHandle,
  from = 0,
  toExclusive = Number.POSITIVE_INFINITY,
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  const highWaterMark = 512 * 1024;
  const buffer = Buffer.allocUnsafe(highWaterMark);
  let position = from;
  while (position < toExclusive) {
    signal?.throwIfAborted();
    const bytesToRead = Math.min(highWaterMark, toExclusive - position);
    const { bytesRead } = await fileHandle.read(
      buffer,
      0,
      bytesToRead,
      position,
    );
    signal?.throwIfAborted();
    if (bytesRead === 0) return;
    position += bytesRead;
    // `buffer` is reused across iterations, so each yielded view is valid
    // only until the next read; consumers must decode or copy it before
    // advancing the generator.
    // `buffer` は反復間で再利用されるので、yield した各ビューは次の読み取りまでしか有効でない。
    // 利用側はジェネレータを進める前にデコードするかコピーしなければならない。
    yield buffer.subarray(0, bytesRead);
  }
}

// 【補足】文字列を UTF-8 で maxBytes バイト以内に切り詰める。マルチバイト文字の途中で切らないよう調整する。
function truncateUtf8(
  content: string,
  maxBytes: number,
): { content: string; truncated: boolean } {
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes <= maxBytes) {
    return { content, truncated: false };
  }
  if (maxBytes <= 0) {
    return { content: '', truncated: true };
  }

  const buffer = Buffer.from(content, 'utf8');
  let end = Math.min(maxBytes, buffer.length);
  // `end` is the first excluded byte. If it lands inside a multi-byte UTF-8
  // sequence, the byte at `end` is a continuation byte, so back up until the
  // prefix ends before the incomplete character.
  // `end` は除外される最初のバイト。それがマルチバイト UTF-8 列の内部に当たると、`end` のバイトは継続バイト
  // （上位 2 ビットが 10 = `& 0xc0 === 0x80`）なので、接頭辞が不完全な文字の手前で終わるまで後退する。
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) {
    end--;
  }
  return {
    content: buffer.subarray(0, end).toString('utf8'),
    truncated: true,
  };
}

// 【補足】テキスト中に '\r\n' が 1 つでもあれば CRLF、無ければ LF と判定する（高速経路用の簡易判定）。
export function detectLineEndingFromContent(content: string): 'crlf' | 'lf' {
  return content.includes('\r\n') ? 'crlf' : 'lf';
}
