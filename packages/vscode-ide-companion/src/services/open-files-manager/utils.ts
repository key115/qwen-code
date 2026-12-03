/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as vscode from 'vscode';
import type { File } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: open-files-manager で使う小さな共通ヘルパー群。
// - URI の種類判定（通常ファイル / Notebook ファイル / Notebook のセル）
// - openFiles 配列（最近開いたファイル一覧）の削除・リネーム・アクティブ解除・件数制限
// - 選択テキストの切り詰め、セル URI から親 Notebook URI を逆引き
// 呼び出し元は text-handler.ts / notebook-handler.ts と
// packages/vscode-ide-companion/src/open-files-manager.ts。
// openFiles は呼び出し元が持つ配列で、ここの関数はそれを直接書き換える（戻り値で新しい配列を返さない）。

// 【補足】VS Code の URI はスキーム（scheme）でリソースの種類を表す。'file' はディスク上の実ファイル。
// 'untitled'（未保存）や 'git'（差分表示）などは CLI に渡す意味がないため除外するのに使う。
export function isFileUri(uri: vscode.Uri): boolean {
  return uri.scheme === 'file';
}

export function isNotebookFileUri(uri: vscode.Uri): boolean {
  return uri.scheme === 'file' && uri.path.toLowerCase().endsWith('.ipynb');
}

export function isNotebookCellUri(uri: vscode.Uri): boolean {
  // Notebook cell URIs have the scheme 'vscode-notebook-cell'
  // Notebook のセルの URI はスキームが 'vscode-notebook-cell' になる
  // 【補足】セル自体はディスク上のファイルではないため、親の .ipynb を探す必要がある（下の getNotebookUriFromCellUri）。
  return uri.scheme === 'vscode-notebook-cell';
}

// 【補足】ファイルが閉じられた/削除されたときに一覧から取り除く。
export function removeFile(openFiles: File[], uri: vscode.Uri): void {
  const index = openFiles.findIndex((f) => f.path === uri.fsPath);
  if (index !== -1) {
    openFiles.splice(index, 1);
  }
}

// 【補足】ファイル名変更（rename）時に、一覧中のパスだけ新しいものへ差し替える（順序や状態は維持）。
export function renameFile(
  openFiles: File[],
  oldUri: vscode.Uri,
  newUri: vscode.Uri,
): void {
  const index = openFiles.findIndex((f) => f.path === oldUri.fsPath);
  if (index !== -1) {
    openFiles[index].path = newUri.fsPath;
  }
}

// 【補足】現在アクティブなファイルを非アクティブにし、カーソル位置と選択テキストも消す。
// アクティブなファイルは常に 1 つだけ、という前提を保つため、新しいファイルをアクティブにする前に呼ばれる。
export function deactivateCurrentActiveFile(openFiles: File[]): void {
  const currentActive = openFiles.find((f) => f.isActive);
  if (currentActive) {
    currentActive.isActive = false;
    currentActive.cursor = undefined;
    currentActive.selectedText = undefined;
  }
}

// 【補足】件数上限を超えていたら末尾（最も古いエントリ）を 1 件捨てる。
// 呼び出し元は 1 件ずつ追加するので、1 件の pop で上限内に戻る前提になっている。
export function enforceMaxFiles(openFiles: File[], maxFiles: number): void {
  if (openFiles.length > maxFiles) {
    openFiles.pop();
  }
}

// 【補足】選択テキストが maxLength を超えたら先頭だけ残し、末尾に '... [TRUNCATED]' を付ける。
// 空文字列や undefined は「選択なし」として undefined を返す。
export function truncateSelectedText(
  selectedText: string | undefined,
  maxLength: number,
): string | undefined {
  if (!selectedText) {
    return undefined;
  }
  if (selectedText.length > maxLength) {
    return selectedText.substring(0, maxLength) + '... [TRUNCATED]';
  }
  return selectedText;
}

// 【補足】セルの URI から、そのセルを含む Notebook（.ipynb）の URI を探す。
// VS Code API にはセル URI から親 Notebook を直接引く手段がないため、開いている Notebook エディタの
// セルを 1 つずつ照合する。見つからなければ null（呼び出し元は何もしない）。
// notebook-handler.ts の updateNotebookCellSelection から呼ばれる。
export function getNotebookUriFromCellUri(
  cellUri: vscode.Uri,
): vscode.Uri | null {
  // Most efficient approach: Check if the currently active notebook editor contains this cell
  // 最も効率の良い方法として、まず現在アクティブな Notebook エディタにこのセルが含まれるかを調べる
  const activeNotebookEditor = vscode.window.activeNotebookEditor;
  if (
    activeNotebookEditor &&
    isNotebookFileUri(activeNotebookEditor.notebook.uri)
  ) {
    for (let i = 0; i < activeNotebookEditor.notebook.cellCount; i++) {
      const cell = activeNotebookEditor.notebook.cellAt(i);
      if (cell.document.uri.toString() === cellUri.toString()) {
        return activeNotebookEditor.notebook.uri;
      }
    }
  }

  // If not in the active editor, check all visible notebook editors
  // アクティブなエディタになければ、画面に表示中のすべての Notebook エディタを調べる
  //（アクティブなものは調査済みなのでスキップする）
  for (const editor of vscode.window.visibleNotebookEditors) {
    if (
      editor !== activeNotebookEditor &&
      isNotebookFileUri(editor.notebook.uri)
    ) {
      for (let i = 0; i < editor.notebook.cellCount; i++) {
        const cell = editor.notebook.cellAt(i);
        if (cell.document.uri.toString() === cellUri.toString()) {
          return editor.notebook.uri;
        }
      }
    }
  }
  return null;
}
