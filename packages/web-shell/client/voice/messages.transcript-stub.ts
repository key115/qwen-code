/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: voice/messages.ts の空スタブ。vite.lib.config.ts の TRANSCRIPT_STUBS で、
// `--mode transcript` のビルド（/export html で HTML に埋め込まれる読み取り専用トランスクリプト表示）
// のときだけ voice/messages.ts をこのファイルに差し替える。トランスクリプトには音声入力 UI が
// 無いので翻訳文言は不要で、同じ export 名の空オブジェクトにしてエクスポート HTML のサイズを抑える。
export const VOICE_MESSAGES_EN = {};
export const VOICE_MESSAGES_ZH = {};
export const VOICE_MESSAGES_RU = {};
