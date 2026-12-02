/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen mcp` / `qwen memory` / `qwen extensions` などのトップレベル
// サブコマンドを yargs パーサーへ登録する。起動を速くするため、実際に実行されそうなコマンドだけ
// 本体モジュールを動的 import し、それ以外はメタデータ（名前と説明）だけの軽量なスタブを登録する。
// - 呼び出し元: packages/cli/src/config/config.ts の parseArguments 内（registerTopLevelCommands(yargsInstance, rawArgv)）。
// - メタデータ: ./command-metadata.ts と ./auth-command-metadata.ts（本体を読み込まずにヘルプ表示できるよう分離）。
import type { Argv, CommandModule } from 'yargs';
import { t } from '../i18n/index.js';
import { authCommandMetadata } from './auth-command-metadata.js';
import { commandMetadata } from './command-metadata.js';

// 【補足】スタブ登録に必要な最小情報。`readonly string[]` は変更不可の配列型（Java の不変 List に近い）。
interface RegistrationMetadata {
  command: string;
  describe: string;
  aliases?: readonly string[];
}

// 【補足】update コマンドの説明文だけ i18n（t() による翻訳）を適用する。getter（get describe()）にすることで、
// モジュール読み込み時ではなく参照された時点で翻訳し、言語設定の初期化後の値を使えるようにしている【推測】。
const updateMetadata = {
  ...commandMetadata.update,
  get describe() {
    return t(commandMetadata.update.describe);
  },
};

export async function registerTopLevelCommands(
  parser: Argv,
  rawArgv: readonly string[],
): Promise<void> {
  // Keep yargs builders synchronous so validation retains its .fail() path.
  // 検証失敗時に .fail() が呼ばれるよう、yargs のビルダーは同期処理にする。
  const eager = rawArgv.some((arg) => arg.includes('get-yargs-completions'));

  // 【補足】ジェネリクス <U> は CommandModule の引数型（パース後の argv の型）を表す。
  // 判定:
  //   - eager（シェル補完の生成中）または rawArgv のどれかにコマンド名/別名が含まれる → 本体を import して登録
  //   - それ以外 → 何もしない handler を持つスタブを登録（ヘルプ一覧に名前と説明を出すため）
  // `arg.includes(name)` は部分一致なので、誤って本体を読み込む場合もあるが、結果が変わるのは読み込みコストだけ【推測】。
  async function register<U>(
    metadata: RegistrationMetadata,
    importer: () => Promise<CommandModule<unknown, U>>,
  ): Promise<void> {
    const names = [metadata.command.split(' ')[0], ...(metadata.aliases ?? [])];
    if (
      eager ||
      names.some((name) => rawArgv.some((arg) => arg.includes(name)))
    ) {
      parser.command(await importer());
      return;
    }

    parser.command({
      command: metadata.command,
      aliases: metadata.aliases,
      get describe() {
        return metadata.describe;
      },
      handler: () => {},
    });
  }

  await register(commandMetadata.mcp, () =>
    import('./mcp.js').then((module) => module.mcpCommand),
  );
  await register(commandMetadata.memory, () =>
    import('./memory.js').then((module) => module.memoryCommand),
  );
  await register(commandMetadata.extensions, () =>
    import('./extensions.js').then((module) => module.extensionsCommand),
  );
  await register(authCommandMetadata, () =>
    import('./auth.js').then((module) => module.authCommand),
  );
  await register(commandMetadata.hooks, () =>
    import('./hooks.js').then((module) => module.hooksCommand),
  );
  await register(commandMetadata.channel, () =>
    import('./channel.js').then((module) => module.channelCommand),
  );
  await register(commandMetadata.board, () =>
    import('./board.js').then((module) => module.boardCommand),
  );
  await register(commandMetadata.serve, () =>
    import('./serve.js').then((module) => module.serveCommand),
  );
  await register(commandMetadata.daemon, () =>
    import('./daemon.js').then((module) => module.daemonCommand),
  );
  await register(commandMetadata.attach, () =>
    import('./attach.js').then((module) => module.attachCommand),
  );
  await register(commandMetadata.sessions, () =>
    import('./sessions.js').then((module) => module.sessionsCommand),
  );
  await register(commandMetadata.agents, () =>
    import('./agents.js').then((module) => module.agentsCommand),
  );
  await register(commandMetadata.batch, () =>
    import('./batch.js').then((module) => module.batchCommand),
  );
  await register(updateMetadata, () =>
    import('./update.js').then((module) => module.updateCommand),
  );
  await register(commandMetadata.sandbox, () =>
    import('./sandbox.js').then((module) => module.sandboxCommand),
  );
}
