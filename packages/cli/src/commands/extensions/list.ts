/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen extensions list` の実装。インストール済み拡張機能を
// ExtensionManager から取得し、1 件ずつ utils.ts の extensionToOutputString() で整形して
// 空行区切りで標準出力に表示する。親コマンドは packages/cli/src/commands/extensions.tsx。

import type { CommandModule } from 'yargs';
import { getErrorMessage } from '../../utils/errors.js';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import { extensionToOutputString, getExtensionManager } from './utils.js';
import { t, initializeI18n, resolveLanguageSetting } from '../../i18n/index.js';
import { loadSettings } from '../../config/settings.js';

// 【補足】一覧表示の前に設定ファイルの general.language を読んで i18n（多言語化）を初期化し、
// t() による見出し（Description: 等）を利用者の言語で出す。失敗時は stderr に出して終了コード 1。
export async function handleList() {
  try {
    const settings = loadSettings();
    await initializeI18n(
      resolveLanguageSetting(settings.merged.general?.language as string),
    );
    const extensionManager = await getExtensionManager();
    const extensions = extensionManager.getLoadedExtensions();

    if (!extensions || extensions.length === 0) {
      writeStdoutLine(t('No extensions installed.'));
      return;
    }
    writeStdoutLine(
      extensions
        .map((extension, _): string =>
          extensionToOutputString(extension, extensionManager, process.cwd()),
        )
        .join('\n\n'),
    );
  } catch (error) {
    writeStderrLine(getErrorMessage(error));
    process.exit(1);
  }
}

export const listCommand: CommandModule = {
  command: 'list',
  describe: t('Lists installed extensions.'),
  builder: (yargs) => yargs,
  handler: async () => {
    await handleList();
  },
};
