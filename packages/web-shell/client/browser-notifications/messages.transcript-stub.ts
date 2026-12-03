/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// browser-notifications/messages.ts の代わりに使われる空の差し替えモジュール（stub）。
// vite.lib.config.ts の TRANSCRIPT_STUBS により、transcript（読み取り専用の会話ログ表示）向けビルドでは
// messages.ts がこのファイルに置き換えられる。トランスクリプト表示ではブラウザ通知を使わないので、
// 文言辞書を空にしてバンドルサイズを減らす。export 名は i18n.tsx 等からの import を壊さないよう本体と揃えている。
export const BROWSER_NOTIFICATION_MESSAGES_EN = {};
export const BROWSER_NOTIFICATION_MESSAGES_ZH = {};
export const BROWSER_NOTIFICATION_MESSAGES_RU = {};
