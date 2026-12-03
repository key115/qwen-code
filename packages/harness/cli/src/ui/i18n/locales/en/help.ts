/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI UI の翻訳辞書のうち、ヘルプ表示（/help）とショートカット一覧（/shortcuts）の文言（英語・基準言語）。
// 主なキーの分類:
// - help.*: ヘルプ画面の見出し・基本操作・キーボードショートカットの説明
// - shortcuts.*: ショートカット一覧ダイアログの見出しや各モードの説明
// 英語辞書がキー集合の「正」であり、types.ts の UiMessageKey はこの辞書群のキーから自動生成される。
// 値の中の {name} はプレースホルダーで、表示時に i18n.get(key, { name: ... }) の引数で置き換わる。
// `as const` により各値が文字列リテラル型として固定され、キー名も型として利用できる。
// locales/en/index.ts で他の辞書と 1 つにマージされる。中国語版は locales/zh-CN/help.ts。
export const enHelp = {
  'help.title': 'Help',
  'help.section.basics': 'Basics',
  'help.section.keyboardShortcuts': 'Keyboard Shortcuts',
  'help.basics.context': 'Add files / folders as context',
  'help.basics.shell': 'Execute a shell command directly',
  'help.basics.commands': 'View all available slash commands',
  'help.shortcut.newline.label': '{shortcut} for newline',
  'help.shortcut.newline.description': 'Insert a new line',
  'help.shortcut.submit': 'Send message',
  'help.shortcut.escape': 'Cancel / clear input (double press)',
  'help.shortcut.page': 'Scroll page up / down',
  'help.shortcut.history': 'Cycle prompt history',
  'help.shortcut.editor': 'Open input in external editor',
  'help.shortcut.permissionMode': 'Toggle accept edits mode',
  'help.shortcut.yolo': 'Toggle YOLO mode',
  'help.shortcut.clear': 'Clear the screen',
  'help.shortcut.quit': 'Quit application',
  'shortcuts.title': ' Shortcuts',
  'shortcuts.subtitle': ' See /help for more',
  'shortcuts.shellMode': 'shell mode',
  'shortcuts.selectPath': 'select file or folder',
  'shortcuts.clearRewind': 'clear & rewind',
  'shortcuts.yoloMode': 'YOLO mode',
  'shortcuts.cycleMode': 'cycle mode',
  'shortcuts.pasteImages': 'paste images',
  'shortcuts.rawMarkdown': 'raw markdown mode',
  'shortcuts.reverseSearch': 'reverse-search history',
  'shortcuts.externalEditor': 'open external editor',
  'shortcuts.sideQuestion': 'side question',
} as const;
