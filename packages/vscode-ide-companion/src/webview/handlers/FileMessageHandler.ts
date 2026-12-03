/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { logger } from '../../utils/logger.js';
import * as vscode from 'vscode';
import { BaseMessageHandler } from './BaseMessageHandler.js';
import { getFileName } from '../utils/webviewUtils.js';
import { closeDiffCommand, showDiffCommand } from '../../commands/index.js';
import {
  findLeftGroupOfChatWebview,
  findRightGroupOfChatWebview,
} from '../../utils/editorGroupUtils.js';
import { ReadonlyFileSystemProvider } from '../../services/readonlyFileSystemProvider.js';
import {
  crawlCache,
  FileDiscoveryService,
  FileSearchFactory,
  type FileSearch,
} from '@qwen-code/qwen-code-core';
import { getErrorMessage } from '../../utils/errorMessage.js';
import { resolveWorkspacePath } from '../../utils/file-path.js';

// 【補足】このファイルの役割: WebView（チャット画面）からの「ファイル操作系」メッセージを処理する。
// - 'attachFile' / 'showContextPicker': ファイルを選ばせてチャットのコンテキストに添付する
// - 'getWorkspaceFiles': 入力欄で `@` を打ったときの候補一覧（ファイル補完）を返す
// - 'openFile': AI の回答中のファイルパス（path:行:列）をクリックしたときにエディターで開く
// - 'openDiff' / 'openDiffList' / 'closeDiff': AI が提案・実施した変更の差分（diff）表示
// - 'createAndOpenTempFile': 長い出力などを読み取り専用の一時ドキュメントとして開く
// ファイル検索は packages/core の FileSearchFactory（CLI の @ 補完と同じ実装）を使い、
// ワークスペースフォルダごとにインスタンスをキャッシュする。ファイルの追加・削除を
// FileSystemWatcher で監視してキャッシュを捨てる（setupFileWatchers）。
// MessageRouter.ts に登録され、setupFileWatchers() は WebViewProvider 側から
// MessageHandler → MessageRouter 経由で呼ばれる。

/**
 * File message handler
 * Handles all file-related messages
 *
 * 日本語
 * ファイルメッセージハンドラー。
 * ファイルに関するメッセージをすべて扱う。
 * 【補足】フィールド（いずれもキーはワークスペースフォルダの絶対パス）:
 * - fileDiscoveryServices: .gitignore 判定用サービスのキャッシュ
 * - fileSearchInstances: 初期化済みファイル検索インスタンス
 * - fileSearchInitializing: 初期化中の Promise（同時要求で二重初期化しないため）
 * - fileWatchers: フォルダごとのファイル変更監視
 * - globSpecialChars: glob パターンでエスケープが必要な記号の集合
 */
export class FileMessageHandler extends BaseMessageHandler {
  private readonly fileDiscoveryServices = new Map<
    string,
    FileDiscoveryService
  >();
  private readonly fileSearchInstances = new Map<string, FileSearch>();
  private readonly fileSearchInitializing = new Map<string, Promise<void>>();
  private readonly fileWatchers = new Map<string, vscode.FileSystemWatcher>();
  private readonly globSpecialChars = new Set([
    '\\',
    '*',
    '?',
    '[',
    ']',
    '{',
    '}',
    '(',
    ')',
    '!',
    '+',
    '@',
  ]);

  canHandle(messageType: string): boolean {
    return [
      'attachFile',
      'showContextPicker',
      'getWorkspaceFiles',
      'openFile',
      'openDiff',
      'openDiffList',
      'closeDiff',
      'createAndOpenTempFile',
    ].includes(messageType);
  }

