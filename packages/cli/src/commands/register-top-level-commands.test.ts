/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yargs from 'yargs';
import type { Argv, CommandModule } from 'yargs';
import { commandMetadata } from './command-metadata.js';

// 【補足】このファイルの役割: packages/cli/src/commands/register-top-level-commands.ts の
// registerTopLevelCommands()（トップレベルサブコマンドの遅延登録）のユニットテスト。
// 起動高速化のため、argv にコマンド名が現れたものだけ本体モジュールを動的 import し、他はメタデータだけの
// スタブとして登録する。その最適化が yargs の挙動（既定値、別名、ネストしたサブコマンド、同期的な検証と
// .fail() による表示、例外の伝播、--help、シェル補完）を変えないことを確認する。
// 各コマンドモジュール（./mcp.js 等）は vi.doMock で「本物と同じメタデータ + 共通のフィクスチャ builder/handler」
// に差し替え、読み込まれたモジュール名を loaded 配列に記録して「どれが import されたか」を検証する。

// 【補足】i18n をモックし、t(key) が「現在の言語:キー」を返すようにする。言語は language.current で切り替え、
// 説明文がいつ翻訳されるか（読み込み時に固定されるか、参照時に評価されるか）を観測できるようにする。
const language = vi.hoisted(() => ({ current: 'en' }));
vi.mock('../i18n/index.js', () => ({
  t: (key: string) => `${language.current}:${key}`,
  initializeI18n: vi.fn(),
  resolveLanguageSetting: (value: string) => value,
}));

// 【補足】keys: commandMetadata の全キー（= ./<key>.js というモジュール名）。`keyof typeof` は
// オブジェクトのキー名をユニオン型として取り出す TypeScript の構文。
// builder: 既定値付きオプション、必須値・選択肢の検証、ネストしたサブコマンドを持つ共通フィクスチャ。
const keys = Object.keys(commandMetadata) as Array<
  keyof typeof commandMetadata
>;
const loaded: string[] = [];
const handler = vi.fn();
const nestedHandler = vi.fn();
const builder = vi.fn((parser: Argv, _help?: boolean) =>
  parser
    .option('fixture-value', { type: 'string', default: 'default' })
    .option('required-value', {
      type: 'string',
      requiresArg: true,
      choices: ['valid'],
    })
    .command('nested <value>', 'nested fixture', {}, nestedHandler),
);

// 【補足】本番の CLI パーサー（packages/cli/src/config/config.ts）に近い設定の yargs を作るヘルパー。
// strict() で未知オプションをエラーにし、.fail() で例外として投げてテストから検証できるようにする。
function parserFor(args: string[]) {
  return yargs(args)
    .scriptName('qwen')
    .wrap(240)
    .exitProcess(false)
    .help()
    .strict()
    .command('$0', false, (parser) => parser.option('acp', { type: 'boolean' }))
    .fail((message, error) => {
      throw error ?? new Error(message);
    });
}

// 【補足】vi.resetModules() でモジュールキャッシュを捨て、各テストで register-top-level-commands.js を
// 新しく import し直す。vi.doMock は vi.mock と違い巻き上げられないので、ループで動的に登録できる。
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  language.current = 'en';
  loaded.length = 0;
  for (const key of keys) {
    vi.doMock(`./${key}.js`, () => {
      loaded.push(key);
      const command: CommandModule = {
        ...commandMetadata[key],
        builder,
        handler,
      };
      return { [`${key}Command`]: command };
    });
  }
});

afterEach(() => {
  for (const key of keys) vi.doUnmock(`./${key}.js`);
});

