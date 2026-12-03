/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { gracefulExit } from './cleanup.js';
import { sessionLogger } from '@qwen-code/core';

// 【補足】このファイルの役割: `qwen skills list` などのサブコマンド（yargs のコマンド）を実行し終えたときに
// CLI を終了させる共通関数。主な呼び出し元: commands/skills/*.ts、app-plugins/commands.ts、
// installation/qwen/commands.ts。
// 処理: 1) 診断ログ（sessionLogger）に終了理由と終了コードを記録し、
//       2) cleanup.ts の gracefulExit() で登録済みの後片付け処理を走らせてからプロセスを終了する。
// process.exit() を直接呼ぶと後片付け（テレメトリ送信、子プロセス停止など）が行われないため、この関数を使う。
export async function exitCli(exitCode = 0) {
  sessionLogger.setExitContext({
    reason: exitCode === 0 ? 'success' : 'fatal_error',
    exit_code: exitCode,
    message:
      exitCode === 0
        ? 'CLI exiting normally'
        : `CLI exiting with error code ${exitCode}`,
    source: 'commands.exitCli',
  });
  await gracefulExit(exitCode, {
    exitReason: exitCode === 0 ? 'natural_end' : 'error',
  });
}
