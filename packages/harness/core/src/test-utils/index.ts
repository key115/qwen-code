/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: core のテスト用ユーティリティ（test-utils）の公開窓口（バレルファイル / barrel file）。
// 他パッケージのテストは `@qwen-code/core/test-utils` 経由でここを import する。
// `export * from` は Java でいう「パッケージの public クラスをまとめて再公開する」イメージで、
// 画像フィクスチャ、モックツール、一時ファイルシステム、テスト用 MCP サーバー、TestRig（E2E 用リグ）をまとめて公開する。
// 【補足】ここに無いヘルパー（config.ts, listed-model.ts など）は、テスト側が個別パスで直接 import する。
export * from './image.js';
export * from './mock-tool.js';

export * from './file-system-test-helpers.js';
export * from './fixtures/agents.js';
export * from './test-mcp-server.js';
export * from './test-rig.js';
