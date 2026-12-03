/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - チャット入力テキストからゼロ幅スペース（U+200B。見えない文字）を取り除くユーティリティ。
// - 【推測】入力欄の表示調整（空の入力欄でカーソルやプレースホルダーを保つ等）でゼロ幅スペースが
//   混入し得るため、`/export` などのコマンド判定前に除去しておく。除去しないと、
//   "/export" の直後にゼロ幅スペースが付いた文字列のように、見た目は同じでも文字列比較が一致せず、コマンドとして認識されない。
// - 呼び出し元: packages/vscode-ide-companion/src/services/sessionExportService.ts、
//   webview/handlers/SessionMessageHandler.ts。
export const ZERO_WIDTH_SPACE = '\u200B';

export function stripZeroWidthSpaces(text: string): string {
  return text.replaceAll(ZERO_WIDTH_SPACE, '');
}
