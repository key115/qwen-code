/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, type ExecFileOptions } from 'node:child_process';
import { constants } from 'node:fs';
import {
  lstat,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { estimateTextTokens } from './request-tokenizer/textTokenizer.js';
import { base64ByteLength, readFileWithinBase64Limit } from './inline-media.js';
import { execPDFCommandFromHandle, pdfDescriptorPath } from './pdf-command.js';
import { readFileHandleBytes } from './file-read-source.js';

// 【補足】このファイルの役割: read_file ツールなどで PDF を読む際の処理一式。
// - poppler-utils の外部コマンドを使う: pdfinfo（ページ数）、pdftotext（テキスト抽出）、pdftoppm（ページ画像化）。
// - 大きな PDF にはページ範囲（pages パラメータ）の指定を要求し、モデルへの出力サイズ・トークン数を制限する。
// - 画像入力に対応したモデルでは、テキスト抽出が失敗/過大な場合のフォールバックとしてページを JPEG 化する。
// - 入力はパス文字列または開いた FileHandle（後者は pdf-command.ts 経由で fd 3 として子プロセスに渡す）。
// 主な呼び出し元: packages/core/src/utils/fileUtils.ts（ファイル読み取り処理）、tools/web-fetch.ts（取得した PDF の抽出）。

// 【補足】各種上限値: テキスト出力の最大文字数、ページ範囲指定なしで全文を読める最大ページ数（10）、
// 1 回で読める最大ページ数（20）、ページ数が取れない時の推定用「1 ページあたり 100KB」、
// テキスト結果の最大トークン数（12,000）と、その推定に使う補正値。
const MAX_PDF_TEXT_OUTPUT_CHARS = 100000;
const PDF_FULL_TEXT_PAGE_LIMIT = 10;
export const PDF_MAX_PAGES_PER_READ = 20;
const PDF_PAGE_COUNT_SIZE_HEURISTIC_BYTES = 100 * 1024;
export const PDF_TEXT_RESULT_MAX_TOKENS = 12_000;
const PDF_TEXT_RESULT_WRAPPER_TOKEN_CHARS = 64;
const PDF_TEXT_RESULT_CHARS_PER_TOKEN = 4;
export const PDF_TEXT_EXTRACTION_UNAVAILABLE_MESSAGE =
  'pdftotext is not installed. Install poppler-utils to enable PDF text extraction (e.g. `apt-get install poppler-utils` or `brew install poppler`).';
export const PDF_RENDER_UNAVAILABLE_MESSAGE =
  'pdftoppm is not installed. Install poppler-utils to enable PDF page rendering (e.g. `apt-get install poppler-utils` or `brew install poppler`).';
/**
 * Longest-edge pixel cap passed to `pdftoppm -scale-to`. Bounds each rendered
 * page's JPEG size — and thus its base64 payload and vision-token cost —
 * independently of the PDF's physical page dimensions. Mirrors claude-code's
 * page-as-image rendering. NOTE: `-scale-to` overrides `-r`, so the two must
 * never be combined.
 *
 * 日本語
 * `pdftoppm -scale-to` に渡す長辺のピクセル上限。PDF の物理的なページ寸法とは無関係に、レンダリングした
 * 各ページの JPEG サイズ — ひいては base64 ペイロードと画像トークンのコスト — を抑える。claude-code の
 * ページ画像化レンダリングに倣っている。注意: `-scale-to` は `-r`（解像度指定）を上書きするので、
 * 両者を決して併用しないこと。
 */
export const PDF_RENDER_SCALE_TO_PX = 1600;
/**
 * Upper bound on the summed base64 size of all pages returned from one render
 * call. Rendering up to PDF_MAX_PAGES_PER_READ pages at ~1-2 MB each could
 * otherwise produce a tool result tens of MB large; once this is reached the
 * remaining pages are dropped and the caller is told (never silently). Sized
 * well above any single 1600px JPEG so the first page always survives.
 *
 * 日本語
 * 1 回のレンダリング呼び出しで返す全ページの base64 サイズ合計の上限。これが無いと、
 * PDF_MAX_PAGES_PER_READ ページをそれぞれ約 1〜2MB でレンダリングすると数十 MB のツール結果になり得る。
 * 上限に達したら残りのページは捨て、呼び出し側にそれを伝える（黙って捨てることは決してない）。
 * 1600px の JPEG 1 枚よりも十分大きく設定しているので、最初のページは必ず残る。
 */
const PDF_RENDER_MAX_TOTAL_BASE64_BYTES = 25 * 1024 * 1024;
/** Timeout for a single pdftoppm render invocation. （pdftoppm によるレンダリング 1 回あたりのタイムアウト。） */
const PDF_RENDER_TIMEOUT_MS = 120_000;
// Upper bound on a page number we're willing to forward to pdftotext.
// Sits well below Number.MAX_SAFE_INTEGER so arithmetic in validation
// (e.g. lastPage - firstPage + 1) stays exact, and well above any real
// PDF (the current world record is roughly 86,000 pages).
//
// 日本語
// pdftotext に渡してよいページ番号の上限。Number.MAX_SAFE_INTEGER より十分小さいので検証時の
// 算術（例: lastPage - firstPage + 1）が正確なままであり、かつ実在するどの PDF よりも十分大きい
// （現在の世界記録はおよそ 86,000 ページ）。
const MAX_PDF_PAGE_NUMBER = 1_000_000;

// 【補足】ページ範囲指定が必要かの判定結果。required: 必要か、effectivePageCount: 実ページ数（または推定値）、
// hadPdfInfo: pdfinfo で実際のページ数が取れたか（取れなければファイルサイズからの推定）。
export interface PDFPageRangeRequirement {
  required: boolean;
  effectivePageCount: number;
  hadPdfInfo: boolean;
}

// 【補足】ページ数（不明なら null）とファイルサイズから、pages パラメータを必須にすべきかを判定する。
// ページ数不明時は 100KB/ページで概算し、10 ページを超えれば required=true。
export function shouldRequirePDFPageRange(
  pageCount: number | null,
  sizeBytes: number,
): PDFPageRangeRequirement {
  const hadPdfInfo = pageCount !== null;
  const effectivePageCount =
    pageCount ?? Math.ceil(sizeBytes / PDF_PAGE_COUNT_SIZE_HEURISTIC_BYTES);
  return {
    required: effectivePageCount > PDF_FULL_TEXT_PAGE_LIMIT,
    effectivePageCount,
    hadPdfInfo,
  };
}

// 【補足】抽出テキストのトークン数を見積もる（本文の推定トークン数 + 結果を包むラッパー文字列分の補正）。
// PDF_TEXT_RESULT_MAX_TOKENS と比較して、結果が大きすぎないかの判定に使う。
export function estimatePDFTextOutputTokens(text: string): number {
  return Math.ceil(
    estimateTextTokens(text) +
      PDF_TEXT_RESULT_WRAPPER_TOKEN_CHARS / PDF_TEXT_RESULT_CHARS_PER_TOKEN,
  );
}

// 【補足】ページ数が多すぎる PDF について、モデル向けに「pages パラメータで範囲を指定せよ」と案内する文言を作る。
// この文字列はツール結果としてモデルに返り、モデルが次の呼び出しで範囲を指定し直すことを期待している。
export function buildLargePDFGuidance(
  displayName: string,
  requirement: PDFPageRangeRequirement,
): string {
  const source = requirement.hadPdfInfo ? 'has' : 'appears to have about';
  return `PDF "${displayName}" ${source} ${requirement.effectivePageCount} pages, which is too many to read at once. Use the 'pages' parameter to read a specific page range such as '1-5'. Maximum ${PDF_MAX_PAGES_PER_READ} pages per request.`;
}

// 【補足】抽出テキストがトークン上限を超えた場合のモデル向け案内文を作る。
// 指定済みの範囲があれば、その前半（first〜中間）を次の候補として提案する。単一ページで既に超過していれば、
// ネイティブ PDF 対応モデルの使用など別の手段を提案する。
export function buildPDFTextTooLargeGuidance(
  displayName: string,
  estimatedTokens: number,
  pagesUsed?: string,
): string {
  const pageRange = pagesUsed ? parsePDFPageRange(pagesUsed) : null;
  const prefix = `PDF text extracted from "${displayName}" is too large to return safely (${estimatedTokens} estimated tokens; limit ${PDF_TEXT_RESULT_MAX_TOKENS}).`;
  if (pageRange && pageRange.firstPage === pageRange.lastPage) {
    return `${prefix} The selected page exceeds the output limit. Use a native PDF-capable model, split the page content externally, or extract a smaller section with another tool.`;
  }
  if (pageRange) {
    const suggestedEnd = Math.floor(
      (pageRange.firstPage + pageRange.lastPage) / 2,
    );
    if (suggestedEnd === pageRange.firstPage) {
      return `${prefix} Use the 'pages' parameter with a single page, for example '${pageRange.firstPage}'.`;
    }
    return `${prefix} Use the 'pages' parameter with fewer pages, for example '${pageRange.firstPage}-${suggestedEnd}' or a single page.`;
  }
  return `${prefix} Use the 'pages' parameter with a narrower range, for example '1-2' or a single page.`;
}

/**
 * Lightweight wrapper around execFile that returns { stdout, stderr, code,
 * maxBufferExceeded, timedOut }. Avoids importing shell-utils.ts (which
 * pulls in tool-utils → barrel index → circular dependency in vitest mock
 * environments).
 *
 * 日本語
 * { stdout, stderr, code, maxBufferExceeded, timedOut } を返す、execFile の軽量ラッパー。
 * shell-utils.ts を import しないようにしている（それは tool-utils → バレル index を引き込み、
 * vitest のモック環境で循環依存を起こすため）。
 *
 * 【補足】fileHandle があれば pdf-command.ts の execPDFCommandFromHandle に委譲する。
 * 無ければ execFile を使い、次の 2 つの条件が揃った時点で結果を確定させる（finish）:
 * (a) execFile のコールバックで結果（completed）が得られた、(b) 子プロセスの 'close' イベントが来た。
 * close を待つのは、中断時に子プロセスの後始末が終わる前に呼び出し元へ制御を返さないため。
 */
function execCommand(
  command: string,
  args: string[],
  options: ExecFileOptions = {},
  fileHandle?: FileHandle,
): Promise<{
  stdout: string;
  stderr: string;
  code: number;
  maxBufferExceeded: boolean;
  timedOut: boolean;
}> {
  if (fileHandle)
    return execPDFCommandFromHandle(command, args, fileHandle, options);
  options.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    // 【補足】`Parameters<typeof resolve>[0]` は「resolve 関数の第 1 引数の型」を取り出すユーティリティ型。
    // 戻り値型を二度書かずに済ませている。
    let completed: Parameters<typeof resolve>[0] | undefined;
    let closed = false;
    let executionError: Error | null = null;
    let cancellationTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (!completed || !closed) return;
      clearTimeout(cancellationTimer);
      try {
        options.signal?.throwIfAborted();
        if (executionError?.name === 'AbortError') throw executionError;
        resolve(completed);
      } catch (error) {
        reject(error);
      }
    };
    const child = execFile(
      command,
      args,
      { encoding: 'utf8', ...options },
      (error, stdout, stderr) => {
        executionError = error;
        if (error) {
          // Node sets error.code to the string 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
          // when stdout or stderr exceeds the configured maxBuffer — the child
          // is killed and the partial output is delivered. ENOENT (command
          // not found) is also a string code. Numeric codes are real exit codes.
          // stdout か stderr が設定した maxBuffer を超えると、Node は error.code に文字列
          // 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' を設定する — 子プロセスは kill され、途中までの出力が渡される。
          // ENOENT（コマンドが見つからない）も文字列のコード。数値のコードは本当の終了コードである。
          const errAny = error as {
            code?: unknown;
            killed?: boolean;
            signal?: string;
          };
          const maxBufferExceeded =
            errAny.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
          // `timeout` option triggers process termination with `killed=true`
          // and no numeric exit code. On POSIX the signal is SIGTERM; on
          // Windows Node uses TerminateProcess and `signal` is typically
          // null. Some Node versions also surface `code='ETIMEDOUT'`. Cover
          // all three so timeouts always get a dedicated message.
          // `timeout` オプションは `killed=true` かつ数値の終了コード無しでプロセスを終了させる。POSIX では
          // シグナルは SIGTERM、Windows では Node は TerminateProcess を使い、`signal` は通常 null になる。
          // Node のバージョンによっては `code='ETIMEDOUT'` も表面化する。3 つすべてを網羅し、
          // タイムアウトには常に専用のメッセージが出るようにする。
          const timedOut =
            !maxBufferExceeded &&
            (errAny.code === 'ETIMEDOUT' ||
              (errAny.killed === true &&
                (errAny.signal === 'SIGTERM' ||
                  errAny.signal === undefined ||
                  errAny.signal === null)));
          completed = {
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            code: typeof error.code === 'number' ? error.code : 1,
            maxBufferExceeded,
            timedOut,
          };
        } else {
          completed = {
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            code: 0,
            maxBufferExceeded: false,
            timedOut: false,
          };
        }
        // Give cancellation cleanup a bound even if the child cannot close.
        // 子プロセスが close できない場合でも、キャンセル時の後始末に時間の上限を設ける。
        // 【補足】中断後 1 秒で SIGKILL、さらに 1 秒待っても close しなければ参照を外して（unref）諦めて reject する。
        if (error?.name === 'AbortError' && !closed) {
          cancellationTimer = setTimeout(() => {
            child.kill('SIGKILL');
            if (closed) return;
            cancellationTimer = setTimeout(() => {
              child.unref();
              child.stdout?.destroy();
              child.stderr?.destroy();
              reject(options.signal?.reason ?? error);
            }, 1000);
          }, 1000);
        }
        // Abort callbacks can precede exit; normally wait before cleanup.
        // 中断のコールバックはプロセス終了より先に来ることがある。通常は後始末の前に待つ。
        // 【補足】queueMicrotask は現在の処理の直後（次のイベントより前）に finish を実行するよう予約する。
        queueMicrotask(finish);
      },
    );
    // 【補足】pid が無い＝起動自体に失敗（ENOENT など）。その場合 close イベントは来ないので、close 済み扱いにする。
    if (child.pid === undefined) {
      closed = true;
    } else {
      child.once('close', () => {
        closed = true;
        finish();
      });
    }
  });
}

