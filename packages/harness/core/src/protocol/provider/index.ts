/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: protocol/provider/ の公開窓口。外部（../index.ts 経由）に公開するのは
// 会話履歴を API 送信用に正規化する normalizeMessagesForAPI と、空の使用量オブジェクトを作る cloneUsage のみ。
// 他のファイル（sse-client.ts 等）は必要な箇所から直接 import される。

// Request converter
// リクエスト変換
export { normalizeMessagesForAPI } from './request-converter.js';

// Utilities
// ユーティリティ
export { cloneUsage } from './empty-usage.js';
