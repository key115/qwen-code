/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen extensions disable [--scope] <name>` の実装。
// 指定スコープ（user / workspace。既定は user）で拡張機能を無効化する。
// 実処理は core の ExtensionManager.disableExtension()
// （packages/core/src/extension/extensionManager.ts）に委ね、ここは引数の検証と結果表示のみ。
// 親コマンドは packages/cli/src/commands/extensions.tsx。対になる enable.ts とほぼ同じ構造。

import { type CommandModule } from 'yargs';
import { SettingScope } from '../../config/settings.js';
import { getErrorMessage } from '../../utils/errors.js';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import { getExtensionManager, resolveExtensionCommandScope } from './utils.js';
import { t } from '../../i18n/index.js';

interface DisableArgs {
  name: string;
  scope?: string;
}

// 【補足】無効化の本体。getExtensionManager() は try の外なので、マネージャー生成時の例外は
// そのまま呼び出し元（yargs）へ伝わる。成功時は stdout へ完了メッセージ、ツール再読み込みの
// 警告（result.warnings）は stderr へ出す。失敗時は stderr に出して終了コード 1 で終了する
// （enable.ts は FatalConfigError を投げる方式で、エラー処理の流儀が異なる）。
// 表示上のスコープは正規化前の args.scope をそのまま使う点に注意（例: "USER" と入力すればそのまま表示）。
export async function handleDisable(args: DisableArgs) {
  const extensionManager = await getExtensionManager();
  try {
    const scope = resolveExtensionCommandScope(args.scope);
    const result = await extensionManager.disableExtension(args.name, scope);
    writeStdoutLine(
      t('Extension "{{name}}" successfully disabled for scope "{{scope}}".', {
        name: args.name,
        scope: args.scope || SettingScope.User,
      }),
    );
    for (const warning of result.warnings ?? []) {
      writeStderrLine(`${warning.code}: ${warning.error}`);
    }
  } catch (error) {
    writeStderrLine(getErrorMessage(error));
    process.exit(1);
  }
}

export const disableCommand: CommandModule = {
  command: 'disable [--scope] <name>',
  describe: t('Disables an extension.'),
  builder: (yargs) =>
    yargs
      .positional('name', {
        describe: t('The name of the extension to disable.'),
        type: 'string',
      })
      .option('scope', {
        describe: t('The scope to disable the extension in.'),
        type: 'string',
        default: SettingScope.User,
      })
      // 【補足】check() は引数パース直後の検証フック。不正なスコープなら resolveExtensionCommandScope が
      // 例外を投げ、yargs がそのメッセージをエラーとして表示する（handler は実行されない）。
      .check((argv) => {
        resolveExtensionCommandScope(argv.scope as string | undefined);
        return true;
      }),
  handler: async (argv) => {
    await handleDisable({
      name: argv['name'] as string,
      scope: argv['scope'] as string,
    });
  },
};
