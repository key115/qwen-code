/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as vscode from 'vscode';
import type { File, IdeContext } from '@qwen-code/qwen-code-core';
import {
  isFileUri,
  isNotebookFileUri,
  isNotebookCellUri,
  removeFile,
  renameFile,
  getNotebookUriFromCellUri,
} from './services/open-files-manager/utils.js';
import {
  addOrMoveToFront,
  updateActiveContext,
} from './services/open-files-manager/text-handler.js';
import {
  addOrMoveToFrontNotebook,
  updateNotebookActiveContext,
  updateNotebookCellSelection,
} from './services/open-files-manager/notebook-handler.js';

/**
 * Keeps track of the workspace state, including open files, cursor position, and selected text.
 *
 * 日本語
 * 開いているファイル、カーソル位置、選択中のテキストなど、ワークスペースの状態を追跡する。
 *
 * 【補足】このファイルの役割: CLI（AI エージェント）に「ユーザーが今どのファイルを見ていて、どこを選択しているか」
 * を伝えるための状態管理。ide-server.ts の IDEServer.start() で生成され、onDidChange が発火するたびに
 * state が ide/contextUpdate 通知として CLI に送られる。CLI はこれをプロンプトの文脈として使う。
 * - openFiles は「最近アクティブになった順」のファイル一覧（先頭が最新、件数上限は
 *   services/open-files-manager/constants.ts の MAX_FILES）。実際のリスト操作は
 *   services/open-files-manager/ 配下の text-handler.ts（通常ファイル）・notebook-handler.ts（Jupyter ノートブック）・
 *   utils.ts に委譲している。
 * - VS Code のさまざまなイベント（エディター切り替え、選択変更、ファイルを閉じる/削除/リネーム）を購読して更新する。
 * - ノートブック関連の API は古い VS Code に存在しない場合があるため、存在チェックしてから購読する。
 */
export class OpenFilesManager {
  // 【補足】状態が変わったことだけを知らせるイベント（中身は持たない）。購読側が state を読みにくる。
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.onDidChangeEmitter.event;
  private debounceTimer: NodeJS.Timeout | undefined;
  private openFiles: File[] = [];

