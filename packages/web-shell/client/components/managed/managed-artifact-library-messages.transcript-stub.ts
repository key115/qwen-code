/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-artifact-library-messages.ts の「空の差し替え版（stub）」。
// vite.lib.config.ts が `--mode transcript`（エクスポートされる読み取り専用トランスクリプト用ビルド）で
// 本体モジュールをこのファイルに置き換える。トランスクリプトは成果物ライブラリ画面を描画しないため、
// 文言を含めずバンドルサイズを抑える。export 名は本体と同一にしておく必要がある
// （managed-artifact-library-messages.test.ts で一致を検証）。
export const ARTIFACT_LIBRARY_MESSAGES_EN = {};
export const ARTIFACT_LIBRARY_MESSAGES_ZH = {};
export const ARTIFACT_LIBRARY_MESSAGES_RU = {};
