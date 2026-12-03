/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./messages.ts（MCP App 関連 UI の英/中/露メッセージ辞書）の空の差し替え版。
// 読み取り専用トランスクリプト（会話記録のエクスポート HTML）用のビルドでは、vite.lib.config.ts の
// 置換設定によりこのスタブが使われ、不要な辞書をバンドルに含めずサイズを抑える。
// export の名前（形状）は本体と同じにしておく必要がある（import 側が壊れないため）。
export const MCP_APP_MESSAGES_EN = {};
export const MCP_APP_MESSAGES_ZH = {};
export const MCP_APP_MESSAGES_RU = {};
