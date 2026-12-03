/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 英語（en）と簡体字中国語（zh-CN）の翻訳辞書（カタログ）を
// まとめて再エクスポートするだけの窓口。実体は locales/<言語>/index.ts にある。
// 現状の利用元は catalog.test.ts（zh-CN と en のキー集合が一致し、プレースホルダー名も揃っているかの検査）。
export { enCatalog } from './locales/en/index.js';
export { zhCNCatalog } from './locales/zh-CN/index.js';