/**
 * Parse a page range string into firstPage/lastPage numbers.
 * Supported formats:
 * - "5" → { firstPage: 5, lastPage: 5 }
 * - "1-10" → { firstPage: 1, lastPage: 10 }
 * - "3-" → { firstPage: 3, lastPage: Infinity }
 *
 * Returns null on invalid input (non-numeric, zero, inverted range).
 * Pages are 1-indexed.
 *
 * 日本語
 * ページ範囲の文字列を解析して firstPage/lastPage の数値にする。
 * 対応する形式:
 * - "5" → { firstPage: 5, lastPage: 5 }
 * - "1-10" → { firstPage: 1, lastPage: 10 }
 * - "3-" → { firstPage: 3, lastPage: Infinity }
 *
 * 不正な入力（数値でない、0、逆順の範囲）では null を返す。
 * ページ番号は 1 始まり。
 */
export function parsePDFPageRange(
  pages: string,
): { firstPage: number; lastPage: number } | null {
  const trimmed = pages.trim();
  if (!trimmed) {
    return null;
  }

  // Whole-string match — parseInt() would silently accept tokens like
  // "5abc", "1-2-3", "1.5", or "1x-2" because of its truncation behaviour.
  // Optional whitespace around the hyphen is allowed so "1 - 5" still parses
  // like the old parseInt-based implementation did. A hard ceiling on the
  // parsed integer prevents precision loss past Number.MAX_SAFE_INTEGER from
  // collapsing e.g. "999999999999999998-999999999999999999" into a range of
  // length 1 that would sneak past the 20-page validator in read-file.ts.
  // 文字列全体での一致を要求する — parseInt() は切り捨て動作のため "5abc"、"1-2-3"、"1.5"、"1x-2" のような
  // トークンを黙って受け入れてしまう。ハイフン前後の任意の空白は許可しているので、"1 - 5" は以前の
  // parseInt ベースの実装と同様に解析できる。解析した整数に上限を設けることで、Number.MAX_SAFE_INTEGER を
  // 超えた精度落ちにより、例えば "999999999999999998-999999999999999999" が長さ 1 の範囲に潰れて
  // read-file.ts の 20 ページ検証をすり抜けることを防ぐ。
  const inRange = (n: number): boolean =>
    Number.isFinite(n) && n >= 1 && n <= MAX_PDF_PAGE_NUMBER;

  const openEnded = /^(\d+)\s*-$/.exec(trimmed);
  if (openEnded) {
    const first = Number(openEnded[1]);
    if (!inRange(first)) return null;
    return { firstPage: first, lastPage: Infinity };
  }

  const range = /^(\d+)\s*-\s*(\d+)$/.exec(trimmed);
  if (range) {
    const first = Number(range[1]);
    const last = Number(range[2]);
    if (!inRange(first) || !inRange(last) || last < first) return null;
    return { firstPage: first, lastPage: last };
  }

  const single = /^(\d+)$/.exec(trimmed);
  if (single) {
    const page = Number(single[1]);
    if (!inRange(page)) return null;
    return { firstPage: page, lastPage: page };
  }

  return null;
}

