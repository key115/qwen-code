/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { isUtf8 } from 'node:buffer';
import { execSync } from 'node:child_process';
import os from 'node:os';
import { detect as chardetDetect } from 'chardet';
import { createDebugLogger } from './debugLogger.js';

// 【補足】このファイルの役割: シェルコマンドの出力バイト列をどの文字エンコーディングでデコードすべきかを判定する。
// 日本語 Windows（CP932 = Shift_JIS）などで、コマンド出力が UTF-8 でない場合の文字化けを防ぐのが目的。
// 主な呼び出し元: packages/core/src/services/shellExecutionService.ts（コマンド出力のデコード時に
// getCachedEncodingForBuffer() を呼ぶ）、packages/core/src/services/fileSystemService.ts（getSystemEncoding() を
// 自前でキャッシュして呼ぶ）。判定結果は TextDecoder に渡されるラベル文字列（'utf-8', 'shift_jis' 等）。

const debugLogger = createDebugLogger('ENCODING');

/**
 * Returns the encoding label unchanged when `new TextDecoder(label)`
 * accepts it, otherwise null. Guards against handing undecodable labels
 * (e.g. the Unix locale "C", or code pages without a WHATWG equivalent
 * like cp437) to consumers that call `new TextDecoder(...)` unguarded.
 *
 * 日本語
 * `new TextDecoder(label)` が受け付けるラベルならそのまま返し、そうでなければ null を返す。
 * デコードできないラベル（例: Unix のロケール "C" や、cp437 のように WHATWG 標準に対応するものがない
 * コードページ）を、例外処理なしで `new TextDecoder(...)` を呼ぶ利用側に渡してしまうのを防ぐ。
 */
function toDecodableLabel(label: string): string | null {
  try {
    new TextDecoder(label);
    return label;
  } catch {
    return null;
  }
}

// Cache for system encoding to avoid repeated detection
// Use undefined to indicate "not yet checked" vs null meaning "checked but failed"
//
// 日本語
// システムエンコーディングを何度も検出しないためのキャッシュ。
// undefined は「まだ確認していない」、null は「確認したが検出に失敗した」を表す。
// 【補足】Windows では chcp コマンドを子プロセスで実行するため、毎回呼ぶと遅い。プロセス内で 1 度だけ検出する。
let cachedSystemEncoding: string | null | undefined = undefined;

/**
 * Reset the encoding cache - useful for testing
 *
 * 日本語
 * エンコーディングのキャッシュをリセットする（テストで便利）。
 */
export function resetEncodingCache(): void {
  cachedSystemEncoding = undefined;
}

/**
 * Detects the encoding of a buffer.
 *
 * Strategy: try UTF-8 first, then a non-UTF-8 system encoding, then chardet.
 * UTF-8 is tried first because modern developer tools, PowerShell Core,
 * git, node, and most CLI tools output UTF-8. Legacy codepage bytes
 * (0x80-0xFF) rarely form valid multi-byte UTF-8 sequences by accident.
 *
 * For bytes that are not valid UTF-8, a non-UTF-8 system code page is
 * authoritative for console output and is consulted before chardet:
 * chardet misclassifies legacy code pages (e.g. CP-866 Cyrillic is
 * detected as windows-1252 or KOI8-R). When the system encoding is UTF-8
 * or unknown, chardet statistical detection remains the fallback.
 *
 * This function should be called on the **complete** output buffer
 * (after the command finishes), not on individual streaming chunks,
 * to avoid misdetection when early chunks are ASCII-only.
 *
 * 日本語
 * バッファのエンコーディングを判定する。
 *
 * 方針: まず UTF-8、次に UTF-8 以外のシステムエンコーディング、最後に chardet を試す。
 * 最近の開発ツール、PowerShell Core、git、node、および大半の CLI ツールは UTF-8 で出力するため
 * UTF-8 を最初に試す。レガシーなコードページのバイト（0x80〜0xFF）が偶然に正しい UTF-8 の
 * マルチバイト列になることはめったにない。
 *
 * 正しい UTF-8 でないバイト列については、UTF-8 以外のシステムコードページがコンソール出力に対して
 * 信頼できる情報源なので、chardet より先に参照する。chardet はレガシーなコードページを誤判定する
 * （例: CP-866 のキリル文字が windows-1252 や KOI8-R と判定される）。システムエンコーディングが
 * UTF-8 または不明な場合は、chardet による統計的判定がフォールバックとして残る。
 *
 * この関数は個々のストリーミングチャンクではなく、（コマンド終了後の）**完全な**出力バッファに対して
 * 呼ぶこと。先頭のチャンクが ASCII のみだと誤判定する恐れがあるため。
 *
 * @param buffer A buffer to analyze for encoding detection.（エンコーディング判定の対象となるバッファ）
 *
 * 【補足】名前に "Cached" とあるのは、システムエンコーディングの検出結果をキャッシュするため。
 * 判定順: isUtf8 → システム（UTF-8 以外なら採用）→ chardet → システム（UTF-8 の場合）→ 'utf-8'。
 */
