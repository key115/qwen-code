/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI UI の翻訳辞書のうち、複数の画面で共通に使う短い文言（簡体字中国語）。
// 主なキーの分類:
// - common.action.*: キャンセル／確定／閉じる などのボタン・操作名
// - auth.hint.*: 認証画面の操作ヒント
// 各キーの意味は英語版 locales/en/common.ts の同じキーの値を参照（内容は同じで言語だけが違う）。
// 末尾の `satisfies Record<keyof typeof ...>` により、英語版と同じキーがすべて揃っていることを
// コンパイル時に検査する（キーの不足・余分があると型エラー）。{name} 形式のプレースホルダー名も
// 英語版と一致している必要があり、それは catalog.test.ts で検査される。
import type { enCommon } from '../en/common.js';

export const zhCNCommon = {
  'common.action.cancel': '取消',
  'common.action.confirm': '确认',
  'common.action.close': '关闭',
  'auth.hint.navigate': '↑/↓ 导航',
  'auth.hint.select': 'Enter 选择',
} as const satisfies Record<keyof typeof enCommon, string>;
