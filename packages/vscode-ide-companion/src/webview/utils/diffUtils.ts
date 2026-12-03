/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Shared utilities for handling diff operations in the webview
 */

// 日本語
// webview 内で差分（diff）表示を扱うための共有ユーティリティ。
// 【補足】このファイルの役割: webview（React 側）から拡張ホスト側へ postMessage でメッセージを送り、
// VS Code の差分エディタや一時ファイルを開いてもらう。webview はサンドボックス化されたブラウザ環境なので
// VS Code API を直接呼べず、必ずメッセージ経由で拡張ホストに依頼する必要がある。
// 受信側は webview/handlers/FileMessageHandler.ts（'openDiff' / 'createAndOpenTempFile' を処理）。
// 【推測】現時点でこのファイルの関数を import している箇所はリポジトリ内に見当たらない。

import type { VSCodeAPI } from '../hooks/useVSCode.js';

/**
 * Handle opening a diff view for a file
 * @param vscode Webview API instance
 * @param path File path
 * @param oldText Original content (left side)
 * @param newText New content (right side)
 *
 * 日本語
 * ファイルの差分ビューを開く。
 * vscode は webview の API インスタンス、path はファイルパス、oldText は元の内容（左側）、
 * newText は新しい内容（右側）。
 * 【補足】path が無ければ何もしない。oldText が null/undefined（新規ファイル作成など）の場合は空文字として送る。
 */
export const handleOpenDiff = (
  vscode: VSCodeAPI,
  path: string | undefined,
  oldText: string | null | undefined,
  newText: string | undefined,
): void => {
  if (path) {
    vscode.postMessage({
      type: 'openDiff',
      data: { path, oldText: oldText || '', newText: newText || '' },
    });
  }
};

/**
 * Creates a temporary readonly file with the given content and opens it in VS Code
 * @param content The content to write to the temporary file
 * @param fileName File name (will be auto-generated with timestamp)
 *
 * 日本語
 * 指定した内容で読み取り専用の一時ファイルを作り、VS Code で開く。
 * content は一時ファイルに書き込む内容、fileName はファイル名（タイムスタンプ付きで自動生成される）。
 * 【補足】実際のファイル作成は受信側（拡張ホスト）が行う。省略時の fileName は 'temp'。
 */
export const createAndOpenTempFile = (
  vscode: VSCodeAPI,
  content: string,
  fileName: string = 'temp',
): void => {
  vscode.postMessage({
    type: 'createAndOpenTempFile',
    data: {
      content,
      fileName,
    },
  });
};
