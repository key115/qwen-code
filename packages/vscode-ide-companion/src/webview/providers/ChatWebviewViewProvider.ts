/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as vscode from 'vscode';
import type { WebViewProvider } from './WebViewProvider.js';

// 【補足】このファイルの役割:
// - VS Code のアクティビティバー（左端のアイコン列）から開くサイドバーに、チャット UI を表示するための
//   WebviewViewProvider 実装。実際の UI・通信処理は WebViewProvider に丸ごと委譲する薄いアダプター。
// - chatViewRegistration.ts の registerChatViewProviders() で生成され、VS Code に登録される。

/**
 * Factory function type that lazily creates a WebViewProvider instance.
 * The provider is only instantiated when VS Code actually opens the view.
 *
 * 日本語
 * WebViewProvider のインスタンスを遅延生成（lazy）するファクトリ関数の型。
 * プロバイダーは、VS Code が実際にビューを開いたときに初めて生成される。
 */
export type WebViewProviderFactory = () => WebViewProvider;

/**
 * WebviewView host for placing the chat UI in the Activity Bar sidebar.
 *
 * Accepts a factory function instead of a pre-built WebViewProvider so the
 * heavyweight provider (QwenAgentManager, ConversationStore, etc.) is only
 * created when VS Code actually opens the view, not at extension startup.
 *
 * 日本語
 * チャット UI をアクティビティバーのサイドバーに配置するための WebviewView ホスト。
 *
 * 生成済みの WebViewProvider ではなくファクトリ関数を受け取る。これにより、重いプロバイダー
 * （QwenAgentManager や ConversationStore などを内部に持つ）は拡張の起動時ではなく、
 * VS Code が実際にビューを開いたときにだけ生成される。
 * 【補足】起動時間を短くするための工夫。サイドバーを一度も開かなければプロバイダーは作られない。
 */
export class ChatWebviewViewProvider implements vscode.WebviewViewProvider {
  private webViewProvider: WebViewProvider | null = null;

  /**
   * @param createWebViewProvider - Factory that creates a WebViewProvider on demand（必要になったときに WebViewProvider を生成するファクトリ）
   */
  constructor(private readonly createWebViewProvider: WebViewProviderFactory) {}

  /**
   * Called by VS Code when the webview view becomes visible for the first time.
   * Creates the WebViewProvider lazily and attaches the webview.
   *
   * 日本語
   * Webview ビューが初めて表示されるときに VS Code から呼ばれる。
   * WebViewProvider を遅延生成し、Webview を接続する。
   *
   * @param webviewView - The webview view created by VS Code（VS Code が生成した Webview ビュー）
   */
  async resolveWebviewView(webviewView: vscode.WebviewView): Promise<void> {
    // Lazily create the provider on first resolve
    // 初回の resolve 時にだけプロバイダーを生成する
    if (!this.webViewProvider) {
      this.webViewProvider = this.createWebViewProvider();
    }

    // Webview options (enableScripts, localResourceRoots) are configured
    // inside WebViewProvider.attachToView — no duplication needed here.
    // Webview のオプション（enableScripts、localResourceRoots）は WebViewProvider.attachToView 内で
    // 設定されるので、ここで重複して設定する必要はない。
    await this.webViewProvider.attachToView(webviewView, webviewView.viewType);
  }
}
