/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: app-plugins/commands.ts の主要関数を、フレームワークや
// プラグインの実処理をモックに置き換えて単体テストする。
//   - resolveAppPluginTerminalCommands(): 実行時に決まる動的な端末コマンドの登録
//   - registerAppPluginTerminalCommands(): 静的な端末コマンドの登録とホストコマンドの置き換え
//   - registerAppPluginRootOptions(): ルートオプション（`qwen --xxx`）とそのアクションの選択
//   - runTerminalCommand() / startTerminalCommand(): 端末コマンド実行のライフサイクル
//     （フレームワーク起動 → プラグイン準備完了待ち → アクション → 終了、シグナルでのキャンセル）
// 重要な観点は「不要なときにプラグインを初期化しない」（--help などを速く保つ）ことと、
// 「プロセス終了やリソース破棄はアプリ共通の終了経路に任せる」こと。
import type { FrameworkFixture as AppFramework } from '../test-utils/frameworkFixture.js';
import {
  Command,
  Option,
  type CommandUnknownOpts,
} from '@commander-js/extra-typings';
import type {
  BuiltinRootOptionActionContext,
  BuiltinRootOptionContribution,
  AppTerminalCommandResolutionContext,
} from './types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// 【補足】vi.hoisted() で作ったオブジェクトは vi.mock() のファクトリ（ファイル先頭へ巻き上げられて先に実行される）
// からも参照できる。各モック関数の意味:
//   definitions / rootDefinitions: プラグインが返す端末コマンド / ルートオプション
//   parent / child: テスト用コマンド feedback / send のアクション本体
//   exit: exitCli（実際にはプロセスを終了させないため）
//   initialize: プラグインの準備完了待ち（whenReady）  initCommand: フレームワーク起動の引数記録
//   hostReady: markHostReady（ホスト準備完了通知）  dispose: プラグイン破棄
//   loadSettings: 設定の解決
const mocks = vi.hoisted(() => ({
  definitions: vi.fn(),
  rootDefinitions: vi.fn(),
  parent: vi.fn(),
  child: vi.fn(),
  exit: vi.fn(),
  initialize: vi.fn(),
  initCommand: vi.fn(),
  hostReady: vi.fn(),
  dispose: vi.fn(),
  loadSettings: vi.fn(),
}));
vi.mock('./registry.js', () => ({
  getAppPluginTerminalCommands: mocks.definitions,
  getAppPluginRootOptions: mocks.rootDefinitions,
}));
vi.mock('@qwen-code/core', () => ({
  initializeBuiltinPlugins: mocks.initialize,
  disposeBuiltinPlugins: mocks.dispose,
}));
vi.mock('../config/settings.js', () => ({
  getSettingsResolveOptions: (projectPath: string) => ({ projectPath }),
}));
vi.mock('../utils/outputListeners.js', () => ({
  initializeOutputListenersAndFlush: vi.fn(),
}));
// 【補足】exitCli をモックしないと、テスト中に本当に process.exit が呼ばれてテストランナーが終了してしまう。
vi.mock('../utils/exitCli.js', () => ({ exitCli: mocks.exit }));
import {
  registerAppPluginRootOptions,
  registerAppPluginTerminalCommands,
  resolveAppPluginTerminalCommands,
  isAppPluginTerminalCommand,
  runTerminalCommand,
  startTerminalCommand,
} from './commands.js';
// 【補足】AppFramework の偽物（フェイク）。start() は起動引数を initCommand に記録して自分自身を返し、
// appPlugins.whenReady は initialize モックにつながる。これで「どの構成要素（plugins/auth/local）で
// 起動されたか」「プラグイン初期化を待ったか」を検証できる。
// `as unknown as AppFramework` は、型が合わないオブジェクトを強制的にその型として扱う二段キャスト。
const framework = {
  appPlugins: {
    whenReady: mocks.initialize,
    get: () => ({ markHostReady: mocks.hostReady }),
  },
  getResourceService: () => ({}),
  getSettingsService: () => ({ resolve: mocks.loadSettings }),
  initForCommand: mocks.initCommand,
  start: async (_mode: unknown, input: unknown) => {
    mocks.initCommand(input);
    return framework;
  },
  awaitInitAppPlugins: mocks.initialize,
  getAppPlugins: () => ({
    markHostReady: mocks.hostReady,
    getAppPluginTerminalCommands: mocks.definitions,
    getAppPluginRootOptions: mocks.rootDefinitions,
  }),
} as unknown as AppFramework;
// 【補足】プラグイン宣言（AppPlugin の一部）。返す内容は mocks.definitions / rootDefinitions で各テストが差し替える。
const declarations = [
  {
    getTerminalCommands: mocks.definitions,
    getRootOptions: mocks.rootDefinitions,
  },
];
// 【補足】フレームワーク起動関数が紐づいた（= アプリプラグイン由来の）コマンドを 1 つ作るヘルパー。
// runTerminalCommand() は紐づけの無いコマンドを起動できないため、そのテストで使う。
// mockReturnValueOnce で、この登録 1 回分だけ definitions がこのコマンドを返すようにしている。
function attachedCommand(name: string): Command {
  const command = new Command(name);
  mocks.definitions.mockReturnValueOnce([command]);
  registerAppPluginTerminalCommands(
    new Command(),
    declarations,
    framework.getSettingsService(),
    framework.start,
  );
  return command;
}

// 【補足】動的コマンド解決では、各プラグインに「使用済みの名前一覧（reservedCommandNames）」が渡される。
// 1 つ目のプラグインには既存の 'builtin'/'b' が、2 つ目には 1 つ目が追加した 'dynamic'/'d' も含めて渡ることを確認する。
// rawArgv（元のコマンドライン引数）がそのまま渡ることも確認している。
it('resolves dynamic commands with reserved names and aliases from preceding declarations', async () => {
  const program = new Command().addCommand(new Command('builtin').alias('b'));
  const rawArgv = Object.freeze(['dynamic', '--flag']);
  const second = vi.fn(
    async (_context: AppTerminalCommandResolutionContext) => [],
  );
  await resolveAppPluginTerminalCommands(
    program,
    [
      {
        resolveTerminalCommands: async (context) => {
          expect(context.rawArgv).toBe(rawArgv);
          expect([...context.reservedCommandNames]).toEqual(['builtin', 'b']);
          return [new Command('dynamic').alias('d')];
        },
      },
      { resolveTerminalCommands: second },
    ],
    { rawArgv, explicitHeadless: false, valueOptionFlags: ['--model'] },
  );
  expect([...second.mock.calls[0][0].reservedCommandNames]).toEqual([
    'builtin',
    'b',
    'dynamic',
    'd',
  ]);
  expect(program.commands.map((command) => command.name())).toEqual([
    'builtin',
    'dynamic',
  ]);
});

