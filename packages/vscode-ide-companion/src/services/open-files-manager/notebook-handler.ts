/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as vscode from 'vscode';
import type { File } from '@qwen-code/qwen-code-core';
import { MAX_FILES, MAX_SELECTED_TEXT_LENGTH } from './constants.js';
import {
  deactivateCurrentActiveFile,
  enforceMaxFiles,
  truncateSelectedText,
  getNotebookUriFromCellUri,
} from './utils.js';

// 【補足】このファイルの役割: Jupyter Notebook（.ipynb）を開いている Notebook エディタについて、
// 「最近開いたファイル一覧（openFiles）」の更新と、選択中セルのテキスト取得を行う。
// 通常のテキストファイル版である text-handler.ts とほぼ同じ構造だが、Notebook は
// 「複数のセル（それぞれが独立した TextDocument）」から成るため、選択テキストの集め方が異なる。
// 呼び出し元は packages/vscode-ide-companion/src/open-files-manager.ts の OpenFilesManager。

// 【補足】Notebook エディタがアクティブになったとき、その Notebook を一覧の先頭へ移してアクティブにする。
// 手順は text-handler.ts の addOrMoveToFront と同じ（旧アクティブ解除 → 既存削除 → 先頭追加 → 上限適用 → 選択反映）。
export function addOrMoveToFrontNotebook(
  openFiles: File[],
  notebookEditor: vscode.NotebookEditor,
) {
  // Deactivate previous active file
  // 直前までアクティブだったファイルを非アクティブにする
  deactivateCurrentActiveFile(openFiles);

  // Remove if it exists
  // 既に一覧にあれば一旦取り除く
  const index = openFiles.findIndex(
    (f) => f.path === notebookEditor.notebook.uri.fsPath,
  );
  if (index !== -1) {
    openFiles.splice(index, 1);
  }

  // Add to the front as active
  // アクティブなファイルとして先頭に追加する
  openFiles.unshift({
    path: notebookEditor.notebook.uri.fsPath,
    timestamp: Date.now(),
    isActive: true,
  });

  // Enforce max length
  // 件数の上限（MAX_FILES）を超えた分を末尾から削る
  enforceMaxFiles(openFiles, MAX_FILES);

  updateNotebookActiveContext(openFiles, notebookEditor);
}

// 【補足】Notebook エディタで「セル単位」で選択されているとき（セルの一覧上で選んでいる状態）の
// 選択テキストを更新する。選択されたコードセル（Markdown セルは除外）の全文を改行でつないで保存する。
// カーソル位置（cursor）は Notebook では扱わない。
export function updateNotebookActiveContext(
  openFiles: File[],
  notebookEditor: vscode.NotebookEditor,
) {
  const file = openFiles.find(
    (f) => f.path === notebookEditor.notebook.uri.fsPath,
  );
  if (!file || !file.isActive) {
    return;
  }

  // For notebook editors, selections may span multiple cells
  // We'll gather selected text from all selected cells
  //
  // 日本語
  // Notebook エディタでは選択範囲が複数のセルにまたがることがある。
  // そのため、選択されたすべてのセルからテキストを集める。
  // 【補足】notebookEditor.selections は NotebookRange（start 以上 end 未満のセル番号範囲）の配列。
  const selections = notebookEditor.selections;
  let combinedSelectedText = '';

  for (const selection of selections) {
    // Process each selected cell range
    // 選択されたセル範囲ごとに処理する
    for (let i = selection.start; i < selection.end; i++) {
      const cell = notebookEditor.notebook.cellAt(i);
      if (cell && cell.kind === vscode.NotebookCellKind.Code) {
        // For now, we'll get the full cell content if it's in a selection
        // TODO: Implement per-cell cursor position and finer-grained selection if needed
        //
        // 日本語
        // 今のところ、選択に含まれるセルはその内容全体を取得する。
        // TODO: 必要になればセルごとのカーソル位置や、より細かい（セル内の部分）選択に対応する。
        combinedSelectedText += cell.document.getText() + '\n';
      }
    }
  }

  if (combinedSelectedText) {
    combinedSelectedText = combinedSelectedText.trim();
    file.selectedText = truncateSelectedText(
      combinedSelectedText,
      MAX_SELECTED_TEXT_LENGTH,
    );
  } else {
    file.selectedText = undefined;
  }
}

// 【補足】Notebook の 1 つのセルの中でテキストを選択したとき（セル内エディタは通常の TextEditor として
// 扱われる）に呼ばれる。選択テキストを、セルではなく親 Notebook ファイルのエントリに保存する。
// CLI 側からは「.ipynb ファイルの中のこのテキストが選択されている」と見えるようにするため。
export function updateNotebookCellSelection(
  openFiles: File[],
  cellEditor: vscode.TextEditor,
  selections: readonly vscode.Selection[],
) {
  // Find the parent notebook by traversing the URI
  // セルの URI をたどって親の Notebook を探す
  const notebookUri = getNotebookUriFromCellUri(cellEditor.document.uri);
  if (!notebookUri) {
    return;
  }

  // Find the corresponding file entry for this notebook
  // この Notebook に対応する一覧のエントリを探す（アクティブでなければ更新しない）
  const file = openFiles.find((f) => f.path === notebookUri.fsPath);
  if (!file || !file.isActive) {
    return;
  }

  // Extract the selected text from the cell editor
  // セルのエディタから選択テキストを取り出す（複数選択（マルチカーソル）なら改行でつなぐ）
  let selectedText = '';
  for (const selection of selections) {
    const text = cellEditor.document.getText(selection);
    if (text) {
      selectedText += text + '\n';
    }
  }

  if (selectedText) {
    selectedText = selectedText.trim();
    file.selectedText = truncateSelectedText(
      selectedText,
      MAX_SELECTED_TEXT_LENGTH,
    );
  } else {
    file.selectedText = undefined;
  }
}
