/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 実行中の OS 判定の定数を提供する。
// packages/vscode-ide-companion/src/extension.ts で Windows 固有の処理分岐に使われる。

/** Whether the current platform is Windows （現在のプラットフォームが Windows かどうか） */
export const isWindows = process.platform === 'win32';
