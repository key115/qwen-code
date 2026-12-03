/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - チャット入力欄で `/export html|md|json|jsonl` と打ったときに、現在のセッション（会話履歴）を
//   ファイルへ書き出す処理を担う。
// - 呼び出し元: packages/vscode-ide-companion/src/webview/handlers/SessionMessageHandler.ts
//   （parseExportSlashCommand() でコマンドを判定し、exportSessionToFile() で保存する）。
// - 変換処理そのものは CLI パッケージの `@qwen-code/qwen-code/export`（CLI の /export と同じ実装）を再利用し、
//   この拡張は「セッション読み込み → 変換 → VS Code の保存ダイアログ → 書き込み」だけを行う。
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { SessionService, type Config } from '@qwen-code/qwen-code-core';
import {
  collectSessionData,
  generateExportFilename,
  normalizeSessionData,
  toHtml,
  toJson,
  toJsonl,
  toMarkdown,
} from '@qwen-code/qwen-code/export';
import {
  EXPORT_SESSION_FORMATS,
  getExportSubcommandRequiredMessage,
  isSessionExportFormat,
  type SessionExportFormat,
} from '../utils/exportSlashCommand.js';
import { stripZeroWidthSpaces } from '../utils/inputPlaceholder.js';

export { EXPORT_SESSION_FORMATS as SESSION_EXPORT_FORMATS };
export type { SessionExportFormat } from '../utils/exportSlashCommand.js';

export interface SessionExportResult {
  filename: string;
  uri: vscode.Uri;
}

// 【補足】エクスポート関数は core の Config オブジェクトを要求するが、実際に参照するのは
// getChannel()（【推測】出力のメタデータに使う呼び出し元チャネル名）と getToolRegistry() 程度なので、必要なメソッドだけを持つ
// 最小のスタブを作り `as unknown as Config` で型を合わせている（Java でいう部分モックに近い）。
// 本物の Config を作るには CLI 全体の設定読み込みが必要になり、拡張側では重すぎるため。
const EXPORT_CONFIG = {
  getChannel: () => 'vscode-companion',
  getToolRegistry: () => undefined,
} as unknown as Config;

// 【補足】入力テキストが `/export <形式>` かどうかを判定する。
// - `/export` 以外（他のスラッシュコマンドや通常の文章）→ null（呼び出し側は通常どおり CLI に送信）
// - `/export` だが形式なし → 「サブコマンドが必要」エラーを throw
// - `/export html` など正しい形式 → 小文字化した形式名を返す
// - 未対応の形式や余計な引数がある → エラーを throw
// 入力欄のプレースホルダー由来のゼロ幅スペースを先に取り除いてから判定する。
export function parseExportSlashCommand(
  text: string,
): SessionExportFormat | null {
  const trimmed = stripZeroWidthSpaces(text).trim();
  if (!trimmed.startsWith('/')) {
    return null;
  }

  const parts = trimmed.split(/\s+/).filter(Boolean);
  const [command, format, ...rest] = parts;
  if (command !== '/export') {
    return null;
  }

  if (!format) {
    throw new Error(getExportSubcommandRequiredMessage());
  }

  const normalizedFormat = format.toLowerCase();
  if (rest.length === 0 && isSessionExportFormat(normalizedFormat)) {
    return normalizedFormat;
  }

  throw new Error(
    'Unsupported /export format. Use /export html, /export md, /export json, or /export jsonl.',
  );
}

function renderExportContent(
  format: SessionExportFormat,
  normalizedData: Awaited<ReturnType<typeof normalizeSessionData>>,
  records: readonly unknown[],
): string {
  switch (format) {
    case 'html':
      return toHtml(normalizedData, records);
    case 'md':
      return toMarkdown(normalizedData);
    case 'json':
      return toJson(normalizedData);
    case 'jsonl':
      return toJsonl(normalizedData);
    default: {
      // 【補足】網羅性チェック（exhaustiveness check）。全ケースを処理していれば format はここで never 型になる。
      // 形式を追加して case を書き忘れると、この代入がコンパイルエラーになって気付ける。
      const unreachableFormat: never = format;
      throw new Error(`Unsupported export format: ${unreachableFormat}`);
    }
  }
}

/**
 * Export session to file via a native Save dialog.
 * Returns null if the user cancels the dialog.
 *
 * 日本語
 * OS ネイティブの「名前を付けて保存」ダイアログを通じてセッションをファイルへエクスポートする。
 * ユーザーがダイアログをキャンセルした場合は null を返す。
 * 【補足】処理手順:
 * 1. SessionService でディスク上のセッション記録（cwd に対応するプロジェクトのもの）を読み込む
 * 2. collectSessionData → normalizeSessionData で出力用の共通データ構造に変換
 * 3. 指定形式の文字列に変換（renderExportContent）
 * 4. 保存ダイアログを表示し、選ばれたパスへ UTF-8 で書き込む
 *
 * @param options.sessionId - The session to export（エクスポート対象のセッション ID）
 * @param options.cwd - Working directory used as default save location（作業ディレクトリ。保存先の既定値にも使う）
 * @param options.format - Target format (html, md, json, jsonl)（出力形式）
 * @returns Export result with filename and URI, or null if cancelled（ファイル名と URI。キャンセル時は null）
 */
export async function exportSessionToFile(options: {
  sessionId: string;
  cwd: string;
  format: SessionExportFormat;
}): Promise<SessionExportResult | null> {
  const { cwd, format, sessionId } = options;
  const sessionService = new SessionService(cwd);
  const sessionData = await sessionService.loadSession(sessionId);

  if (!sessionData) {
    throw new Error('No active session found to export.');
  }

  const exportData = await collectSessionData(
    sessionData.conversation,
    EXPORT_CONFIG,
  );
  const normalizedData = normalizeSessionData(
    exportData,
    sessionData.conversation.messages,
    EXPORT_CONFIG,
  );
  const content = renderExportContent(
    format,
    normalizedData,
    sessionData.conversation.messages,
  );
  const defaultFilename = generateExportFilename(format);

  // Show native Save dialog so users can choose destination and filename
  // ネイティブの保存ダイアログを表示し、ユーザーが保存先とファイル名を選べるようにする
  // 【補足】filterMap はダイアログの「ファイルの種類」欄に出す表示名と拡張子の対応。
  const filterMap: Record<SessionExportFormat, Record<string, string[]>> = {
    html: { HTML: ['html'] },
    md: { Markdown: ['md'] },
    json: { JSON: ['json'] },
    jsonl: { 'JSON Lines': ['jsonl'] },
  };

  const saveUri = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(path.join(cwd, defaultFilename)),
    filters: filterMap[format],
    title: `Export Session as ${format.toUpperCase()}`,
  });

  if (!saveUri) {
    // User cancelled the save dialog
    // ユーザーが保存ダイアログをキャンセルした
    return null;
  }

  await fs.writeFile(saveUri.fsPath, content, 'utf-8');

  return {
    filename: path.basename(saveUri.fsPath),
    uri: saveUri,
  };
}
