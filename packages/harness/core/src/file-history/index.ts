/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: file-history モジュールの公開窓口（バレルファイル）。
// ./file-history.ts の export をすべて再エクスポートし、利用側は 'file-history/index.js' から import できる。
export * from './file-history.js';
