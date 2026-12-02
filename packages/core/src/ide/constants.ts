/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: IDE 連携（VS Code 系のコンパニオン拡張との通信）で共有する定数を定義する。
// - ide-installer.ts / packages/cli/src/ui/commands/ideCommand.ts が拡張機能名をエラーメッセージに使う。
// - ideContext.ts が開いているファイル数・選択テキスト長の上限として使い、LLM に送る IDE コンテキストの肥大化を防ぐ。
// - ide-client.ts が MCP ツール呼び出し（openDiff / closeDiff）のタイムアウトとして使う。

// 【補足】VS Code マーケットプレイス上のコンパニオン拡張の表示名。手動インストール案内の文言に埋め込まれる。
export const QWEN_CODE_COMPANION_EXTENSION_NAME = 'Qwen Code Companion';
// 【補足】IDE コンテキストに含める「開いているファイル」の最大件数（ideContext.ts で超過分を切り捨てる）。
export const IDE_MAX_OPEN_FILES = 10;
export const IDE_MAX_SELECTED_TEXT_LENGTH = 16384; // 16 KiB limit （上限 16 KiB。超えた選択テキストは ideContext.ts で切り詰められる）
// 【補足】openDiff / closeDiff の MCP 要求のタイムアウト。通常の RPC より長い 10 分にしているのは、
// IDE 側の diff 表示処理に時間がかかっても打ち切らないため【推測】。
export const IDE_REQUEST_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes （10 分。値はミリ秒で表す）
