/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { logger } from '../../utils/logger.js';
import type * as vscode from 'vscode';
import type { IMessageHandler } from './BaseMessageHandler.js';
import type { QwenAgentManager } from '../../services/qwenAgentManager.js';
import type { ConversationStore } from '../../services/conversationStore.js';
import { SessionMessageHandler } from './SessionMessageHandler.js';
import { FileMessageHandler } from './FileMessageHandler.js';
import { EditorMessageHandler } from './EditorMessageHandler.js';
import { AuthMessageHandler } from './AuthMessageHandler.js';

// 【補足】このファイルの役割: WebView から届いたメッセージを、種別（message.type）に応じて
// 4 つのハンドラー（Session / File / Editor / Auth）のどれかへ振り分ける「ルーター」。
// - 生成元: webview/providers/MessageHandler.ts（薄いラッパー）。さらにその生成元は
//   webview/providers/WebViewProvider.ts。
// - WebViewProvider の onDidReceiveMessage で受けたメッセージが route() に渡される。
// - 現在の会話 ID を一元管理し、全ハンドラーへ同期させる役目も持つ。

/**
 * Message Router
 * Routes messages to appropriate handlers
 *
 * 日本語
 * メッセージルーター。メッセージを適切なハンドラーへ振り分ける。
 */
export class MessageRouter {
  private handlers: IMessageHandler[] = [];
  private sessionHandler: SessionMessageHandler;
  private authHandler: AuthMessageHandler;
  private fileHandler: FileMessageHandler;
  private currentConversationId: string | null = null;

  constructor(
    agentManager: QwenAgentManager,
    conversationStore: ConversationStore,
    currentConversationId: string | null,
    sendToWebView: (message: unknown) => void,
  ) {
    this.currentConversationId = currentConversationId;

    // Initialize all handlers
    // 全ハンドラーを初期化する。
    // 【補足】全ハンドラーが同じ agentManager / conversationStore / sendToWebView を共有する。
    // SessionMessageHandler だけは最後の引数で「会話 ID が変わったらルーター経由で全体に
    // 反映する」コールバックを受け取る（会話を作成・切替するのは主にセッション側のため）。
    this.sessionHandler = new SessionMessageHandler(
      agentManager,
      conversationStore,
      currentConversationId,
      sendToWebView,
      (id) => this.setCurrentConversationId(id),
    );

    this.fileHandler = new FileMessageHandler(
      agentManager,
      conversationStore,
      currentConversationId,
      sendToWebView,
    );

    const editorHandler = new EditorMessageHandler(
      agentManager,
      conversationStore,
      currentConversationId,
      sendToWebView,
    );

    this.authHandler = new AuthMessageHandler(
      agentManager,
      conversationStore,
      currentConversationId,
      sendToWebView,
    );

    // Register handlers in order of priority
    // 優先度順にハンドラーを登録する。
    // 【補足】route() は配列の先頭から canHandle() を試すので、同じ type を複数のハンドラーが
    // 受け付ける場合は先に並んでいる方が勝つ。
    this.handlers = [
      this.sessionHandler,
      this.fileHandler,
      editorHandler,
      this.authHandler,
    ];
  }

  // 【補足】ワークスペースのファイル変更監視を開始する（FileMessageHandler に委譲）。
  // 戻り値の Disposable は VS Code の「後片付け用オブジェクト」で、dispose() で監視を止める。
  setupFileWatchers(): vscode.Disposable {
    return this.fileHandler.setupFileWatchers();
  }