// 【補足】{ command } 形式（startup 省略）で返した動的コマンドには起動関数が紐づき、
// アクション内で startTerminalCommand(command, 'auth') を呼ぶとサインイン状態だけの構成で起動できることを確認する。
it('lets a resolved command select auth startup through the attached host', async () => {
  const command = new Command('dynamic');
  command.action(() => startTerminalCommand(command, 'auth').then(() => {}));
  const program = new Command();
  await resolveAppPluginTerminalCommands(
    program,
    [{ resolveTerminalCommands: async () => [{ command }] }],
    { rawArgv: ['dynamic'], explicitHeadless: false, valueOptionFlags: [] },
    framework.getSettingsService(),
    framework.start,
  );

  expect(isAppPluginTerminalCommand(command)).toBe(true);
  await program.parseAsync(['dynamic'], { from: 'user' });

  expect(mocks.initCommand).toHaveBeenCalledWith(
    expect.objectContaining({ command: 'auth' }),
  );
});

// 【補足】Command 単体で返した場合、または startup: 'local' を指定した場合は、
// フレームワークを起動しない普通のローカルコマンドとして扱われる（起動関数は紐づかない）。
it.each(['plain', 'local'] as const)(
  'preserves ordinary local startup for a %s dynamic command',
  async (kind) => {
    const command = new Command('dynamic');
    await resolveAppPluginTerminalCommands(
      new Command(),
      [{
        resolveTerminalCommands: async () =>
          kind === 'plain' ? [command] : [{ command, startup: 'local' }],
      }],
      { rawArgv: ['dynamic'], explicitHeadless: false, valueOptionFlags: [] },
      framework.getSettingsService(),
      framework.start,
    );

    expect(isAppPluginTerminalCommand(command)).toBe(false);
    expect(mocks.initCommand).not.toHaveBeenCalled();
  },
);

// 【補足】動的コマンドは既存のコマンド名・別名を上書きできず、例外になり、既存の一覧も変わらないことを確認する。
it.each(['builtin', 'b'])(
  'rejects a dynamic command that shadows the existing name %s',
  async (name) => {
    const program = new Command().addCommand(new Command('builtin').alias('b'));
    await expect(
      resolveAppPluginTerminalCommands(
        program,
        [
          {
            resolveTerminalCommands: async () => [new Command(name)],
          },
        ],
        { rawArgv: [], explicitHeadless: false, valueOptionFlags: [] },
      ),
    ).rejects.toThrow('Invalid or duplicate app plugin command');
    expect(program.commands.map((command) => command.name())).toEqual([
      'builtin',
    ]);
  },
);

// 【補足】静的コマンドの hidden: true はヘルプに表示されないこと、startup: 'local' は
// 親だけでなく子コマンドにも起動関数を紐づけないことを確認する。
it('preserves hidden static commands and ordinary local startup for their children', () => {
  const child = new Command('list');
  const command = new Command('management')
    .description('Hidden management')
    .addCommand(child);
  const program = new Command();
  registerAppPluginTerminalCommands(
    program,
    [
      {
        getTerminalCommands: () => [
          { command, hidden: true, startup: 'local' },
        ],
      },
    ],
    framework.getSettingsService(),
    framework.start,
  );
  expect(program.helpInformation()).not.toContain('Hidden management');
  expect(isAppPluginTerminalCommand(command)).toBe(false);
  expect(isAppPluginTerminalCommand(child)).toBe(false);
});
// 【補足】各テスト前の共通準備: モックを初期化し、既定の戻り値を設定する。
// さらにテスト用のコマンドツリー `feedback`（--json）→ `action` → `send`（--json）を作り、
// feedback と send のアクションから runTerminalCommand() を呼ぶようにして、
// 既定でプラグインがこのツリーを提供するようにする（mocks.definitions）。
beforeEach(() => {
  vi.resetAllMocks();
  mocks.initialize.mockResolvedValue(undefined);
  mocks.dispose.mockResolvedValue(undefined);
  mocks.exit.mockResolvedValue(undefined);
  mocks.loadSettings.mockReturnValue({ merged: {} });
  mocks.parent.mockResolvedValue({ exitCode: 0 });
  mocks.child.mockResolvedValue({ exitCode: 0 });
  mocks.rootDefinitions.mockReturnValue([]);
  const feedback = new Command('feedback')
    .description('feedback')
    .option('--json', 'json');
  const action = new Command('action').description('action');
  const send = new Command('send').description('send').option('--json', 'json');
  feedback.action(() =>
    runTerminalCommand(feedback, (signal) =>
      mocks.parent([], signal, feedback.opts()),
    ),
  );
  send.action(() =>
    runTerminalCommand(send, (signal) =>
      mocks.child([], signal, { ...feedback.opts(), ...send.opts() }),
    ),
  );
  mocks.definitions.mockReturnValue([
    feedback.addCommand(action.addCommand(send)),
  ]);
});
// 【補足】ルートオプションの登録そのもの（追加と、同じ長いフラグを持つホストオプションの置き換え）を検証する。
describe('builtin root options', () => {
  it('registers plugin options and replaces a host option with the same flag', () => {
    mocks.rootDefinitions.mockReturnValue([new Option('--plugin-mode <id>')]);
    const program = new Command();
    registerAppPluginRootOptions(
      program,
      declarations,
      framework.getSettingsService(),
      framework.start,
    );
    expect(program.options.map((option) => option.long)).toContain(
      '--plugin-mode',
    );

    const host = new Command().option('--plugin-mode <host-flag>');
    const registration = registerAppPluginRootOptions(
      host,
      declarations,
      framework.getSettingsService(),
      framework.start,
    );
    expect(
      host.options.filter((option) => option.long === '--plugin-mode'),
    ).toHaveLength(1);
    expect(registration.replacedRootOptions.has('pluginMode')).toBe(true);
  });
});

// 【補足】ルートオプションのアクションをテストするための土台（ハーネス）。
// 実際の commands/index.ts と同様に、ルートコマンドのアクション内で validate() → selectAction() を呼び、
// 選ばれたアクションがあればそれを実行し、なければ通常ルート（normalRoot）を呼ぶ。
//   - enablePositionalOptions(): サブコマンド以降のオプションを親で解釈しない
//   - exitOverride(): エラー・ヘルプ表示時に process.exit せず例外を投げる
//   - configureOutput(): ヘルプやエラーの出力を捨ててテストログを汚さない
function rootActionHarness(
  definitions: ReadonlyArray<Option | BuiltinRootOptionContribution>,
  configure?: (program: CommandUnknownOpts) => void,
) {
  mocks.rootDefinitions.mockReturnValue(definitions);
  const program = new Command('sample')
    .argument('[args...]')
    .enablePositionalOptions()
    .exitOverride()
    .configureOutput({ writeErr: () => {}, writeOut: () => {} });
  configure?.(program);
  const rootOptions = registerAppPluginRootOptions(
    program,
    declarations,
    framework.getSettingsService(),
    framework.start,
  );
  const normalRoot = vi.fn();
  program.action(async (args: string[]) => {
    const candidates = rootOptions.validate(program.opts());
    const action = rootOptions.selectAction(candidates, program.opts());
    if (action) await action(args);
    else normalRoot();
  });
  return {
    program,
    normalRoot,
    parse: (args: string[]) => program.parseAsync(args, { from: 'user' }),
  };
}

