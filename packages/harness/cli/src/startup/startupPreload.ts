/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isHeadlessMode } from '@qwen-code/core';
import type { CliArgs } from '../config/config.js';
import type { StartupMode } from './determineStartupMode.js';

// 【補足】このファイルの役割: 対話 UI モジュール（Ink/React など重いモジュール）を、
// 設定読み込みと並行して「早めに先読み」してよいかを判定する。対話モードで確実に TUI を
// 起動すると分かっている場合だけ true を返し、無駄な読み込みを避ける。
// 呼び出し元: packages/harness/cli/src/startup/rootCommandHandler.ts
// （true なら route/interactiveRouteRunner.ts の preloadInteractiveUI() を呼ぶ）。
type StartupPreloadArgs = Pick<
  CliArgs,
  | 'acp'
  | 'deleteSession'
  | 'headlessFastHooks'
  | 'includePartialMessages'
  | 'inputFormat'
  | 'listExtensions'
  | 'listModels'
  | 'listSessions'
  | 'outputFormat'
  | 'print'
  | 'prompt'
  | 'rawOutput'
  | 'acceptRawOutputRisk'
  | 'replayUserMessages'
>;

// 【補足】設定読み込み後すぐに終了する短命コマンド（一覧表示・削除）の指定があるか。
function hasPostConfigExitFlag(argv: StartupPreloadArgs): boolean {
  return (
    !!argv.listExtensions ||
    !!argv.listSessions ||
    !!argv.listModels ||
    argv.deleteSession !== undefined
  );
}

// 【補足】ヘッドレス専用フラグがあるか。あれば対話モードでは入力エラーで終了する
// （interactiveRouteRunner.ts の validateHeadlessOnlyFlagsForInteractive）ので先読みは無駄。
function hasHeadlessOnlyFlag(argv: StartupPreloadArgs): boolean {
  return (
    (!!argv.outputFormat && argv.outputFormat !== 'text') ||
    !!argv.includePartialMessages ||
    !!argv.replayUserMessages ||
    !!argv.rawOutput ||
    !!argv.acceptRawOutputRisk ||
    !!argv.headlessFastHooks
  );
}

export function shouldEagerPreloadInteractiveUI(
  startupMode: StartupMode,
  argv: StartupPreloadArgs,
): boolean {
  if (startupMode.kind !== 'interactive') {
    return false;
  }

  if (
    isHeadlessMode({
      prompt: argv.prompt,
      inputFormat: argv.inputFormat,
      print: argv.print,
    })
  ) {
    return false;
  }

  if (
    argv.acp ||
    hasPostConfigExitFlag(argv) ||
    hasHeadlessOnlyFlag(argv)
  ) {
    return false;
  }

  return true;
}
