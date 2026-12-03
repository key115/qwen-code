/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: webview 関連の小さな文字列ユーティリティ（ファイル名抽出と HTML エスケープ）。
// 主な呼び出し元: webview/providers/WebViewProvider.ts と webview/handlers/FileMessageHandler.ts
// （getFileName でアクティブエディタのファイル名を webview に送る）、
// webview/providers/WebViewContent.ts（escapeHtml で webview の HTML に埋め込む URI 等をエスケープ）。

/**
 * Extract filename from full path
 * @param fsPath Full path of the file（ファイルのフルパス）
 * @returns Filename (without path)（ディレクトリ部分を除いたファイル名）
 *
 * 日本語
 * フルパスからファイル名を取り出す。
 * 【補足】Node.js の path モジュールを使わずに自前実装しているのは、webview（ブラウザ環境）側からも
 * 使えるようにするためと思われる【推測】。'/' と '\\' の両方を区切りとして扱うので Windows パスにも対応する。
 */
export function getFileName(fsPath: string): string {
  // Use path.basename logic: find the part after the last path separator
  // path.basename と同じ考え方: 最後のパス区切り文字より後ろの部分を取り出す
  const lastSlash = Math.max(fsPath.lastIndexOf('/'), fsPath.lastIndexOf('\\'));
  return lastSlash >= 0 ? fsPath.substring(lastSlash + 1) : fsPath;
}

/**
 * HTML escape function to prevent XSS attacks
 * Convert special characters to HTML entities
 * @param text Text to escape（エスケープ対象の文字列）
 * @returns Escaped text（エスケープ後の文字列）
 *
 * 日本語
 * XSS（クロスサイトスクリプティング）攻撃を防ぐための HTML エスケープ関数。
 * 特殊文字（& < > " '）を HTML 実体参照（entity）に変換する。
 * 【補足】'&' を最初に置換しているのが重要。後から置換すると、先に生成した '&lt;' などの '&' まで
 * '&amp;' に二重変換されてしまう。属性値に埋め込まれても安全なように引用符もエスケープしている。
 */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
