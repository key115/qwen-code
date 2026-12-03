/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - `qwen-live` コマンドの CLI 引数（start / init / help と --debug）を解析する小さなパーサー。
// - 呼び出し元: packages/qwen-live/src/index.ts の末尾で
//   parseLiveCliArgs(process.argv.slice(2)) の結果を runCli() に渡す。
// - 未知の引数は例外を投げ、index.ts 側でエラーメッセージと使い方（cli.usage）を表示して終了コード 1 にする。
// - テスト: packages/qwen-live/src/cli-args.test.ts

import { liveMessage, liveText } from './i18n/messages.js';

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列で、
// 代入できる値がこの 3 つに限定される（コンパイル時チェックのみ）。
export type LiveCliCommand = 'start' | 'init' | 'help';

export interface LiveCliArgs {
  command: LiveCliCommand;
  debug: boolean;
}

// 【補足】英語固定の使い方テキスト。リポジトリ内に参照箇所は見当たらず、index.ts は
// 設定言語に合わせて liveText(preferredLanguage(), 'cli.usage') を都度生成している。
// 外部向けに公開している定数【推測】。
export const LIVE_CLI_USAGE = liveText('en', 'cli.usage');

// 【補足】引数を先頭から順に見て、コマンドとデバッグフラグを決める。
// - 引数なし → 'start'（デーモン起動）
// - `--debug` / `-d` → debug=true（どのコマンドとも併用可）
// - `--help` / `-h` → 'help'（他の指定より優先して上書き）
// - `init` → 'init'（まだ 'start' のときだけ。`--help init` なら help のまま、未知引数として例外になる）
// - それ以外 → 未知の引数として Error を投げる

export function parseLiveCliArgs(args: readonly string[]): LiveCliArgs {
  let command: LiveCliCommand = 'start';
  let debug = false;
  for (const argument of args) {
    if (argument === '--debug' || argument === '-d') {
      debug = true;
      continue;
    }
    if (argument === '--help' || argument === '-h') {
      command = 'help';
      continue;
    }
    if (argument === 'init' && command === 'start') {
      command = 'init';
      continue;
    }
    throw new Error(liveMessage('cli.unknownArgument', { argument }));
  }
  return { command, debug };
}
