/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 自動メモリ生成（auto memory generation）サブモジュールのバレルファイル。
// 会話から「今後も役立つ知識（メモリ）」を自動で抽出・保存する機能の実行戦略まわりをまとめて再エクスポートする。
//   - incremental-state.ts: どこまでの会話を処理済みかのカーソルと、前回生成したメモリの保存／復元
//   - independent-model-incremental-agent.ts: 固定モデルで差分だけを処理する独立エージェント
//   - strategy-selection.ts: どの実行戦略を使うかの決定
// 主な利用者は core/src/services/autoMemoryExtractionService.ts。

export * from './incremental-state.js';
export * from './independent-model-incremental-agent.js';
export * from './strategy-selection.js';