  constructor(private readonly context: vscode.ExtensionContext) {
    // 【補足】アクティブなエディターが変わったとき: 通常ファイルならそのファイルを一覧の先頭へ。
    // ノートブックのセルなら、セル URI から親のノートブックを特定し、ノートブックを先頭へ移動する。
    const editorWatcher = vscode.window.onDidChangeActiveTextEditor(
      (editor) => {
        if (editor && isFileUri(editor.document.uri)) {
          addOrMoveToFront(this.openFiles, editor);
          this.fireWithDebounce();
        } else if (editor && isNotebookCellUri(editor.document.uri)) {
          // Handle when a notebook cell becomes active (which indicates the notebook is active)
          // ノートブックのセルがアクティブになった場合を処理する（＝そのノートブックがアクティブであることを示す）
          const notebookUri = getNotebookUriFromCellUri(editor.document.uri);
          if (notebookUri && isNotebookFileUri(notebookUri)) {
            // Find the notebook editor for this cell
            // このセルを含むノートブックエディターを探す
            const notebookEditor = vscode.window.visibleNotebookEditors.find(
              (nbEditor) =>
                nbEditor.notebook.uri.toString() === notebookUri.toString(),
            );
            if (notebookEditor) {
              addOrMoveToFrontNotebook(this.openFiles, notebookEditor);
              this.fireWithDebounce();
            }
          }
        }
      },
    );

    // Watch for when notebook editors gain focus by monitoring focus changes
    // Since VS Code doesn't have a direct onDidChangeActiveNotebookEditor event,
    // we monitor when visible notebook editors change and assume the last one shown is active
    // フォーカスの変化を監視して、ノートブックエディターがフォーカスを得たタイミングを捉える。
    // VS Code には onDidChangeActiveNotebookEditor のような直接のイベントが無いので、
    // 表示中のノートブックエディターの変化を監視し、最後に表示されたものをアクティブとみなす。
    let notebookFocusWatcher: vscode.Disposable | undefined;
    if (vscode.window.onDidChangeVisibleNotebookEditors) {
      notebookFocusWatcher = vscode.window.onDidChangeVisibleNotebookEditors(
        () => {
          // When visible notebook editors change, the currently focused one is likely the active one
          // 表示中のノートブックエディターが変わったとき、今フォーカスされているものがおそらくアクティブなもの
          const activeNotebookEditor = vscode.window.activeNotebookEditor;
          if (
            activeNotebookEditor &&
            isNotebookFileUri(activeNotebookEditor.notebook.uri)
          ) {
            addOrMoveToFrontNotebook(this.openFiles, activeNotebookEditor);
            this.fireWithDebounce();
          }
        },
      );
    }

    // 【補足】カーソル移動・テキスト選択のたびに、アクティブファイルのカーソル位置と選択テキストを更新する。
    const selectionWatcher = vscode.window.onDidChangeTextEditorSelection(
      (event) => {
        if (isFileUri(event.textEditor.document.uri)) {
          updateActiveContext(this.openFiles, event.textEditor);
          this.fireWithDebounce();
        } else if (isNotebookCellUri(event.textEditor.document.uri)) {
          // Handle text selections within notebook cells
          // ノートブックのセル内でのテキスト選択を処理する
          updateNotebookCellSelection(
            this.openFiles,
            event.textEditor,
            event.selections,
          );
          this.fireWithDebounce();
        }
      },
    );

    // Add notebook cell selection watcher for .ipynb files if the API is available
    // API が使える場合、.ipynb ファイル用にノートブックのセル選択の監視を追加する
    let notebookCellSelectionWatcher: vscode.Disposable | undefined;
    if (vscode.window.onDidChangeNotebookEditorSelection) {
      notebookCellSelectionWatcher =
        vscode.window.onDidChangeNotebookEditorSelection((event) => {
          if (isNotebookFileUri(event.notebookEditor.notebook.uri)) {
            // Ensure the notebook is added to the active list if selected
            // 選択されたノートブックが、アクティブなファイル一覧に確実に入るようにする
            addOrMoveToFrontNotebook(this.openFiles, event.notebookEditor);
            updateNotebookActiveContext(this.openFiles, event.notebookEditor);
            this.fireWithDebounce();
          }
        });
    }

    // 【補足】ファイルを閉じた・削除した・リネームしたときに一覧から除去または名前を更新する。
    const closeWatcher = vscode.workspace.onDidCloseTextDocument((document) => {
      if (isFileUri(document.uri)) {
        removeFile(this.openFiles, document.uri);
        this.fireWithDebounce();
      }
    });

    // Add notebook close watcher if the API is available
    // API が使える場合、ノートブックを閉じたときの監視を追加する
    let notebookCloseWatcher: vscode.Disposable | undefined;
    if (vscode.workspace.onDidCloseNotebookDocument) {
      notebookCloseWatcher = vscode.workspace.onDidCloseNotebookDocument(
        (document) => {
          if (isNotebookFileUri(document.uri)) {
            removeFile(this.openFiles, document.uri);
            this.fireWithDebounce();
          }
        },
      );
    }

    const deleteWatcher = vscode.workspace.onDidDeleteFiles((event) => {
      for (const uri of event.files) {
        if (isFileUri(uri) || isNotebookFileUri(uri)) {
          removeFile(this.openFiles, uri);
        }
      }
      this.fireWithDebounce();
    });

    const renameWatcher = vscode.workspace.onDidRenameFiles((event) => {
      for (const { oldUri, newUri } of event.files) {
        if (isFileUri(oldUri) || isNotebookFileUri(oldUri)) {
          if (isFileUri(newUri) || isNotebookFileUri(newUri)) {
            renameFile(this.openFiles, oldUri, newUri);
          } else {
            // The file was renamed to a non-file URI, so we should remove it.
            // ファイル以外の URI にリネームされたので、一覧から削除する。
            removeFile(this.openFiles, oldUri);
          }
        }
      }
      this.fireWithDebounce();
    });

    context.subscriptions.push(
      editorWatcher,
      selectionWatcher,
      closeWatcher,
      deleteWatcher,
      renameWatcher,
    );

    // Conditionally add notebook-specific watchers if they were created
    // ノートブック専用の監視が作られていれば、条件付きで登録する
    if (notebookCellSelectionWatcher) {
      context.subscriptions.push(notebookCellSelectionWatcher);
    }

    if (notebookCloseWatcher) {
      context.subscriptions.push(notebookCloseWatcher);
    }

    if (notebookFocusWatcher) {
      context.subscriptions.push(notebookFocusWatcher);
    }

    // Just add current active file on start-up.
    // 起動時は、現在アクティブなファイルだけを追加する。
    if (
      vscode.window.activeTextEditor &&
      isFileUri(vscode.window.activeTextEditor.document.uri)
    ) {
      addOrMoveToFront(this.openFiles, vscode.window.activeTextEditor);
    }

    // Also add current active notebook if applicable and the API is available
    // 該当し、API が使えるなら、現在アクティブなノートブックも追加する
    if (
      vscode.window.activeNotebookEditor &&
      isNotebookFileUri(vscode.window.activeNotebookEditor.notebook.uri)
    ) {
      addOrMoveToFrontNotebook(
        this.openFiles,
        vscode.window.activeNotebookEditor,
      );
    }
  }

  // 【補足】デバウンス（debounce）: 50ms 以内に連続したイベントは最後の 1 回にまとめて発火する。
  // カーソル移動のたびに CLI へ通知が飛ぶ（＝大量の通信）のを防ぐため。
  private fireWithDebounce() {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.onDidChangeEmitter.fire();
    }, 50); // 50ms （50 ミリ秒）
  }

  // 【補足】CLI に送る IDE コンテキスト。配列はスプレッド構文 [...] でコピーして返し、
  // 外部から内部の一覧を直接書き換えられないようにしている。isTrusted はワークスペース信頼の状態。
  get state(): IdeContext {
    return {
      workspaceState: {
        openFiles: [...this.openFiles],
        isTrusted: vscode.workspace.isTrusted,
      },
    };
  }
}
