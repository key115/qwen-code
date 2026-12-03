/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: メッセージ整形関数を core パッケージ
// （packages/harness/core/src/i18n/message-format.ts）から再エクスポートする。
// - formatMessage: "Hello {name}" のような {name} プレースホルダーを値で置換して文字列を返す
// - tokenizeMessage: テンプレートを「テキスト」「プレースホルダー」のトークン配列に分解する
//   （RichMessage.tsx の <T> が React 要素を差し込む際に使う）
// - getPlaceholderNames: テンプレート中のプレースホルダー名一覧（翻訳間で引数が揃っているかのテスト等で使う）
export {
  formatMessage,
  tokenizeMessage,
  getPlaceholderNames,
} from '@qwen-code/core';
export type { MessageToken } from '@qwen-code/core';
