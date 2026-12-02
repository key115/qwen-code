/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: message-deletion-messages.ts の「トランスクリプト用ビルド」向け差し替え版（スタブ）。
// packages/web-shell/vite.lib.config.ts の TRANSCRIPT_STUBS で、`--mode transcript` ビルド時に
// message-deletion-messages.ts がこのファイルへ置き換えられる。
// トランスクリプト（`/export html` に埋め込まれる読み取り専用の会話ログ表示）ではメッセージ削除 UI が
// 一切表示されないため、文言を空オブジェクトにしてバンドルサイズ（バイト予算）を節約している。
// 【補足】エクスポート名は本体と同じにしておく必要がある（i18n.tsx / i18n-zh-cn.ts / i18n-ru.ts が
// 同名で import するため）。値が空なので、該当キーは翻訳なし扱いになる。
export const MESSAGE_DELETION_MESSAGES_EN = {};
export const MESSAGE_DELETION_MESSAGES_ZH = {};
export const MESSAGE_DELETION_MESSAGES_RU = {};