// 【補足】ルートオプションの「アクション」（そのオプションが明示指定されたら通常の対話起動の代わりに実行する処理）
// の選択規則を検証するテスト群。共通する確認点は:
//   - 明示的にコマンドラインで指定されたときだけ選ばれる（既定値・環境変数・implies では選ばれない）
//   - validate() が false を返すと「譲る（yield）」扱いになり通常ルートへ進む
//   - 複数のアクションが選ばれると衝突エラー
//   - サブコマンドや --help/--version ではアクションもプラグイン初期化も行わない
describe('builtin root option actions', () => {
  // 【補足】validate() はプラグイン初期化より前に、凍結（読み取り専用）されたオプションで呼ばれ、その後でアクションが実行される。
  it('validates an explicitly selected root action before initializing plugins', async () => {
    const validate = vi.fn((options: Readonly<Record<string, unknown>>) => {
      expect(options['sampleTask']).toBe('example');
      expect(Object.isFrozen(options)).toBe(true);
      expect(mocks.initialize).not.toHaveBeenCalled();
    });
    const action = vi.fn(async () => {
      expect(validate).toHaveBeenCalledOnce();
      return { exitCode: 0 };
    });
    const h = rootActionHarness([
      { option: new Option('--sample-task <name>'), validate, action },
    ]);
    await h.parse(['--sample-task', 'example']);
    expect(validate).toHaveBeenCalledOnce();
    expect(action).toHaveBeenCalledOnce();
  });

  // 【補足】サブコマンドが選ばれた場合はルートのアクションが走らないので、validate() も呼ばれない（例外を投げる validate でも問題にならない）。
  it('does not run a root validator when a subcommand is selected', async () => {
    const validate = vi.fn(() => {
      throw new Error('invalid root arguments');
    });
    const action = vi.fn();
    const child = vi.fn();
    const h = rootActionHarness([
      { option: new Option('--sample-task <name>'), validate, action },
    ]);
    h.program.addCommand(new Command('child').action(child));
    await h.parse(['--sample-task', 'example', 'child']);
    expect(child).toHaveBeenCalledOnce();
    expect(validate).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
  });

  // 【補足】既定値（default）で値が入っただけのオプションは「明示指定」ではないため、validate もアクションも呼ばれない。
  it('does not validate a defaulted action that was not explicitly selected', async () => {
    const validate = vi.fn();
    const action = vi.fn();
    const h = rootActionHarness([
      {
        option: new Option('--sample-task <name>').default('example'),
        validate,
        action,
      },
    ]);
    await h.parse([]);
    expect(validate).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
  });

  // 【補足】短いフラグ（-t）がホストのオプションや他のプラグインのオプションと衝突すると、登録時点で例外になる（長いフラグ一致のような置き換えは行わない）。
  it.each(['host', 'plugin'])(
    'rejects an action contribution colliding with a %s short flag',
    (source) => {
      const action = vi.fn();
      const program = new Command();
      const definitions: BuiltinRootOptionContribution[] = [
        { option: new Option('-t, --sample-task <name>'), action },
      ];
      if (source === 'host') {
        program.option('-t, --host-task <name>');
      } else {
        definitions.push({ option: new Option('-t, --other-task'), action });
      }
      mocks.rootDefinitions.mockReturnValue(definitions);
      expect(() =>
        registerAppPluginRootOptions(
          program,
          declarations,
          framework.getSettingsService(),
          framework.start,
        ),
      ).toThrow('Duplicate app plugin root option: -t');
      expect(action).not.toHaveBeenCalled();
      expect(mocks.initialize).not.toHaveBeenCalled();
    },
  );

  // 【補足】アクションには、ホストのオプションも含む解析済みの全オプション（argParser で数値化済み）、
  // 残りの位置引数、中断シグナル（AbortSignal）が渡される。options は凍結されている。
  // アクションが返した exitCode 3 で exitCli が呼ばれ、dispose はここでは呼ばれない（共通の終了処理に任せる）。
  it('runs one explicit action with a parsed read-only snapshot', async () => {
    const action = vi.fn(async (_context: BuiltinRootOptionActionContext) => ({
      exitCode: 3,
    }));
    const parseValue = vi.fn((value: string) => Number(value));
    const h = rootActionHarness(
      [
        new Option('--sample-format <value>'),
        {
          option: new Option('-t, --sample-task <value>').argParser(parseValue),
          action,
        },
      ],
      (program) => program.option('--host-json'),
    );
    await h.parse([
      '--host-json',
      '--sample-format',
      'json',
      '-t',
      '12',
      'input',
    ]);
    expect(action).toHaveBeenCalledExactlyOnceWith({
      options: { hostJson: true, sampleFormat: 'json', sampleTask: 12 },
      positionalArgs: ['input'],
      signal: expect.any(AbortSignal),
    });
    expect(parseValue).toHaveBeenCalledOnce();
    expect(Object.isFrozen(action.mock.calls[0][0].options)).toBe(true);
    expect(mocks.initialize).toHaveBeenCalledOnce();
    expect(mocks.dispose).not.toHaveBeenCalled();
    expect(mocks.exit).toHaveBeenCalledWith(3);
    expect(h.normalRoot).not.toHaveBeenCalled();
  });

  // 【補足】Option 単体や action の無い提供物は値を受け取るだけで、通常ルートで処理されプラグインは初期化されない。
  it('keeps plain Options and contributions without actions on the normal route', async () => {
    const h = rootActionHarness([
      new Option('--sample-format <value>'),
      { option: new Option('--sample-json') },
    ]);
    await h.parse(['--sample-format=json', '--sample-json']);
    expect(h.normalRoot).toHaveBeenCalledOnce();
    expect(h.program.opts()).toEqual({
      sampleFormat: 'json',
      sampleJson: true,
    });
    expect(mocks.initialize).not.toHaveBeenCalled();
  });

  // 【補足】既定値（default）や環境変数（env）から値が入った場合はアクションを起動しない。
  // 環境変数で暗黙にアクションが走ると、ユーザーが意図せず別の動作に切り替わってしまうため。
  // vi.stubEnv() はテスト中だけ環境変数を差し替える（afterEach の unstubAllEnvs で戻す）。
  it.each([
    {
      label: 'default',
      configure: (option: Option) => option.default('default'),
    },
    {
      label: 'environment',
      configure: (option: Option) => option.env('CLI_TEST_SAMPLE_TASK'),
    },
  ])('does not start an action from its $label', async ({ configure }) => {
    vi.stubEnv('CLI_TEST_SAMPLE_TASK', 'environment');
    const action = vi.fn();
    const h = rootActionHarness([
      { option: configure(new Option('--sample-task <name>')), action },
    ]);
    await h.parse([]);
    expect(h.normalRoot).toHaveBeenCalledOnce();
    expect(action).not.toHaveBeenCalled();
    expect(mocks.initialize).not.toHaveBeenCalled();
  });

  // 【補足】別オプションの implies（指定時に他オプションの値も設定する機能）で値が入った場合もアクションを起動しない。
  it('does not start an action from an implied value', async () => {
    const action = vi.fn();
    const h = rootActionHarness([
      new Option('--sample-trigger').implies({ sampleTask: 'implied' }),
      { option: new Option('--sample-task <name>'), action },
    ]);
    await h.parse(['--sample-trigger']);
    expect(action).not.toHaveBeenCalled();
    expect(h.normalRoot).toHaveBeenCalledOnce();
  });

  // 【補足】「明示指定されたか」は値の真偽（truthiness）ではなく、Commander のオプションイベントで判定している。
  // そのため解析後の値が false・0・'' のような偽値でも、明示指定されていればアクションが選ばれる。
  it.each([false, 0, ''])(
    'does not use truthiness to select an explicit value %j',
    async (value) => {
      const action = vi.fn(
        async (_context: BuiltinRootOptionActionContext) => ({ exitCode: 0 }),
      );
      const h = rootActionHarness([
        {
          option: new Option('--sample-task <value>').argParser(() => value),
          action,
        },
      ]);
      await h.parse(['--sample-task', 'input']);
      expect(action).toHaveBeenCalledWith(
        expect.objectContaining({ options: { sampleTask: value } }),
      );
      expect(h.normalRoot).not.toHaveBeenCalled();
    },
  );

  // 【補足】-t と --sample-task のように同じオプションを複数回指定しても、アクションは 1 回だけ、最後の値で実行される。
  it('runs repeated short/long aliases only once with the final parsed value', async () => {
    const action = vi.fn(async () => ({ exitCode: 0 }));
    const h = rootActionHarness([
      { option: new Option('-t, --sample-task <name>'), action },
    ]);
    await h.parse(['-t', 'first', '--sample-task=second']);
    expect(action).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ options: { sampleTask: 'second' } }),
    );
  });

  // 【補足】--sample-enabled と --no-sample-enabled は解析後に同じ属性 sampleEnabled に入る。
  // 属性名ではなく Option オブジェクト単位で追跡しているので、否定形の指定で肯定形のアクションが誤って選ばれない。
  it('does not mistake the negated Option for its positive action', async () => {
    const action = vi.fn();
    const h = rootActionHarness([
      { option: new Option('--sample-enabled'), action },
      new Option('--no-sample-enabled'),
    ]);
    await h.parse(['--no-sample-enabled']);
    expect(action).not.toHaveBeenCalled();
    expect(h.normalRoot).toHaveBeenCalledOnce();
  });

  // 【補足】逆に、否定形（--no-xxx）の Option 自体にアクションを付ければ、それを明示的に選べる。
  it('can explicitly select an action on a negated Option', async () => {
    const action = vi.fn(async () => ({ exitCode: 0 }));
    const h = rootActionHarness([
      new Option('--sample-enabled'),
      { option: new Option('--no-sample-enabled'), action },
    ]);
    await h.parse(['--no-sample-enabled']);
    expect(action).toHaveBeenCalledWith(
      expect.objectContaining({ options: { sampleEnabled: false } }),
    );
  });

  // 【補足】validate() が false を返す = 「このアクションは今回は譲る（yield）」。
  // アクションは実行されず通常ルートに進み、フレームワーク起動・プラグイン初期化・終了処理も行われない。
  it('validates a yielded action and continues the normal route without initializing plugins', async () => {
    const validate = vi.fn((options: Readonly<Record<string, unknown>>) => {
      expect(Object.isFrozen(options)).toBe(true);
      expect(options['sampleTask']).toBe('example');
      expect(mocks.initialize).not.toHaveBeenCalled();
      return false;
    });
    const action = vi.fn(async () => ({ exitCode: 0 }));
    const h = rootActionHarness([
      { option: new Option('--sample-task <name>'), validate, action },
    ]);
    await h.parse(['--sample-task', 'example']);
    expect(validate).toHaveBeenCalledOnce();
    expect(action).not.toHaveBeenCalled();
    expect(h.normalRoot).toHaveBeenCalledOnce();
    expect(mocks.initCommand).not.toHaveBeenCalled();
    expect(mocks.initialize).not.toHaveBeenCalled();
    expect(mocks.exit).not.toHaveBeenCalled();
  });

  // 【補足】複数のアクションが指定された場合、全ての validate() を先に評価し、譲らなかった 1 つ（second）だけを実行する。
  it('checks every validator before selecting one of several explicit actions', async () => {
    const firstValidate = vi.fn(() => false);
    const secondValidate = vi.fn(() => {
      expect(firstValidate).toHaveBeenCalledOnce();
      expect(mocks.initialize).not.toHaveBeenCalled();
      return true;
    });
    const first = vi.fn(async () => ({ exitCode: 0 }));
    const second = vi.fn(async () => {
      expect(secondValidate).toHaveBeenCalledOnce();
      return { exitCode: 0 };
    });
    const h = rootActionHarness([
      {
        option: new Option('--sample-first'),
        validate: firstValidate,
        action: first,
      },
      {
        option: new Option('--sample-second'),
        validate: secondValidate,
        action: second,
      },
    ]);
    await h.parse(['--sample-first', '--sample-second']);
    expect(firstValidate).toHaveBeenCalledOnce();
    expect(secondValidate).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
    expect(h.normalRoot).not.toHaveBeenCalled();
  });

  // 【補足】指定された全アクションが譲った場合は、通常ルートに進む。
  it('continues the normal route when every explicit action yields', async () => {
    const validate = vi.fn(() => false);
    const action = vi.fn();
    const h = rootActionHarness([
      { option: new Option('--sample-first'), validate, action },
      { option: new Option('--sample-second'), validate, action },
    ]);
    await h.parse(['--sample-first', '--sample-second']);
    expect(validate).toHaveBeenCalledTimes(2);
    expect(action).not.toHaveBeenCalled();
    expect(h.normalRoot).toHaveBeenCalledOnce();
    expect(mocks.initCommand).not.toHaveBeenCalled();
    expect(mocks.exit).not.toHaveBeenCalled();
  });

  // 【補足】先のアクションが譲っても、後の validate() が投げた例外（不正な引数）はそのまま呼び出し元へ伝わる。
  it('rejects later invalid arguments after an earlier action yields', async () => {
    const failure = new Error('invalid root arguments');
    const firstValidate = vi.fn(() => false);
    const secondValidate = vi.fn(() => {
      throw failure;
    });
    const action = vi.fn();
    const h = rootActionHarness([
      { option: new Option('--sample-first'), validate: firstValidate, action },
      {
        option: new Option('--sample-second'),
        validate: secondValidate,
        action,
      },
    ]);
    await expect(h.parse(['--sample-first', '--sample-second'])).rejects.toBe(
      failure,
    );
    expect(firstValidate).toHaveBeenCalledOnce();
    expect(secondValidate).toHaveBeenCalledOnce();
    expect(action).not.toHaveBeenCalled();
    expect(h.normalRoot).not.toHaveBeenCalled();
    expect(mocks.initCommand).not.toHaveBeenCalled();
  });

  // 【補足】同じ program で 2 回解析した場合、1 回目の「譲った」結果を 2 回目に持ち越さず、毎回 validate() をやり直す。
  it('does not retain a yielded validation result across repeated parses', async () => {
    const validate = vi
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    const action = vi.fn(async () => ({ exitCode: 0 }));
    const h = rootActionHarness([
      { option: new Option('--sample-task <name>'), validate, action },
    ]);
    await h.parse(['--sample-task', 'example']);
    expect(h.normalRoot).toHaveBeenCalledOnce();
    expect(action).not.toHaveBeenCalled();
    h.normalRoot.mockClear();

    await h.parse(['--sample-task', 'example']);
    expect(validate).toHaveBeenCalledTimes(2);
    expect(action).toHaveBeenCalledOnce();
    expect(h.normalRoot).not.toHaveBeenCalled();
  });

  // 【補足】譲ったアクションを除いても、なお 2 つ以上が残る場合は衝突エラー（Conflicting root option actions）になる。
  it('still rejects multiple eligible actions after excluding a yielded action', async () => {
    const validate = vi.fn(() => true);
    const yieldAction = vi.fn(() => false);
    const action = vi.fn();
    const h = rootActionHarness([
      { option: new Option('--sample-first'), validate, action },
      { option: new Option('--sample-second'), action },
      { option: new Option('--sample-third'), validate: yieldAction, action },
    ]);
    await expect(
      h.parse(['--sample-first', '--sample-second', '--sample-third']),
    ).rejects.toThrow(/conflict/i);
    expect(validate).toHaveBeenCalledOnce();
    expect(yieldAction).toHaveBeenCalledOnce();
    expect(action).not.toHaveBeenCalled();
    expect(mocks.initCommand).not.toHaveBeenCalled();
  });

  // 【補足】既定値のみ・サブコマンド選択・--help のいずれの経路でも、validate・アクション・フレームワーク起動は行われない。
  it.each(['default', 'subcommand', 'help'])(
    'does not run an action validator for %s routing',
    async (route) => {
      const validate = vi.fn(() => false);
      const action = vi.fn();
      const h = rootActionHarness([
        {
          option: new Option('--sample-task <name>').default('example'),
          validate,
          action,
        },
      ]);
      h.program.addCommand(new Command('child').action(() => {}));
      if (route === 'help') {
        await expect(
          h.parse(['--sample-task', 'example', '--help']),
        ).rejects.toMatchObject({ exitCode: 0 });
      } else {
        await h.parse(
          route === 'subcommand' ? ['--sample-task', 'example', 'child'] : [],
        );
      }
      expect(validate).not.toHaveBeenCalled();
      expect(action).not.toHaveBeenCalled();
      expect(mocks.initCommand).not.toHaveBeenCalled();
    },
  );

  // 【補足】複数アクションの衝突は、プラグイン初期化より前に検出してエラーにする（無駄な初期化を避ける）。
  it('rejects multiple explicit actions before plugin initialization', async () => {
    const first = vi.fn();
    const second = vi.fn();
    const h = rootActionHarness([
      { option: new Option('--sample-first'), action: first },
      { option: new Option('--sample-second'), action: second },
    ]);
    await expect(
      h.parse(['--sample-first', '--sample-second']),
    ).rejects.toThrow(/conflict/i);
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    expect(mocks.initialize).not.toHaveBeenCalled();
  });

  // 【補足】ルートアクションのオプションが指定されていても、サブコマンド（主名・別名とも）が指定されていればサブコマンドを優先する。
  it.each(['sample-child', 'child'])(
    'prefers the %s subcommand over a root action',
    async (name) => {
      const action = vi.fn();
      const child = vi.fn();
      const h = rootActionHarness([
        { option: new Option('--sample-task <name>'), action },
      ]);
      h.program.addCommand(
        new Command('sample-child').alias('child').action(child),
      );
      await h.parse(['--sample-task', 'input', name]);
      expect(child).toHaveBeenCalledOnce();
      expect(action).not.toHaveBeenCalled();
      expect(mocks.initialize).not.toHaveBeenCalled();
    },
  );

  // 【補足】入れ子のサブコマンドが指定されていれば、本来なら衝突になる複数のルートアクションがあってもサブコマンドが優先される。
  it('prefers a nested subcommand even when multiple root actions were provided', async () => {
    const first = vi.fn();
    const second = vi.fn();
    const child = vi.fn();
    const h = rootActionHarness([
      { option: new Option('--sample-first'), action: first },
      { option: new Option('--sample-second'), action: second },
    ]);
    h.program.addCommand(
      new Command('group').addCommand(
        new Command('child').option('--json').action(child),
      ),
    );
    await h.parse([
      '--sample-first',
      '--sample-second',
      'group',
      'child',
      '--json',
    ]);
    expect(child).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    expect(mocks.initialize).not.toHaveBeenCalled();
  });

  // 【補足】--help / --version ではアクションもプラグイン初期化も行わない。Commander は exitOverride により exitCode 0 の例外を投げる。
  it.each(['--help', '--version'])(
    'does not initialize plugins for %s',
    async (flag) => {
      const action = vi.fn();
      const h = rootActionHarness([
        { option: new Option('--sample-task <name>'), action },
      ]);
      h.program.version('1.0.0');
      await expect(
        h.parse(['--sample-task', 'input', flag]),
      ).rejects.toMatchObject({ exitCode: 0 });
      expect(action).not.toHaveBeenCalled();
      expect(mocks.initialize).not.toHaveBeenCalled();
    },
  );

  // 【補足】'--' 以降の文字列は位置引数として扱われ、オプションとしてアクションを起動しない。
  it('does not trigger options from text after the delimiter', async () => {
    const action = vi.fn();
    const h = rootActionHarness([
      { option: new Option('--sample-task <name>'), action },
    ]);
    await h.parse(['--', '--sample-task', 'literal']);
    expect(action).not.toHaveBeenCalled();
    expect(h.normalRoot).toHaveBeenCalledOnce();
  });

  // 【補足】allowUnknownOption() のとき、未知の短いトークン（-z）は既存のルートコマンドと同様に位置引数としてアクションへ渡る。
  it('keeps an unknown short token as positional input like the existing root command', async () => {
    const action = vi.fn(async () => ({ exitCode: 0 }));
    const h = rootActionHarness(
      [{ option: new Option('--sample-task <name>'), action }],
      (program) => program.allowUnknownOption(),
    );
    await h.parse(['--sample-task', 'input', '-z']);
    expect(action).toHaveBeenCalledWith(
      expect.objectContaining({ positionalArgs: ['-z'] }),
    );
  });

  // 【補足】値の欠落や conflicts()（同時指定禁止）の検査は Commander 自身に任せ、エラー時はアクションも初期化も行わない。
  it('lets Commander reject missing values and plugin-declared conflicts', async () => {
    const action = vi.fn();
    const h = rootActionHarness(
      [
        {
          option: new Option('--sample-task <name>').conflicts('sampleOther'),
          action,
        },
      ],
      (program) => program.option('--sample-other'),
    );
    await expect(h.parse(['--sample-task'])).rejects.toThrow(
      /argument missing/,
    );
    await expect(
      h.parse(['--sample-task', 'input', '--sample-other']),
    ).rejects.toThrow(/cannot be used/);
    expect(action).not.toHaveBeenCalled();
    expect(mocks.initialize).not.toHaveBeenCalled();
  });

  // 【補足】1 回目の解析が --help で途中終了しても、そのとき記録された「明示指定」を次の解析に持ち越さない
  // （rawArgs の参照が変わったら記録をリセットする仕組みの確認）。
  it('does not retain an action selection from an earlier parse or help exit', async () => {
    const action = vi.fn(async () => ({ exitCode: 0 }));
    const h = rootActionHarness([
      { option: new Option('--sample-enabled'), action },
      new Option('--no-sample-enabled'),
    ]);
    await expect(h.parse(['--sample-enabled', '--help'])).rejects.toMatchObject(
      { exitCode: 0 },
    );
    await h.parse([]);
    await h.parse(['--no-sample-enabled']);
    expect(action).not.toHaveBeenCalled();
    expect(h.normalRoot).toHaveBeenCalledTimes(2);
  });

  // 【補足】choices() に無い値は Commander がエラーにし、アクションは起動されない。
  it('rejects an invalid choice before action initialization', async () => {
    const action = vi.fn();
    const h = rootActionHarness([
      { option: new Option('--sample-task <name>').choices(['valid']), action },
    ]);
    await expect(h.parse(['--sample-task', 'invalid'])).rejects.toThrow(
      /Allowed choices are valid/,
    );
    expect(action).not.toHaveBeenCalled();
    expect(mocks.initialize).not.toHaveBeenCalled();
  });

  // 【補足】アクションが例外を投げた場合、ここでは dispose も exitCli も呼ばない。
  // 後始末はアプリ共通の終了経路（エラー処理側）が一元的に行う設計で、二重破棄を避けるため。
  it('leaves application-owned disposal to the common exit path after a root action throws', async () => {
    const error = new Error('sample action failed');
    const action = vi.fn(async () => {
      throw error;
    });
    const h = rootActionHarness([
      { option: new Option('--sample-task'), action },
    ]);
    await expect(h.parse(['--sample-task'])).rejects.toBe(error);
    expect(mocks.dispose).not.toHaveBeenCalled();
    expect(mocks.exit).not.toHaveBeenCalled();
    expect(h.normalRoot).not.toHaveBeenCalled();
  });

  // 【補足】プラグイン初期化（whenReady）が失敗した場合も同様に、アクションは実行されず、破棄は共通の終了経路に任せる。
  it('leaves application-owned disposal to the common exit path when root action initialization fails', async () => {
    const error = new Error('sample initialization failed');
    mocks.initialize.mockRejectedValue(error);
    const action = vi.fn();
    const h = rootActionHarness([
      { option: new Option('--sample-task'), action },
    ]);
    await expect(h.parse(['--sample-task'])).rejects.toBe(error);
    expect(action).not.toHaveBeenCalled();
    expect(mocks.dispose).not.toHaveBeenCalled();
    expect(h.normalRoot).not.toHaveBeenCalled();
  });

  // 【補足】ルートアクション実行中に SIGINT（Ctrl+C）を受けると AbortSignal が中断され、アクションは exitCode 130 で終わる。
  // 手順: 1) アクションが開始するまで待つ 2) 新しく追加された SIGINT リスナーを探して直接呼ぶ
  // 3) 終了後、SIGINT リスナーが元の状態に戻っている（リスナーが漏れていない）ことを確認する。
  it('cancels a root action and removes the terminal signal listener', async () => {
    const original = process.listeners('SIGINT');
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const action = vi.fn(
      (context: BuiltinRootOptionActionContext) =>
        new Promise<{ exitCode: number }>((resolve) => {
          context.signal.addEventListener(
            'abort',
            () => resolve({ exitCode: 130 }),
            { once: true },
          );
          started();
        }),
    );
    const h = rootActionHarness([
      { option: new Option('--sample-task'), action },
    ]);
    const parse = h.parse(['--sample-task']);
    await running;
    const handler = process
      .listeners('SIGINT')
      .find((listener) => !original.includes(listener))!;
    handler('SIGINT');
    await parse;
    expect(mocks.exit).toHaveBeenCalledWith(130);
    expect(mocks.dispose).not.toHaveBeenCalled();
    expect(process.listeners('SIGINT')).toEqual(original);
  });
});
// 【補足】静的な端末コマンドの登録（registerAppPluginTerminalCommands）と、アクションの実行経路を検証するテスト群。
// 主な観点: ホストのコマンドツリーは主名一致で丸ごと置き換え可能／別名の衝突やプラグイン同士の衝突はエラー／
// エラー時はホストのツリーを壊さない／親・子コマンドのアクションが正しく呼び分けられる。
describe('builtin terminal commands with a default action', () => {
  // 【補足】ホストの 'plugins' ツリー（子 'obsolete'）が製品側の 'plugins' ツリー（子 'list'）に丸ごと置き換わり、別名 'plugin' 経由でも新しい子コマンドが実行される。
  it('replaces a complete host tree and dispatches through the product alias', async () => {
    const oldAction = vi.fn();
    const replacementAction = vi.fn();
    const host = new Command('plugins').alias('plugin');
    host.addCommand(new Command('obsolete').action(oldAction));
    const replacement = new Command('plugins').alias('plugin');
    replacement.addCommand(new Command('list').action(replacementAction));
    const program = new Command().addCommand(host);
    mocks.definitions.mockReturnValue([replacement]);
    registerAppPluginTerminalCommands(program, declarations);

    expect(program.commands).toEqual([replacement]);
    expect(replacement.commands.map((command) => command.name())).toEqual(['list']);
    await program.parseAsync(['plugin', 'list'], { from: 'user' });
    expect(replacementAction).toHaveBeenCalledOnce();
    expect(oldAction).not.toHaveBeenCalled();
  });

  // 【補足】2 つの製品宣言が同じホストコマンドを置き換えようとするとエラーになる（置き換えは 1 回だけ）。
  it('rejects two product plugins claiming the same host command', () => {
    const program = new Command().addCommand(new Command('plugins'));
    mocks.definitions.mockReturnValue([
      new Command('plugins'),
      new Command('plugins'),
    ]);
    expect(() => registerAppPluginTerminalCommands(program, declarations))
      .toThrow('Invalid or duplicate app plugin command: plugins');
  });

  // 【補足】一度製品側が登録したコマンドは「ホストのコマンド」とはみなされず、後の登録で再度置き換えることはできない。
  it('does not treat an earlier product declaration as a replaceable host command', () => {
    const program = new Command().addCommand(new Command('plugins'));
    mocks.definitions.mockReturnValue([new Command('plugins')]);
    registerAppPluginTerminalCommands(program, declarations);
    mocks.definitions.mockReturnValue([new Command('plugins')]);
    expect(() => registerAppPluginTerminalCommands(program, declarations))
      .toThrow('Invalid or duplicate app plugin command: plugins');
  });

  // 【補足】置き換え側の別名が他コマンドの別名と衝突する場合はエラーで、元のホストのツリーは残る（検証してから削除する順序）。
  it('keeps the host tree when a replacement has an alias owned by another command', () => {
    const host = new Command('plugins').alias('plugin');
    const program = new Command()
      .addCommand(host)
      .addCommand(new Command('other').alias('reserved'));
    mocks.definitions.mockReturnValue([new Command('plugins').alias('reserved')]);
    expect(() => registerAppPluginTerminalCommands(program, declarations))
      .toThrow('Invalid or duplicate app plugin command: reserved');
    expect(program.commands).toContain(host);
  });

  // 【補足】子コマンドを持つ親 'feedback' 自体も実行でき、親のアクション（mocks.parent）が --json 付きで呼ばれる。
  it('keeps the parent action invocable', async () => {
    const program = new Command();
    registerAppPluginTerminalCommands(
      program,
      declarations,
      framework.getSettingsService(),
      framework.start,
    );
    await program.parseAsync(['feedback', '--json'], { from: 'user' });
    expect(mocks.parent).toHaveBeenCalledWith([], expect.any(AbortSignal), {
      json: true,
    });
    expect(mocks.child).not.toHaveBeenCalled();
  });
  // 【補足】'feedback action send --json' では最も深い子 send のアクションが呼ばれ、親のアクションは呼ばれない。
  it('dispatches a nested action with inherited JSON options', async () => {
    const program = new Command();
    registerAppPluginTerminalCommands(
      program,
      declarations,
      framework.getSettingsService(),
      framework.start,
    );
    await program.parseAsync(['feedback', 'action', 'send', '--json'], {
      from: 'user',
    });
    expect(mocks.child).toHaveBeenCalledWith([], expect.any(AbortSignal), {
      json: true,
    });
    expect(mocks.parent).not.toHaveBeenCalled();
  });
  // 【補足】コマンドグループの置き換え自体はプラグインを初期化しない（登録は軽量であるべき）。置き換え後は別名・子コマンドとも製品側が実行される。
  it('replaces a host command group and its aliases without initializing plugins', async () => {
    const host = vi.fn();
    const product = vi.fn();
    const program = new Command().addCommand(
      new Command('agents').alias('agent').action(host),
    );
    const replacement = new Command('agents').alias('agent').action(product);
    replacement.addCommand(new Command('list').action(product));
    mocks.definitions.mockReturnValue([replacement]);
    registerAppPluginTerminalCommands(
      program,
      declarations,
      framework.getSettingsService(),
      framework.start,
    );
    expect(program.commands).toEqual([replacement]);
    expect(mocks.initialize).not.toHaveBeenCalled();
    await program.parseAsync(['agent'], { from: 'user' });
    await program.parseAsync(['agents', 'list'], { from: 'user' });
    expect(product).toHaveBeenCalledTimes(2);
    expect(host).not.toHaveBeenCalled();
  });
  // 【補足】同じプラグイン宣言内で同名コマンドが 2 つあると、2 つ目は 1 つ目（製品側コマンド）を置き換えられずエラー。
  it('does not replace a command contributed by another plugin', () => {
    mocks.definitions.mockReturnValue([
      new Command('agents'),
      new Command('agents'),
    ]);
    expect(() =>
      registerAppPluginTerminalCommands(
        new Command().addCommand(new Command('agents')),
        declarations,
      ),
    ).toThrow('Invalid or duplicate app plugin command: agents');
  });
  // 【補足】置き換え側の別名 'skill' が既存の 'skills' の別名と衝突する場合、ホストの 'agents' を削除する前にエラーになり、一覧は元のまま。
  it('validates replacement aliases before removing the host group', () => {
    const host = new Command('agents');
    const other = new Command('skills').alias('skill');
    const program = new Command().addCommand(host).addCommand(other);
    mocks.definitions.mockReturnValue([new Command('agents').alias('skill')]);
    expect(() =>
      registerAppPluginTerminalCommands(program, declarations),
    ).toThrow('Invalid or duplicate app plugin command: skill');
    expect(program.commands).toEqual([host, other]);
  });
  // 【補足】製品側の宣言が無ければホストのコマンドはそのまま残る。
  it('keeps host commands when there is no product override', () => {
    const host = new Command('agents').alias('agent');
    const program = new Command().addCommand(host);
    mocks.definitions.mockReturnValue([]);
    registerAppPluginTerminalCommands(program, declarations);
    expect(program.commands).toEqual([host]);
  });
  // 【補足】components: 'local' で実行すると、プラグインの準備完了待ち（初期化）を行わない。
  it('does not initialize plugin contributions for local actions', async () => {
    await runTerminalCommand(
      attachedCommand('local'),
      async () => ({ exitCode: 0 }),
      { components: 'local' },
    );
    expect(mocks.initialize).not.toHaveBeenCalled();
  });
  // 【補足】製品側コマンドの別名が既存コマンドの主名と衝突する場合もエラー。
  it('rejects collisions with an existing command alias', () => {
    mocks.definitions.mockReturnValue([new Command('other').alias('existing')]);
    expect(() =>
      registerAppPluginTerminalCommands(
        new Command().addCommand(new Command('existing')),
        declarations,
        framework.getSettingsService(),
        framework.start,
      ),
    ).toThrow('Invalid or duplicate app plugin command: existing');
  });
});

