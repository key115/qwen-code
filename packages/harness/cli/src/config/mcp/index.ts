/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: config/mcp ディレクトリのバレル（barrel、再エクスポート専用の入口）。
// MCP サーバーの有効/無効を判定する mcpServerEnablement.ts の公開 API だけを外へ見せる。
// commands/mcp/list.ts などがこのファイル経由で McpServerEnablementManager や
// canLoadServer を import する。`type` 付きの再エクスポートは型情報だけで、
// 実行時の JavaScript には残らない（Java の import と違い、値と型を区別する ESM/TS の仕組み）。

export {
  McpServerEnablementManager,
  canLoadServer,
  normalizeServerId,
  isInSettingsList,
  type McpServerDisplayState,
  type EnablementCallbacks,
  type ServerLoadResult,
} from './mcpServerEnablement.js';
