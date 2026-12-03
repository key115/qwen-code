/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { QwenAgentManager } from '../../services/qwenAgentManager.js';
import type { ConversationStore } from '../../services/conversationStore.js';

// 【補足】このファイルの役割: VS Code 拡張の WebView（チャット画面の HTML/React 側）から
// 届くメッセージを処理する「ハンドラー」群の共通インターフェースと抽象基底クラスを定義する。
// - 具象クラス: SessionMessageHandler / FileMessageHandler / EditorMessageHandler /
//   AuthMessageHandler（同じディレクトリ）
// - 振り分け役: MessageRouter.ts が canHandle() で担当ハンドラーを探し handle() を呼ぶ。
// - 全体の流れ: WebView の postMessage → webview/providers/WebViewProvider.ts の
//   onDidReceiveMessage → webview/providers/MessageHandler.ts → MessageRouter.route()
//   → 各ハンドラー。
// Java でいえば「Strategy パターン + Chain of Responsibility」に近い構成。

/**
 * Base message handler interface
 * All sub-handlers should implement this interface
 *
 * 日本語
 * メッセージハンドラーの基本インターフェース。
 * すべてのサブハンドラーはこのインターフェースを実装する。
 * 【補足】message は `{ type, data }` 形式。type が処理の種類（例: 'sendMessage'）、
 * data がその中身。data の型は unknown（Java の Object に近いが、使う前に型チェックや
 * キャストが必須）なので、各ハンドラーが自分で中身を確認してから使う。
 */
export interface IMessageHandler {
  /**
   * Handle message
   *
   * 日本語
   * メッセージを処理する（非同期）。
   * @param message - Message object（メッセージオブジェクト）
   * @returns Promise<void>（処理完了で resolve される Promise。Java の CompletableFuture<Void> 相当）
   */
  handle(message: { type: string; data?: unknown }): Promise<void>;

  /**
   * Check if this handler can handle the message type
   *
   * 日本語
   * このハンドラーが指定のメッセージ種別を処理できるか判定する。
   * 【補足】MessageRouter.route() が登録順にこれを呼び、最初に true を返したハンドラーへ渡す。
   * @param messageType - Message type（メッセージ種別 = message.type）
   * @returns boolean（処理可能なら true）
   */
  canHandle(messageType: string): boolean;
}

/**
 * Base message handler class
 * Provides common dependency injection and helper methods
 *
 * 日本語
 * メッセージハンドラーの抽象基底クラス。
 * 共通の依存（コンストラクタ注入）とヘルパーメソッドを提供する。
 * 【補足】TypeScript では constructor 引数に `protected` などのアクセス修飾子を付けると、
 * 同名フィールドの宣言と代入が自動で行われる（parameter properties）。Java のように
 * フィールドを別途宣言して this.x = x と書く必要はない。
 * - agentManager: Qwen CLI（ACP で通信する子プロセス）との通信窓口
 * - conversationStore: 会話履歴の保存先（拡張側のローカル保存）
 * - currentConversationId: 現在 WebView に表示中の会話（セッション）ID
 * - sendToWebView: 拡張 → WebView へメッセージを送る関数
 * - syncCurrentConversationId: 会話 ID が変わったとき MessageRouter 経由で全ハンドラーに
 *   反映させるためのコールバック（現状 SessionMessageHandler にだけ渡される）
 */
export abstract class BaseMessageHandler implements IMessageHandler {
  constructor(
    protected agentManager: QwenAgentManager,
    protected conversationStore: ConversationStore,
    protected currentConversationId: string | null,
    protected sendToWebView: (message: unknown) => void,
    private readonly syncCurrentConversationId?: (id: string | null) => void,
  ) {}

  abstract handle(message: { type: string; data?: unknown }): Promise<void>;
  abstract canHandle(messageType: string): boolean;

  /**
   * Update current conversation ID
   *
   * 日本語
   * 現在の会話 ID を更新する（このハンドラー内のフィールドだけを書き換える）。
   * 【補足】MessageRouter.setCurrentConversationId() から全ハンドラーに対して呼ばれる。
   */
  setCurrentConversationId(id: string | null): void {
    this.currentConversationId = id;
  }

  /**
   * Update current conversation ID through the owning router when available.
   *
   * 日本語
   * 可能なら所有者である MessageRouter 経由で現在の会話 ID を更新する。
   * 【補足】ハンドラー内で会話を切り替えたとき（新規セッション作成・セッション切替など）に使う。
   * ルーター経由にすることで他のハンドラー（File/Editor/Auth）が持つ ID も同時に更新され、
   * ハンドラー間で「今の会話」がずれるのを防ぐ。コールバックが無ければ自分だけ更新する。
   */
  protected updateCurrentConversationId(id: string | null): void {
    if (this.syncCurrentConversationId) {
      this.syncCurrentConversationId(id);
      return;
    }

    this.currentConversationId = id;
  }

  /**
   * Get current conversation ID
   *
   * 日本語
   * 現在の会話 ID を取得する（未設定なら null）。
   */
  getCurrentConversationId(): string | null {
    return this.currentConversationId;
  }
}