  /**
   * Route message to appropriate handler
   *
   * 日本語
   * メッセージを適切なハンドラーへ振り分ける。
   * 【補足】担当が見つからなければ警告ログだけ出して何もしない。ハンドラー内の例外は
   * ログ後に再 throw し、呼び出し元（WebViewProvider）側でも扱えるようにしている。
   */
  async route(message: { type: string; data?: unknown }): Promise<void> {
    logger.log('[MessageRouter] Routing message:', message.type);

    // Find appropriate handler
    // 担当ハンドラーを探す（Array.find は最初に条件を満たした要素を返す）。
    const handler = this.handlers.find((h) => h.canHandle(message.type));

    if (handler) {
      try {
        await handler.handle(message);
      } catch (error) {
        logger.error('[MessageRouter] Handler error:', error);
        throw error;
      }
    } else {
      logger.warn(
        '[MessageRouter] No handler found for message type:',
        message.type,
      );
    }
  }

  /**
   * Set current conversation ID
   *
   * 日本語
   * 現在の会話 ID を設定し、全ハンドラーに伝播させる。
   */
  setCurrentConversationId(id: string | null): void {
    this.currentConversationId = id;
    // Update all handlers
    // 全ハンドラーを更新する。
    // 【補足】`'setCurrentConversationId' in handler` は「そのメソッドを持つか」の実行時チェック。
    // IMessageHandler インターフェースには含まれないため、型アサーション（as）で呼べる形にしている。
    this.handlers.forEach((handler) => {
      if ('setCurrentConversationId' in handler) {
        (
          handler as { setCurrentConversationId: (id: string | null) => void }
        ).setCurrentConversationId(id);
      }
    });
  }

  /**
   * Get current conversation ID
   *
   * 日本語
   * 現在の会話 ID を取得する。
   */
  getCurrentConversationId(): string | null {
    return this.currentConversationId;
  }

  /**
   * Set auth interactive handler — interactive auth flow.
   * Also registers the handler on the session handler so
   * "Configure" prompts in session flows trigger the interactive flow.
   *
   * 日本語
   * 対話式の認証ハンドラーを設定する（対話的な認証フロー）。
   * セッション処理中の「Configure（設定）」プロンプトから対話フローが起動するよう、
   * セッションハンドラーにも登録する。
   * 【注意: 実装との差異】このメソッドは AuthMessageHandler に subscription（サブスクリプション
   * 認証: ログアウト/アップグレード）用ハンドラーを渡すだけで、セッションハンドラーへの登録は
   * 行っていない。説明にある「セッションハンドラーにも登録」は直下の
   * setAuthInteractiveHandler() の動作。
   */
  setSubscriptionAuthHandler(
    handler: (action?: 'logout' | 'upgrade') => Promise<void>,
  ): void {
    this.authHandler.setSubscriptionAuthHandler(handler);
  }

  // 【補足】プロバイダー設定（API キー等）を対話的に行うハンドラーを登録する。
  // 引数の型 `import('...').ProviderConfig` は「型だけをインラインで import する」TypeScript 構文。
  // 呼び出し元: WebViewProvider.ts（MessageHandler 経由）。
  setAuthInteractiveHandler(
    handler: (
      config: import('@qwen-code/qwen-code-core').ProviderConfig,
      inputs: import('@qwen-code/qwen-code-core').ProviderSetupInputs,
    ) => Promise<void>,
  ): void {
    this.authHandler.setAuthInteractiveHandler(handler);
    // SessionMessageHandler's authHandler is a simple () => Promise<void>.
    // Wrap so "Configure" prompts trigger the full interactive auth QuickPick.
    // SessionMessageHandler の authHandler は単純な () => Promise<void> 型。
    // そこでラップして、「Configure」プロンプトから完全な対話式認証 QuickPick
    // （VS Code 上部に出る選択リスト UI）が起動するようにする。
    // 【補足】`?.` はオプショナルチェーン。setAuthHandler が無ければ呼ばずに終わる。
    this.sessionHandler?.setAuthHandler?.(() =>
      this.authHandler.handle({ type: 'auth' }),
    );
  }

  /**
   * Append stream content
   *
   * 日本語
   * ストリーミング中の応答テキスト断片（chunk）を追記する（SessionMessageHandler に委譲）。
   */
  appendStreamContent(chunk: string): void {
    this.sessionHandler.appendStreamContent(chunk);
  }
}
