/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: アプリプラグインが提供するスラッシュコマンド（/xxx）が、
// services/CommandService.ts の「コマンドカタログ（最終的なコマンド一覧）」にどう合流するかを検証する。
// 主な観点:
//   - 動的コマンド（kind: DYNAMIC）: 名前が衝突したら改名せず拒否する（ログは状態変化時に 1 回）。
//   - fallback コマンド: 空いている名前だけを埋める控えで、既存コマンドを置き換えない。
//   - プラグインの組み込み（BUILT_IN）コマンド: 同名のホスト組み込みを置き換え、消えたら元に戻る。
//   - 「ライブ」な宣言: プラグインの宣言配列を書き換えると、ローダーを再実行せずに
//     既存の一覧（スナップショット）経由でも最新状態が見える（CommandService.readCurrentCommands）。
//   - 代替カタログ（recovery catalog: resolveFallbackCommands）は動的コマンドを除外する。
// 関連: app-plugins/commands.ts の appendAppPluginSlashCommands()、utils/commands.ts の parseSlashCommand()。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendAppPluginSlashCommands } from './commands.js';
import { createAppPluginFixture } from '../test-utils/appPluginFixture.js';
// 【補足】引数 true で「準備完了（isReady）済み」のレジストリを作る。
// これにより initialize() を呼ばずにスラッシュコマンドが公開された状態でテストできる。
const { registerAppPlugins, getAppPluginRegistry } = createAppPluginFixture(true);
import type {
  AppPlugin,
} from './types.js';
import { CommandKind, type SlashCommand } from '../ui/commands/types.js';
import { CommandService } from '../services/CommandService.js';
import { parseSlashCommand } from '../utils/commands.js';

// 【補足】'@qwen-code/core' をモックし、本物の BuiltinPluginRegistry だけを残す。
// coreEvents（衝突イベント通知）と runLogger（警告ログ）はスパイ関数に差し替え、
// 「警告が何回出たか」などを後で検証できるようにしている。
vi.mock('@qwen-code/core', async () => ({
  ...(await import('../../../core/src/builtin-plugins/registry.js')),
  registerBuiltinPlugins: vi.fn(),
  areBuiltinPluginsReady: () => true,
  initializeBuiltinPlugins: vi.fn(),
  disposeBuiltinPlugins: vi.fn(),
  coreEvents: {
    emitDynamicCommandsChanged: vi.fn(),
    emitSlashCommandConflicts: vi.fn(),
  },
  runLogger: { warn: vi.fn(), debug: vi.fn() },
}));

// 【補足】プラグイン側のコマンド宣言を作るヘルパー。既定は DYNAMIC 種別で、
// loadedFrom（読み込み元 ID）に名前を入れて、カタログ内でどの宣言かを識別できるようにする。
// `Partial<SlashCommand>` は全プロパティを任意にした型で、必要な項目だけ上書きできる。
function definition(
  name: string,
  overrides: Partial<SlashCommand> = {},
): SlashCommand {
  return {
    name,
    description: name,
    kind: CommandKind.DYNAMIC,
    loadedFrom: `id:${name}`,
    action: async () => {},
    ...overrides,
  };
}

// 【補足】指定したコマンド宣言配列をそのまま返す最小の AppPlugin を作る。
// 配列を後から書き換えるとプラグインの提供内容が変わる（ライブ宣言のテストで利用）。
function plugin(
  id: string,
  definitions: SlashCommand[],
): AppPlugin {
  return {
    apiVersion: 1,
    id,
    initialize: async () => {},
    dispose: async () => {},
    getSlashCommands: () => definitions,
  };
}

// 【補足】ホスト側（通常のローダー）が読み込むコマンドを作るヘルパー。既定は組み込み（BUILT_IN）。
function regular(
  name: string,
  kind = CommandKind.BUILT_IN,
  overrides: Partial<SlashCommand> = {},
): SlashCommand {
  return { name, description: name, kind, ...overrides };
}

