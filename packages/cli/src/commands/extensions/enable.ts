/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen extensions enable [--scope] <name>` の実装。
// 実処理は core の ExtensionManager.enableExtension()
// （packages/core/src/extension/extensionManager.ts）に委ねる。親コマンドは
// packages/cli/src/commands/extensions.tsx。disable.ts と対になる。
// disable と違い --scope に既定値が無く、省略時は「全スコープで有効化」と表示する。
// 【注意: 実装との差異】ただし実際には resolveExtensionCommandScope(undefined) が User を返すため、
// 省略時に書き込まれるのは User スコープ（ホームディレクトリ単位）の有効化のみ。

import { type CommandModule } from 'yargs';
import { FatalConfigError, getErrorMessage } from '@qwen-code/qwen-code-core';
import { writeStderrLine, writeStdoutLine } from '../../utils/stdioHelpers.js';
import { getExtensionManager, resolveExtensionCommandScope } from './utils.js';
import { t } from '../../i18n/index.js';

interface EnableArgs {
  name: string;
  scope?: string;
}

// 【補足】有効化の本体。失敗時は FatalConfigError（終了コード 52）を投げ、CLI の共通エラー処理に
// 終了を任せる。args.scope の有無で「指定スコープで有効化」「全スコープで有効化」の
// 表示を切り替える。ツール再読み込みの警告（result.warnings）は stderr へ出す。
export async function handleEnable(args: EnableArgs) {
  const extensionManager = await getExtensionManager();

  try {
    const scope = resolveExtensionCommandScope(args.scope);
    const result = await extensionManager.enableExtension(args.name, scope);
    if (args.scope) {
      writeStdoutLine(
        t('Extension "{{name}}" successfully enabled for scope "{{scope}}".', {
          name: args.name,
          scope: args.scope,
        }),
      );
    } else {
      writeStdoutLine(
        t('Extension "{{name}}" successfully enabled in all scopes.', {
          name: args.name,
        }),
      );
    }
    for (const warning of result.warnings ?? []) {
      writeStderrLine(`${warning.code}: ${warning.error}`);
    }
  } catch (error) {
    throw new FatalConfigError(getErrorMessage(error));
  }
}

export const enableCommand: CommandModule = {
  command: 'enable [--scope] <name>',
  describe: t('Enables an extension.'),
  builder: (yargs) =>
    yargs
      .positional('name', {
        describe: t('The name of the extension to enable.'),
        type: 'string',
      })
      .option('scope', {
        describe: t(
          'The scope to enable the extension in. If not set, will be enabled in all scopes.',
        ),
        type: 'string',
      })
      // 【補足】パース直後にスコープ名を検証する。不正値は例外となり yargs がエラー表示する。
      .check((argv) => {
        resolveExtensionCommandScope(argv.scope as string | undefined);
        return true;
      }),
  handler: async (argv) => {
    await handleEnable({
      name: argv['name'] as string,
      scope: argv['scope'] as string,
    });
  },
};
