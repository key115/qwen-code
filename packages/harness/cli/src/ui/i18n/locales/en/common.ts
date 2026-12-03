/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI UI の翻訳辞書のうち、複数の画面で共通に使う短い文言（英語・基準言語）。
// 主なキーの分類:
// - common.action.*: キャンセル／確定／閉じる などのボタン・操作名
// - auth.hint.*: 認証画面の操作ヒント
// 英語辞書がキー集合の「正」であり、types.ts の UiMessageKey はこの辞書群のキーから自動生成される。
// 値の中の {name} はプレースホルダーで、表示時に i18n.get(key, { name: ... }) の引数で置き換わる。
// `as const` により各値が文字列リテラル型として固定され、キー名も型として利用できる。
// locales/en/index.ts で他の辞書と 1 つにマージされる。中国語版は locales/zh-CN/common.ts。
export const enCommon = {
  'common.action.cancel': 'Cancel',
  'common.action.confirm': 'Confirm',
  'common.action.close': 'Close',
  'auth.hint.navigate': '↑/↓ navigate',
  'auth.hint.select': 'Enter select',
} as const;
