/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール出力マスキング（tool output masking）の既定値定数。
// packages/harness/core/src/config/config.ts が、ユーザー設定で値が省略されたときの
// フォールバックとして使う。値は profiles.ts の generalistProfile と同じ。

// Defaults retained for the existing context-management configuration contract.
// 既存のコンテキスト管理設定の契約（互換性）を保つために残している既定値。
export const DEFAULT_TOOL_PROTECTION_THRESHOLD = 50000;
export const DEFAULT_MIN_PRUNABLE_TOKENS_THRESHOLD = 30000;
export const DEFAULT_PROTECT_LATEST_TURN = true;
