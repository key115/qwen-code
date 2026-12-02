/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: メモリ（QWEN.md などの階層的コンテキストファイル）を
// 再読み込みするスラッシュコマンドの名前定数だけを定義する。
// 【補足】基準コミット時点では、この定数を import している箇所はリポジトリ内に見当たらない
// （ファイル名は use〜 だがフックは含まない）。実際のメモリ操作コマンドは
// packages/cli/src/ui/commands/ 配下の memory 関連コマンドで実装されている。【推測】
export const REFRESH_MEMORY_COMMAND_NAME = '/refreshmemory';
