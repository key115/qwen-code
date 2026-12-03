/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// Webview（チャット UI）から拡張ホストへ送られるメッセージで使う型。
// InlineFilePayload は、ユーザーがチャットに添付したテキストファイル 1 件分（ファイル名・MIME タイプ・本文）。
// packages/vscode-ide-companion/src/webview/handlers/SessionMessageHandler.ts の appendInlineFiles() で
// `<attached_file name=... media_type=...>本文</attached_file>` の形でプロンプト末尾に埋め込まれる。
export interface InlineFilePayload {
  name: string;
  mediaType: string;
  text: string;
}
