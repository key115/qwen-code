/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: wire/ ディレクトリ（CLI ↔ SDK 間で JSONL として送受信されるデータの型定義）の
// バレル（barrel）ファイル。各ファイルの型をまとめて再エクスポートし、protocol/index.ts が
// `from './wire/index.js'` で必要な型を選んで公開する。
// ESM では import パスに実際の出力拡張子 `.js` を書く必要がある（ソースは .ts でもビルド後は .js になるため）。
export * from './common.js';
export * from './permissions.js';
export * from './mcp.js';
export * from './agents.js';
export * from './messages.js';
export * from './hooks.js';
export * from './control.js';
export type { WireProtocolVersion } from './version.js';
