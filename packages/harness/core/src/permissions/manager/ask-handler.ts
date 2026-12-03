/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: AskHandler 型（権限確認ダイアログを出す処理のインターフェース）を
// ./types.ts から再エクスポートするだけのファイル。`export type` は型だけを公開し、
// 実行時の JavaScript には何も残らない（Java の interface を別パッケージに公開するイメージ）。
export type { AskHandler } from './types.js';