describe('lazy top-level commands', () => {
  // 【補足】サブコマンドを含まない引数（--acp のみ）では、どのコマンド本体も import されないこと（起動高速化の前提）。
  it('registers and parses the default ACP options without loading commands', async () => {
    const { registerTopLevelCommands } = await import(
      './register-top-level-commands.js'
    );
    const parser = parserFor(['--acp']);
    await registerTopLevelCommands(parser, ['--acp']);
    expect(await parser.parseAsync()).toMatchObject({ acp: true });
    expect(loaded).toEqual([]);
    expect(builder).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  // 【補足】argv にあるコマンド（attach）だけを import し、本物の builder/handler で登録されること。
  // builder で定義した既定値（fixtureValue: 'default'）が handler に届くことも確認する。
  it('loads only the selected command and preserves its builder defaults', async () => {
    const { registerTopLevelCommands } = await import(
      './register-top-level-commands.js'
    );
    const parser = parserFor(['attach']);
    const commands = vi.spyOn(parser, 'command');
    await registerTopLevelCommands(parser, ['attach']);
    expect(loaded).toEqual(['attach']);
    expect(commands.mock.calls).toContainEqual([
      expect.objectContaining({ command: 'attach', builder, handler }),
    ]);
    await parser.parseAsync();
    expect(loaded).toEqual(['attach']);
    expect(builder).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({ fixtureValue: 'default' }),
    );
  });

  // 【補足】別名（hook → hooks）でも本体が読み込まれ、ネストしたサブコマンドの handler が呼ばれること。
  it('preserves command aliases and nested handlers', async () => {
    const { registerTopLevelCommands } = await import(
      './register-top-level-commands.js'
    );
    const args = ['hook', 'nested', 'value'];
    const parser = parserFor(args);
    await registerTopLevelCommands(parser, args);
    await parser.parseAsync();
    expect(loaded).toEqual(['hooks']);
    expect(nestedHandler).toHaveBeenCalledWith(
      expect.objectContaining({ value: 'value' }),
    );
    expect(handler).not.toHaveBeenCalled();
  });

  // 【補足】前半: 非同期 handler が完了するまで parseAsync() が完了しないこと（finish() を呼ぶまで complete は未呼び出し）。
  // 後半: モジュールの import 失敗が registerTopLevelCommands() の reject として伝わり、元のエラーが cause に残ること。
  // `let finish!: ...` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
  it('awaits the selected handler and propagates import failures', async () => {
    const { registerTopLevelCommands } = await import(
      './register-top-level-commands.js'
    );
    let finish!: () => void;
    handler.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    const parser = parserFor(['attach']);
    await registerTopLevelCommands(parser, ['attach']);
    const complete = vi.fn();
    const parsing = parser.parseAsync().then(complete);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
    expect(complete).not.toHaveBeenCalled();
    finish();
    await parsing;
    expect(complete).toHaveBeenCalledOnce();

    vi.doMock('./daemon.js', () => {
      throw new Error('fixture module import failed');
    });
    const failing = parserFor(['daemon']);
    await expect(
      registerTopLevelCommands(failing, ['daemon']),
    ).rejects.toMatchObject({
      cause: { message: 'fixture module import failed' },
    });
  });

  // 【補足】必須値の欠落・選択肢外の値・未知オプションなどの検証エラーが、遅延登録でも同期的に
  // .fail() へ届き、handler が実行されないこと。`--_=attach` のような特殊な書き方でも同様。
  it.each([
    ['attach', '--required-value'],
    ['attach', '--required-value', 'invalid'],
    ['attach', '--unknown-option'],
    ['--_=attach', '--required-value'],
    ['--_="attach"', '--required-value'],
  ])(
    'retains synchronous validation and failure rendering for %j',
    async (...args) => {
      const { registerTopLevelCommands } = await import(
        './register-top-level-commands.js'
      );
      const parser = parserFor(args);
      const fail = vi.fn((message: string) => {
        throw new Error(`rendered: ${message}`);
      });
      parser.fail(fail);
      await registerTopLevelCommands(parser, args);
      await expect(async () => parser.parse()).rejects.toThrow('rendered:');
      expect(fail).toHaveBeenCalledOnce();
      expect(loaded).toEqual(['attach']);
      expect(handler).not.toHaveBeenCalled();
    },
  );

  // 【補足】builder が投げた例外は .fail() を通らずそのまま、非同期 handler の reject は .fail() に元の例外が渡ること
  // （遅延 import のラッパーが例外を別物に包み替えないこと）。
  it('preserves original builder and asynchronous handler exceptions', async () => {
    const { registerTopLevelCommands } = await import(
      './register-top-level-commands.js'
    );
    const failure = new Error('original command exception');
    const parser = parserFor(['attach']);
    const fail = vi.fn((_message: string, error: Error | undefined) => {
      throw error;
    });
    parser.fail(fail);
    await registerTopLevelCommands(parser, ['attach']);
    builder.mockImplementationOnce(() => {
      throw failure;
    });
    await expect(async () => parser.parse()).rejects.toBe(failure);
    expect(fail).not.toHaveBeenCalled();

    const handlerParser = parserFor(['daemon']);
    handlerParser.fail(fail);
    await registerTopLevelCommands(handlerParser, ['daemon']);
    handler.mockRejectedValueOnce(failure);
    await expect(async () => handlerParser.parse()).rejects.toBe(failure);
    expect(fail).toHaveBeenCalledWith(null, failure, expect.anything());
  });

  // 【補足】コマンド名の判定は部分一致なので、オプション値（'path/to/attach.log'）に名前が含まれると本体を
  // import してしまうが、コマンドとしては実行されない（builder/handler が呼ばれない）ことを確認する。保守的な判定の許容範囲。
  it('allows conservative command-name matches in option values without dispatching them', async () => {
    const { registerTopLevelCommands } = await import(
      './register-top-level-commands.js'
    );
    const args = ['--acp', '--prompt', 'path/to/attach.log'];
    const parser = parserFor(args).option('prompt', { type: 'string' });
    await registerTopLevelCommands(parser, args);
    expect(await parser.parse()).toMatchObject({ acp: true, prompt: args[2] });
    expect(loaded).toEqual(['attach']);
    expect(builder).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  // 【補足】`daemon --help` では本体の builder がヘルプ生成モード（第 2 引数 true）で呼ばれ、
  // オプション説明がヘルプに出る一方、handler は実行されないこと。
  it('loads the requested help builder without running a handler', async () => {
    const { registerTopLevelCommands } = await import(
      './register-top-level-commands.js'
    );
    const args = ['daemon', '--help'];
    const parser = parserFor(args);
    await registerTopLevelCommands(parser, args);
    let output = '';
    await parser.parseAsync(
      args,
      (_error: Error | undefined, _argv: unknown, text: string) => {
        output = text;
      },
    );
    expect(output).toContain('--fixture-value');
    expect(loaded).toEqual(['daemon']);
    expect(builder.mock.calls[0]?.[1]).toBe(true);
    expect(handler).not.toHaveBeenCalled();
  });

  // 【補足】シェル補完の生成（get-yargs-completions を含む引数）では、全コマンドの本体を読み込み
  // 本物の builder で登録する（補完候補にサブコマンドのオプションまで含めるため）。
  it.each([
    '--get-yargs-completions',
    '--no-get-yargs-completions',
    '--get-yargs-completions=false',
    '--get-yargs-completions.nested',
    '--get-yargs-completions.nested=false',
    'prompt containing get-yargs-completions',
  ])(
    'keeps original synchronous builders for marker form %s',
    async (marker) => {
      const { registerTopLevelCommands } = await import(
        './register-top-level-commands.js'
      );
      const parser = parserFor([]);
      const original = vi.spyOn(parser, 'command');
      await registerTopLevelCommands(parser, [marker]);
      expect(loaded).toEqual(keys);
      for (const [command] of original.mock.calls) {
        expect(command).toMatchObject({ builder, handler });
      }
    },
  );

  // 【補足】説明文の翻訳タイミングの検証。auth は auth-command-metadata.ts の読み込み時に t() が評価されて固定され（en のまま）、
  // update は getter なので参照するたびに現在の言語（zh → fr）で翻訳される。
  it('retains auth translation before a delayed real-module import and update getter', async () => {
    const { registerTopLevelCommands } = await import(
      './register-top-level-commands.js'
    );
    language.current = 'zh';
    vi.doUnmock('./auth.js');
    vi.doUnmock('./update.js');
    const [{ authCommand }, { updateCommand }] = await Promise.all([
      import('./auth.js'),
      import('./update.js'),
    ]);
    expect(authCommand.describe).toBe(`en:${commandMetadata.auth.describe}`);
    expect(updateCommand.describe).toBe(
      `zh:${commandMetadata.update.describe}`,
    );
    expect(
      Object.getOwnPropertyDescriptor(updateCommand, 'describe')?.get,
    ).toBeTypeOf('function');
    const parser = parserFor([]);
    await registerTopLevelCommands(parser, []);
    const help = await parser.getHelp();
    expect(help).toContain(`en:${commandMetadata.auth.describe}`);
    expect(help).toContain(`zh:${commandMetadata.update.describe}`);
    language.current = 'fr';
    expect(authCommand.describe).toBe(`en:${commandMetadata.auth.describe}`);
    expect(updateCommand.describe).toBe(
      `fr:${commandMetadata.update.describe}`,
    );
    expect(loaded).toEqual([]);
  });

  // 【補足】command-metadata.ts（翻訳を含まない純粋なメタデータ）を import しただけでは auth の翻訳は固定されず、
  // 言語変更後に auth.js を読み込むとその時点の言語で翻訳されること。
  it('does not freeze auth translation when only pure metadata is imported', async () => {
    await import('./command-metadata.js');
    language.current = 'zh';
    vi.doUnmock('./auth.js');
    const { authCommand } = await import('./auth.js');
    expect(authCommand.describe).toBe(`zh:${commandMetadata.auth.describe}`);
  });
});
