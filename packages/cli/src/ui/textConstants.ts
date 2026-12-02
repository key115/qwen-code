/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スクリーンリーダー（screen reader）向けモードで出力する
// 固定文言の定数集。視覚的な装飾（アイコンや色）の代わりに、読み上げで発話者や状態が分かるよう
// テキストの接頭辞・状態語を付ける。主な利用箇所は components/InputPrompt.tsx、
// components/RespondingSpinner.tsx、components/messages/ConversationMessages.tsx など。
// 【補足】ユーザー発言の先頭に付ける接頭辞。
export const SCREEN_READER_USER_PREFIX = 'User: ';

// 【補足】モデル（LLM）応答の先頭に付ける接頭辞。
export const SCREEN_READER_MODEL_PREFIX = 'Model: ';

// 【補足】読み込み中／応答生成中を表す状態語。スピナーのアニメーションの代わりに使われる。
export const SCREEN_READER_LOADING = 'loading';

export const SCREEN_READER_RESPONDING = 'responding';
