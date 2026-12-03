/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as vscode from 'vscode';
import type { File } from '@qwen-code/qwen-code-core';
import { MAX_FILES, MAX_SELECTED_TEXT_LENGTH } from './constants.js';
import {
  deactivateCurrentActiveFile,
  enforceMaxFiles,
  truncateSelectedText,
} from './utils.js';

// 【補足】このファイルの役割: 通常のテキストエディタ（vscode.TextEditor）について、
// 「最近開いたファイル一覧（openFiles）」の並び替えと、アクティブファイルのカーソル位置・選択テキストの
// 更新を行う。packages/vscode-ide-companion/src/open-files-manager.ts の OpenFilesManager が
// エディタ切り替えや選択変更のイベントを受けてここを呼ぶ。
// 結果の openFiles は IDE コンテキストとして CLI に送られ、「ユーザーが今どのファイルのどこを見ているか」を
// エージェントが把握するのに使われる。
// なお `import type * as vscode` は型だけを取り込む ESM 構文で、実行時には vscode モジュールを読み込まない。
// Notebook（.ipynb）向けの同等処理は notebook-handler.ts にある。

// 【補足】エディタがアクティブになったときに呼ばれる。対象ファイルを一覧の先頭（=最新）に移し、
// アクティブ状態にする。openFiles 配列は呼び出し元と共有されており、ここで直接（破壊的に）書き換える。
// 手順: 1) 旧アクティブを解除 2) 既存エントリを削除 3) 先頭に追加 4) 件数上限を適用 5) カーソル/選択を反映
export function addOrMoveToFront(openFiles: File[], editor: vscode.TextEditor) {
  // Deactivate previous active file
  // 直前までアクティブだったファイルを非アクティブにする
  deactivateCurrentActiveFile(openFiles);

  // Remove if it exists
  // 既に一覧にあれば一旦取り除く（重複を避け、先頭へ移動させるため）
  const index = openFiles.findIndex(
    (f) => f.path === editor.document.uri.fsPath,
  );
  if (index !== -1) {
    openFiles.splice(index, 1);
  }

  // Add to the front as active
  // アクティブなファイルとして先頭に追加する
  openFiles.unshift({
    path: editor.document.uri.fsPath,
    timestamp: Date.now(),
    isActive: true,
  });

  // Enforce max length
  // 件数の上限（MAX_FILES）を超えた分を末尾（最も古いもの）から削る
  enforceMaxFiles(openFiles, MAX_FILES);

  updateActiveContext(openFiles, editor);
}

// 【補足】アクティブファイルのカーソル位置と選択テキストを更新する。
// 選択範囲の変更イベント（onDidChangeTextEditorSelection）からも呼ばれる。
// 対象がアクティブでなければ何もしない（非アクティブなファイルのカーソル情報は CLI に不要なため）。
// 行番号は VS Code の 0 始まりを、人間向けの 1 始まりに変換して保存している（line + 1）。
// getText(...) が空文字列を返したときは `|| undefined` で undefined に揃え、「選択なし」として扱う。
export function updateActiveContext(
  openFiles: File[],
  editor: vscode.TextEditor,
) {
  const file = openFiles.find((f) => f.path === editor.document.uri.fsPath);
  if (!file || !file.isActive) {
    return;
  }

  file.cursor = editor.selection.active
    ? {
        line: editor.selection.active.line + 1,
        character: editor.selection.active.character,
      }
    : undefined;

  let selectedText: string | undefined =
    editor.document.getText(editor.selection) || undefined;
  selectedText = truncateSelectedText(selectedText, MAX_SELECTED_TEXT_LENGTH);
  file.selectedText = selectedText;
}