// 【補足】スパイの復元と、vi.stubEnv で差し替えた環境変数の復元。
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
// 【補足】runTerminalCommand() 実行中に SIGINT を受けると AbortSignal が中断されること、アクションが例外を投げても
// finally で SIGINT リスナーが外されること、その場合 exitCli や dispose は呼ばれない（共通の終了経路に任せる）ことを確認する。
it('cancels on SIGINT and removes its listener after action failure', async () => {
  const original = process.listeners('SIGINT');
  const error = new Error('cancelled');
  await expect(
    runTerminalCommand(attachedCommand('test'), async (signal) => {
      const handler = process
        .listeners('SIGINT')
        .find((fn) => !original.includes(fn))!;
      handler('SIGINT');
      expect(signal.aborted).toBe(true);
      throw error;
    }),
  ).rejects.toBe(error);
  expect(mocks.dispose).not.toHaveBeenCalled();
  expect(process.listeners('SIGINT')).toEqual(original);
  expect(mocks.exit).not.toHaveBeenCalled();
});
// 【補足】components: 'auth' ではサインイン状態だけを準備し、プラグインの準備完了待ちやホスト準備完了通知は行わない。終了コードはアクションの戻り値（3）。
it('starts only the sign-in state for an action that asks for it', async () => {
  const action = vi.fn(async () => ({ exitCode: 3 }));
  await runTerminalCommand(attachedCommand('test'), action, {
    components: 'auth',
  });
  expect(mocks.initCommand).toHaveBeenCalledWith(
    expect.objectContaining({ command: 'auth' }),
  );
  expect(mocks.initialize).not.toHaveBeenCalled();
  expect(mocks.hostReady).not.toHaveBeenCalled();
  expect(action).toHaveBeenCalledOnce();
  expect(mocks.exit).toHaveBeenCalledWith(3);
});
// 【補足】components: 'local' ではコマンドホストだけを準備し、プラグイン関連の初期化はしない。
it('prepares a local command without initializing app plugins', async () => {
  const action = vi.fn(async () => ({ exitCode: 0 }));
  await runTerminalCommand(attachedCommand('test'), action, {
    components: 'local',
  });
  expect(mocks.initCommand).toHaveBeenCalledWith(
    expect.objectContaining({ command: 'local' }),
  );
  expect(mocks.initialize).not.toHaveBeenCalled();
  expect(mocks.hostReady).not.toHaveBeenCalled();
  expect(action).toHaveBeenCalledOnce();
});

