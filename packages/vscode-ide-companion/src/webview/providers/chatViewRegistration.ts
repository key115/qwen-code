/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as vscode from 'vscode';
import { CHAT_VIEW_ID_SIDEBAR } from '../../constants/viewIds.js';
import {
  ChatWebviewViewProvider,
  type WebViewProviderFactory,
} from './ChatWebviewViewProvider.js';

// 【補足】このファイルの役割:
// - サイドバー版チャットビュー（ビュー ID: CHAT_VIEW_ID_SIDEBAR）を VS Code に登録する。
// - packages/vscode-ide-companion/src/extension.ts の activate() から呼ばれる。
// - 戻り値の Disposable を context.subscriptions に積むことで、拡張の無効化時に登録が自動解除される。
// - retainContextWhenHidden: true は、サイドバーを隠しても Webview の中身（React の状態や通信）を破棄せず保持する設定。
//   false だと隠すたびに Webview が作り直され、表示中の会話が消えてしまう（代わりにメモリ使用量は増える）。

export function registerChatViewProviders(params: {
  context: vscode.ExtensionContext;
  createViewProvider: WebViewProviderFactory;
}): void {
  const { context, createViewProvider } = params;

  const sidebarViewProvider = new ChatWebviewViewProvider(createViewProvider);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      CHAT_VIEW_ID_SIDEBAR,
      sidebarViewProvider,
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
  );
}
