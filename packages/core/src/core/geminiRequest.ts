/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 旧名 `geminiRequest.ts` への後方互換用の再エクスポート（re-export）。
// 実体はプロバイダー非依存に改名された `llm-request.ts`（リクエスト部品の変換ヘルパー）にある。
// 古い import パスを使う呼び出し元を壊さないためだけに存在する。

/** @deprecated Import from `llm-request.js`; retained until a future major release. （非推奨: `llm-request.js` から import すること。次のメジャーリリースまで互換のために残している） */
export * from './llm-request.js';