  // 【補足】フォルダ用のファイル検索インスタンスを取得する（無ければ作って初期化する）。
  // 非同期処理の「同時呼び出しで初期化が重複しない」ための定番パターン:
  //   1. 初期化済みならそれを返す
  //   2. 初期化中なら、その Promise の完了を待ってから結果を返す（相乗り）
  //   3. どちらでもなければ初期化 Promise を作って Map に登録し、待つ
  // 初期化に失敗したら初期化中フラグを消し、次回の要求で再挑戦できるようにする。
  // 設定: .git と node_modules を除外、.gitignore を尊重、結果を 30 秒キャッシュ、
  // あいまい検索（fuzzy search）を有効化。
  private async getOrCreateFileSearch(
    rootPath: string,
  ): Promise<FileSearch | null> {
    const existing = this.fileSearchInstances.get(rootPath);
    if (existing) {
      return existing;
    }

    const initializing = this.fileSearchInitializing.get(rootPath);
    if (initializing) {
      await initializing;
      return this.fileSearchInstances.get(rootPath) ?? null;
    }

    const initPromise = (async () => {
      const search = FileSearchFactory.create({
        projectRoot: rootPath,
        ignoreDirs: ['.git', 'node_modules'],
        useGitignore: true,
        useQwenignore: false,
        cache: true,
        cacheTtl: 30000,
        enableRecursiveFileSearch: true,
        enableFuzzySearch: true,
      });
      await search.initialize();
      this.fileSearchInstances.set(rootPath, search);
    })();

    this.fileSearchInitializing.set(rootPath, initPromise);

    try {
      await initPromise;
      return this.fileSearchInstances.get(rootPath) ?? null;
    } catch (error) {
      this.fileSearchInitializing.delete(rootPath);
      logger.error(
        '[FileMessageHandler] Failed to initialize file search:',
        error,
      );
      return null;
    }
  }

  private clearFileSearchCache(rootPath: string): void {
    // Drop the instance from the Map first so any concurrent reader sees a
    // miss, then dispose() the prior holder so its worker_threads worker
    // (if RecursiveFileSearch promoted past the in-thread threshold)
    // doesn't accumulate inside the long-running extension host. Fire-and-
    // forget — dispose is best-effort.
    // まず Map からインスタンスを外して、並行して読む側にはキャッシュミスとして見せる。
    // その後、以前のインスタンスを dispose() し、（RecursiveFileSearch がスレッド内処理の
    // しきい値を超えてワーカーに昇格していた場合の）worker_threads のワーカーが、
    // 長時間動き続ける拡張ホスト内に溜まっていかないようにする。結果は待たない
    // （fire-and-forget）— dispose は可能な範囲で行うだけ（best-effort）。
    // 【補足】crawlCache.clear() は core 側のディレクトリ走査結果キャッシュを全消去する。
    // `void` は「戻り値の Promise を意図的に待たない」ことを示す書き方（lint 対策も兼ねる）。
    const previous = this.fileSearchInstances.get(rootPath);
    this.fileSearchInstances.delete(rootPath);
    this.fileSearchInitializing.delete(rootPath);
    void previous?.dispose?.().catch(() => {
      // Already gone or never had a worker; nothing actionable here.
      // 既に破棄済みか、元々ワーカーが無い。ここでできることは何もない。
    });
    crawlCache.clear();
    logger.log(
      '[FileMessageHandler] Cleared file search cache, trigger:',
      rootPath,
    );
  }

  // 【補足】人間向けの 1 始まりの行/列番号（文字列）を、VS Code API 用の 0 始まりの数値に変換する。
  // 未指定なら 0、負にはならないよう Math.max で 0 に丸める。
  private toZeroBasedEditorPosition(value: string | undefined): number {
    if (!value) {
      return 0;
    }
    return Math.max(0, parseInt(value, 10) - 1);
  }

  // 【補足】フォルダ配下（**/*）のファイル作成・削除を監視し、変化があれば検索キャッシュを捨てる。
  // これが無いと、新しく作ったファイルが @ 補完に出てこない／削除済みファイルが出続ける。
  private createWatcherForFolder(folder: vscode.WorkspaceFolder): void {
    const rootPath = folder.uri.fsPath;

    // Skip if watcher already exists for this folder
    // このフォルダの監視が既にあれば何もしない。
    if (this.fileWatchers.has(rootPath)) {
      return;
    }

    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(folder, '**/*'),
    );

    const onFileAddOrDelete = () => this.clearFileSearchCache(rootPath);
    watcher.onDidCreate(onFileAddOrDelete);
    watcher.onDidDelete(onFileAddOrDelete);
    // Note: onDidChange is not needed - file search is based on names, not content
    // 注: onDidChange（内容変更）は不要 — ファイル検索は内容ではなく名前で行うため。