// 【補足】startTerminalCommand() はフレームワークを起動するだけで、アクション実行やプロセス終了は行わない（親から継承したアクションを持つ共有サブコマンド用）。
it('starts an attached command without running an action or exiting', async () => {
  await startTerminalCommand(attachedCommand('test'), 'local');
  expect(mocks.initCommand).toHaveBeenCalledWith(
    expect.objectContaining({ command: 'local' }),
  );
  expect(mocks.initialize).not.toHaveBeenCalled();
  expect(mocks.hostReady).not.toHaveBeenCalled();
  expect(mocks.exit).not.toHaveBeenCalled();
});

// 【補足】起動関数が紐づいていない普通のコマンドを startTerminalCommand() に渡すとエラーになる。
it('refuses to start a command that is not attached', async () => {
  await expect(startTerminalCommand(new Command('plain'))).rejects.toThrow(
    'Terminal command is not attached to an application',
  );
});
// 【補足】プラグイン初期化に失敗した場合、アクションは呼ばれず、dispose も呼ばない（共通の終了経路に任せる）。
it('leaves application-owned disposal to the common exit path when initialization fails', async () => {
  const error = new Error('initialize failed');
  mocks.initialize.mockRejectedValue(error);
  const action = vi.fn();
  await expect(
    runTerminalCommand(attachedCommand('test'), action),
  ).rejects.toBe(error);
  expect(action).not.toHaveBeenCalled();
  expect(mocks.dispose).not.toHaveBeenCalled();
});

