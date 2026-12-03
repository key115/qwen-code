/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: thread-manager モジュールの公開窓口（バレルファイル / barrel file）。
// Java でいうパッケージの公開 API をまとめる役割で、外部は個別ファイルではなくここから import する。
// - ResourceService: 複数セッションで共有するリソース置き場（@qwen-code/resource パッケージから再エクスポート）。
// - session/: セッション単位の状態コンテナ SessionState（config/config.ts の Config 構築時に生成される）。
export { ResourceService } from '@qwen-code/resource';
export * from './session/index.js';
