/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// SDK の DaemonApprovalMode 型（'plan' | 'default' | 'auto-edit' | 'auto' | 'yolo' の文字列ユニオン）を
// ApprovalModeValue という名前で再エクスポートするだけの型専用モジュール。
// `export type { ... }` は型だけを再エクスポートする構文で、実行時の JS には何も残らない
// （Webview バンドルにも SDK の実装が入らない）。qwenSessionUpdateHandler.ts や acpTypes.ts から参照される。
export type { DaemonApprovalMode as ApprovalModeValue } from '@qwen-code/sdk/daemon';
