/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-plugins-v1 形式（ルートに agent-plugins.org のスキーマを宣言した
// plugin.json を持つエージェントプラグイン）関連のモジュールをまとめて再エクスポートするバレル（barrel）ファイル。
// `export * from` は Java のパッケージ公開に近く、利用側は個別ファイルでなくここから import できる。
// 主な利用元: packages/core/src/extension/extensionManager.ts（'./agent-plugins-v1/index.js' を import）。
// なお paths.ts はここから再エクスポートされないため、利用側は paths.js を直接 import している。
export * from './manifest.js';
export * from './mcp.js';
export * from './skills.js';
