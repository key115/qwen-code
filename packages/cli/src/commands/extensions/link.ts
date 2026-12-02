/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen extensions link <path>` の実装。
// ローカルディレクトリをコピーせず「リンク」としてインストールするため、元ディレクトリの変更が
// 常に反映される（拡張機能の開発中に使う。new.ts の完了メッセージでも案内される）。
// 実処理は core の ExtensionManager.installExtension()（type: 'link'）に委ねる。

import type { CommandModule } from 'yargs';
import {
  isExtensionCommittedWithWarningsError,
  type ExtensionInstallMetadata,
} from '@qwen-code/qwen-code-core';
import { getErrorMessage } from '../../utils/errors.js';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  requestConsentNonInteractive,
  requestConsentOrFail,
} from './consent.js';
import { getExtensionManager } from './utils.js';
import { t } from '../../i18n/index.js';

interface InstallArgs {
  path: string;
}

// 【補足】処理の流れ:
//  1. インストール元メタデータ（source=パス, type='link'）を作る。
//  2. installExtension() に同意確認関数（標準入力で Y/n を聞く版を bind で部分適用したもの）を渡して実行。
//  3. 戻り値が無ければ失敗メッセージ、あれば成功メッセージを表示。
// エラー時: 「登録は完了したが警告あり」（isExtensionCommittedWithWarningsError）なら警告表示のみで
// 正常終了扱い、それ以外は stderr に出して終了コード 1。
export async function handleLink(args: InstallArgs) {
  try {
    const installMetadata: ExtensionInstallMetadata = {
      source: args.path,
      type: 'link',
    };
    const extensionManager = await getExtensionManager();

    const extension = await extensionManager.installExtension(
      installMetadata,
      requestConsentOrFail.bind(null, requestConsentNonInteractive),
    );
    if (!extension) {
      writeStdoutLine(t('Link extension failed to install.'));
      return;
    }
    writeStdoutLine(
      t('Extension "{{name}}" linked successfully and enabled.', {
        name: extension.name,
      }),
    );
  } catch (error) {
    if (isExtensionCommittedWithWarningsError(error)) {
      writeStderrLine(`Warning: ${getErrorMessage(error)}`);
      return;
    }
    writeStderrLine(getErrorMessage(error));
    process.exit(1);
  }
}

export const linkCommand: CommandModule = {
  command: 'link <path>',
  describe: t(
    'Links an extension from a local path. Updates made to the local path will always be reflected.',
  ),
  builder: (yargs) =>
    yargs
      // 【補足】説明文は「拡張機能の名前」となっているが、実際に受け取るのはリンク元のローカルパス。
      .positional('path', {
        describe: t('The name of the extension to link.'),
        type: 'string',
      })
      .check((_) => true),
  handler: async (argv) => {
    await handleLink({
      path: argv['path'] as string,
    });
  },
};
