/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import * as vscode from 'vscode';

// 【補足】このファイルの役割:
// - エージェントが返すファイルパス（相対パスの場合がある）を、VS Code のワークスペース基準の絶対パスに直す。
// - 呼び出し元: packages/vscode-ide-companion/src/diff-manager.ts、webview/handlers/FileMessageHandler.ts、
//   commands/index.ts（ファイルを開く・差分を表示するときなど）。

// 【補足】POSIX（/home/...）でも Windows（C:\...）でも絶対パスでなければ true。
// 実行中の OS に関係なく両方の形式で判定するのは、エージェント側と拡張側で OS 表記が異なる場合に備えるため（【推測】）。
export function shouldResolveAgainstWorkspace(filePath: string): boolean {
  return !path.posix.isAbsolute(filePath) && !path.win32.isAbsolute(filePath);
}

/**
 * Resolve a workspace-relative path against the first workspace folder.
 * Absolute paths are returned unchanged, and so are relative paths in a window
 * with no folder open, since there is nothing to resolve them against.
 *
 * 日本語
 * ワークスペース相対のパスを、最初のワークスペースフォルダーを基準に解決する。
 * 絶対パスはそのまま返す。フォルダーを開いていないウィンドウでの相対パスも、基準にするものが
 * 無いのでそのまま返す。
 * 【補足】マルチルートワークスペースでも先頭のフォルダーだけを基準にする点に注意。
 */
export function resolveWorkspacePath(filePath: string): string {
  if (!shouldResolveAgainstWorkspace(filePath)) {
    return filePath;
  }
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  if (!workspaceFolder) {
    return filePath;
  }
  return vscode.Uri.joinPath(workspaceFolder.uri, filePath).fsPath;
}