export function getCachedEncodingForBuffer(buffer: Buffer): string {
  if (isUtf8(buffer)) {
    return 'utf-8';
  }

  // Buffer is not valid UTF-8 — a non-UTF-8 system code page is
  // authoritative for console output; consult it before chardet.
  // バッファは正しい UTF-8 ではない。UTF-8 以外のシステムコードページはコンソール出力に対して
  // 信頼できるので、chardet より先に参照する。
  if (cachedSystemEncoding === undefined) {
    cachedSystemEncoding = getSystemEncoding();
  }
  if (cachedSystemEncoding && cachedSystemEncoding !== 'utf-8') {
    return cachedSystemEncoding;
  }

  // UTF-8 locale or unknown system encoding — try chardet
  // UTF-8 ロケール、またはシステムエンコーディング不明の場合は chardet を試す
  const detected = detectEncodingFromBuffer(buffer);
  if (detected) {
    return detected;
  }

  if (cachedSystemEncoding) {
    return cachedSystemEncoding;
  }

  // Last resort
  // 最終手段として utf-8 を返す
  return 'utf-8';
}

/**
 * Detects the system encoding based on the platform.
 * For Windows, it uses the 'chcp' command to get the current code page.
 * For Unix-like systems, it checks environment variables like LC_ALL, LC_CTYPE, and LANG.
 * If those are not set, it tries to run 'locale charmap' to get the encoding.
 * If detection fails, it returns null.
 * @returns The system encoding as a string, or null if detection fails.
 *
 * 日本語
 * プラットフォームに応じてシステムのエンコーディングを検出する。
 * Windows では 'chcp' コマンドで現在のコードページを取得する。
 * Unix 系では LC_ALL、LC_CTYPE、LANG などの環境変数を確認する。
 * それらが未設定なら 'locale charmap' を実行してエンコーディングを取得する。
 * 検出に失敗した場合は null を返す。
 * 戻り値: システムエンコーディングの文字列。検出失敗時は null。
 *
 * 【補足】execSync は子プロセスを同期実行する（終了までイベントループをブロックする）。
 * キャッシュ経由で 1 回しか呼ばれない前提なので許容されている。
 */
export function getSystemEncoding(): string | null {
  // Windows
  // Windows の場合
  if (os.platform() === 'win32') {
    try {
      const output = execSync('chcp', { encoding: 'utf8' });
      // 【補足】chcp の出力例: "Active code page: 932"（日本語環境では「現在のコード ページ: 932」）。
      // コロンの後の数字を取り出す。
      const match = output.match(/:\s*(\d+)/);
      if (match) {
        const codePage = parseInt(match[1], 10);
        if (!isNaN(codePage)) {
          return windowsCodePageToEncoding(codePage);
        }
      }
      // Only warn if we can't parse the output format, not if windowsCodePageToEncoding fails
      // 警告するのは出力形式を解析できなかった場合のみ。windowsCodePageToEncoding が失敗した場合は警告しない
      throw new Error(
        `Unable to parse Windows code page from 'chcp' output "${output.trim()}". `,
      );
    } catch (error) {
      debugLogger.warn(
        `Failed to get Windows code page using 'chcp' command: ${error instanceof Error ? error.message : String(error)}. ` +
          `Will attempt to detect encoding from command output instead.`,
      );
    }
    return null;
  }

  // Unix-like
  // Use environment variables LC_ALL, LC_CTYPE, and LANG to determine the
  // system encoding. However, these environment variables might not always
  // be set or accurate. Handle cases where none of these variables are set.
  //
  // 日本語
  // Unix 系の場合
  // 環境変数 LC_ALL、LC_CTYPE、LANG でシステムエンコーディングを判断する。ただしこれらは常に
  // 設定されているとも正確とも限らないので、どれも設定されていない場合にも対処する。
  // 【補足】`||` は空文字も偽として扱うため、空文字の変数は飛ばして次を見る（`??` との違い）。
  const env = process.env;
  let locale = env['LC_ALL'] || env['LC_CTYPE'] || env['LANG'] || '';

  // Fallback to querying the system directly when environment variables are missing
  // 環境変数が無い場合は、システムに直接問い合わせるフォールバックを行う
  if (!locale) {
    try {
      locale = execSync('locale charmap', { encoding: 'utf8' })
        .toString()
        .trim();
    } catch (_e) {
      debugLogger.warn('Failed to get locale charmap.');
      return null;
    }
  }

  const match = locale.match(/\.(.+)/); // e.g., "en_US.UTF-8" （例: "en_US.UTF-8" の "." 以降を取り出す）
  if (match && match[1]) {
    return toDecodableLabel(match[1].toLowerCase());
  }

  // Handle cases where locale charmap returns just the encoding name (e.g., "UTF-8")
  // locale charmap がエンコーディング名だけ（例: "UTF-8"）を返す場合に対処する
  if (locale && !locale.includes('.')) {
    return toDecodableLabel(locale.toLowerCase());
  }

  return null;
}