    this.fileWatchers.set(rootPath, watcher);
  }

  // 【補足】ワークスペースから外されたフォルダの監視を止めて Map から除く。
  private disposeWatcherForFolder(rootPath: string): void {
    const watcher = this.fileWatchers.get(rootPath);
    if (watcher) {
      watcher.dispose();
      this.fileWatchers.delete(rootPath);
    }
  }

  // 【補足】全ワークスペースフォルダの監視を開始し、フォルダの追加・削除にも追従する。
  // 戻り値の Disposable の dispose() で、監視・リスナー・検索インスタンスをすべて片付ける
  // （WebView が閉じられたときなどに呼ばれる想定）。
  setupFileWatchers(): vscode.Disposable {
    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (workspaceFolders) {
      for (const folder of workspaceFolders) {
        this.createWatcherForFolder(folder);
      }
    }

    const foldersChangeListener = vscode.workspace.onDidChangeWorkspaceFolders(
      (e) => {
        for (const folder of e.removed) {
          const rootPath = folder.uri.fsPath;
          this.clearFileSearchCache(rootPath);
          this.disposeWatcherForFolder(rootPath);
        }
        for (const folder of e.added) {
          const rootPath = folder.uri.fsPath;
          this.clearFileSearchCache(rootPath);
          this.createWatcherForFolder(folder);
        }
      },
    );

    return {
      dispose: () => {
        for (const watcher of this.fileWatchers.values()) {
          watcher.dispose();
        }
        this.fileWatchers.clear();
        foldersChangeListener.dispose();
        for (const instance of this.fileSearchInstances.values()) {
          void instance.dispose?.().catch(() => {});
        }
        this.fileSearchInstances.clear();
        this.fileSearchInitializing.clear();
      },
    };
  }

  // 【補足】message.type ごとに処理を振り分ける。data は WebView 由来で型が保証されないため、
  // Record<string, unknown>（任意キーのオブジェクト）として扱い、各所で as / typeof で取り出す。
  async handle(message: { type: string; data?: unknown }): Promise<void> {
    const data = message.data as Record<string, unknown> | undefined;

    switch (message.type) {
      case 'attachFile':
        await this.handleAttachFile();
        break;

      case 'showContextPicker':
        await this.handleShowContextPicker();
        break;

      case 'getWorkspaceFiles':
        await this.handleGetWorkspaceFiles(
          data?.query as string | undefined,
          data?.requestId as number | undefined,
        );
        break;

      case 'openFile':
        await this.handleOpenFile(data?.path as string | undefined);
        break;

      case 'openDiff':
        await this.handleOpenDiff(data);
        break;

      case 'openDiffList':
        await this.handleOpenDiffList(data);
        break;

      case 'closeDiff':
        // 【補足】差分表示を閉じるコマンド（commands/index.ts で登録）を実行する。
        // requestId は権限確認（permission）要求と diff を対応づける ID。
        await vscode.commands.executeCommand(
          closeDiffCommand,
          (data?.path as string) || '',
          typeof data?.requestId === 'string' ? data.requestId : undefined,
        );
        break;

      case 'createAndOpenTempFile':
        await this.handleCreateAndOpenTempFile(data);
        break;

      default:
        logger.warn('[FileMessageHandler] Unknown message type:', message.type);
        break;
    }
  }

  /**
   * Handle attach file request
   *
   * 日本語
   * ファイル添付の要求を処理する。
   * 【補足】OS のファイル選択ダイアログを開き、選ばれたファイルを 'fileAttached' として
   * WebView に送る。WebView はこれをメッセージ送信時のコンテキストに含める。
   * id には現在時刻を使って一意にしている。
   */
  private async handleAttachFile(): Promise<void> {
    try {
      const uris = await vscode.window.showOpenDialog({
        canSelectMany: false,
        canSelectFiles: true,
        canSelectFolders: false,
        openLabel: 'Attach',
      });

      if (uris && uris.length > 0) {
        const uri = uris[0];
        const fileName = getFileName(uri.fsPath);

        this.sendToWebView({
          type: 'fileAttached',
          data: {
            id: `file-${Date.now()}`,
            type: 'file',
            name: fileName,
            value: uri.fsPath,
          },
        });
      }
    } catch (error) {
      logger.error('[FileMessageHandler] Failed to attach file:', error);
      const errorMsg = getErrorMessage(error);
      this.sendToWebView({
        type: 'error',
        data: { message: `Failed to attach file: ${errorMsg}` },
      });
    }
  }

  /**
   * Handle show context picker request
   *
   * 日本語
   * コンテキスト選択（何を添付するか）の要求を処理する。
   * 【補足】QuickPick に「現在のファイル」「ファイルを選ぶ…」「ファイルを検索…」を並べる。
   * `$(file)` `$(search)` は VS Code のアイコン（codicon）を表示する記法。
   */
  private async handleShowContextPicker(): Promise<void> {
    try {
      const items: vscode.QuickPickItem[] = [];

      // Add current file
      // 現在のファイルを追加する。
      const activeEditor = vscode.window.activeTextEditor;
      if (activeEditor) {
        const fileName = getFileName(activeEditor.document.uri.fsPath);
        items.push({
          label: `$(file) ${fileName}`,
          description: 'Current file',
          detail: activeEditor.document.uri.fsPath,
        });
      }

      // Add file picker option
      // 「ファイルを選ぶ」選択肢を追加する。
      items.push({
        label: '$(file) File...',
        description: 'Choose a file to attach',
      });

      // Add workspace files option
      // 「ワークスペースのファイルを検索」選択肢を追加する。
      items.push({
        label: '$(search) Search files...',
        description: 'Search workspace files',
      });

      const selected = await vscode.window.showQuickPick(items, {
        placeHolder: 'Attach context',
        matchOnDescription: true,
        matchOnDetail: true,
      });

      // 【補足】選ばれた項目をラベル文字列で判別している。
      // 【注意: 実装との差異】「現在のファイル」項目の label は `$(file) <ファイル名>` で、
      // 'Current file' は description 側にしか無い。そのため label.includes('Current file') は
      // ファイル名にその文字列を含まない限り true にならず、この分岐は通常実行されない【推測】。
      // また「Search files」も実際には検索ではなく、ワークスペース直下を初期位置とした
      // ファイル選択ダイアログを開くだけ。
      if (selected) {
        if (selected.label.includes('Current file') && activeEditor) {
          const fileName = getFileName(activeEditor.document.uri.fsPath);
          this.sendToWebView({
            type: 'fileAttached',
            data: {
              id: `file-${Date.now()}`,
              type: 'file',
              name: fileName,
              value: activeEditor.document.uri.fsPath,
            },
          });
        } else if (selected.label.includes('File...')) {
          await this.handleAttachFile();
        } else if (selected.label.includes('Search files')) {
          const uri = await vscode.window.showOpenDialog({
            defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
            canSelectMany: false,
            canSelectFiles: true,
            canSelectFolders: false,
            openLabel: 'Attach',
          });

          if (uri && uri.length > 0) {
            const fileName = getFileName(uri[0].fsPath);
            this.sendToWebView({
              type: 'fileAttached',
              data: {
                id: `file-${Date.now()}`,
                type: 'file',
                name: fileName,
                value: uri[0].fsPath,
              },
            });
          }
        }
      }
    } catch (error) {
      logger.error(
        '[FileMessageHandler] Failed to show context picker:',
        error,
      );
      const errorMsg = getErrorMessage(error);
      this.sendToWebView({
        type: 'error',
        data: { message: `Failed to show context picker: ${errorMsg}` },
      });
    }
  }

  /**
   * Get workspace files
   *
   * 日本語
   * ワークスペースのファイル一覧を取得し、'workspaceFiles' として WebView に送る。
   * 【補足】入力欄の `@` ファイル補完の候補を返す処理。2 つのモード:
   *   - query あり: 各ワークスペースフォルダで core の FileSearch（あいまい検索）を実行し、
   *     最大 50 件を返す（ディレクトリは末尾の '/' を除いて追加）。
   *   - query なし: まず「アクティブなファイル + 開いているタブ」で即座に 1 回応答し
   *     （UI をすぐ描画させるため）、10 件未満ならワークスペースから最大 20 件まで補って再送する。
   * requestId はそのまま返し、WebView 側が古い要求への応答を捨てられるようにする。
   */
  private async handleGetWorkspaceFiles(
    query?: string,
    requestId?: number,
  ): Promise<void> {
    try {
      logger.log('[FileMessageHandler] handleGetWorkspaceFiles start', {
        query,
        requestId,
      });
      const files: Array<{
        id: string;
        label: string;
        description: string;
        path: string;
      }> = [];
      const addedPaths = new Set<string>();

      // 【補足】候補に 1 件追加するヘルパー。重複（addedPaths で管理）と .gitignore 対象を除外し、
      // query があればファイル名か相対パスに含まれるか（大文字小文字を区別しない）で絞り込む。
      // 現在のファイルには特別な id 'current-file' を付ける。
      const addFile = (uri: vscode.Uri, isCurrentFile = false) => {
        if (addedPaths.has(uri.fsPath)) {
          return;
        }

        const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
        if (workspaceFolder) {
          const rootPath = workspaceFolder.uri.fsPath;
          let discovery = this.fileDiscoveryServices.get(rootPath);
          if (!discovery) {
            discovery = new FileDiscoveryService(rootPath);
            this.fileDiscoveryServices.set(rootPath, discovery);
          }
          // Apply gitignore filtering so ignored paths don't appear in @ results.
          // .gitignore によるフィルタを適用し、無視対象のパスが @ の候補に出ないようにする。
          if (
            discovery.shouldIgnoreFile(uri.fsPath, {
              respectGitIgnore: true,
              respectQwenIgnore: false,
            })
          ) {
            return;
          }
        }

        const fileName = getFileName(uri.fsPath);
        const relativePath = workspaceFolder
          ? vscode.workspace.asRelativePath(uri, false)
          : uri.fsPath;

        // Filter by query if provided
        // query が指定されていればそれで絞り込む。
        if (
          query &&
          !fileName.toLowerCase().includes(query.toLowerCase()) &&
          !relativePath.toLowerCase().includes(query.toLowerCase())
        ) {
          return;
        }

        files.push({
          id: isCurrentFile ? 'current-file' : uri.fsPath,
          label: fileName,
          description: relativePath,
          path: uri.fsPath,
        });
        addedPaths.add(uri.fsPath);
      };

      // Search or show recent files
      // 検索するか、最近のファイルを表示するか。
      if (query) {
        logger.log(
          '[FileMessageHandler] Searching workspace files with fuzzy search for query',
          query,
        );

        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (workspaceFolders) {
          for (const folder of workspaceFolders) {
            const rootPath = folder.uri.fsPath;
            const fileSearch = await this.getOrCreateFileSearch(rootPath);
            if (!fileSearch) {
              continue;
            }

            const relativePaths = await fileSearch.search(query, {
              maxResults: 50,
            });

            for (let relativePath of relativePaths) {
              const isDirectory = relativePath.endsWith('/');
              if (isDirectory) {
                relativePath = relativePath.slice(0, -1);
              }
              const absolutePath = vscode.Uri.joinPath(
                folder.uri,
                relativePath,
              ).fsPath;

              files.push({
                id: absolutePath,
                label: relativePath,
                description: relativePath,
                path: absolutePath,
              });
              addedPaths.add(absolutePath);
            }
          }
        }
      } else {
        // Non-query mode: respond quickly with currently active and open files
        // Add current active file first
        // query なしモード: 現在アクティブなファイルと開いているファイルで素早く応答する。
        // まず現在アクティブなファイルを先頭に追加する。
        const activeEditor = vscode.window.activeTextEditor;
        if (activeEditor) {
          addFile(activeEditor.document.uri, true);
        }

        // Add all open tabs
        // 開いているタブをすべて追加する（tab.input が uri を持つもの＝テキストファイル等のみ）。
        const tabGroups = vscode.window.tabGroups.all;
        for (const tabGroup of tabGroups) {
          for (const tab of tabGroup.tabs) {
            const input = tab.input as { uri?: vscode.Uri } | undefined;
            if (input && input.uri instanceof vscode.Uri) {
              addFile(input.uri);
            }
          }
        }

        // Send an initial quick response so UI can render immediately
        // UI がすぐ描画できるよう、まず暫定の応答を送る。
        try {
          this.sendToWebView({
            type: 'workspaceFiles',
            data: { files, query, requestId },
          });
          logger.log(
            '[FileMessageHandler] Sent initial workspaceFiles (open tabs/active)',
            files.length,
          );
        } catch (e) {
          logger.warn(
            '[FileMessageHandler] Failed sending initial response',
            e,
          );
        }

        // If not enough files, add some workspace files (bounded)
        // 件数が足りなければ、ワークスペースのファイルを（上限付きで）追加する。
        // 【補足】findFiles の第 2 引数は除外パターン、第 3 引数は最大件数。
        if (files.length < 10) {
          const recentUris = await vscode.workspace.findFiles(
            '**/*',
            '**/{.git,node_modules}/**',
            20,
          );

          for (const uri of recentUris) {
            if (files.length >= 20) {
              break;
            }
            addFile(uri);
          }
        }
      }

      this.sendToWebView({
        type: 'workspaceFiles',
        data: { files, query, requestId },
      });
      logger.log(
        '[FileMessageHandler] Sent final workspaceFiles',
        files.length,
      );
    } catch (error) {
      logger.error(
        '[FileMessageHandler] Failed to get workspace files:',
        error,
      );
      const errorMsg = getErrorMessage(error);
      this.sendToWebView({
        type: 'error',
        data: { message: `Failed to get workspace files: ${errorMsg}` },
      });
    }
  }

  /**
   * Open file
   *
   * 日本語
   * ファイルをエディターで開く。
   * 【補足】AI の回答中のファイル参照（例: src/a.ts:12:5）をクリックしたときに呼ばれる。
   * 相対パスは resolveWorkspacePath() でワークスペース基準の絶対パスに解決する。
   */
  private async handleOpenFile(filePath?: string): Promise<void> {
    if (!filePath) {
      logger.warn('[FileMessageHandler] No path provided for openFile');
      return;
    }

    try {
      logger.log('[FileOperations] Opening file:', filePath);

      // Parse file path, line number, and column number
      // Formats: path/to/file.ts, path/to/file.ts:123, path/to/file.ts:123:45
      // ファイルパス・行番号・列番号を分解する。
      // 形式: path/to/file.ts、path/to/file.ts:123、path/to/file.ts:123:45
      // 【補足】正規表現の `(.+?)` は最短一致なので、末尾の `:数字` 部分を行・列として切り出せる。
      // 分割代入 `const [, path, lineStr, columnStr] = match` の先頭の空要素は
      // マッチ全体（match[0]）を読み飛ばす書き方。
      const match = filePath.match(/^(.+?)(?::(\d+))?(?::(\d+))?$/);
      if (!match) {
        logger.warn('[FileOperations] Invalid file path format:', filePath);
        return;
      }

      const [, path, lineStr, columnStr] = match;
      const lineNumber = this.toZeroBasedEditorPosition(lineStr);
      const columnNumber = this.toZeroBasedEditorPosition(columnStr);

      const absolutePath = resolveWorkspacePath(path);

      // Open the document
      // ドキュメントを開く（preview: false で、プレビュータブではなく固定タブとして開く）。
      const uri = vscode.Uri.file(absolutePath);
      const document = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(document, {
        preview: false,
        preserveFocus: false,
      });

      // Navigate to line and column if specified
      // 行・列が指定されていればそこへカーソルを移し、画面中央に表示する。
      if (lineStr) {
        const position = new vscode.Position(lineNumber, columnNumber);
        editor.selection = new vscode.Selection(position, position);
        editor.revealRange(
          new vscode.Range(position, position),
          vscode.TextEditorRevealType.InCenter,
        );
      }

      logger.log('[FileOperations] File opened successfully:', absolutePath);
    } catch (error) {
      logger.error('[FileMessageHandler] Failed to open file:', error);
      vscode.window.showErrorMessage(
        `Failed to open file: ${getErrorMessage(error)}`,
      );
    }
  }

  /**
   * Open diff view
   *
   * 日本語
   * 差分（diff）ビューを開く。
   * 【補足】実際の表示は showDiffCommand（commands/index.ts で登録された VS Code コマンド）が行う。
   * AI がファイル編集の許可を求めてきたとき、変更前（oldText）と変更後（newText）を
   * 左右に並べて確認させるのが主な用途。
   */
  private async handleOpenDiff(
    data: Record<string, unknown> | undefined,
  ): Promise<void> {
    if (!data) {
      logger.warn('[FileMessageHandler] No data provided for openDiff');
      return;
    }

    try {
      await vscode.commands.executeCommand(showDiffCommand, {
        path: (data.path as string) || '',
        oldText: (data.oldText as string) || '',
        newText: (data.newText as string) || '',
        // Web-shell permission diffs cannot send edited content back to the
        // daemon: the approving tool applies its own proposed content. Open
        // them read-only so hand edits cannot be silently discarded.
        // web-shell 由来の権限確認 diff は、編集した内容を daemon に送り返せない
        // （承認されたツールは自分が提案した内容をそのまま適用する）。そのため読み取り専用で開き、
        // ユーザーの手編集が黙って捨てられることがないようにする。
        readOnly: data.source === 'web-shell',
        permissionRequestId:
          typeof data.requestId === 'string' ? data.requestId : undefined,
      });
    } catch (error) {
      logger.error('[FileMessageHandler] Failed to open diff:', error);
      vscode.window.showErrorMessage(
        `Failed to open diff: ${getErrorMessage(error)}`,
      );
    }
  }

  // 【補足】複数ファイルの変更一覧から 1 つ選んで diff を開く。
  //   1. data.changes（ファイルごとの変更。追加/削除行数と diffs 履歴を持つ）を取り出す
  //   2. selectedPath が指定されていればそのファイル、無ければ QuickPick で選ばせる
  //      （detail に「+追加行数 −削除行数」を表示）
  //   3. そのファイルの diffs の最後（最新の変更）を handleOpenDiff() で表示する
  // flatMap で「パスが無い要素は空配列を返して除外」している（filter + map を 1 回で行うイディオム）。
  private async handleOpenDiffList(
    data: Record<string, unknown> | undefined,
  ): Promise<void> {
    const changes = Array.isArray(data?.changes)
      ? (data.changes as Array<Record<string, unknown>>)
      : [];
    if (changes.length === 0) return;

    const selectedPath = data?.selectedPath as string | undefined;
    let selected = selectedPath
      ? changes.find((change) => change.path === selectedPath)
      : undefined;
    if (!selected) {
      const items = changes.flatMap((change) => {
        const path = typeof change.path === 'string' ? change.path : '';
        if (!path) return [];
        const additions = Number(change.additions ?? 0);
        const deletions = Number(change.deletions ?? 0);
        return [
          {
            label: getFileName(path),
            description: path,
            detail: `+${additions} −${deletions}`,
            change,
          },
        ];
      });
      selected = (
        await vscode.window.showQuickPick(items, {
          title: 'Review changes',
          placeHolder: 'Select a file to open its diff',
        })
      )?.change;
    }
    if (!selected) return;

    const diffs = Array.isArray(selected.diffs)
      ? (selected.diffs as Array<Record<string, unknown>>)
      : [];
    const latest = diffs[diffs.length - 1];
    const path = typeof selected.path === 'string' ? selected.path : '';
    if (!path || !latest) return;
    await this.handleOpenDiff({
      path,
      oldText: typeof latest.oldText === 'string' ? latest.oldText : '',
      newText: typeof latest.newText === 'string' ? latest.newText : '',
    });
  }

  /**
   * Create and open temporary readonly file
   *
   * 日本語
   * 読み取り専用の一時ファイルを作成して開く。
   * 【補足】ディスクには書き込まず、ReadonlyFileSystemProvider（独自 URI スキームで
   * メモリ上の内容を提供する仮想ファイルシステム）に内容を登録して開く。
   * 同じ内容のタブが既に開いていればそれにフォーカスし、無ければチャットの隣の
   * エディターグループに開く。
   */
  private async handleCreateAndOpenTempFile(
    data: Record<string, unknown> | undefined,
  ): Promise<void> {
    if (!data) {
      logger.warn(
        '[FileMessageHandler] No data provided for createAndOpenTempFile',
      );
      return;
    }

    try {
      const content = (data.content as string) || '';
      const fileName = (data.fileName as string) || 'temp';

      // Get readonly file system provider from global singleton
      // グローバルなシングルトンから読み取り専用ファイルシステムプロバイダーを取得する
      // （拡張の起動時に登録される。未登録ならエラーを WebView に通知）。
      const readonlyProvider = ReadonlyFileSystemProvider.getInstance();
      if (!readonlyProvider) {
        const errorMessage = 'Readonly file system provider not initialized';
        logger.error('[FileMessageHandler]', errorMessage);
        this.sendToWebView({
          type: 'error',
          data: { message: errorMessage },
        });
        return;
      }

      // Create readonly URI (without timestamp to ensure consistency)
      // 読み取り専用の URI を作る（同じ内容なら同じ URI になるよう、タイムスタンプは含めない）。
      const uri = readonlyProvider.createUri(fileName, content);
      readonlyProvider.setContent(uri, content);

      // If the document already has an open tab, focus that same tab instead of opening a new one.
      // そのドキュメントのタブが既に開いていれば、新しく開かずに同じタブへフォーカスする。
      let foundExistingTab = false;
      let existingViewColumn: vscode.ViewColumn | undefined;
      for (const tabGroup of vscode.window.tabGroups.all) {
        for (const tab of tabGroup.tabs) {
          const input = tab.input as { uri?: vscode.Uri } | undefined;
          if (input?.uri && input.uri.toString() === uri.toString()) {
            foundExistingTab = true;
            existingViewColumn = tabGroup.viewColumn;
            break;
          }
        }
        if (foundExistingTab) {
          break;
        }
      }

      if (foundExistingTab) {
        const document = await vscode.workspace.openTextDocument(uri);
        const showOptions: vscode.TextDocumentShowOptions = {
          preview: false,
          preserveFocus: false,
        };
        if (existingViewColumn !== undefined) {
          showOptions.viewColumn = existingViewColumn;
        }
        await vscode.window.showTextDocument(document, showOptions);
        logger.log(
          '[FileMessageHandler] Focused on existing readonly file:',
          uri.toString(),
          'in viewColumn:',
          existingViewColumn,
        );
        return;
      }

      // Find the nearest editor group to the left or right of the chat webview.
      // Sidebar chat has no editor group, so reuse the active group instead of
      // creating a new group for every opened file.
      // チャット WebView の左右で最も近いエディターグループを探す。
      // サイドバーのチャットにはエディターグループが無いので、ファイルを開くたびに
      // 新しいグループを作らず、アクティブなグループを再利用する。
      // 【補足】`??` は左辺が null/undefined のときだけ右辺を使う演算子。左→右の順に候補を試す。
      const targetViewColumn =
        findLeftGroupOfChatWebview() ??
        findRightGroupOfChatWebview() ??
        vscode.window.activeTextEditor?.viewColumn ??
        vscode.ViewColumn.Active;

      // Open as readonly document in the selected neighboring group and focus it (single click should be enough)
      // 選んだ隣のグループに読み取り専用ドキュメントとして開き、フォーカスする（1 クリックで済むように）。
      const document = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(document, {
        viewColumn: targetViewColumn,
        preview: false,
        preserveFocus: false,
      });

      logger.log(
        '[FileMessageHandler] Created and opened readonly file:',
        uri.toString(),
        'in viewColumn:',
        targetViewColumn,
      );
    } catch (error) {
      logger.error(
        '[FileMessageHandler] Failed to create and open temporary file:',
        error,
      );
      vscode.window.showErrorMessage(
        `Failed to create and open temporary file: ${getErrorMessage(error)}`,
      );
    }
  }

  // 【補足】検索語から大文字小文字を区別しない glob パターンを作る（例: "ab*" → "[aA][bB]\*"）。
  // 英字は [小大] の文字クラスに、glob の特殊記号はバックスラッシュでエスケープする。
  // 【補足】現時点ではこのファイル内でも他でも呼ばれていない（以前の findFiles ベースの検索の名残【推測】）。
  private buildCaseInsensitiveGlob(query: string): string {
    let pattern = '';
    for (const char of query) {
      if (/[a-zA-Z]/.test(char)) {
        pattern += `[${char.toLowerCase()}${char.toUpperCase()}]`;
      } else if (this.globSpecialChars.has(char)) {
        pattern += `\\${char}`;
      } else {
        pattern += char;
      }
    }
    return pattern;
  }
}
