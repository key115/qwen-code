/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 旧クラス名 `GeminiContentGenerator` を、改名後の
// `LlmContentGenerator`（llm-content-generator/llm-content-generator.ts、Gemini / Vertex AI 向けの
// ContentGenerator 実装）の別名として再エクスポートする後方互換ファイル。
// `export { A as B } from` は「A を B という名前で公開する」ESM 構文で、実体は同一クラス。

/** @deprecated Use `LlmContentGenerator`; retained until a future major release. （非推奨: `LlmContentGenerator` を使うこと。次のメジャーリリースまで互換のために残している） */
export { LlmContentGenerator as GeminiContentGenerator } from '../llm-content-generator/llm-content-generator.js';
