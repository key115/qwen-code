/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen extensions sources add|remove|list|update` の実装。
// 「マーケットプレイス（marketplace）」= 複数の拡張機能（プラグイン）を列挙した Claude 形式の
// カタログ（.claude-plugin/marketplace.json）の登録元を管理する。登録したソースは
// 拡張機能の探索（対話 UI の Discover タブ等）で使われる。
// 実処理は core の ExtensionManager（addSource / removeSource / getSources / loadSource /
// markSourceUpdated、packages/core/src/extension/extensionManager.ts）。
// いずれのハンドラーも失敗時は stderr に出して終了コード 1 で終了する。

import type { CommandModule } from 'yargs';
import { redactUrlCredentials } from '@qwen-code/qwen-code-core';
import { getErrorMessage } from '../../utils/errors.js';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import { getExtensionManager } from './utils.js';
import { t } from '../../i18n/index.js';

// 【補足】ソースを追加する。addSource() は owner/repo・git/https URL・ローカルパスを受け付け、
// marketplace.json を実際に取得して名前を解決する（取得できなければ例外）。
export async function handleSourcesAdd(args: { source: string }) {
  try {
    const extensionManager = await getExtensionManager();
    const entry = await extensionManager.addSource(args.source);
    writeStdoutLine(t('Added marketplace "{{name}}".', { name: entry.name }));
  } catch (error) {
    writeStderrLine(getErrorMessage(error));
    process.exit(1);
  }
}

export async function handleSourcesRemove(args: { name: string }) {
  try {
    const extensionManager = await getExtensionManager();
    if (!extensionManager.removeSource(args.name)) {
      writeStderrLine(
        t('Marketplace "{{name}}" not found.', { name: args.name }),
      );
      process.exit(1);
      // 【補足】process.exit() の後の return は、テストで process.exit をモックした場合に
      // 後続処理へ進まないための保険（実運用では到達しない）。
      return;
    }
    writeStdoutLine(t('Removed marketplace "{{name}}".', { name: args.name }));
  } catch (error) {
    writeStderrLine(getErrorMessage(error));
    process.exit(1);
  }
}

// 【補足】登録済みソースを一覧表示する。URL 中の認証情報（トークン等）は redactUrlCredentials() で伏せる。
// 日付は最終更新日時、無ければ追加日時を表示する（`??` は null/undefined のときだけ右辺を使う演算子）。
export async function handleSourcesList() {
  try {
    const extensionManager = await getExtensionManager();
    const sources = extensionManager.getSources();
    if (sources.length === 0) {
      writeStdoutLine(t('No marketplace sources added yet.'));
      return;
    }
    writeStdoutLine(
      sources
        .map((entry) => {
          let output = `${entry.name}`;
          output += `\n ${t('Source:')} ${redactUrlCredentials(entry.source)} (${t('Type:')} ${entry.type})`;
          const updated = entry.lastUpdatedAt ?? entry.addedAt;
          if (updated) {
            output += `\n ${t('Last updated: {{date}}', { date: updated })}`;
          }
          return output;
        })
        .join('\n\n'),
    );
  } catch (error) {
    writeStderrLine(getErrorMessage(error));
    process.exit(1);
  }
}

// 【補足】ソースを再取得する。名前で登録を探し、marketplace.json を読み直せたら最終更新日時を
// 記録（探索キャッシュも無効化される）し、掲載されている拡張機能の件数を表示する。
// 読み込みに失敗した場合は更新日時を変えずに終了コード 1 で終了する。
export async function handleSourcesUpdate(args: { name: string }) {
  try {
    const extensionManager = await getExtensionManager();
    const entry = extensionManager
      .getSources()
      .find((source) => source.name === args.name);
    if (!entry) {
      writeStderrLine(
        t('Marketplace "{{name}}" not found.', { name: args.name }),
      );
      process.exit(1);
      return;
    }
    const config = await extensionManager.loadSource(entry.source);
    if (!config) {
      writeStderrLine(t('Could not load this marketplace.'));
      process.exit(1);
      return;
    }
    extensionManager.markSourceUpdated(entry.name);
    writeStdoutLine(t('Updated marketplace "{{name}}".', { name: entry.name }));
    writeStdoutLine(
      t('{{count}} available extensions', {
        count: String(config.plugins?.length ?? 0),
      }),
    );
  } catch (error) {
    writeStderrLine(getErrorMessage(error));
    process.exit(1);
  }
}

const addCommand: CommandModule = {
  command: 'add <source>',
  describe: t('Adds a marketplace source (Claude format).'),
  builder: (yargs) =>
    yargs.positional('source', {
      describe: t(
        'The marketplace source to add: owner/repo (GitHub), a git or https URL, or a local path.',
      ),
      type: 'string',
      demandOption: true,
    }),
  handler: async (argv) => {
    await handleSourcesAdd({ source: argv['source'] as string });
  },
};

const removeCommand: CommandModule = {
  command: 'remove <name>',
  describe: t('Removes a marketplace source.'),
  builder: (yargs) =>
    yargs.positional('name', {
      describe: t('The name of the marketplace to remove.'),
      type: 'string',
      demandOption: true,
    }),
  handler: async (argv) => {
    await handleSourcesRemove({ name: argv['name'] as string });
  },
};

const listCommand: CommandModule = {
  command: 'list',
  describe: t('Lists configured marketplace sources.'),
  builder: (yargs) => yargs,
  handler: async () => {
    await handleSourcesList();
  },
};

const updateCommand: CommandModule = {
  command: 'update <name>',
  describe: t('Re-fetches a marketplace source and its plugin listing.'),
  builder: (yargs) =>
    yargs.positional('name', {
      describe: t('The name of the marketplace to update.'),
      type: 'string',
      demandOption: true,
    }),
  handler: async (argv) => {
    await handleSourcesUpdate({ name: argv['name'] as string });
  },
};

export const sourcesCommand: CommandModule = {
  command: 'sources <command>',
  describe: t('Manage marketplace sources for discovering extensions.'),
  builder: (yargs) =>
    yargs
      .command(addCommand)
      .command(removeCommand)
      .command(listCommand)
      .command(updateCommand)
      .demandCommand(1, t('You need at least one command before continuing.'))
      .version(false),
  handler: () => {
    // Yargs shows the help menu when no subcommand is provided.
    // サブコマンドの指定がないときは yargs がヘルプを表示する。
  },
};
