/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /export コマンド（commands/exportCommand.tsx）で会話をテキストファイルに書き出すときの
// ファイル名の生成・正規化を行う。本文のテキスト化は exportRenderer.tsx の renderMessagesToPlainText が担当し、
// ここから再エクスポートしている。
// 既定のファイル名は「タイムスタンプ-最初のユーザー発言から作った文字列.txt」。
// 例: 2026-12-03-142530-fix-the-login-bug.txt
import path from 'node:path';
import type { Message } from '@qwen-code/core';
import { extractFirstUserMessage } from '../../utils/sessionUtils.js';

// 【補足】255 は多くのファイルシステムでのファイル名の最大長。
const MAX_EXPORT_FILENAME_CHARS = 255;
const EXPORT_FILE_EXTENSION = '.txt';

// 【補足】スラッグ（ファイル名用に整形した文字列）を、タイムスタンプ・区切りの "-"・拡張子を含めて
// 255 文字に収まる長さに切り詰め、末尾に残ったハイフンを取り除く。
function truncateExportSlug(
  slug: string,
  timestamp: string,
  extension: string = EXPORT_FILE_EXTENSION,
): string {
  const reserved = timestamp.length + 1 + extension.length;
  const maxSlugLength = Math.max(MAX_EXPORT_FILENAME_CHARS - reserved, 0);
  return slug.slice(0, maxSlugLength).replace(/-+$/u, '');
}

// Re-export the React-based renderer as the primary renderMessagesToPlainText
// React を使ったレンダラーを主となる renderMessagesToPlainText として再エクスポートする。
export { renderMessagesToPlainText } from './exportRenderer.js';

// 【補足】ローカル時刻を「YYYY-MM-DD-HHmmss」形式にする。padStart(2, '0') で 1 桁の値を 0 埋めする。
// getMonth() は 0 始まり（1 月 = 0）なので +1 している点に注意（Java の旧 Calendar と同じ）。
export function formatExportTimestamp(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');
  return `${year}-${month}-${day}-${hours}${minutes}${seconds}`;
}

// 【補足】小文字化し、英数字・空白・ハイフン以外を削除し、空白やハイフンの連続を 1 つのハイフンにまとめ、
// 前後のハイフンを除く。日本語などの非 ASCII 文字はすべて削除されるため、結果が空になることもある。
export function sanitizeExportFilename(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/[\s-]+/g, '-')
    .replace(/^-|-$/g, '');
}

// 【補足】ユーザー指定のファイル名を必ず .txt にそろえる。拡張子がなければ付け、別の拡張子なら .txt に置き換える。
// 空なら 'conversation.txt'。
export function normalizeExportFilename(filename: string): string {
  const trimmed = filename.trim();
  if (!trimmed) {
    return 'conversation.txt';
  }

  const ext = path.extname(trimmed);
  if (!ext) {
    return `${trimmed}.txt`;
  }

  return `${trimmed.slice(0, -ext.length)}.txt`;
}

// 【補足】スラッグが空（最初の発言が日本語だけ等）の場合は「conversation-タイムスタンプ.txt」にする。
// now 引数は既定値付きで、テストでは固定日時を渡して結果を決定的にできる。
export function buildDefaultExportFilename(
  messages: readonly Message[],
  now: Date = new Date(),
): string {
  const firstPrompt = extractFirstUserMessage(messages);
  const timestamp = formatExportTimestamp(now);
  const sanitized = truncateExportSlug(
    sanitizeExportFilename(firstPrompt),
    timestamp,
  );
  if (sanitized) {
    return `${timestamp}-${sanitized}${EXPORT_FILE_EXTENSION}`;
  }
  return `conversation-${timestamp}.txt`;
}
