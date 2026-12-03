/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { BRAND_TEMP_PATH_SLUG } from '../config/brand.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】このファイルの役割: MCP ツールが返すコンテンツの後処理ユーティリティ。
// 1. 音声やバイナリのリソースなど大きなバイナリ（base64）を LLM に直接渡さず、ディスクに保存してパスだけを渡す
// 2. テキストからゼロ幅文字や制御文字を取り除く（サニタイズ）
// 主な呼び出し元は mcp/tools/mcp-tool.ts（ツール結果を LLM 向けの Part に変換する処理）と
// codemode/contracts.ts。

/**
 * Directory for persisted MCP binary content. Callers pass the session-scoped
 * spill dir; the tmpdir fallback only serves contexts without a session.
 *
 * 日本語
 * 永続化した MCP バイナリコンテンツの保存先ディレクトリ。呼び出し側はセッション単位の退避先
 * ディレクトリ（spill dir）を渡す。OS の一時ディレクトリ（tmpdir）へのフォールバックは、
 * セッションを持たない文脈のためだけにある。
 * 【補足】`recursive: true` は親ディレクトリもまとめて作成し、既に存在してもエラーにしない（mkdir -p 相当）。
 */
function ensureBlobDir(baseDir?: string): string {
  const dir = baseDir ?? path.join(os.tmpdir(), `${BRAND_TEMP_PATH_SLUG}-mcp-blobs`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Persist oversized binary data to disk and return a reference path.
 * Returns the file path where the data was saved.
 *
 * 日本語
 * サイズの大きいバイナリデータをディスクに保存し、参照用のパスを返す。
 * 戻り値はデータを保存したファイルのパス。
 *
 * 【補足】ファイル名は「ツール名（英数字・_・- 以外は _ に置換）_ データの SHA-256 先頭 16 桁 + 拡張子」。
 * 内容のハッシュを使うので、同じデータは同じファイル名になり重複保存されない（上書きされる）。
 * data は base64 文字列で、Buffer.from(data, 'base64') でバイト列に戻してから書き込む。
 * 書き込み失敗時はログに警告を出したうえで例外を呼び出し元へ再送出する。
 */
export function persistBinaryData(
  data: string,
  mimeType: string,
  toolName: string,
  baseDir?: string,
): string {
  const extension = mimeTypeToExtension(mimeType);
  const hash = crypto
    .createHash('sha256')
    .update(data)
    .digest('hex')
    .slice(0, 16);
  const filename = `${toolName.replace(/[^a-zA-Z0-9_-]/g, '_')}_${hash}${extension}`;
  const filePath = path.join(ensureBlobDir(baseDir), filename);

  try {
    const buffer = Buffer.from(data, 'base64');
    fs.writeFileSync(filePath, buffer);
    runLogger.debug(
      `Persisted MCP binary data to disk: ${filePath} (${buffer.length} bytes)`,
    );
    return filePath;
  } catch (error) {
    runLogger.warn(`Failed to persist MCP binary data: ${error}`);
    throw error;
  }
}

/**
 * Get the approximate decoded size in bytes from a base64 string.
 *
 * 日本語
 * base64 文字列をデコードしたときのおおよそのバイト数を求める（実際にデコードはしない）。
 */
export function getBase64DecodedSize(base64: string): number {
  // base64 encodes 3 bytes into 4 characters
  // Padding '=' reduces effective data
  // （base64 は 3 バイトを 4 文字で表す。末尾のパディング '=' の分だけ実データは少なくなる）
  const padding = (base64.match(/=+$/) || [''])[0].length;
  return Math.floor((base64.length * 3) / 4) - padding;
}

/**
 * Map common MIME types to file extensions.
 *
 * 日本語
 * よく使われる MIME タイプをファイル拡張子に対応付ける（未知のものは '.bin'）。
 */
function mimeTypeToExtension(mimeType: string): string {
  const map: Record<string, string> = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/svg+xml': '.svg',
    'image/bmp': '.bmp',
    'audio/mpeg': '.mp3',
    'audio/wav': '.wav',
    'audio/ogg': '.ogg',
    'application/pdf': '.pdf',
    'application/octet-stream': '.bin',
  };
  return map[mimeType] || '.bin';
}

// ----- Unicode Sanitization -----
// （----- Unicode のサニタイズ -----）

/**
 * Regex matching problematic Unicode characters that should be stripped
 * from MCP text content:
 * - Zero-width space (U+200B)
 * - Zero-width non-joiner (U+200C)
 * - Zero-width joiner (U+200D)
 * - Left-to-right mark (U+200E)
 * - Right-to-left mark (U+200F)
 * - Zero-width no-break space / BOM (U+FEFF)
 * - Word joiner (U+2060)
 * - Invisible separator (U+2063)
 * - Various control characters (C0 set, except \t\n\r)
 *
 * 日本語
 * MCP のテキストコンテンツから取り除くべき、問題を起こしやすい Unicode 文字にマッチする正規表現:
 * ゼロ幅スペース（U+200B）、ゼロ幅非接合子（U+200C）、ゼロ幅接合子（U+200D）、
 * 左から右マーク（U+200E）、右から左マーク（U+200F）、ゼロ幅ノーブレークスペース/BOM（U+FEFF）、
 * 単語結合子（U+2060）、不可視区切り文字（U+2063）、各種制御文字（C0 制御文字。ただしタブ・改行・CR は除く）。
 *
 * 【補足】目に見えない文字は、悪意ある MCP サーバーが LLM への隠し指示（プロンプトインジェクション）を
 * 紛れ込ませたり、表示を崩したりするのに使われうるため除去する。
 */
const PROBLEMATIC_UNICODE_RE =
  // eslint-disable-next-line no-control-regex, no-misleading-character-class
  /[\u200B\u200C\u200D\u200E\u200F\uFEFF\u2060\u2063]|[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

/**
 * Sanitize text content from MCP responses by removing problematic
 * zero-width and control characters that can cause issues with model
 * processing or display.
 *
 * 日本語
 * MCP の応答に含まれるテキストから、モデルの処理や表示で問題を起こしうるゼロ幅文字・制御文字を取り除く。
 */
export function sanitizeUnicode(text: string): string {
  return text.replace(PROBLEMATIC_UNICODE_RE, '');
}
