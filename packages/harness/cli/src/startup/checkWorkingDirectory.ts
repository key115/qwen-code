/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { writeSync } from 'node:fs';

/** Report cwd failures before configuration, Core, or stdio initialization. */
// 設定、Core、標準入出力を初期化する前に、作業ディレクトリの異常を報告する。
export function checkWorkingDirectory(): boolean {
  try {
    process.cwd();
    return true;
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? String(error.code)
        : undefined;
    const macHint =
      process.platform === 'darwin' && (code === 'EPERM' || code === 'EACCES')
        ? "On macOS, check your terminal app's access in System Settings > Privacy & Security > Files & Folders.\n"
        : '';
    // Core and even lazy stdio initialization can require a usable cwd. Write
    // directly to fd 2 before loading either, including the fatal-error path.
    // Core や遅延初期化する標準入出力でさえ、有効な作業ディレクトリを必要とする場合がある。
    // 致命的なエラー経路も含め、どちらも読み込む前にファイル記述子 2 に直接書き込む。
    writeSync(
      2,
      `Error: Cannot access the current working directory${code ? ` (${code})` : ''}.\n` +
        'Check directory permissions, or change to an existing, accessible directory and try again.\n' +
        macHint,
    );
    process.exitCode = 1;
    return false;
  }
}
