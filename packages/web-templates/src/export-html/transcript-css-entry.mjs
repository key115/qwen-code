/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: トランスクリプト HTML エクスポートのビルド（export-html/build.mjs）で、
// web-shell/dist/transcript.js を判定する esbuild プラグイン用フィルタ正規表現を共有する。

// esbuild supplies platform-native absolute paths to plugin callbacks.
// esbuild はプラグインのコールバックに OS ネイティブの絶対パスを渡す。
// 【補足】Windows では区切りが '\'、Unix では '/' になるため、正規表現で [\\/] の両方を許している。
export const TRANSCRIPT_CSS_ENTRY_FILTER =
  /web-shell[\\/]dist[\\/]transcript\.js$/;
