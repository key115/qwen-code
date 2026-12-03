/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI UI の翻訳辞書のうち、フォルダー信頼（Folder Trust）確認ダイアログの文言（英語・基準言語）。
// 主なキーの分類:
// - trust.*: 「このフォルダーを信頼するか」の説明と選択肢。信頼すると、そのフォルダーのローカル設定
//   （コマンド、フック、MCP サーバー、エージェント、スキル等）が読み込まれ実行され得るため、
//   セキュリティ上の確認として表示される
// 英語辞書がキー集合の「正」であり、types.ts の UiMessageKey はこの辞書群のキーから自動生成される。
// 値の中の {name} はプレースホルダーで、表示時に i18n.get(key, { name: ... }) の引数で置き換わる。
// `as const` により各値が文字列リテラル型として固定され、キー名も型として利用できる。
// locales/en/index.ts で他の辞書と 1 つにマージされる。中国語版は locales/zh-CN/trustPrivacy.ts。
export const enTrustPrivacy = {
  'trust.title': 'Do you trust the files in this folder?',
  'trust.description':
    'Please confirm this is your own project or from a trusted source. Once trusted, {cli} can read, modify, and execute files here, and will load local configurations (commands, hooks, MCP servers, agents, skills, settings).',
  'trust.action.trust': 'Trust folder',
  'trust.action.exit': "Don't trust and exit",
  'trust.discoveryErrors': '❌ Discovery Errors:',
  'trust.securityWarnings': '⚠️ Security Warnings:',
  'trust.contains': 'This folder contains:',
  'trust.group.commands': 'Commands',
  'trust.group.mcp': 'MCP Servers',
  'trust.group.hooks': 'Hooks',
  'trust.group.skills': 'Skills',
  'trust.group.agents': 'Agents',
  'trust.group.settings': 'Setting overrides',
  'trust.exiting': 'The current folder is not trusted. Exiting.',
  'trust.hint.back': 'Esc back',
  'permission.autoClassifierUnavailable':
    'Automatic safety checks are temporarily unavailable. This action needs your approval.',
} as const;