// 【補足】pdftotext の有無のキャッシュ（確定値）と、確認中の Promise のキャッシュ（同時呼び出しの重複排除）。
let pdftotextAvailable: boolean | undefined;
let pdftotextAvailablePromise: Promise<boolean> | undefined;

/**
 * Check whether `pdftotext` (from poppler-utils) is available.
 * The result is cached for the lifetime of the process. The in-flight
 * promise is also cached so N concurrent callers (e.g. @-reading a
 * directory of PDFs) don't each spawn their own probe subprocess.
 *
 * 日本語
 * `pdftotext`（poppler-utils 由来）が利用可能かを確認する。
 * 結果はプロセスの生存期間中キャッシュする。確認中の Promise もキャッシュするので、N 個の同時呼び出し元
 * （例: PDF が入ったディレクトリを @ で読む場合）がそれぞれ確認用のサブプロセスを起動することはない。
 */
export async function isPdftotextAvailable(
  fileHandle?: FileHandle,
  signal?: AbortSignal,
): Promise<boolean> {
  // 【補足】FileHandle 経由の場合はキャッシュを使わず毎回確認する（fd を渡す実行経路そのものが
  // 動くかを確かめる意味があると思われる【推測】）。
  if (fileHandle) {
    const { code } = await execCommand(
      'pdftotext',
      ['-v'],
      { timeout: 5000, signal },
      fileHandle,
    );
    signal?.throwIfAborted();
    return code === 0;
  }
  if (pdftotextAvailable !== undefined) return pdftotextAvailable;
  if (pdftotextAvailablePromise) return pdftotextAvailablePromise;

  pdftotextAvailablePromise = (async () => {
    try {
      const { code } = await execCommand('pdftotext', ['-v'], {
        timeout: 5000,
      });
      // Exit code is the reliable signal. Sandboxes that suppress stderr
      // would have made the old stderr-length check flake to false.
      // 終了コードが信頼できる判定材料である。stderr を抑制するサンドボックスでは、以前の
      // stderr の長さによる判定が不安定に false になっていた。
      return code === 0;
    } catch {
      return false;
    }
  })()
    .then((result) => {
      pdftotextAvailable = result;
      return result;
    })
    .finally(() => {
      // Always clear the in-flight slot so a transient probe failure
      // (e.g. an unexpected throw) doesn't leave the cache permanently
      // pointing at a rejected promise.
      // 確認中スロットは常にクリアし、一時的な確認失敗（例: 想定外の例外）でキャッシュが
      // reject 済みの Promise を指したままにならないようにする。
      pdftotextAvailablePromise = undefined;
    });

  return pdftotextAvailablePromise;
}

