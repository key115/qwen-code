/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 旧ディレクトリ `geminiContentGenerator/` のエントリポイント（index）。
// 改名後の `llm-content-generator/` にあるクラスとファクトリー関数を、旧名で再エクスポートする
// 後方互換専用ファイル。新規コードは `llm-content-generator/index.ts` を直接使う。

/** @deprecated Use `LlmContentGenerator`; retained until a future major release. （非推奨: `LlmContentGenerator` を使うこと。次のメジャーリリースまで互換のために残している） */
export { LlmContentGenerator as GeminiContentGenerator } from '../llm-content-generator/llm-content-generator.js';
/** @deprecated Use `createLlmContentGenerator`; retained until a future major release. （非推奨: `createLlmContentGenerator` を使うこと。次のメジャーリリースまで互換のために残している） */
export { createLlmContentGenerator as createGeminiContentGenerator } from '../llm-content-generator/index.js';
