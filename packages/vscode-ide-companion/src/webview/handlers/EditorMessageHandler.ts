/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { logger } from '../../utils/logger.js';
import * as vscode from 'vscode';
import { BaseMessageHandler } from './BaseMessageHandler.js';
import { getFileName } from '../utils/webviewUtils.js';
import { getErrorMessage } from '../../utils/errorMessage.js';

// 【補足】このファイルの役割: WebView（チャット画面）からの「エディター操作系」メッセージを処理する。
// - 'openExternalUrl': チャット内のリンクを外部ブラウザで開く（EmbeddedApp.tsx から送信）
// - 'getActiveEditor': 今アクティブなファイル名・選択行を WebView に返す
// - 'focusActiveEditor': チャットからエディターへフォーカスを戻す
// MessageRouter.ts に登録され、canHandle() が true の種別だけがここへ来る。

/**
 * Editor message handler
 * Handles all editor state-related messages
 *
 * 日本語
 * エディターメッセージハンドラー。
 * エディターの状態に関するメッセージをすべて扱う。
 */
export class EditorMessageHandler extends BaseMessageHandler {
  canHandle(messageType: string): boolean {
    return ['getActiveEditor', 'focusActiveEditor', 'openExternalUrl'].includes(
      messageType,
    );
  }

  async handle(message: { type: string; data?: unknown }): Promise<void> {
    switch (message.type) {
      case 'openExternalUrl':
        await this.handleOpenExternalUrl(message.data);
        break;

      case 'getActiveEditor':
        await this.handleGetActiveEditor();
        break;

      case 'focusActiveEditor':
        await this.handleFocusActiveEditor();
        break;

      default:
        logger.warn(
          '[EditorMessageHandler] Unknown message type:',
          message.type,
        );
        break;
    }
  }

  // 【補足】WebView から渡された URL を OS の既定ブラウザで開く。
  // WebView は信頼できない入力源として扱い、次の手順で安全確認してから開く:
  //   1. data.url が文字列か確認（unknown 型なので実行時チェックが必要）
  //   2. new URL() でパース（不正な形式ならここで例外）
  //   3. http/https 以外（file:, vscode:, javascript: など）や、ユーザー名・パスワード入りの
  //      URL（https://user:pass@host のようなフィッシングに使われがちな形式）を拒否
  //   4. vscode.env.openExternal で開き、false（開けなかった）ならエラー
  // 失敗はすべて 'error' メッセージとして WebView に通知し、画面に表示させる。
  private async handleOpenExternalUrl(data: unknown): Promise<void> {
    const value =
      data && typeof data === 'object'
        ? (data as { url?: unknown }).url
        : undefined;
    try {
      if (typeof value !== 'string') throw new Error('Invalid external URL.');
      const url = new URL(value);
      if (
        !['https:', 'http:'].includes(url.protocol) ||
        url.username ||
        url.password
      ) {
        throw new Error('Only HTTP and HTTPS URLs can be opened.');
      }
      if (!(await vscode.env.openExternal(vscode.Uri.parse(url.toString())))) {
        throw new Error(
          'Could not open the browser. Please use the displayed link.',
        );
      }
    } catch (error) {
      this.sendToWebView({
        type: 'error',
        data: { message: getErrorMessage(error) },
      });
    }
  }

  /**
   * Get current active editor info
   *
   * 日本語
   * 現在アクティブなエディターの情報を取得し、'activeEditorChanged' として WebView に送る。
   * 【補足】WebView 側はこれで入力欄付近に「今開いているファイル（と選択行）」を表示し、
   * 会話のコンテキストとして添付できるようにする。VS Code の行番号は 0 始まりなので
   * +1 して人間向けの 1 始まりにしている。エディターが無ければ全項目 null を送る。
   */
  private async handleGetActiveEditor(): Promise<void> {
    try {
      const activeEditor = vscode.window.activeTextEditor;

      if (activeEditor) {
        const filePath = activeEditor.document.uri.fsPath;
        const fileName = getFileName(filePath);

        let selectionInfo = null;
        if (!activeEditor.selection.isEmpty) {
          const selection = activeEditor.selection;
          selectionInfo = {
            startLine: selection.start.line + 1,
            endLine: selection.end.line + 1,
          };
        }

        this.sendToWebView({
          type: 'activeEditorChanged',
          data: { fileName, filePath, selection: selectionInfo },
        });
      } else {
        this.sendToWebView({
          type: 'activeEditorChanged',
          data: { fileName: null, filePath: null, selection: null },
        });
      }
    } catch (error) {
      logger.error(
        '[EditorMessageHandler] Failed to get active editor:',
        error,
      );
    }
  }

  /**
   * Focus on active editor
   *
   * 日本語
   * アクティブなエディターにフォーカスを移す。
   * 【補足】preserveFocus: false で、チャット画面からエディターへキーボードフォーカスを移す。
   */
  private async handleFocusActiveEditor(): Promise<void> {
    try {
      const activeEditor = vscode.window.activeTextEditor;

      if (activeEditor) {
        await vscode.window.showTextDocument(activeEditor.document, {
          viewColumn: activeEditor.viewColumn,
          preserveFocus: false,
        });
      } else {
        // If no active editor, show file picker
        // アクティブなエディターが無ければ、ファイル選択ダイアログを表示する
        // （初期フォルダは最初のワークスペースフォルダ）。
        const uri = await vscode.window.showOpenDialog({
          defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
          canSelectMany: false,
          canSelectFiles: true,
          canSelectFolders: false,
          openLabel: 'Open',
        });

        if (uri && uri.length > 0) {
          await vscode.window.showTextDocument(uri[0]);
        }
      }
    } catch (error) {
      logger.error(
        '[EditorMessageHandler] Failed to focus active editor:',
        error,
      );
      vscode.window.showErrorMessage(
        `Failed to focus editor: ${getErrorMessage(error)}`,
      );
    }
  }
}
