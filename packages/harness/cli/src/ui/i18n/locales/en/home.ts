/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI UI の翻訳辞書のうち、起動直後のホーム画面（ヘッダー、AppHeader.tsx 付近）の文言（英語・基準言語）。
// 主なキーの分類:
// - home.model / home.endpoint: 使用中のモデル名・接続先エンドポイントの表示
// - home.tips.*: 初回向けの使い方ヒント（番号付き）
// - home.releaseNotes.* / home.whatsNew: 新機能・リリースノートの案内
// 英語辞書がキー集合の「正」であり、types.ts の UiMessageKey はこの辞書群のキーから自動生成される。
// 値の中の {name} はプレースホルダーで、表示時に i18n.get(key, { name: ... }) の引数で置き換わる。
// `as const` により各値が文字列リテラル型として固定され、キー名も型として利用できる。
// locales/en/index.ts で他の辞書と 1 つにマージされる。中国語版は locales/zh-CN/home.ts。
export const enHome = {
  'home.model': '{model} (/model to change)',
  'home.endpoint': 'Endpoint: {endpoint}',
  'home.tips.title': 'Tips for getting started',
  'home.tips.context': '1. Use {filename} files to customize interactions',
  'home.tips.help': '2. /help for more information',
  'home.tips.tasks': '3. Ask coding questions, edit code or run commands',
  'home.tips.specific': '4. Be specific for the best results',
  'home.whatsNew.title': "What's new (v{version}):",
  'home.releaseNotes.more': '{command} for more',
  'home.releaseNotes.title': 'Release Notes',
  'home.releaseNotes.empty':
    'No release notes available yet. They will be fetched in the background — please try again in a moment.',
} as const;