/**
 * Reset the pdftotext availability cache. Used by tests only.
 * （pdftotext の利用可否キャッシュをリセットする。テスト専用。）
 */
export function resetPdftotextCache(): void {
  pdftotextAvailable = undefined;
  pdftotextAvailablePromise = undefined;
}

/**
 * Get the number of pages in a PDF using `pdfinfo` (from poppler-utils).
 * Returns null if pdfinfo is not available or page count cannot be determined.
 *
 * 日本語
 * `pdfinfo`（poppler-utils 由来）を使って PDF のページ数を取得する。
 * pdfinfo が使えない、またはページ数を判定できない場合は null を返す。
 * 【補足】中断（AbortError）だけは null に握りつぶさず再送出する。
 */
export async function getPDFPageCount(
  source: string | FileHandle,
  signal?: AbortSignal,
): Promise<number | null> {
  try {
    // 【補足】source が FileHandle なら、子プロセスの fd 3 を指す特殊パス（/proc/self/fd/3 等）を渡す。
    const filePath = typeof source === 'string' ? source : pdfDescriptorPath();
    // `--` separates options from positional args so a filename starting
    // with `-` (e.g. `-opw=foo.pdf`) can't be mistaken for an option by
    // poppler's option parser.
    // `--` でオプションと位置引数を区切り、`-` で始まるファイル名（例: `-opw=foo.pdf`）が poppler の
    // オプション解析器にオプションと誤解されないようにする（引数インジェクション対策）。
    const { stdout, code } = await execCommand(
      'pdfinfo',
      ['--', filePath],
      {
        timeout: 10000,
        signal,
      },
      typeof source === 'string' ? undefined : source,
    );
    signal?.throwIfAborted();
    if (code !== 0) {
      return null;
    }
    const match = /^Pages:\s+(\d+)/m.exec(stdout);
    if (!match) {
      return null;
    }
    const count = parseInt(match[1]!, 10);
    return isNaN(count) ? null : count;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && error.name === 'AbortError') throw error;
    return null;
  }
}

