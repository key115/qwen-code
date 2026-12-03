/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Command } from '@commander-js/extra-typings';
import type { AppPlugin } from '@qwen-code/cli';

// 【補足】このファイルの役割: 新 CLI（main.ts）に追加するサブコマンドの宣言。現状は、旧 0.28 にあって
// 新カーネルでは未対応のサブコマンドを「未対応です、旧版を入れてください」と案内する代替コマンドとして登録する。
// main.ts の runCli({ declarations }) から動的 import で読み込まれる。

// 【補足】AppPlugin のうち getTerminalCommands だけを持つ型（Pick は指定したプロパティだけを抜き出す型操作）。
type CommandDeclaration = Pick<AppPlugin, 'getTerminalCommands'>;

// 【補足】未対応コマンドを使い続けたい人に案内する、旧版（0.28 系）のインストールコマンド。
const FALLBACK_INSTALL = 'npm i -g @qwen-code/qwen-code@latest';

// 0.28 subcommands that scripts and hosted apps call directly. They are not
// on the new kernel yet, so they explain that instead of failing as unknown.
// 0.28 のサブコマンドのうち、スクリプトやホスト型アプリが直接呼んでいるもの。新カーネルではまだ
// 対応していないため、「不明なコマンド」として失敗させる代わりに、その旨を説明する。
const UNSUPPORTED_COMMANDS = [
  {
    name: 'serve',
    description: 'Run the Qwen Code server (not supported yet)',
  },
  {
    name: 'channel',
    description: 'Manage messaging channels (not supported yet)',
  },
] as const;

// 【補足】commander のコマンドを作る。未知のオプションや余分な引数も受け付け（旧版向けの引数で
// パースエラーにならないように）、実行時は stderr に案内を出して終了コード 1 にする。
// process.exit() ではなく process.exitCode を設定するのは、出力を流し切ってから自然に終了させるため。
function createUnsupportedCommand(name: string, description: string): Command {
  return new Command(name)
    .description(description)
    .allowUnknownOption()
    .allowExcessArguments()
    .helpOption(false)
    .action(() => {
      process.stderr.write(
        `\`qwen ${name}\` is not supported in this version yet. To keep using it, install the 0.28 release: ${FALLBACK_INSTALL}\n`,
      );
      process.exitCode = 1;
    });
}

// 【補足】CLI 基盤に渡すプラグイン風の宣言リスト。getTerminalCommands() が呼ばれた時点でコマンドを生成する。
export function createCommandDeclarations(): readonly CommandDeclaration[] {
  return [
    {
      getTerminalCommands: () =>
        UNSUPPORTED_COMMANDS.map(({ name, description }) =>
          createUnsupportedCommand(name, description),
        ),
    },
  ];
}
