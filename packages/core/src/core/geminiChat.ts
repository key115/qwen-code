/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 旧名 `geminiChat.ts` への後方互換用の再エクスポート（re-export）だけを行う。
// 実体はプロバイダー非依存に改名された `llm-chat.ts`（会話履歴管理とストリーミング送信の中核）にある。
// 外部パッケージ（packages/cli など）や古い import パスを壊さないために残されている。
// `export * from` は Java にはない ESM 構文で、指定モジュールの公開シンボルをすべてそのまま公開し直す。

/** @deprecated Import from `llm-chat.js`; retained until a future major release. （非推奨: `llm-chat.js` から import すること。次のメジャーリリースまで互換のために残している） */
export * from './llm-chat.js';
