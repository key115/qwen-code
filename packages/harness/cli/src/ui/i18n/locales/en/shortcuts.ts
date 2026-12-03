/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI UI の翻訳辞書のうち、ダイアログ下部などに並べる操作ヒントの部品（英語・基準言語）。
// 主なキーの分類:
// - shortcut.*: 「Esc でキャンセル」「↑↓ で移動」のような 1 個分のヒント
// - shortcutText.ts の formatLocalizedShortcutHint() が " · " 区切りで連結して使う
// 英語辞書がキー集合の「正」であり、types.ts の UiMessageKey はこの辞書群のキーから自動生成される。
// 値の中の {name} はプレースホルダーで、表示時に i18n.get(key, { name: ... }) の引数で置き換わる。
// `as const` により各値が文字列リテラル型として固定され、キー名も型として利用できる。
// locales/en/index.ts で他の辞書と 1 つにマージされる。中国語版は locales/zh-CN/shortcuts.ts。
export const enShortcuts = {
  'shortcut.tabSwitch': 'Tab/←→ switch',
  'shortcut.tabOnlySwitch': 'Tab switch',
  'shortcut.arrowSwitch': '←→ switch',
  'shortcut.navigate': '↑↓ navigate',
  'shortcut.select': 'Enter select',
  'shortcut.confirm': 'Enter confirm',
  'shortcut.toggle': 'Enter toggle',
  'shortcut.enterToList': 'Enter to list',
  'shortcut.cancel': 'Esc cancel',
  'shortcut.close': 'Esc close',
  'shortcut.back': 'Esc back',
  'shortcut.cancelSearch': 'Esc cancel search',
  'shortcut.search': '/ search',
  'shortcut.sessionOnly': 's session only',
  'shortcut.refresh': 'r refresh',
  'shortcut.restartApply': 'r exit and apply',
  'shortcut.tabToggle': 'Tab toggle',
  'shortcut.questionShortcuts': '? for shortcuts',
  'shortcut.tabTwiceMore': 'press tab twice for more',
} as const;
