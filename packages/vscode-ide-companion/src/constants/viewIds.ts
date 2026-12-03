/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * WebviewView ID for the chat UI host.
 * This ID must match the `views` contribution declared in package.json.
 *
 * 日本語
 * チャット UI をホストする WebviewView の ID。
 * package.json で宣言している `views` コントリビューションの ID と一致させる必要がある。
 * 【補足】このファイルの役割: サイドバー（アクティビティバー）のチャットビュー ID を一元管理する。
 * extension.ts のビュー登録や commands/index.ts の focusChat コマンド（`<ID>.focus`）で使われる。
 */
export const CHAT_VIEW_ID_SIDEBAR = 'qwen-code.chatView.sidebar';