// 【補足】SIGINT 以外に SIGHUP（端末切断）・SIGTERM（終了要求）でもアクションの AbortSignal が中断されることを確認する。
// 実行中はリスナーが 1 つ増え、終了後は元の数に戻る（リスナー漏れがない）。
// `let x!: T` は「後で必ず代入される」と型検査に伝える確定代入アサーション（definite assignment）。
it.each(['SIGHUP', 'SIGTERM'] as const)(
  'turns %s into a terminal-command cancellation signal',
  async (signalName) => {
    let actionStarted!: () => void;
    let finishAction!: () => void;
    let actionSignal: AbortSignal | undefined;
    const started = new Promise<void>((resolve) => (actionStarted = resolve));
    const finish = new Promise<void>((resolve) => (finishAction = resolve));
    const listenersBefore = process.listenerCount(signalName);

    const running = runTerminalCommand(
      attachedCommand('test'),
      async (signal) => {
        actionSignal = signal;
        actionStarted();
        await finish;
        return { exitCode: 0 };
      },
    );
    await started;

    expect(process.listenerCount(signalName)).toBe(listenersBefore + 1);
    process.emit(signalName, signalName);
    expect(actionSignal?.aborted).toBe(true);
    finishAction();
    await running;
    expect(process.listenerCount(signalName)).toBe(listenersBefore);
  },
);

