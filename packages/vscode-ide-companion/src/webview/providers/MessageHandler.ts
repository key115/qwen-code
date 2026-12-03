/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as vscode from 'vscode';
import type { QwenAgentManager } from '../../services/qwenAgentManager.js';
import type { ConversationStore } from '../../services/conversationStore.js';
import { MessageRouter } from '../handlers/MessageRouter.js';

// 【補足】このファイルの役割:
// - Webview（チャット画面）から届いたメッセージを、種類ごとの処理（handlers/ 配下）へ振り分ける窓口。
// - 実処理は handlers/MessageRouter.ts に委譲しており、このクラスは古いインターフェースを保つための薄いラッパー。
// - providers/WebViewProvider.ts のコンストラクタで生成され、Webview からの受信時に route() が呼ばれる。

/**
 * MessageHandler (Refactored Version)
 * This is a lightweight wrapper class that internally uses MessageRouter and various sub-handlers
 * Maintains interface compatibility with the original code
 *
 * 日本語
 * MessageHandler（リファクタリング版）
 * 内部で MessageRouter と各種サブハンドラーを使う軽量なラッパークラス。
 * 元のコードとのインターフェース互換性を維持している。
 */
export class MessageHandler {
  private router: MessageRouter;

  constructor(
    agentManager: QwenAgentManager,
    conversationStore: ConversationStore,
    currentConversationId: string | null,
    sendToWebView: (message: unknown) => void,
  ) {
    this.router = new MessageRouter(
      agentManager,
      conversationStore,
      currentConversationId,
      sendToWebView,
    );
  }

  /**
   * Route messages to the corresponding handler
   *
   * 日本語
   * メッセージを対応するハンドラーへ振り分ける。
   * 【補足】message.type（例: 'sendMessage' など）をキーに処理を選ぶ。
   */
  async route(message: { type: string; data?: unknown }): Promise<void> {
    await this.router.route(message);
  }

  /**
   * Set current session ID
   *
   * 日本語
   * 現在のセッション（会話）ID を設定する。
   */
  setCurrentConversationId(id: string | null): void {
    this.router.setCurrentConversationId(id);
  }

  /**
   * Get current session ID
   *
   * 日本語
   * 現在のセッション（会話）ID を取得する。
   */
  getCurrentConversationId(): string | null {
    return this.router.getCurrentConversationId();
  }

  /**
   * Set auth interactive handler — interactive auth flow.
   *
   * 日本語
   * 対話型の認証フローを処理するハンドラーを設定する。
   * 【注意: 実装との差異】このコメントは直下の setSubscriptionAuthHandler（サブスクリプションの
   * ログアウト/アップグレード操作）に付いているが、文言は次の setAuthInteractiveHandler の説明に近い。
   */
  setSubscriptionAuthHandler(
    handler: (action?: 'logout' | 'upgrade') => Promise<void>,
  ): void {
    this.router.setSubscriptionAuthHandler(handler);
  }

  // 【補足】プロバイダー設定（ProviderConfig）とユーザー入力（API キー等）を受け取って認証を行うハンドラーを設定する。
  // `import('...').Type` はインライン型 import。ファイル先頭に import 文を書かずに型だけ参照する書き方。
  setAuthInteractiveHandler(
    handler: (
      config: import('@qwen-code/qwen-code-core').ProviderConfig,
      inputs: import('@qwen-code/qwen-code-core').ProviderSetupInputs,
    ) => Promise<void>,
  ): void {
    this.router.setAuthInteractiveHandler(handler);
  }

  /**
   * Append stream content
   *
   * 日本語
   * ストリーミングで届いた応答の断片（chunk）を追記する。
   */
  appendStreamContent(chunk: string): void {
    this.router.appendStreamContent(chunk);
  }

  // 【補足】ワークスペース内のファイル変更監視を開始する。戻り値の Disposable を dispose() すると監視が止まる。
  setupFileWatchers(): vscode.Disposable {
    return this.router.setupFileWatchers();
  }
}
