/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI UI の翻訳辞書のうち、セッション一覧・再開（/resume など）画面の文言（英語・基準言語）。
// 主なキーの分類:
// - session.header / session.sort* / session.scope.*: 一覧の見出し、並び順、表示範囲
// - session.hint.*: 画面下部の操作ヒント
// - session.preview.* / session.delete.* / session.search.*: プレビュー、削除確認、検索
// 英語辞書がキー集合の「正」であり、types.ts の UiMessageKey はこの辞書群のキーから自動生成される。
// 値の中の {name} はプレースホルダーで、表示時に i18n.get(key, { name: ... }) の引数で置き換わる。
// `as const` により各値が文字列リテラル型として固定され、キー名も型として利用できる。
// locales/en/index.ts で他の辞書と 1 つにマージされる。中国語版は locales/zh-CN/session.ts。
export const enSession = {
  'session.title': 'Chat',
  'session.preview.title': 'Chat Preview',
  'session.header': 'Chat Sessions ({count}, {scope}',
  'session.header.currentBranch': ', current branch',
  'session.header.filtered': ', filtered',
  'session.header.close': ')',
  'session.scope.allProjects': 'all projects',
  'session.scope.currentWorktree': 'current worktree',
  'session.scope.currentWorktreeSearch': 'the current worktree',
  'session.scope.allWorktrees': 'all worktrees',
  'session.sorted': 'sorted by {field} {direction}',
  'session.sort.date': 'date',
  'session.sort.messages': 'messages',
  'session.sort.name': 'name',
  'session.sort.direction.asc': 'asc',
  'session.sort.direction.desc': 'desc',
  'session.role.you': 'You:   ',
  'session.role.model': 'Model: ',
  'session.matches.more': ' (+{count} more)',
  'session.current': '(current)',
  'session.loop': '[loop]',
  'session.noMessages': '(No messages)',
  'session.messageCount.one': '{count} message',
  'session.messageCount.other': '{count} messages',
  'session.path': 'Path:',
  'session.loading': 'Loading sessions…',
  'session.projectRestore.loading': 'Restoring project resources…',
  'session.projectRestore.failed':
    'Unable to restore the project runtime. Session files were preserved. Restart the CLI to resume the selected session.',
  'session.error.prefix': 'Error:',
  'session.error.unknown': 'Unknown error',
  'session.empty.currentWorktree': 'No sessions found in the current worktree.',
  'session.empty.all': 'No auto-saved conversations found.',
  'session.hint.exit': 'Press q to exit',
  'session.search.label': 'Search:',
  'session.search.cancel': 'Esc cancel search',
  'session.search.noResults':
    "No sessions found matching '{query}' in {scope}.",
  'session.preview.loading': 'Loading session...',
  'session.preview.failed': 'Failed to load session preview:',
  'session.preview.recovery': 'Press Esc to return to the session list.',
  'session.delete.confirm': 'Delete session “{session}”?',
  'session.delete.deleting': 'Deleting session…',
  'session.delete.failed': 'Failed to delete session:',
  'session.hint.confirmDelete': 'Enter to delete',
  'session.hint.cancelDelete': 'Esc to cancel',
  'session.hint.navigate': '↑↓ navigate',
  'session.hint.select': 'Enter select',
  'session.hint.sortReverse': 's sort · r reverse',
  'session.hint.delete': 'x delete',
  'session.hint.firstLast': 'g/G first/last',
  'session.hint.halfPage': 'u/d half-page',
  'session.hint.hideShortcuts': '? hide shortcuts',
  'session.hint.search': '/ search',
  'session.hint.shortcuts': '? for shortcuts',
  'session.hint.allProjects': 'Ctrl+A show all projects',
  'session.hint.currentRepo': 'Ctrl+A only show current repo',
  'session.hint.allWorktrees': 'Ctrl+W show all worktrees',
  'session.hint.currentWorktree': 'Ctrl+W show current worktree',
  'session.hint.currentBranch': 'Ctrl+B only show current branch',
  'session.hint.allBranches': 'Ctrl+B show all branches',
  'session.hint.preview': 'Space preview',
  'session.hint.close': 'Esc close',
  'session.hint.resume': 'Enter resume',
  'session.hint.goBack': 'Esc go back',
  'session.hint.cancel': 'Esc cancel',
} as const;