/**
 * Converts a Windows code page number to a corresponding encoding name.
 * @param cp The Windows code page number (e.g., 437, 850, etc.)
 * @returns The corresponding encoding name as a string, or null if no mapping exists.
 *
 * 日本語
 * Windows のコードページ番号を対応するエンコーディング名に変換する。
 * cp: Windows のコードページ番号（例: 437、850 など）
 * 戻り値: 対応するエンコーディング名。対応が無ければ null。
 */

export function windowsCodePageToEncoding(cp: number): string | null {
  // Most common mappings; extend as needed
  // よく使われる対応のみ。必要に応じて追加する（【補足】932 = 日本語 Shift_JIS、65001 = UTF-8）
  // 【補足】`{ [key: number]: string }` はインデックスシグネチャ（数値キー → 文字列の辞書型）。
  const map: { [key: number]: string } = {
    437: 'cp437',
    850: 'cp850',
    852: 'cp852',
    866: 'ibm866',
    874: 'windows-874',
    932: 'shift_jis',
    936: 'gbk',
    949: 'euc-kr',
    950: 'big5',
    1200: 'utf-16le',
    1201: 'utf-16be',
    1250: 'windows-1250',
    1251: 'windows-1251',
    1252: 'windows-1252',
    1253: 'windows-1253',
    1254: 'windows-1254',
    1255: 'windows-1255',
    1256: 'windows-1256',
    1257: 'windows-1257',
    1258: 'windows-1258',
    65001: 'utf-8',
  };

  if (map[cp]) {
    const label = toDecodableLabel(map[cp]);
    if (!label) {
      // e.g. DOS code pages 437/850/852 have no WHATWG equivalent, so
      // `new TextDecoder('cp437')` etc. throw RangeError. Return null:
      // callers then fall back to chardet/UTF-8. Proper support would
      // require iconv-lite — tracked separately.
      //
      // 日本語
      // 例えば DOS のコードページ 437/850/852 には WHATWG 標準の対応が無いため、
      // `new TextDecoder('cp437')` などは RangeError を投げる。null を返し、呼び出し側は
      // chardet や UTF-8 にフォールバックする。正しく対応するには iconv-lite が必要（別途追跡中）。
      debugLogger.warn(
        `Windows code page ${cp} maps to "${map[cp]}", which is not supported by TextDecoder; falling back to content detection.`,
      );
    }
    return label;
  }

  debugLogger.warn(`Unable to determine encoding for windows code page ${cp}.`);
  return null; // Return null if no mapping found （対応が見つからなければ null を返す）
}

/**
 * Attempts to detect the encoding of a non-UTF-8 buffer using chardet
 * statistical analysis. Returns null when chardet cannot determine the
 * encoding (e.g. the buffer is too small or ambiguous).
 *
 * Callers that need a guaranteed result should provide their own fallback
 * (e.g. {@link getCachedEncodingForBuffer} falls back to the system codepage).
 *
 * @param buffer The buffer to analyze for encoding.
 * @return The detected encoding as a lowercase string, or null if detection fails.
 *
 * 日本語
 * UTF-8 ではないバッファのエンコーディングを、chardet の統計的解析で判定しようとする。
 * chardet が判定できない場合（例: バッファが小さすぎる、曖昧である）は null を返す。
 *
 * 必ず結果が必要な呼び出し側は、独自のフォールバックを用意すること
 * （例: {@link getCachedEncodingForBuffer} はシステムコードページにフォールバックする）。
 *
 * buffer: エンコーディング判定の対象となるバッファ
 * 戻り値: 判定されたエンコーディング（小文字）。判定失敗時は null。
 */
export function detectEncodingFromBuffer(buffer: Buffer): string | null {
  // Try chardet statistical detection first — works well for larger files
  // まず chardet の統計的判定を試す（大きめのファイルでよく機能する）
  try {
    const detected = chardetDetect(buffer);
    if (detected && typeof detected === 'string') {
      return detected.toLowerCase();
    }
  } catch (error) {
    debugLogger.warn('Failed to detect encoding with chardet:', error);
  }

  return null;
}
