/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI UI の翻訳辞書のうち、起動直後のホーム画面（ヘッダー、AppHeader.tsx 付近）の文言（簡体字中国語）。
// 主なキーの分類:
// - home.model / home.endpoint: 使用中のモデル名・接続先エンドポイントの表示
// - home.tips.*: 初回向けの使い方ヒント（番号付き）
// - home.releaseNotes.* / home.whatsNew: 新機能・リリースノートの案内
// 各キーの意味は英語版 locales/en/home.ts の同じキーの値を参照（内容は同じで言語だけが違う）。
// 末尾の `satisfies Record<keyof typeof ...>` により、英語版と同じキーがすべて揃っていることを
// コンパイル時に検査する（キーの不足・余分があると型エラー）。{name} 形式のプレースホルダー名も
// 英語版と一致している必要があり、それは catalog.test.ts で検査される。
import type { enHome } from '../en/home.js';

export const zhCNHome = {
  'home.model': '{model}（使用 /model 切换）',
  'home.endpoint': '端点：{endpoint}',
  'home.tips.title': '快速入门提示',
  'home.tips.context': '1. 使用 {filename} 文件自定义交互方式',
  'home.tips.help': '2. 使用 /help 查看更多信息',
  'home.tips.tasks': '3. 可以询问代码、编辑代码或运行命令',
  'home.tips.specific': '4. 描述越具体，结果越准确',
  'home.whatsNew.title': 'v{version} 新增内容：',
  'home.releaseNotes.more': '使用 {command} 查看更多',
  'home.releaseNotes.title': '版本更新',
  'home.releaseNotes.empty': '暂无版本更新，后台正在获取，请稍后重试。',
} as const satisfies Record<keyof typeof enHome, string>;
