/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI UI の翻訳辞書のうち、利用量（/usage）画面の文言（英語・基準言語）。
// 主なキーの分類:
// - usage.dedicatedPackages.*: 専用パッケージ（利用枠）の残量・有効期限・対象モデルの表示
// 英語辞書がキー集合の「正」であり、types.ts の UiMessageKey はこの辞書群のキーから自動生成される。
// 値の中の {name} はプレースホルダーで、表示時に i18n.get(key, { name: ... }) の引数で置き換わる。
// `as const` により各値が文字列リテラル型として固定され、キー名も型として利用できる。
// locales/en/index.ts で他の辞書と 1 つにマージされる。中国語版は locales/zh-CN/usage.ts。
export const enUsage = {
  'usage.dedicatedPackages.title': 'Dedicated Resource Packages',
  'usage.dedicatedPackages.remaining': '{remaining} remaining',
  'usage.dedicatedPackages.expires': 'Expires {date}',
  'usage.dedicatedPackages.available': 'Available',
  'usage.dedicatedPackages.unavailable': 'Unavailable',
  'usage.dedicatedPackages.exhausted': 'Exhausted',
  'usage.dedicatedPackages.expired': 'Expired',
  'usage.dedicatedPackages.suspended': 'Suspended',
  'usage.dedicatedPackages.applicableModels': 'Available for: {models}',
} as const;
