/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { Command } from '@commander-js/extra-typings';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { sep } from 'node:path';
import type { AppTerminalCommandContribution } from '../../app-plugins/types.js';
import { createManualUpdateProgress } from '../manualUpdateProgress.js';
import { getQwenPaths } from './paths.js';

// 【補足】このファイルの役割: ネイティブ版 Qwen のサブコマンド
// `qwen install`（隠し）/ `qwen update` / `qwen rollback` / `qwen configure-path`（隠し）を
// commander（CLI 引数解析ライブラリ）の Command として定義する。
// - 呼び出し元: installation/plugin.ts の getTerminalCommands()。
// - 実処理は qwen/operations.ts の createQwenInstallation() に委ね、ここは出力文言と終了コードを担当する。
// - startup: 'local' は app-plugins/types.ts の定義どおり「通常のホストのローカル起動処理を使う」指定で、
//   下の JSDoc にあるとおり実行時プラグインを初期化しない。
// - `qwen install` は主にインストールスクリプト（curl | bash）から呼ばれる想定のため隠しコマンド【推測】。

// 【補足】各コマンド共通の実行ラッパー。action が返した文字列を標準出力に書き、
// 例外は "Qwen installation: <メッセージ>" として標準エラーに書いて終了コード 1 にする。
// 最後に exitCli() でプロセスを終了する。@qwen-code/core は動的 import で必要時にだけ読み込む。
async function execute(
  action: (writeLine: (message: string) => void) => Promise<string | undefined>,
) {
  const { writeToStdout, writeToStderr } = await import('@qwen-code/core');
  const writeLine = (message: string) => writeToStdout(message + '\n');
  let code = 0;
  try {
    const message = await action(writeLine);
    if (message) writeLine(message);
  } catch (error) {
    writeToStderr(
      `Qwen installation: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    code = 1;
  }
  const { exitCli } = await import('../../utils/exitCli.js');
  await exitCli(code);
}

/** Only declarations are constructed; local commands never initialize runtime plugins. */
// ここで用意するのは宣言だけ。ローカルコマンドは実行時プラグインを初期化しない。
export function qwenInstallationCommands(): readonly AppTerminalCommandContribution[] {
  // 【補足】operations.js はコマンドが実際に実行されたときだけ動的 import する（起動時の負荷軽減）。
  const instance = async () =>
    (await import('./operations.js')).createQwenInstallation();
  return [
    {
      hidden: true,
      startup: 'local',
      command: new Command('install')
        .description('Install the Qwen native binary')
        .option('--version <version>', 'Install a specific version')
        .option('--force', 'Reinstall an existing version')
        .option('--skip-path', 'Skip shell PATH configuration')
        .option('--quiet', 'Suppress installation status and success output')
        .action(async (options) =>
          execute(async () => {
            const result = await (await instance()).install(options);
            if (options.quiet) return;

            // 【補足】インストール後の案内文を組み立てる。
            // - onPath: PATH 上で見つかる qwen の実体が、今インストールした起動用エントリーと同じ。
            // - restart: PATH 上にはまだ無いが、設定ファイルに PATH を追加済み（または追加した）。
            //   この場合は「新しいターミナルを開いて」と案内する。
            // どちらでもなければ、インストール先を直接実行するコマンドを、シェルに合わせて
            // 単一引用符をエスケープして表示する（PowerShell は '' 、POSIX シェルは '"'"'）。
            const { resolveExecutable } = await import('@qwen-code/core');
            const executable = await resolveExecutable('qwen');
            const { linkPath } = getQwenPaths();
            const [resolved, installed] = await Promise.all([
              executable
                ? realpath(executable).catch(() => undefined)
                : undefined,
              realpath(linkPath).catch(() => undefined),
            ]);
            const lines = ['', `Qwen Code ${result.version} installed.`];
            if (result.pathResult?.modified) {
              const file = result.pathResult.configFile;
              const home = homedir();
              const displayFile = file?.startsWith(home + sep)
                ? '~' + file.slice(home.length)
                : file;
              lines.push(
                displayFile
                  ? `Added Qwen to PATH in ${displayFile}.`
                  : 'Added Qwen to your user PATH.',
              );
            }

            const onPath = installed && resolved === installed;
            const restart =
              !executable &&
              (result.pathResult?.modified ||
                result.pathResult?.skipReason === 'rc_file_configured');
            if (restart) lines.push('Open a new terminal, then run:');
            if (onPath || restart) {
              lines.push(
                '',
                '  qwen          # Start Qwen Code',
                '  qwen --help   # Show options',
              );
              return lines.join('\n');
            }

            const command =
              process.platform === 'win32'
                ? `& '${linkPath.replace(/'/g, "''")}'`
                : `'${linkPath.replace(/'/g, `'"'"'`)}'`;
            lines.push(
              '',
              process.platform === 'win32'
                ? 'Run the installed copy in PowerShell:'
                : 'Run the installed copy directly:',
              `  ${command}`,
            );
            return lines.join('\n');
          }),
        ),
    },
    {
      startup: 'local',
      command: new Command('update')
        .description('Update Qwen Code')
        .option('--check', 'Check without installing')
        .action(async (options) =>
          execute(async (writeLine) => {
            const progress = createManualUpdateProgress(writeLine);
            progress.checking();
            const installation = await instance();
            if (options.check) {
              const info = await installation.check();
              return info.available
                ? `Qwen Code update available: ${info.current} → ${info.latest}`
                : `Qwen Code is up to date (${info.current}).`;
            }
            const result = await installation.update(progress);
            return result.changed
              ? `Updated Qwen Code to ${result.version}. The next run uses this version.`
              : `Qwen Code is up to date (${result.version}).`;
          }),
        ),
    },
    {
      startup: 'local',
      command: new Command('rollback')
        .description('Roll back Qwen Code to an earlier release')
        .option(
          '--to <version>',
          'Target version. Defaults to the previous local version.',
        )
        .action(async (options) =>
          execute(async () => {
            const result = await (await instance()).rollback(options.to);
            return `Rolled back Qwen Code to ${result.version}. Automatic updates are paused for 24 hours.`;
          }),
        ),
    },
    {
      hidden: true,
      startup: 'local',
      command: new Command('configure-path')
        .description('Configure the Qwen executable directory in PATH')
        .action(async () =>
          execute(async () => {
            const result = await (await instance()).configurePath();
            return result.modified
              ? result.method === 'registry'
                ? 'Configured Qwen in the user PATH. Restart your shell.'
                : `Configured PATH in ${result.configFile}. Restart your shell.`
              : 'Qwen PATH is already configured.';
          }),
        ),
    },
  ];
}
