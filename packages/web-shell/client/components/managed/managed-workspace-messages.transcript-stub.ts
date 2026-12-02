/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-workspace-messages.ts の「空の差し替え版（スタブ）」。
// 読み取り専用のトランスクリプト（`/export html` に埋め込まれる表示用バンドル）では
// ワークスペース登録画面の文字列を使わないため、バンドルサイズ削減のために空オブジェクトを置く。
// vite.lib.config.ts の TRANSCRIPT_STUBS マップに登録されており、transcript ビルド（--mode transcript）時に
// 本体モジュールの代わりにこのファイルが解決される（コードから直接 import はされない）。
export const WORKSPACE_REGISTRATION_MESSAGES_EN = {};
export const WORKSPACE_REGISTRATION_MESSAGES_ZH = {};
export const WORKSPACE_REGISTRATION_MESSAGES_RU = {};
