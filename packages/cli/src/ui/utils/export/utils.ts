/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エクスポート機能の小さな共通ユーティリティ。
// 現在はエクスポートファイル名の生成のみ。呼び出し元:
// packages/cli/src/ui/commands/exportCommand.ts、packages/cli/src/serve/server/session-export.ts、
// packages/vscode-ide-companion/src/services/sessionExportService.ts。

/**
 * Generates a filename with timestamp for export files.
 *
 * 日本語
 * エクスポートファイル用に、タイムスタンプ付きのファイル名を生成する。
 * 【補足】例: extension='md' → `qwen-code-export-2025-01-02T03-04-05-678Z.md`。
 * ISO 文字列の `:` と `.` は Windows 等のファイル名で使えない/紛らわしいため `-` に置換している。
 */
export function generateExportFilename(extension: string): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  return `qwen-code-export-${timestamp}.${extension}`;
}