// 【補足】フレームワーク起動後、プラグインの準備完了（whenReady）が解決するまでアクションを実行しないことを確認する。
// initialize を手動で解決する Promise にし、解決前は action 未実行、解決後に markHostReady と action が呼ばれる。
// vi.waitFor() は条件が満たされるまで繰り返し確認する（非同期処理の進行を待つ）。
it('starts the selected command DAG and waits before running its action', async () => {
  let finish!: () => void;
  mocks.initialize.mockReturnValue(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  const action = vi.fn(async () => ({ exitCode: 0 }));
  const pending = runTerminalCommand(attachedCommand('test'), action);
  await vi.waitFor(() => expect(mocks.initCommand).toHaveBeenCalledOnce());
  expect(action).not.toHaveBeenCalled();
  finish();
  await pending;
  expect(mocks.hostReady).toHaveBeenCalledOnce();
  expect(action).toHaveBeenCalledOnce();
});

// 【補足】action を持たない「受動的な」ルートオプションでも、明示指定されていれば validate() は呼ばれる。
// ただし hasAction() は false のまま（通常ルートで処理される）。指定しない 2 回目の解析では validate は呼ばれない。
it('validates explicitly selected passive root options without turning them into actions', async () => {
  const validate = vi.fn();
  const declarations = [{ getRootOptions: () => [{ option: new Option('--session-test <id>'), validate }] }];
  const program = new Command().exitOverride();
  const options = registerAppPluginRootOptions(
    program as CommandUnknownOpts,
    declarations,
  );
  program.action(() => {});
  program.parse(['node', 'test', '--session-test', 'one']);
  options.validate(program.opts());
  expect(validate).toHaveBeenCalledExactlyOnceWith({ sessionTest: 'one' });
  expect(options.hasAction()).toBe(false);
  program.parse(['node', 'test']);
  options.validate(program.opts());
  expect(validate).toHaveBeenCalledOnce();
});