// 【補足】regularCommands を返すローダー 1 つと、テスト用プラグインレジストリで
// CommandService を生成する（= 実際の CLI と同じ経路でコマンドカタログを作る）。
// signal に中断済みの AbortSignal を渡すと、読み込みのキャンセル動作を検証できる。
function catalog(
  regularCommands: SlashCommand[] = [],
  signal = new AbortController().signal,
) {
  return CommandService.create(
    [
      {
        loadCommands: async () =>
          regularCommands,
      },
    ],
    signal,
    getAppPluginRegistry(),
  );
}

// 【補足】プラグイン登録とモックの呼び出し履歴をテストごとにリセットする。
afterEach(() => {
  registerAppPlugins([]);
  vi.clearAllMocks();
});

describe('app plugin dynamic command catalog', () => {
  // 【補足】fallback コマンドの hidden（一覧に出すか）がプラグインの状態（hasActivity）に連動し、
  // 次にカタログを作り直したとき新しい値が反映されることを確認する。
  // 同時に、以前取得したコマンドオブジェクト（original とそのコピー）は書き換えられない
  // （= 共有オブジェクトを破壊的に変更していない）ことも確かめている。
  it('reads updated fallback visibility from plugin state on the next catalog refresh', async () => {
    let hasActivity = true;
    const owner: AppPlugin = {
      ...plugin('owner', []),
      getSlashCommands: () => [
        definition('reward'),
        definition('status', {
          kind: CommandKind.BUILT_IN,
          fallback: true,
          hidden: hasActivity,
        }),
      ],
    };
    registerAppPlugins([owner]);
    const original = (await catalog([regular('reward')]))
      .getCommands()
      .find((command) => command.name === 'status')!;
    const copy = { ...original };
    hasActivity = false;
    expect(
      (await catalog([regular('reward')]))
        .getCommands()
        .find((command) => command.name === 'status')?.hidden,
    ).toBe(false);
    expect(original.hidden).toBe(true);
    expect(copy.hidden).toBe(true);
  });

  // 【補足】it.each は同じテストを複数の入力で繰り返す（JUnit の @ParameterizedTest に相当）。
  // 'reward' という名前が、主名・別名（altNames）・表示名（displayName）のいずれかで
  // 既に使われていれば、fallback の 'reward' は登録されないことを確認する。
  it.each([
    regular('reward'),
    regular('help', CommandKind.BUILT_IN, { altNames: ['reward'] }),
    regular('help', CommandKind.SKILL, { displayName: 'reward' }),
  ])(
    'does not register a fallback over an occupied route: $name',
    async (existing) => {
      const fallback = definition('reward', {
        kind: CommandKind.BUILT_IN,
        fallback: true,
      });
      const owner = plugin('owner', [fallback]);
      registerAppPlugins([owner]);
      expect((await catalog([existing])).getCommands()).toEqual([existing]);
    },
  );

  // 【補足】同名の fallback と本物の動的コマンドがある場合、宣言順に関係なく本物の動的コマンドが採用される。
  it('lets a real dynamic command win even if its fallback is declared first', async () => {
    const fallback = definition('reward', { kind: CommandKind.BUILT_IN, fallback: true });
    const dynamic = definition('reward');
    const owner = plugin('owner', [fallback, dynamic]);
    registerAppPlugins([owner]);
    const commands = (await catalog()).getCommands();
    expect(commands).toHaveLength(1);
    expect(commands[0].kind).toBe(CommandKind.DYNAMIC);
  });

  // 【補足】ホスト側に同名コマンドが無いときは fallback が入り、あるときは消え、
  // 再び無くなると fallback が戻ることを確認する（カタログ作成ごとに再評価される）。
  it('adds, removes and restores a fallback as the real catalog changes', async () => {
    const fallback = definition('reward', { kind: CommandKind.BUILT_IN, fallback: true });
    const owner = plugin('owner', [fallback]);
    registerAppPlugins([owner]);
    expect((await catalog()).getCommands()[0]).toMatchObject({
      name: 'reward',
      fallback: true,
    });
    expect(
      (await catalog([regular('reward')])).getCommands()[0].fallback,
    ).toBeUndefined();
    expect((await catalog()).getCommands()[0]).toMatchObject({
      name: 'reward',
      fallback: true,
    });
  });

  // 【補足】別々のプラグインが同名の fallback を出した場合、先に登録された方だけが残る。
  it('keeps only the first of two same-named fallbacks', async () => {
    const first = definition('reward', {
      kind: CommandKind.BUILT_IN,
      fallback: true,
      description: 'first fallback',
    });
    const second = definition('reward', { kind: CommandKind.BUILT_IN, fallback: true });
    const a = plugin('a', [first]);
    const b = plugin('b', [second]);
    registerAppPlugins([a, b]);
    expect(
      (await catalog()).getCommands().map((command) => command.description),
    ).toEqual(['first fallback']);
  });

  // 【補足】fallback の別名が 1 つでも使用済みなら、その fallback 全体を登録しない（一部の名前だけ登録することはない）。
  it('rejects the whole fallback when one of its aliases is occupied', async () => {
    const fallback = definition('reward', {
      kind: CommandKind.BUILT_IN,
      fallback: true,
      altNames: ['help'],
    });
    const owner = plugin('owner', [fallback]);
    registerAppPlugins([owner]);
    expect(
      (await catalog([regular('help')]))
        .getCommands()
        .map((command) => command.name),
    ).toEqual(['help']);
  });

  // 【補足】代替カタログ（CommandService.resolveFallbackCommands: 通常の読み込みが失敗したときに
  // 組み込みだけで作る一覧）でも、fallback の名前衝突チェックが働くことを確認する。
  // 'help' は使用済みなので拒否され、空いている 'reward' だけが入る。
  it('checks supplemental commands in the recovery catalog too', () => {
    const blocked = definition('help', { kind: CommandKind.BUILT_IN, fallback: true });
    const available = definition('reward', {
      kind: CommandKind.BUILT_IN,
      fallback: true,
    });
    const owner = plugin('owner', [blocked, available]);
    registerAppPlugins([owner]);
    const commands = CommandService.resolveFallbackCommands(
      [regular('help')],
      new AbortController().signal,
      getAppPluginRegistry(),
    );
    expect(commands.map((command) => command.name)).toEqual(['help', 'reward']);
  });

  // 【補足】名前形式が不正（'/' を含む）な fallback は登録されない。
  it('does not admit an invalid dynamic fallback name', async () => {
    const fallback = definition('bad/name', { fallback: true });
    const owner = plugin('owner', [fallback]);
    registerAppPlugins([owner]);
    expect(
      (await catalog([regular('help')]))
        .getCommands()
        .map((command) => command.name),
    ).toEqual(['help']);
  });

  // 【補足】代替カタログでは、他の読み込み元と突き合わせて検証できないため DYNAMIC コマンドを全て除外し、
  // プラグインの組み込み 'feedback' だけが残る。一方、通常のカタログでは不正名 'bad/name' と
  // 衝突する 'help' だけが拒否され、'reward' は採用される。
  it('excludes dynamic commands from the recovery catalog', async () => {
    const declarations = [
      definition('help'),
      definition('bad/name'),
      definition('reward'),
    ];
    const builtin = definition('feedback', { kind: CommandKind.BUILT_IN });
    const owner = plugin('owner', [...declarations, builtin]);
    registerAppPlugins([owner]);
    const loaded = [regular('help')];
    const fallback = CommandService.resolveFallbackCommands(
      loaded,
      new AbortController().signal,
      getAppPluginRegistry(),
    );
    expect(fallback.map((command) => command.name)).toEqual([
      'help',
      'feedback',
    ]);
    expect(
      (await catalog([regular('help')]))
        .getCommands()
        .map((command) => command.name),
    ).toEqual(['help', 'feedback', 'reward']);
  });

  // 【補足】中断済みの AbortSignal を渡すと、代替カタログの作成は同期的に例外を投げる（signal.throwIfAborted()）。
  it('rejects recovery catalog loading after cancellation', () => {
    const owner = plugin('owner', [definition('reward')]);
    registerAppPlugins([owner]);
    const controller = new AbortController();
    controller.abort();
    expect(() =>
      CommandService.resolveFallbackCommands(
        [],
        controller.signal,
      ),
    ).toThrow();
  });

  // 【補足】動的コマンド名の検証規則: 英小文字か数字で始まり、英小文字・数字・'_'・'-' のみ、64 文字以内。
  // 不正な名前のコマンドだけが除外され、同じプラグインの他のコマンド（'valid'）は失われないことを確認する。
  // `as const` で各要素をタプル（固定長・固定型の配列）として扱い、引数の型を正しく推論させている。
  it.each([
    ['2_reward', true],
    ['a'.repeat(64), true],
    ['a'.repeat(65), false],
    ['Bad', false],
    ['_reward', false],
    ['bad/name', false],
    ['', false],
  ] as const)(
    'validates %s without losing the rest of the catalog',
    async (name, accepted) => {
      const command = definition(name);
      const owner = plugin('owner', [command, definition('valid')]);
      registerAppPlugins([owner]);
      const service = await catalog([regular('help')]);
      expect(service.getCommands().map((item) => item.name)).toEqual(
        accepted ? ['help', name, 'valid'] : ['help', 'valid'],
      );
    },
  );

  // 【補足】動的コマンドの名前が、主名・別名・表示名、さらにリゾルバーが衝突回避で自動生成した名前
  // （例: 'help' が 2 つあるとスキル側が 'help1' に改名される）と重なる場合も拒否されることを確認する。
  it.each([
    { name: 'reward', regulars: [regular('reward')] },
    {
      name: 'reward',
      regulars: [
        regular('help', CommandKind.BUILT_IN, { altNames: ['reward'] }),
      ],
    },
    {
      name: 'reward',
      regulars: [regular('help', CommandKind.SKILL, { displayName: 'reward' })],
    },
    {
      name: 'help1',
      regulars: [regular('help'), regular('help', CommandKind.SKILL)],
    },
  ])(
    'rejects occupied names, including aliases and resolver-generated names: $name',
    async ({ name, regulars }) => {
      const command = definition(name);
      const owner = plugin('owner', [command]);
      registerAppPlugins([owner]);
      const service = await catalog(regulars);
      expect(
        service
          .getCommands()
          .some((item) => item.loadedFrom === command.loadedFrom),
      ).toBe(false);
    },
  );

  // 【補足】プラグイン a の動的コマンドの別名 'reward' は、プラグイン b の主名 'reward' より先に予約される。
  // loadedFrom が同じでも pluginName（提供元 ID）で区別され、採用されたのは a のコマンドであることも確認する。
  it('reserves dynamic aliases across plugins', async () => {
    const first = definition('first', {
      altNames: ['reward'],
      loadedFrom: 'same-id',
    });
    const second = definition('reward', { loadedFrom: 'same-id' });
    const a = plugin('a', [first]);
    const b = plugin('b', [second]);
    registerAppPlugins([a, b]);
    const service = await catalog();
    expect(service.getCommands().map((command) => command.name)).toEqual([
      'first',
    ]);
    expect(service.getCommands()[0].pluginName).toBe('a');
  });

  // 【補足】別名に不正な名前（大文字）が含まれる動的コマンドは、主名が正しくてもコマンドごと拒否される。
  it('rejects an invalid alias as one whole dynamic command', async () => {
    const command = definition('reward', { altNames: ['Bad'] });
    const owner = plugin('owner', [command]);
    registerAppPlugins([owner]);
    expect((await catalog()).getCommands()).toEqual([]);
  });

  // 【補足】同じプラグインが同名の動的コマンドと組み込みコマンドを出した場合、宣言順に関係なく組み込みが優先される。
  it('keeps builtin ownership even when a colliding dynamic declaration comes first', async () => {
    const dynamic = definition('reward');
    const builtin = definition('reward', { kind: CommandKind.BUILT_IN });
    const owner = plugin('owner', [dynamic, builtin]);
    registerAppPlugins([owner]);
    const service = await catalog();
    expect(service.getCommands()).toHaveLength(1);
    expect(service.getCommands()[0].kind).toBe(CommandKind.BUILT_IN);
  });

  // 【補足】動的コマンドは緩い名前規則（数字始まりや '_' を許可）だが、通常の（組み込み）プラグインコマンドは
  // 従来どおり厳しい規則のままで、違反すると appendAppPluginSlashCommands() が例外を投げることを確認する。
  it.each(['2_reward', 'bad/name'])(
    'preserves strict validation for ordinary app plugin commands: %s',
    (name) => {
      registerAppPlugins([
        plugin('owner', [definition(name, { kind: CommandKind.BUILT_IN })]),
      ]);
      expect(() => appendAppPluginSlashCommands([regular('help')], getAppPluginRegistry())).toThrow(
        'Invalid or duplicate app plugin slash command',
      );
    },
  );

  // 【補足】衝突していたホストコマンドが無くなれば、次のカタログ作成で動的コマンドが採用される（拒否は永続しない）。
  it('accepts a dynamic command after a conflicting command disappears', async () => {
    registerAppPlugins([plugin('owner', [definition('reward')])]);
    expect((await catalog([regular('reward')])).getCommands()[0].kind).toBe(
      CommandKind.BUILT_IN,
    );
    expect((await catalog()).getCommands()[0].kind).toBe(CommandKind.DYNAMIC);
  });

  // 【補足】中断済みの signal で CommandService.create() を呼ぶと AbortError で reject される。
  it('rejects cancelled catalog loads', async () => {
    registerAppPlugins([plugin('owner', [definition('reward')])]);
    const controller = new AbortController();
    controller.abort();
    await expect(catalog([], controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  // 【補足】プラグイン由来でない従来の動的コマンド（source: 'config-service'）は「衝突したら拒否」の対象外で、
  // 従来どおりリゾルバーが接頭辞付きの名前（'dynamic.reward'）に改名して残す。後方互換性の確認。
  it('does not apply the new rejection policy to legacy QCS dynamic commands', async () => {
    const qcs = regular('reward', CommandKind.DYNAMIC, {
      source: 'config-service',
    });
    const service = await catalog([regular('reward'), qcs]);
    expect(service.getCommands().map((command) => command.name)).toEqual([
      'reward',
      'dynamic.reward',
    ]);
  });

  // 【補足】プラグイン宣言には動的コマンドの規則が適用される: 'help' は衝突で拒否、'2_reward' は動的の名前規則で許可。
  it('applies dynamic registration rules to plugin declarations', async () => {
    const owner = plugin('owner', [definition('help'), definition('2_reward')]);
    registerAppPlugins([owner]);
    expect(
      (await catalog([regular('help')]))
        .getCommands()
        .map((command) => command.name),
    ).toEqual(['help', '2_reward']);
  });

  // 【補足】pluginName さえあればプラグインの動的コマンドとみなされ、source が無くても衝突時は拒否される。
  it('rejects plugin dynamic conflicts without requiring a source', async () => {
    const command = regular('reward', CommandKind.DYNAMIC, {
      pluginName: 'example',
    });
    expect(
      (await catalog([regular('reward'), command]))
        .getCommands()
        .map((item) => item.name),
    ).toEqual(['reward']);
  });

  // 【補足】逆に source ラベルだけ（pluginName なし）ではプラグイン所有とみなさず、従来どおり改名して残す。
  it('does not treat a source label as plugin ownership', async () => {
    const command = regular('reward', CommandKind.DYNAMIC, {
      source: 'extension-source',
    });
    const service = await catalog([regular('reward'), command]);
    expect(service.getCommands().map((item) => item.name)).toEqual([
      'reward',
      'dynamic.reward',
    ]);
  });
});


// 【補足】「ライブ宣言」のテスト群: CommandService を作った後でプラグインの宣言配列を書き換えたとき、
// ホストのローダーを再実行せずに getCommands() / 既存スナップショットへ反映されることを確認する。
describe('live app plugin declarations', () => {
  // 【補足】追加・更新・削除がそのまま一覧に反映され、ホストのローダー（loadCommands）は最初の 1 回しか呼ばれない。
  it('adds, updates and withdraws commands without rerunning host loaders', async () => {
    const declarations: SlashCommand[] = [];
    registerAppPlugins([plugin('live', declarations)]);
    const loadCommands = vi.fn(async () => [regular('help')]);
    const service = await CommandService.create([{ loadCommands }], new AbortController().signal, getAppPluginRegistry());
    expect(service.getCommands().map((c) => c.name)).toEqual(['help']);
    declarations.push(definition('bonus', { description: 'First' }));
    expect(service.getCommands().find((c) => c.name === 'bonus')?.description).toBe('First');
    declarations[0] = definition('gift', { description: 'Updated' });
    expect(service.getCommands().map((c) => c.name)).toEqual(['help', 'gift']);
    declarations.length = 0;
    expect(service.getCommands().map((c) => c.name)).toEqual(['help']);
    expect(loadCommands).toHaveBeenCalledOnce();
  });

  // 【補足】プラグインが組み込み 'usage' を出すとホストの 'usage' を置き換え（重複せず 1 件）、
  // 宣言を取り下げると元のホストコマンドに戻ることを、以前取得したスナップショット経由の
  // parseSlashCommand() でも確認する。無関係な 'status' は影響を受けない。
  it.each([CommandKind.BUILT_IN] as const)(
    'uses the plugin builtin (%s) and restores the original when absent',
    async (kind) => {
      const original = regular('usage');
      const status = regular('status');
      const declarations: SlashCommand[] = [];
      registerAppPlugins([plugin('product', declarations)]);
      const service = await catalog([original, status]);
      const snapshot = service.getCommands();
      expect(parseSlashCommand('/usage', snapshot).commandToExecute).toEqual(original);
      declarations.push(definition('usage', { kind, description: 'Product usage' }));
      expect(service.getCommands().filter((c) => c.name === 'usage')).toHaveLength(1);
      expect(parseSlashCommand('/usage', snapshot).commandToExecute?.description).toBe('Product usage');
      expect(service.getCommands().find((c) => c.name === 'status')).toEqual(status);
      declarations.length = 0;
      expect(parseSlashCommand('/usage', snapshot).commandToExecute).toEqual(original);
    },
  );

  // 【補足】動的コマンドはホストの組み込みを置き換えられない（組み込み置き換えは BUILT_IN 種別だけの特権）。
  it('rejects a same-named dynamic command and keeps the host builtin', async () => {
    registerAppPlugins([plugin('dynamic', [definition('help')])]);
    const original = regular('help');
    const service = await catalog([original]);
    expect(service.getCommands()).toEqual([original]);
  });

  // 【補足】2 つのプラグインが同名の組み込みコマンドを出すのは設定ミスとみなし、カタログ作成自体を失敗させる。
  it('rejects same-named commands from two app plugins', async () => {
    registerAppPlugins(['first', 'second'].map((id) => plugin(id, [definition('usage', { kind: CommandKind.BUILT_IN })])));
    await expect(catalog([regular('usage')])).rejects.toThrow('Invalid or duplicate app plugin slash command');
  });
});


// 【補足】UI が保持している古いスナップショット配列でも、parseSlashCommand() は
// CommandService.readCurrentCommands() を通じて最新の一覧を見るため、後から追加・削除された
// プラグインコマンドが正しく解決される／されなくなることを確認する。
it('resolves new and removed plugin commands through an existing catalog snapshot', async () => {
  const declarations: SlashCommand[] = [];
  registerAppPlugins([plugin('live-parser', declarations)]);
  const service = await catalog([regular('help')]);
  const snapshot = service.getCommands();
  expect(parseSlashCommand('/bonus', snapshot).commandToExecute).toBeUndefined();
  declarations.push(definition('bonus'));
  expect(parseSlashCommand('/bonus', snapshot).commandToExecute?.name).toBe('bonus');
  declarations.length = 0;
  expect(parseSlashCommand('/bonus', snapshot).commandToExecute).toBeUndefined();
});

// 【補足】CommandService が作っていない配列（自前の配列やサブコマンド配列）にはプラグインコマンドを混ぜない。
// '/parent bonus' は 'parent' コマンドに引数 'bonus' を渡す解釈になる。
it('does not inject plugin commands into plain command arrays or subcommands', async () => {
  registerAppPlugins([plugin('live-parser', [definition('bonus')])]);
  const local = [regular('local')];
  expect(parseSlashCommand('/bonus', local).commandToExecute).toBeUndefined();
  expect(CommandService.readCurrentCommands(local)).toBe(local);
  const service = await catalog([regular('parent', CommandKind.BUILT_IN, { subCommands: local })]);
  const parsed = parseSlashCommand('/parent bonus', service.getCommands());
  expect(parsed.commandToExecute?.name).toBe('parent');
  expect(parsed.args).toBe('bonus');
});

// 【補足】別々に作ったカタログ同士は独立しており、一方の通常コマンドが他方から見えないことを確認する。
it('keeps host catalogs isolated when resolving live plugin declarations', async () => {
  registerAppPlugins([plugin('live-parser', [definition('bonus')])]);
  const first = (await catalog([regular('first')])).getCommands();
  const second = (await catalog([regular('second')])).getCommands();
  expect(parseSlashCommand('/first', first).commandToExecute?.name).toBe('first');
  expect(parseSlashCommand('/first', second).commandToExecute).toBeUndefined();
});

// 【補足】レジストリ（アプリ）を 2 つ作った場合、それぞれのプラグインコマンドは自分のカタログにだけ現れる（グローバル状態を共有しない）。
it('keeps plugin declarations isolated across two application registries', async () => {
  const first = createAppPluginFixture(true);
  const second = createAppPluginFixture(true);
  first.registerAppPlugins([plugin('first', [definition('only-first')])]);
  second.registerAppPlugins([plugin('second', [definition('only-second')])]);
  const signal = new AbortController().signal;
  const a = await CommandService.create([], signal, first.getAppPluginRegistry());
  const b = await CommandService.create([], signal, second.getAppPluginRegistry());
  expect(a.getCommands().map(command => command.name)).toEqual(['only-first']);
  expect(b.getCommands().map(command => command.name)).toEqual(['only-second']);
});

// 【補足】プラグインの組み込み 'feedback' とユーザーのスキル 'feedback' が衝突した場合、組み込みが主名を保ち、
// スキルは 'feedback1' に改名される。衝突は getConflicts() に 1 件記録される（UI で通知するため）。
it('preserves builtin priority over same-named user skills', async () => {
  registerAppPlugins([plugin('feedback-provider', [definition('feedback', { kind: CommandKind.BUILT_IN })])]);
  const service = await catalog([regular('help'), regular('feedback', CommandKind.SKILL)]);
  expect(service.getCommands().map((command) => [command.name, command.kind])).toEqual([
    ['help', CommandKind.BUILT_IN],
    ['feedback', CommandKind.BUILT_IN],
    ['feedback1', CommandKind.SKILL],
  ]);
  expect(service.getConflicts()).toHaveLength(1);
});

// 【補足】プラグインが 'feedback1' まで予約するとスキルは 'feedback2' になる。宣言から 'feedback1' を消すと、
// 元の宣言から改名をやり直してスキルは 'feedback1' になり、'feedback2' は無くなる
// （改名結果を累積させず、毎回元の名前から解決し直すことの確認）。
it('resolves from original names when plugin commands reserve numeric suffixes', async () => {
  const declarations = [
    definition('feedback', { kind: CommandKind.BUILT_IN }),
    definition('feedback1', { kind: CommandKind.BUILT_IN }),
  ];
  registerAppPlugins([plugin('feedback-provider', declarations)]);
  const service = await catalog([regular('feedback'), regular('feedback', CommandKind.SKILL)]);
  const snapshot = service.getCommands();
  expect(parseSlashCommand('/feedback2', snapshot).commandToExecute?.kind).toBe(CommandKind.SKILL);
  declarations.pop();
  expect(parseSlashCommand('/feedback1', snapshot).commandToExecute?.kind).toBe(CommandKind.SKILL);
  expect(parseSlashCommand('/feedback2', snapshot).commandToExecute).toBeUndefined();
});

// 【補足】プラグイン組み込みの別名 'bug' と同名のユーザースキル 'bug' は拒否されず、'/bug' はスキルとして解決される。
it('does not reject a user skill merely because a plugin builtin has that alias', async () => {
  registerAppPlugins([plugin('feedback-provider', [definition('feedback', { kind: CommandKind.BUILT_IN, altNames: ['bug'] })])]);
  const service = await catalog([regular('bug', CommandKind.SKILL)]);
  expect(service.getCommands().map((command) => command.name)).toEqual(['feedback', 'bug']);
  expect(parseSlashCommand('/bug', service.getCommands()).commandToExecute?.kind).toBe(CommandKind.SKILL);
});

// 【補足】プラグインによる置き換えは、ローダーが返した元の配列（loaded）を書き換えずに行われる。
// そのため宣言を取り下げると元のホストコマンドが復元され、ローダーも再実行されない。
it('merges plugins with raw loader declarations and restores the original host command', async () => {
  const original = regular('usage');
  const declarations = [definition('usage', { kind: CommandKind.BUILT_IN, description: 'Product usage' })];
  registerAppPlugins([plugin('product', declarations)]);
  const loaded = [original];
  const loadCommands = vi.fn(async () => loaded);
  const service = await CommandService.create([{ loadCommands }], new AbortController().signal, getAppPluginRegistry());
  expect(service.getCommands().filter((command) => command.name === 'usage')).toHaveLength(1);
  expect(service.getCommands().find((command) => command.name === 'usage')?.description).toBe('Product usage');
  declarations.length = 0;
  expect(service.getCommands()).toEqual([original]);
  expect(loaded).toEqual([original]);
  expect(loadCommands).toHaveBeenCalledOnce();
});


// 【補足】動的コマンドの衝突警告は、同じ衝突が続く間は 1 回だけ出す（getCommands() のたびにログが溢れないように）。
// 衝突が一度解消して再発した場合は改めて警告する。
it('logs a persistent dynamic conflict once and logs again after it disappears and returns', async () => {
  const { runLogger } = await import('@qwen-code/core');
  const declarations = [definition('help')];
  registerAppPlugins([plugin('extension', declarations)]);
  const service = await catalog([regular('help')]);
  service.getCommands();
  service.getCommands();
  expect(runLogger.warn).toHaveBeenCalledTimes(1);
  declarations.length = 0;
  service.getCommands();
  declarations.push(definition('help'));
  service.getCommands();
  expect(runLogger.warn).toHaveBeenCalledTimes(2);
});


// 【補足】'/' で始まらない通常の入力を解析するときは getCommands() を呼ばない（性能のため）。
// '/help' のようなコマンド入力のときだけ 1 回だけ最新一覧を読み直す。
it('does not reread a live catalog when parsing ordinary input', async () => {
  const service = await catalog([regular('help')]);
  const snapshot = service.getCommands();
  const read = vi.spyOn(service, 'getCommands');
  for (const text of ['', 'hello world', 'help', 'use /help']) {
    expect(parseSlashCommand(text, snapshot).commandToExecute).toBeUndefined();
  }
  expect(read).not.toHaveBeenCalled();
  expect(parseSlashCommand('/help', snapshot).commandToExecute?.name).toBe('help');
  expect(read).toHaveBeenCalledOnce();
});
