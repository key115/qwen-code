/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { NativeEvent } from './nativeInstallationService.js';

// 【補足】このファイルの役割: 手動の `qwen update` 実行中に、進行状況を 1 行ずつ表示する
// コールバック群を作る。
// - 呼び出し元: qwen/commands.ts の update コマンド。戻り値はそのまま
//   qwen/operations.ts の update(options) に渡され、onUpdateAvailable と onNativeEvent が呼ばれる
//   （checking はコマンド側が直接呼ぶ）。
// - onNativeEvent は nativeInstallationService.ts が発行するイベントのうち、各段階の
//   開始（phase === 'start'）だけを表示に使う。download/install/link 以外の段階は表示しない。
// - writeLine の注入により、出力先（標準出力など）をこの関数は知らなくてよい。
export function createManualUpdateProgress(writeLine: (message: string) => void) {
  return {
    checking: () => writeLine('Checking for updates...'),
    onUpdateAvailable: (current: string, target: string) =>
      writeLine(`Update available: ${current} -> ${target}`),
    onNativeEvent: ({ stage, phase }: NativeEvent) => {
      if (phase !== 'start') return;
      switch (stage) {
        case 'download':
          writeLine('Downloading update...');
          break;
        case 'install':
          writeLine('Installing update...');
          break;
        case 'link':
          writeLine('Activating update...');
          break;
        default:
          break;
      }
    },
  };
}
