/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スクリーンリーダー（screen reader、画面読み上げソフト）向けに使う
// 固定文字列をまとめた定数ファイル。
// - SCREEN_READER_USER_PREFIX: ユーザー入力欄の aria-label（ui/components/InputPrompt.tsx）。
// - SCREEN_READER_LOADING / SCREEN_READER_RESPONDING: 応答待ちスピナーの読み上げ文言
//   （ui/components/ModelRespondingSpinner.tsx）。
// - SCREEN_READER_MODEL_PREFIX: モデル発言の aria-label（ui/components/messages/AssistantMessage.tsx など）。
// 文言を 1 か所にまとめ、表示側と読み上げ側で表記揺れが起きないようにしている。

export const SCREEN_READER_USER_PREFIX = 'User: ';

export const SCREEN_READER_MODEL_PREFIX = 'Model: ';

export const SCREEN_READER_LOADING = 'loading';

export const SCREEN_READER_RESPONDING = 'responding';
