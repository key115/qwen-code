/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ExitCodes, sessionLogger } from '@qwen-code/core';
import { runExitCleanupWithTimeout } from '../../utils/cleanup.js';

// 【補足】このファイルの役割: 一覧表示・削除のような短命コマンドを終了させる共通処理。
// 手順は (1) 登録済みの後片付け処理をタイムアウト付きで実行、(2) セッションログに
// 終了理由・終了コードを記録、(3) process.exit()。
// 呼び出し元: 同ディレクトリの deleteSession.ts / listExtensions.ts / listSessions.ts。
// source の 'gemini.xxx' は終了元を識別するラベル（上流 Gemini CLI 由来の名前）【推測】。

export async function exitSuccessfully(
  message: string,
  source: string,
): Promise<never> {
  await runExitCleanupWithTimeout();
  sessionLogger.setExitContext({
    reason: 'success',
    exit_code: ExitCodes.SUCCESS,
    message,
    source,
  });
  process.exit(ExitCodes.SUCCESS);
}

// 【補足】入力エラー（必須引数の欠落など）用。FATAL_INPUT_ERROR の終了コードで終わる。
export async function exitWithInputError(
  message: string,
  source: string,
): Promise<never> {
  await runExitCleanupWithTimeout();
  sessionLogger.setExitContext({
    reason: 'input_error',
    exit_code: ExitCodes.FATAL_INPUT_ERROR,
    message,
    source,
  });
  process.exit(ExitCodes.FATAL_INPUT_ERROR);
}