// 【補足】判別可能なユニオン型（discriminated union）。success が true なら text、false なら error を持つ。
// `if (result.success)` で分岐すると TypeScript が自動で型を絞り込む（Java の sealed interface + record に近い）。
export type PDFTextResult =
  | { success: true; text: string }
  | { success: false; error: string };

/**
 * Extract text from a PDF file using `pdftotext`.
 * Outputs to stdout (`-` argument).
 *
 * @param filePath Path to the PDF file
 * @param options Optional page range (1-indexed, inclusive)
 *
 * 日本語
 * `pdftotext` を使って PDF ファイルからテキストを抽出する。
 * 出力先は標準出力（引数 `-`）。
 *
 * @param filePath PDF ファイルのパス（実際の引数名は source で、FileHandle も受け付ける）
 * @param options 任意のページ範囲（1 始まり、両端を含む）と中断シグナル
 * 【補足】失敗は例外ではなく `{ success: false, error }` で返す（中断のみ例外）。error 文字列は fileUtils.ts で
 * `[Cannot extract text from PDF: ...]` 形式の llmContent に埋め込まれてモデルに渡る。
 */
export async function extractPDFText(
  source: string | FileHandle,
  options?: { firstPage?: number; lastPage?: number; signal?: AbortSignal },
): Promise<PDFTextResult> {
  options?.signal?.throwIfAborted();
  const fileHandle = typeof source === 'string' ? undefined : source;
  const filePath = typeof source === 'string' ? source : pdfDescriptorPath();
  const available = await isPdftotextAvailable(fileHandle, options?.signal);
  options?.signal?.throwIfAborted();
  if (!available) {
    return {
      success: false,
      error: PDF_TEXT_EXTRACTION_UNAVAILABLE_MESSAGE,
    };
  }

  const args: string[] = ['-layout'];
  if (options?.firstPage) {
    args.push('-f', String(options.firstPage));
  }
  if (options?.lastPage && options.lastPage !== Infinity) {
    args.push('-l', String(options.lastPage));
  }
  // `--` separates options from positional args so a filename starting
  // with `-` isn't misread as an option by poppler's parser. `-` means
  // "write extracted text to stdout".
  // `--` でオプションと位置引数を区切り、`-` で始まるファイル名が poppler の解析器にオプションと誤読されない
  // ようにする。最後の `-` は「抽出したテキストを標準出力に書く」という意味。
  // 【補足】-layout は元のレイアウト（段組みや表の位置関係）をできるだけ保って出力するオプション。
  args.push('--', filePath, '-');

  try {
    const { stdout, stderr, code, maxBufferExceeded, timedOut } =
      await execCommand(
        'pdftotext',
        args,
        {
          timeout: 30000,
          // Keep the buffer just above MAX_PDF_TEXT_OUTPUT_CHARS — anything
          // past that is going to be truncated anyway, and capping the child
          // prevents unbounded memory use on pathological text-dense PDFs.
          // バッファは MAX_PDF_TEXT_OUTPUT_CHARS を少し上回る程度に留める — それを超える分はどうせ切り詰められるし、
          // 子プロセス側に上限を設けることで、異常にテキスト密度の高い PDF で無制限にメモリを使うのを防ぐ。
          maxBuffer: MAX_PDF_TEXT_OUTPUT_CHARS * 2,
          // Caller cancellation kills the subprocess instead of blocking the
          // tool invocation for up to the 30s timeout.
          // 呼び出し元がキャンセルしたらサブプロセスを kill し、ツール呼び出しを最大 30 秒の
          // タイムアウトまで待たせないようにする。
          signal: options?.signal,
        },
        fileHandle,
      );

    // execCommand reports a signal-killed child as timedOut (killed +
    // SIGTERM); check the caller's abort first so a user cancel is not
    // misreported as a 30s timeout.
    // execCommand はシグナルで kill された子プロセスを timedOut（killed + SIGTERM）と報告するので、先に
    // 呼び出し元の中断を確認し、ユーザーのキャンセルが 30 秒タイムアウトと誤報告されないようにする。
    options?.signal?.throwIfAborted();

    if (timedOut) {
      return {
        success: false,
        error: `pdftotext timed out after 30s. The PDF may be unusually large or complex; try the 'pages' parameter to narrow the range.`,
      };
    }

    // pdftotext produced more than maxBuffer — Node killed the child and
    // delivered the partial stdout. Treat this the same as a post-hoc
    // truncation so large PDFs degrade to a usable prefix instead of a
    // generic execution failure. Require enough stdout to be confident
    // the extraction actually made progress (guards against cases where
    // the buffer overrun was driven by pathological stderr rather than
    // real text output) and still give the password/corrupt detectors a
    // chance to kick in on the partial stderr.
    // pdftotext が maxBuffer を超える出力をした — Node は子プロセスを kill し、途中までの stdout を渡した。
    // これを事後の切り詰めと同じに扱い、大きな PDF が一般的な実行失敗ではなく使える先頭部分に縮退するようにする。
    // 抽出が実際に進んだと確信できるだけの stdout を要求し（バッファ超過がテキスト出力ではなく異常な stderr に
    // よって起きたケースを除外するため）、それでも足りなければ部分的な stderr に対してパスワード保護/破損の
    // 検出処理が働く余地を残す。
    if (
      maxBufferExceeded &&
      Buffer.byteLength(stdout, 'utf8') >= MAX_PDF_TEXT_OUTPUT_CHARS
    ) {
      const wasCharTruncated = stdout.length > MAX_PDF_TEXT_OUTPUT_CHARS;
      const text = wasCharTruncated
        ? stdout.substring(0, MAX_PDF_TEXT_OUTPUT_CHARS)
        : stdout;
      const truncationReason = wasCharTruncated
        ? `at ${MAX_PDF_TEXT_OUTPUT_CHARS} characters`
        : 'after reaching the PDF text buffer limit';
      return {
        success: true,
        text:
          text +
          `\n\n... [text truncated ${truncationReason}. Use the 'pages' parameter to read specific page ranges.]`,
      };
    }

    // 【補足】失敗時は stderr の文言から原因（パスワード保護・破損）を推定し、分かりやすいエラーに変換する。
    if (code !== 0 || maxBufferExceeded) {
      if (/password/i.test(stderr)) {
        return {
          success: false,
          error:
            'PDF is password-protected. Please provide an unprotected version.',
        };
      }
      if (/damaged|corrupt|invalid/i.test(stderr)) {
        return {
          success: false,
          error: 'PDF file is corrupted or invalid.',
        };
      }
      return {
        success: false,
        error: `pdftotext failed: ${stderr || '(no stderr)'}`,
      };
    }

    if (!stdout.trim()) {
      return {
        success: false,
        error:
          'pdftotext produced no text output. The PDF may contain only images.',
      };
    }

    if (stdout.length > MAX_PDF_TEXT_OUTPUT_CHARS) {
      return {
        success: true,
        text:
          stdout.substring(0, MAX_PDF_TEXT_OUTPUT_CHARS) +
          `\n\n... [text truncated at ${MAX_PDF_TEXT_OUTPUT_CHARS} characters. Use the 'pages' parameter to read specific page ranges.]`,
      };
    }

    return { success: true, text: stdout };
  } catch (e: unknown) {
    options?.signal?.throwIfAborted();
    if (e instanceof Error && e.name === 'AbortError') throw e;
    return {
      success: false,
      error: `pdftotext execution failed: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

let pdftoppmAvailable: boolean | undefined;
let pdftoppmAvailablePromise: Promise<boolean> | undefined;

/**
 * Check whether `pdftoppm` (from poppler-utils) is available. Mirrors
 * {@link isPdftotextAvailable}: the result and the in-flight probe promise are
 * cached for the process lifetime so concurrent render callers share one probe.
 *
 * 日本語
 * `pdftoppm`（poppler-utils 由来）が利用可能かを確認する。{@link isPdftotextAvailable} と同じ作り:
 * 結果と確認中の Promise をプロセスの生存期間中キャッシュし、同時にレンダリングする呼び出し元が
 * 1 回の確認を共有するようにする。
 */
export async function isPdftoppmAvailable(
  fileHandle?: FileHandle,
  signal?: AbortSignal,
): Promise<boolean> {
  if (fileHandle) {
    const { code } = await execCommand(
      'pdftoppm',
      ['-v'],
      { timeout: 5000, signal },
      fileHandle,
    );
    signal?.throwIfAborted();
    return code === 0;
  }
  if (pdftoppmAvailable !== undefined) return pdftoppmAvailable;
  if (pdftoppmAvailablePromise) return pdftoppmAvailablePromise;

  pdftoppmAvailablePromise = (async () => {
    try {
      const { code } = await execCommand('pdftoppm', ['-v'], {
        timeout: 5000,
      });
      return code === 0;
    } catch {
      return false;
    }
  })()
    .then((result) => {
      pdftoppmAvailable = result;
      return result;
    })
    .finally(() => {
      pdftoppmAvailablePromise = undefined;
    });

  return pdftoppmAvailablePromise;
}

/**
 * Reset the pdftoppm availability cache. Used by tests only.
 * （pdftoppm の利用可否キャッシュをリセットする。テスト専用。）
 */
export function resetPdftoppmCache(): void {
  pdftoppmAvailable = undefined;
  pdftoppmAvailablePromise = undefined;
}

// 【補足】レンダリングした 1 ページ分の画像。モデルへのマルチモーダル入力（inlineData）として渡される。
export interface PDFRenderedImage {
  /** base64-encoded JPEG data (no `data:` URI prefix). （base64 エンコードした JPEG データ（`data:` URI 接頭辞なし）。） */
  data: string;
  mimeType: string;
}

// 【補足】成功時: images と、合計サイズ上限で後続ページを捨てたか（bytesTruncated）。
// 失敗時: error と、最初のページだけで上限を超えたか（tooLarge）。
export type PDFRenderResult =
  | { success: true; images: PDFRenderedImage[]; bytesTruncated: boolean }
  | { success: false; error: string; tooLarge?: boolean };

/**
 * Compare two pdftoppm output filenames (e.g. "page-1.jpg", "page-10.jpg") by
 * their trailing page number, so page 10 sorts after page 2 regardless of the
 * zero-padding width pdftoppm chooses (which depends on the page count).
 *
 * 日本語
 * pdftoppm が出力した 2 つのファイル名（例: "page-1.jpg"、"page-10.jpg"）を末尾のページ番号で比較する。
 * これにより、pdftoppm が選ぶゼロ埋めの桁数（ページ数によって変わる）に関係なく、
 * 10 ページ目が 2 ページ目より後に並ぶ（単純な文字列ソートだと "10" < "2" になってしまう）。
 */
function comparePdfPageFilenames(a: string, b: string): number {
  const pageNumber = (name: string): number => {
    const match = /(\d+)\.jpg$/i.exec(name);
    return match ? parseInt(match[1]!, 10) : 0;
  };
  return pageNumber(a) - pageNumber(b);
}

/**
 * Render PDF pages to JPEG images using `pdftoppm` (from poppler-utils). Each
 * page becomes one base64 JPEG whose longest edge is capped at
 * {@link PDF_RENDER_SCALE_TO_PX}, giving a bounded token cost per page
 * regardless of text density — the fallback path when text extraction
 * overflows or fails on a vision-capable model.
 *
 * @param filePath Path to the PDF file.
 * @param options Optional 1-indexed inclusive page range. Omit `firstPage` to
 *   render from the start; an `Infinity` `lastPage` renders through the end.
 *
 * 日本語
 * `pdftoppm`（poppler-utils 由来）を使って PDF のページを JPEG 画像にレンダリングする。各ページは
 * 長辺が {@link PDF_RENDER_SCALE_TO_PX} に制限された base64 JPEG 1 枚になり、テキスト密度に関係なく
 * ページあたりのトークンコストが一定範囲に収まる — 画像入力対応モデルで、テキスト抽出があふれたり
 * 失敗したりした場合のフォールバック経路である。
 *
 * @param filePath PDF ファイルのパス（実際の引数名は source で、FileHandle も受け付ける）。
 * @param options 任意のページ範囲（1 始まり、両端を含む）。`firstPage` を省略すると先頭から、
 *   `lastPage` が `Infinity` なら最後までレンダリングする。
 *
 * 【補足】処理の流れ:
 * 1. pdftoppm の有無を確認する。
 * 2. 一時ディレクトリ（pdf-render-XXXX）を作り、そこに page-N.jpg を出力させる。
 * 3. FileHandle モードでは、一時ディレクトリを O_NOFOLLOW で開いて dev/ino を記録し、各操作の前後で
 *    同一ディレクトリのままか（シンボリックリンク等に差し替えられていないか）を検証する（TOCTOU 対策）。
 * 4. 出力ファイルをページ番号順に読み、合計 base64 サイズの上限に達したら打ち切る。
 * 5. finally で一時ディレクトリを必ず削除する。
 */
export async function renderPDFPagesToImages(
  source: string | FileHandle,
  options?: {
    firstPage?: number;
    lastPage?: number;
    signal?: AbortSignal;
    maxTotalBase64Bytes?: number;
  },
): Promise<PDFRenderResult> {
  options?.signal?.throwIfAborted();
  const fileHandle = typeof source === 'string' ? undefined : source;
  const filePath = typeof source === 'string' ? source : pdfDescriptorPath();
  const available = await isPdftoppmAvailable(fileHandle, options?.signal);
  options?.signal?.throwIfAborted();
  if (!available) {
    return { success: false, error: PDF_RENDER_UNAVAILABLE_MESSAGE };
  }

  let tempDir: string | undefined;
  let outputDirectory: FileHandle | undefined;
  let verifyDirectory: (() => Promise<void>) | undefined;
  const removeDescriptorOutput = async (directoryPath: string) => {
    if (!outputDirectory) {
      await rm(directoryPath, { recursive: true, force: true }).catch(() => {});
      return;
    }
    await verifyDirectory?.();
    await rm(directoryPath, { recursive: true, force: true });
  };
  try {
    tempDir = await mkdtemp(join(tmpdir(), 'pdf-render-'));
    if (fileHandle) {
      outputDirectory = await open(
        tempDir,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      const original = await outputDirectory.stat();
      const directoryPath = tempDir;
      verifyDirectory = async () => {
        const current = await lstat(directoryPath);
        if (
          !current.isDirectory() ||
          current.dev !== original.dev ||
          current.ino !== original.ino
        ) {
          throw new Error('PDF output directory identity changed.');
        }
      };
      await verifyDirectory();
    }
    const outputPrefix = join(tempDir, 'page');

    const args: string[] = [
      '-jpeg',
      '-scale-to',
      String(PDF_RENDER_SCALE_TO_PX),
    ];
    if (options?.firstPage) {
      args.push('-f', String(options.firstPage));
    }
    if (options?.lastPage && options.lastPage !== Infinity) {
      args.push('-l', String(options.lastPage));
    }
    // `--` separates options from positional args so a filename starting with
    // `-` isn't misread as an option by poppler's parser.
    // `--` でオプションと位置引数を区切り、`-` で始まるファイル名が poppler の解析器にオプションと誤読されないようにする。
    args.push('--', filePath, outputPrefix);

    const { stderr, code, timedOut } = await execCommand(
      'pdftoppm',
      args,
      {
        timeout: PDF_RENDER_TIMEOUT_MS,
        signal: options?.signal,
      },
      fileHandle,
    );
    options?.signal?.throwIfAborted();
    await verifyDirectory?.();

    if (timedOut) {
      return {
        success: false,
        error: `pdftoppm timed out after ${Math.round(
          PDF_RENDER_TIMEOUT_MS / 1000,
        )}s. The PDF may be unusually large or complex; try the 'pages' parameter to narrow the range.`,
      };
    }

    if (code !== 0) {
      if (/password/i.test(stderr)) {
        return {
          success: false,
          error:
            'PDF is password-protected. Please provide an unprotected version.',
        };
      }
      if (/damaged|corrupt|invalid/i.test(stderr)) {
        return { success: false, error: 'PDF file is corrupted or invalid.' };
      }
      return {
        success: false,
        error: `pdftoppm failed: ${stderr || '(no stderr)'}`,
      };
    }

    // The temp dir is fresh and holds only this call's output, so reading and
    // numerically sorting whatever pdftoppm produced is robust to its
    // zero-padding width.
    // 一時ディレクトリは新規作成でこの呼び出しの出力しか含まないので、pdftoppm が生成したものを読み取って
    // 数値順にソートすれば、ゼロ埋めの桁数に左右されず堅牢である。
    // 【補足】FileHandle モードでは想定外の名前のエントリ（攻撃者が置いたリンク等）があれば即座に失敗させる。
    const names = await readdir(tempDir);
    if (fileHandle && names.some((name) => !/^page-\d+\.jpg$/i.test(name))) {
      throw new Error('PDF renderer produced unexpected output entries.');
    }
    const entries = names
      .filter((name) => name.toLowerCase().endsWith('.jpg'))
      .sort(comparePdfPageFilenames);

    if (entries.length === 0) {
      return {
        success: false,
        error:
          'pdftoppm produced no image output. The PDF may be empty or the page range may be out of bounds.',
      };
    }

    const images: PDFRenderedImage[] = [];
    let totalBytes = 0;
    let bytesTruncated = false;
    for (const name of entries) {
      options?.signal?.throwIfAborted();
      const remaining =
        (options?.maxTotalBase64Bytes ?? PDF_RENDER_MAX_TOTAL_BASE64_BYTES) -
        totalBytes;
      let buffer: Buffer | undefined;
      // 【補足】FileHandle モード: Linux では開いたディレクトリ fd 経由のパス（/proc/self/fd/N/name）で開き、
      // O_NOFOLLOW でシンボリックリンクを辿らず、通常ファイルであることを確認してから読む。
      // maxTotalBase64Bytes 指定時は、読む前にサイズで上限超過を判定して読み込み自体を省く。
      if (outputDirectory) {
        await verifyDirectory?.();
        const outputPath =
          process.platform === 'linux'
            ? `/proc/self/fd/${outputDirectory.fd}/${name}`
            : join(tempDir, name);
        const output = await open(
          outputPath,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const stats = await output.stat();
          if (!stats.isFile())
            throw new Error('PDF page output is not a regular file.');
          buffer =
            options?.maxTotalBase64Bytes !== undefined &&
            base64ByteLength(stats.size) > remaining
              ? undefined
              : await readFileHandleBytes(output, stats.size, options?.signal);
        } finally {
          await output.close();
        }
        await verifyDirectory?.();
      } else {
        buffer =
          options?.maxTotalBase64Bytes === undefined
            ? await readFile(join(tempDir, name), { signal: options?.signal })
            : await readFileWithinBase64Limit(
                join(tempDir, name),
                remaining,
                options.signal,
              );
      }
      options?.signal?.throwIfAborted();
      // Only the legacy ceiling permits an oversized first page.
      // 上限超過の最初のページを許すのは、従来の（既定の）上限の場合だけである。
      // 【補足】呼び出し側が maxTotalBase64Bytes を指定した場合は、最初のページでも超過なら tooLarge で失敗させる。
      // 既定の上限（25MB）の場合は最初のページは必ず含め、2 ページ目以降で超過したら打ち切る（bytesTruncated）。
      if (
        buffer === undefined ||
        ((options?.maxTotalBase64Bytes !== undefined || images.length > 0) &&
          base64ByteLength(buffer.length) > remaining)
      ) {
        if (images.length === 0) {
          return {
            success: false,
            error:
              "The first rendered PDF page exceeds the inline media limit. Use the 'pages' parameter with a smaller page or a smaller document.",
            tooLarge: true,
          };
        }
        bytesTruncated = true;
        break;
      }
      const data = buffer.toString('base64');
      totalBytes += data.length;
      images.push({ data, mimeType: 'image/jpeg' });
    }

    return { success: true, images, bytesTruncated };
  } catch (e: unknown) {
    options?.signal?.throwIfAborted();
    if (e instanceof Error && e.name === 'AbortError') throw e;
    return {
      success: false,
      error: `pdftoppm execution failed: ${
        e instanceof Error ? e.message : String(e)
      }`,
    };
  } finally {
    if (tempDir) {
      if (fileHandle) {
        try {
          await removeDescriptorOutput(tempDir);
        } catch {
          // A cleanup failure must not replace the result already produced.
          // 後始末の失敗で、既に得られた結果を置き換えてはならない。
        } finally {
          await outputDirectory?.close().catch(() => undefined);
        }
      } else {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}
