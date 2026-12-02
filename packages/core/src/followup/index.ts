/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Prompt Suggestion Module
 *
 * Exports for the prompt suggestion feature.
 */

// 【補足】このファイルの役割: 「プロンプト候補（Prompt Suggestion / follow-up）」機能のバレル（まとめ再エクスポート）ファイル。
// （上のヘッダー内の説明の訳: プロンプト候補モジュール。プロンプト候補機能のエクスポートをまとめたもの。）
// 応答後に「次にユーザーが入力しそうなプロンプト」を生成（suggestionGenerator）し、
// それを先行実行（speculation）しておく仕組みで、先行実行中のファイル書き込みは overlayFs で隔離し、
// 実行してよいツールは speculationToolGate で制限する。
// `export *` は各モジュールの公開シンボルをすべて再エクスポートする ESM 構文で、
// packages/core/src/index.ts から `export * from './followup/index.js'` としてパッケージ外へ公開される。
export * from './followupState.js';
export * from './suggestionGenerator.js';
export * from './overlayFs.js';
export * from './speculationToolGate.js';
export * from './speculation.js';
