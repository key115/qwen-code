/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `@qwen-code/core/sessions` サブパスの公開窓口。
// セッション状態・永続化・設定ホームディレクトリ（setConfigHomeDir 等）の API を
// src/sessions/index.js からまとめて再エクスポートする。core 全体（index.ts）を
// 読み込まずにセッション関連だけを使いたい CLI の起動処理
// （例: packages/harness/cli/src/startup/sessionConfigHome.ts）向け。
export * from './src/sessions/index.js';
