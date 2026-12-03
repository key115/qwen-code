/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI UI の翻訳辞書のうち、利用量（/usage）画面の文言（簡体字中国語）。
// 主なキーの分類:
// - usage.dedicatedPackages.*: 専用パッケージ（利用枠）の残量・有効期限・対象モデルの表示
// 各キーの意味は英語版 locales/en/usage.ts の同じキーの値を参照（内容は同じで言語だけが違う）。
// 末尾の `satisfies Record<keyof typeof ...>` により、英語版と同じキーがすべて揃っていることを
// コンパイル時に検査する（キーの不足・余分があると型エラー）。{name} 形式のプレースホルダー名も
// 英語版と一致している必要があり、それは catalog.test.ts で検査される。
import type { enUsage } from '../en/usage.js';

export const zhCNUsage = {
  'usage.dedicatedPackages.title': '个人专属资源包',
  'usage.dedicatedPackages.remaining': '剩余 {remaining}',
  'usage.dedicatedPackages.expires': '{date} 到期',
  'usage.dedicatedPackages.available': '可用',
  'usage.dedicatedPackages.unavailable': '不可用',
  'usage.dedicatedPackages.exhausted': '已用尽',
  'usage.dedicatedPackages.expired': '已过期',
  'usage.dedicatedPackages.suspended': '已暂停',
  'usage.dedicatedPackages.applicableModels': '适用模型：{models}',
} as const satisfies Record<keyof typeof enUsage, string>;
