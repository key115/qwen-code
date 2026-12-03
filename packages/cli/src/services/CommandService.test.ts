/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CommandService.ts（スラッシュコマンドの集約サービス）の単体テスト。
// CommandService.create() は複数のローダー（ICommandLoader: BuiltinCommandLoader / FileCommandLoader /
// McpPromptLoader / BundledSkillLoader など）から並行してコマンドを読み込み、1 つの一覧にまとめる。
// 本番では packages/cli/src/ui/hooks/slashCommandProcessor.ts などから呼ばれる。
// 主な検証観点:
// 1. 複数ローダーの集約と「後のローダーが同名コマンドを上書きする（last wins）」規則
// 2. 1 つのローダーが失敗しても他のローダーの結果は使えること
// 3. 拡張機能（extension）のコマンドが名前衝突したら `拡張名.コマンド名` へ改名すること
// 4. disabledNames（設定 slashCommands.disabled）による除外（大文字小文字無視・別名 altNames も対象）
// 5. 上書きで隠れたコマンドについて警告ログを出すこと
// ローダーは下の MockCommandLoader（決まった配列を返すだけ）で代用する。
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { CommandService } from './CommandService.js';
import { type ICommandLoader } from './types.js';
import { CommandKind, type SlashCommand } from '../ui/commands/types.js';

// 【補足】vi.hoisted() はこのブロックを vi.mock() より前（ファイル先頭）へ巻き上げて実行させる。
// vi.mock() のファクトリはモジュール読み込み時に走るため、そこで使う変数は hoisted で用意する必要がある。
// ここではデバッグロガーのモックを用意し、後で warn の呼ばれ方（上書き警告）を検証する。
const mocks = vi.hoisted(() => ({
  logger: {
    isEnabled: () => true,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// 【補足】core パッケージは本物を使い（importOriginal）、createDebugLogger だけ差し替えて
// CommandService 内部のロガーが上のモックを返すようにする。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    createDebugLogger: () => mocks.logger,
  };
});

// 【補足】以下はテスト用のヘルパー群。
// - createMockCommand: 名前と種別（BUILT_IN / FILE 等）だけ指定した最小のコマンドを作る
// - skillCommand: 拡張 'rust' が提供するスキルコマンドを作る。authoredName は作者が SKILL.md に書いた
//   元の名前（例: 'pdf'）で、登録名は 'rust:pdf' のように修飾されることがある
// - serviceFor: 1 つのローダーと無効化リストから CommandService を作る
// - commandNamed: 名前でコマンドを探す
const createMockCommand = (name: string, kind: CommandKind): SlashCommand => ({
  name,
  description: `Description for ${name}`,
  kind,
  action: vi.fn(),
});

const skillCommand = (name: string, authoredName?: string): SlashCommand => ({
  name,
  description: `Description for ${name}`,
  kind: CommandKind.SKILL,
  skillDetail: {
    name,
    ...(authoredName ? { authoredName } : {}),
    level: 'extension',
    extensionName: 'rust',
  },
  action: async () => {},
});

const serviceFor = (
  commands: SlashCommand[],
  disabledNames?: string[],
): Promise<CommandService> =>
  CommandService.create(
    [new MockCommandLoader(commands)],
    new AbortController().signal,
    disabledNames ? new Set(disabledNames) : undefined,
  );

const commandNamed = (
  service: CommandService,
  name: string,
): SlashCommand | undefined =>
  service.getCommands().find((cmd) => cmd.name === name);

const mockCommandA = createMockCommand('command-a', CommandKind.BUILT_IN);
const mockCommandB = createMockCommand('command-b', CommandKind.BUILT_IN);
const mockCommandC = createMockCommand('command-c', CommandKind.FILE);
const mockCommandB_Override = createMockCommand('command-b', CommandKind.FILE);

// 【補足】ICommandLoader のテスト用実装。コンストラクタで渡された配列をそのまま返す。
// loadCommands を vi.fn() にしているので、呼び出し回数や渡された AbortSignal を検証できる。
class MockCommandLoader implements ICommandLoader {
  private commandsToLoad: SlashCommand[];

  constructor(commandsToLoad: SlashCommand[]) {
    this.commandsToLoad = commandsToLoad;
  }

  loadCommands = vi.fn(
    async (): Promise<SlashCommand[]> => Promise.resolve(this.commandsToLoad),
  );
}

describe('CommandService', () => {
  beforeEach(() => {
    vi.spyOn(console, 'debug').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】以下 3 テスト: 基本の集約動作。単一ローダー・複数ローダー・後勝ちの上書き。
  it('should load commands from a single loader', async () => {
    const mockLoader = new MockCommandLoader([mockCommandA, mockCommandB]);
    const service = await CommandService.create(
      [mockLoader],
      new AbortController().signal,
    );

    const commands = service.getCommands();

    expect(mockLoader.loadCommands).toHaveBeenCalledTimes(1);
    expect(commands).toHaveLength(2);
    expect(commands).toEqual(
      expect.arrayContaining([mockCommandA, mockCommandB]),
    );
  });

  it('should aggregate commands from multiple loaders', async () => {
    const loader1 = new MockCommandLoader([mockCommandA]);
    const loader2 = new MockCommandLoader([mockCommandC]);
    const service = await CommandService.create(
      [loader1, loader2],
      new AbortController().signal,
    );

    const commands = service.getCommands();

    expect(loader1.loadCommands).toHaveBeenCalledTimes(1);
    expect(loader2.loadCommands).toHaveBeenCalledTimes(1);
    expect(commands).toHaveLength(2);
    expect(commands).toEqual(
      expect.arrayContaining([mockCommandA, mockCommandC]),
    );
  });

  it('should override commands from earlier loaders with those from later loaders', async () => {
    const loader1 = new MockCommandLoader([mockCommandA, mockCommandB]);
    const loader2 = new MockCommandLoader([
      mockCommandB_Override,
      mockCommandC,
    ]);
    const service = await CommandService.create(
      [loader1, loader2],
      new AbortController().signal,
    );

    const commands = service.getCommands();

    expect(commands).toHaveLength(3); // Should be A, C, and the overridden B. （A・C と、上書きされた B の 3 件になるはず）

    // The final list should contain the override from the *last* loader.
    // 最終的な一覧には「最後の」ローダーによる上書き版が入っているはず。
    const commandB = commands.find((cmd) => cmd.name === 'command-b');
    expect(commandB).toBeDefined();
    expect(commandB?.kind).toBe(CommandKind.FILE); // Verify it's the overridden version. （上書き版であることを確認）
    expect(commandB).toEqual(mockCommandB_Override);

    // Ensure the other commands are still present.
    // 他のコマンドが消えていないことも確認する。
    expect(commands).toEqual(
      expect.arrayContaining([
        mockCommandA,
        mockCommandC,
        mockCommandB_Override,
      ]),
    );
  });

  it('should handle loaders that return an empty array of commands gracefully', async () => {
    const loader1 = new MockCommandLoader([mockCommandA]);
    const emptyLoader = new MockCommandLoader([]);
    const loader3 = new MockCommandLoader([mockCommandB]);
    const service = await CommandService.create(
      [loader1, emptyLoader, loader3],
      new AbortController().signal,
    );

    const commands = service.getCommands();

    expect(emptyLoader.loadCommands).toHaveBeenCalledTimes(1);
    expect(commands).toHaveLength(2);
    expect(commands).toEqual(
      expect.arrayContaining([mockCommandA, mockCommandB]),
    );
  });

  // 【補足】あるローダーが reject しても create() 全体は失敗せず、成功したローダーの分だけ使う。
  // 内部では Promise.allSettled で待ち合わせている。1 つの壊れたコマンドファイルや
  // 落ちた MCP サーバーのせいで全コマンドが使えなくなるのを防ぐため。
  it('should load commands from successful loaders even if one fails', async () => {
    const successfulLoader = new MockCommandLoader([mockCommandA]);
    const failingLoader = new MockCommandLoader([]);
    const error = new Error('Loader failed');
    vi.spyOn(failingLoader, 'loadCommands').mockRejectedValue(error);

    const service = await CommandService.create(
      [successfulLoader, failingLoader],
      new AbortController().signal,
    );

    const commands = service.getCommands();
    expect(commands).toHaveLength(1);
    expect(commands).toEqual([mockCommandA]);
  });

  it('getCommands should return a readonly array that cannot be mutated', async () => {
    const service = await CommandService.create(
      [new MockCommandLoader([mockCommandA])],
      new AbortController().signal,
    );

    const commands = service.getCommands();

    // Expect it to throw a TypeError at runtime because the array is frozen.
    // 配列は Object.freeze 済みなので、実行時に TypeError が投げられるはず。
    // 【補足】readonly 型は TypeScript のコンパイル時チェックにすぎないため、実行時にも変更不可かを確かめている。
    // 下の @ts-expect-error は「次の行は型エラーになるはず」と宣言し、あえて push を書けるようにするもの。
    expect(() => {
      // @ts-expect-error - Testing immutability is intentional here.
      commands.push(mockCommandB);
    }).toThrow();

    // Verify the original array was not mutated.
    // 元の配列が変更されていないことを確認する。
    expect(service.getCommands()).toHaveLength(1);
  });

  // 【補足】create() に渡した中断シグナル（AbortSignal）が全ローダーへそのまま渡ることを検証する。
  // これにより CLI 終了やリロード時に、時間のかかるロード（MCP 通信など）を途中で打ち切れる。
  it('should pass the abort signal to all loaders', async () => {
    const controller = new AbortController();
    const signal = controller.signal;

    const loader1 = new MockCommandLoader([mockCommandA]);
    const loader2 = new MockCommandLoader([mockCommandB]);

    await CommandService.create([loader1, loader2], signal);

    expect(loader1.loadCommands).toHaveBeenCalledTimes(1);
    expect(loader1.loadCommands).toHaveBeenCalledWith(signal);
    expect(loader2.loadCommands).toHaveBeenCalledTimes(1);
    expect(loader2.loadCommands).toHaveBeenCalledWith(signal);
  });

  // 【補足】以下 2 テスト: userInvocable / modelInvocable フラグによる振り分け。
  // - getCommands(): フラグに関係なく全件
  // - getCommandsForMode('interactive'): ユーザーが / で呼べるもの（userInvocable が false でないもの）
  // - getModelInvocableCommands(): モデルが Skill ツール等で呼べるもの
  it('should exclude non-user-invocable commands from user command modes', async () => {
    const userCommand = {
      ...createMockCommand('user-command', CommandKind.FILE),
      userInvocable: true,
      modelInvocable: true,
    };
    const modelOnlyCommand = {
      ...createMockCommand('model-only-command', CommandKind.FILE),
      userInvocable: false,
      modelInvocable: true,
    };
    const service = await CommandService.create(
      [new MockCommandLoader([userCommand, modelOnlyCommand])],
      new AbortController().signal,
    );

    expect(service.getCommands().map((cmd) => cmd.name)).toEqual([
      'user-command',
      'model-only-command',
    ]);
    expect(
      service.getCommandsForMode('interactive').map((cmd) => cmd.name),
    ).toEqual(['user-command']);
    expect(service.getModelInvocableCommands().map((cmd) => cmd.name)).toEqual([
      'user-command',
      'model-only-command',
    ]);
  });

  it('should exclude commands that are neither user nor model invocable', async () => {
    const hiddenCommand = {
      ...createMockCommand('hidden-command', CommandKind.FILE),
      userInvocable: false,
      modelInvocable: false,
    };
    const service = await CommandService.create(
      [new MockCommandLoader([hiddenCommand])],
      new AbortController().signal,
    );

    expect(service.getCommands().map((cmd) => cmd.name)).toEqual([
      'hidden-command',
    ]);
    expect(service.getCommandsForMode('interactive')).toEqual([]);
    expect(service.getModelInvocableCommands()).toEqual([]);
  });

  // 【補足】拡張機能のコマンドが組み込み/ユーザーコマンドと同名で衝突した場合、拡張側を
  // `<拡張名>.<コマンド名>`（例: firebase.deploy）へ改名して両方使えるようにすることを検証する。
  // 組み込み・ユーザー側は名前を変えない（ユーザーが慣れた名前を拡張に奪われないため）。
  it('should rename extension commands when they conflict', async () => {
    const builtinCommand = createMockCommand('deploy', CommandKind.BUILT_IN);
    const userCommand = createMockCommand('sync', CommandKind.FILE);
    const extensionCommand1 = {
      ...createMockCommand('deploy', CommandKind.FILE),
      extensionName: 'firebase',
      description: '[firebase] Deploy to Firebase',
    };
    const extensionCommand2 = {
      ...createMockCommand('sync', CommandKind.FILE),
      extensionName: 'git-helper',
      description: '[git-helper] Sync with remote',
    };

    const mockLoader1 = new MockCommandLoader([builtinCommand]);
    const mockLoader2 = new MockCommandLoader([
      userCommand,
      extensionCommand1,
      extensionCommand2,
    ]);

    const service = await CommandService.create(
      [mockLoader1, mockLoader2],
      new AbortController().signal,
    );

    const commands = service.getCommands();
    expect(commands).toHaveLength(4);

    // Built-in command keeps original name
    // 組み込みコマンドは元の名前のまま
    const deployBuiltin = commands.find(
      (cmd) => cmd.name === 'deploy' && !cmd.extensionName,
    );
    expect(deployBuiltin).toBeDefined();
    expect(deployBuiltin?.kind).toBe(CommandKind.BUILT_IN);

    // Extension command conflicting with built-in gets renamed
    // 組み込みと衝突した拡張コマンドは改名される
    const deployExtension = commands.find(
      (cmd) => cmd.name === 'firebase.deploy',
    );
    expect(deployExtension).toBeDefined();
    expect(deployExtension?.extensionName).toBe('firebase');

    // User command keeps original name
    // ユーザーコマンドは元の名前のまま
    const syncUser = commands.find(
      (cmd) => cmd.name === 'sync' && !cmd.extensionName,
    );
    expect(syncUser).toBeDefined();
    expect(syncUser?.kind).toBe(CommandKind.FILE);

    // Extension command conflicting with user command gets renamed
    // ユーザーコマンドと衝突した拡張コマンドは改名される
    const syncExtension = commands.find(
      (cmd) => cmd.name === 'git-helper.sync',
    );
    expect(syncExtension).toBeDefined();
    expect(syncExtension?.extensionName).toBe('git-helper');
  });

  // Shaped like SavedWorkflowLoader's extension commands.
  // SavedWorkflowLoader が作る「拡張機能由来のワークフローコマンド」と同じ形のコマンドを作る。
  // 【補足】source: 'workflow-command' と workflowName を持ち、モデルからも呼べる（modelInvocable）。
  const extensionWorkflowCommand = (name: string): SlashCommand => ({
    ...createMockCommand(name, CommandKind.FILE),
    source: 'workflow-command',
    modelInvocable: true,
    whenToUse: 'When the user asks for an audit',
    extensionName: 'gcp',
    workflowName: name,
  });

  // 【補足】同じ拡張 gcp のスキル 'gcp:audit' とワークフロー 'gcp:audit' が衝突したケース。
  // ワークフロー側が 'gcp.gcp:audit' に改名され、どのモード（ここでは 'acp'）でもモデルからも
  // 両方呼べること、さらに disabledNames に 'gcp:audit' を入れると両方とも消えることを検証する
  // （改名後の名前でも無効化を擦り抜けないため）。
  it('renames an extension workflow that collides with its skill, keeping both reachable and disableable', async () => {
    const loaders = () => [
      new MockCommandLoader([
        { ...skillCommand('gcp:audit'), modelInvocable: true },
      ]),
      new MockCommandLoader([extensionWorkflowCommand('gcp:audit')]),
    ];

    const service = await CommandService.create(
      loaders(),
      new AbortController().signal,
    );
    expect(commandNamed(service, 'gcp:audit')?.kind).toBe(CommandKind.SKILL);
    expect(commandNamed(service, 'gcp.gcp:audit')?.source).toBe(
      'workflow-command',
    );
    // Both stay reachable in every mode and for the model, under distinct
    // names; the renamed workflow command still runs `gcp:audit` by name.
    // 両者は別々の名前で、どのモードでもモデルからも到達できる。改名されたワークフローコマンドも
    // 実行時には（workflowName により）`gcp:audit` という名前のワークフローを動かす。
    expect(service.getCommandsForMode('acp').map((cmd) => cmd.name)).toEqual(
      expect.arrayContaining(['gcp:audit', 'gcp.gcp:audit']),
    );
    expect(service.getModelInvocableCommands().map((cmd) => cmd.name)).toEqual(
      expect.arrayContaining(['gcp:audit', 'gcp.gcp:audit']),
    );

    const disabled = await CommandService.create(
      loaders(),
      new AbortController().signal,
      new Set(['gcp:audit']),
    );
    expect(
      disabled.getCommands().filter((cmd) => cmd.name.includes('audit')),
    ).toEqual([]);
  });

  // 【補足】拡張ワークフローと同名のカスタムコマンド（後から読み込まれるローダー由来）がある場合は、
  // 改名ではなく通常の後勝ちルールでカスタムコマンドだけが残ることを検証する。
  it('lets a same-named custom command, which loads last, keep the slash command over an extension workflow', async () => {
    const service = await CommandService.create(
      [
        new MockCommandLoader([extensionWorkflowCommand('gcp:audit')]),
        new MockCommandLoader([
          {
            ...createMockCommand('gcp:audit', CommandKind.FILE),
            source: 'skill-dir-command',
          },
        ]),
      ],
      new AbortController().signal,
    );

    expect(
      service
        .getCommands()
        .filter((cmd) => cmd.name.includes('audit'))
        .map((cmd) => cmd.source),
    ).toEqual(['skill-dir-command']);
  });

  it('should handle user/project command override correctly', async () => {
    const builtinCommand = createMockCommand('help', CommandKind.BUILT_IN);
    const userCommand = createMockCommand('help', CommandKind.FILE);
    const projectCommand = createMockCommand('deploy', CommandKind.FILE);
    const userDeployCommand = createMockCommand('deploy', CommandKind.FILE);

    const mockLoader1 = new MockCommandLoader([builtinCommand]);
    const mockLoader2 = new MockCommandLoader([
      userCommand,
      userDeployCommand,
      projectCommand,
    ]);

    const service = await CommandService.create(
      [mockLoader1, mockLoader2],
      new AbortController().signal,
    );

    const commands = service.getCommands();
    expect(commands).toHaveLength(2);

    // User command overrides built-in
    // ユーザーコマンドが組み込みコマンドを上書きする
    const helpCommand = commands.find((cmd) => cmd.name === 'help');
    expect(helpCommand).toBeDefined();
    expect(helpCommand?.kind).toBe(CommandKind.FILE);

    // Project command overrides user command (last wins)
    // プロジェクトコマンドがユーザーコマンドを上書きする（後勝ち）
    const deployCommand = commands.find((cmd) => cmd.name === 'deploy');
    expect(deployCommand).toBeDefined();
    expect(deployCommand?.kind).toBe(CommandKind.FILE);
  });

  // 【補足】以下 2 テスト: 改名先（gcp.deploy）もすでに使われている「二次衝突」の場合、
  // 末尾に連番を付けて gcp.deploy1, gcp.deploy2 … と空いている名前を探すことを検証する。
  it('should handle secondary conflicts when renaming extension commands', async () => {
    // User has both /deploy and /gcp.deploy commands
    // ユーザーは /deploy と /gcp.deploy の両方を持っている
    const userCommand1 = createMockCommand('deploy', CommandKind.FILE);
    const userCommand2 = createMockCommand('gcp.deploy', CommandKind.FILE);

    // Extension also has a deploy command that will conflict with user's /deploy
    // 拡張機能にも deploy コマンドがあり、ユーザーの /deploy と衝突する
    const extensionCommand = {
      ...createMockCommand('deploy', CommandKind.FILE),
      extensionName: 'gcp',
      description: '[gcp] Deploy to Google Cloud',
    };

    const mockLoader = new MockCommandLoader([
      userCommand1,
      userCommand2,
      extensionCommand,
    ]);

    const service = await CommandService.create(
      [mockLoader],
      new AbortController().signal,
    );

    const commands = service.getCommands();
    expect(commands).toHaveLength(3);

    // Original user command keeps its name
    // 元のユーザーコマンドは名前を保つ
    const deployUser = commands.find(
      (cmd) => cmd.name === 'deploy' && !cmd.extensionName,
    );
    expect(deployUser).toBeDefined();

    // User's dot notation command keeps its name
    // ドット付き名のユーザーコマンドも名前を保つ
    const gcpDeployUser = commands.find(
      (cmd) => cmd.name === 'gcp.deploy' && !cmd.extensionName,
    );
    expect(gcpDeployUser).toBeDefined();

    // Extension command gets renamed with suffix due to secondary conflict
    // 二次衝突のため、拡張コマンドは末尾に番号を付けて改名される
    const deployExtension = commands.find(
      (cmd) => cmd.name === 'gcp.deploy1' && cmd.extensionName === 'gcp',
    );
    expect(deployExtension).toBeDefined();
    expect(deployExtension?.description).toBe('[gcp] Deploy to Google Cloud');
  });

  it('should handle multiple secondary conflicts with incrementing suffixes', async () => {
    // User has /deploy, /gcp.deploy, and /gcp.deploy1
    // ユーザーは /deploy、/gcp.deploy、/gcp.deploy1 を持っている
    const userCommand1 = createMockCommand('deploy', CommandKind.FILE);
    const userCommand2 = createMockCommand('gcp.deploy', CommandKind.FILE);
    const userCommand3 = createMockCommand('gcp.deploy1', CommandKind.FILE);

    // Extension has a deploy command
    // 拡張機能にも deploy コマンドがある
    const extensionCommand = {
      ...createMockCommand('deploy', CommandKind.FILE),
      extensionName: 'gcp',
      description: '[gcp] Deploy to Google Cloud',
    };

    const mockLoader = new MockCommandLoader([
      userCommand1,
      userCommand2,
      userCommand3,
      extensionCommand,
    ]);

    const service = await CommandService.create(
      [mockLoader],
      new AbortController().signal,
    );

    const commands = service.getCommands();
    expect(commands).toHaveLength(4);

    // Extension command gets renamed with suffix 2 due to multiple conflicts
    // 複数の衝突があるため、拡張コマンドは番号 2 を付けて改名される
    const deployExtension = commands.find(
      (cmd) => cmd.name === 'gcp.deploy2' && cmd.extensionName === 'gcp',
    );
    expect(deployExtension).toBeDefined();
    expect(deployExtension?.description).toBe('[gcp] Deploy to Google Cloud');
  });

  // 【補足】create() の第 3 引数 disabledNames（設定 slashCommands.disabled 由来の無効化リスト）による
  // 除外を検証するグループ。比較は前後空白除去＋小文字化で行い、コマンド名だけでなく別名（altNames）や、
  // スキルの作者が付けた元の名前（authoredName）でも一致させる。
  describe('disabled commands (disabledNames parameter)', () => {
    it('should exclude commands whose names are in the disabledNames set', async () => {
      const mockLoader = new MockCommandLoader([
        mockCommandA,
        mockCommandB,
        mockCommandC,
      ]);
      const service = await CommandService.create(
        [mockLoader],
        new AbortController().signal,
        new Set(['command-a']),
      );

      const commands = service.getCommands();
      expect(commands).toHaveLength(2);
      expect(commands.find((c) => c.name === 'command-a')).toBeUndefined();
      expect(commands.find((c) => c.name === 'command-b')).toBeDefined();
      expect(commands.find((c) => c.name === 'command-c')).toBeDefined();
    });

    it('should match disabled names case-insensitively', async () => {
      const mockLoader = new MockCommandLoader([mockCommandA, mockCommandB]);
      const service = await CommandService.create(
        [mockLoader],
        new AbortController().signal,
        new Set(['COMMAND-A', 'Command-B']),
      );

      expect(service.getCommands()).toHaveLength(0);
    });

    it('should match disabled names case-insensitively against a capitalized command name', async () => {
      // The denylist side is normalized, so the command side has to be too: a
      // user file command `/Report.md` is disabled by the entry `report`.
      //
      // 日本語
      // 無効化リスト側を正規化（小文字化）するなら、コマンド側も正規化しなければならない。
      // 例: ユーザーのファイルコマンド `/Report.md`（コマンド名 Report）は `report` という指定で無効化される。
      const service = await serviceFor(
        [createMockCommand('Report', CommandKind.FILE)],
        ['report'],
      );

      expect(service.getCommands()).toHaveLength(0);
    });

    it('should not filter any commands when disabledNames is empty', async () => {
      const mockLoader = new MockCommandLoader([mockCommandA, mockCommandB]);
      const service = await CommandService.create(
        [mockLoader],
        new AbortController().signal,
        new Set(),
      );

      expect(service.getCommands()).toHaveLength(2);
    });

    it('should not filter any commands when disabledNames is undefined', async () => {
      const mockLoader = new MockCommandLoader([mockCommandA, mockCommandB]);
      const service = await CommandService.create(
        [mockLoader],
        new AbortController().signal,
        undefined,
      );

      expect(service.getCommands()).toHaveLength(2);
    });

    // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。$label がテスト名に埋め込まれる。
    // 拡張 rust のスキル 'rust:pdf' を、旧来の修飾なし名 'pdf' でも、レジストリ上の修飾名 'rust:pdf' でも
    // 無効化できることを検証する。無関係な 'help' は残る。
    it.each([
      { label: 'the legacy bare entry', disabled: ['pdf'] },
      { label: 'the registry entry', disabled: ['rust:pdf'] },
    ])(
      'hides a qualified skill command named by $label',
      async ({ disabled }) => {
        const service = await serviceFor(
          [
            skillCommand('rust:pdf', 'pdf'),
            createMockCommand('help', CommandKind.BUILT_IN),
          ],
          disabled,
        );

        expect(commandNamed(service, 'rust:pdf')).toBeUndefined();
        expect(commandNamed(service, 'help')).toBeDefined();
      },
    );

    it('hides a command that only an alias in the denylist names', async () => {
      // The gate matches through `commandRestrictionNames`, which appends every
      // normalized `altNames` entry. `/compress` really does carry `summarize`
      // (compressCommand.ts:27), so `slashCommands.disabled: ['summarize']` has
      // to remove the command — a gate that read only `name`, or only the first
      // alias, or skipped the trim/lowercase, would leave the alias live at
      // dispatch while the settings entry claims the command is off.
      //
      // 日本語
      // 無効化の判定は `commandRestrictionNames` を通して照合し、これは正規化した `altNames`（別名）を
      // すべて名前候補に追加する。`/compress` は実際に `summarize` という別名を持つ（compressCommand.ts:27）ので、
      // `slashCommands.disabled: ['summarize']` でこのコマンドは消えなければならない。もし判定が `name` だけ、
      // あるいは最初の別名だけを見たり、trim/小文字化を省いたりすると、設定上は無効なのに別名経由で
      // 実行できてしまう。このテストの altNames は ['COMP', ' summarize'] で、2 番目かつ空白・大文字混じりに
      // してあるのはそのためである。
      const service = await serviceFor(
        [
          {
            ...createMockCommand('compress', CommandKind.BUILT_IN),
            altNames: ['COMP', ' summarize'],
          },
          createMockCommand('help', CommandKind.BUILT_IN),
        ],
        ['summarize'],
      );

      expect(commandNamed(service, 'compress')).toBeUndefined();
      expect(commandNamed(service, 'help')).toBeDefined();
    });

    it('still hides every other command a bare entry names', async () => {
      // `slashCommands.disabled` is a global denylist on main: an entry already
      // hides a built-in of that name (`getDisabledSlashCommands`, config.ts:6121).
      // This change adds the authored-spelling match for skill commands and must
      // not narrow the global one, so the bare entry bites both.
      //
      // 日本語
      // main ブランチでは `slashCommands.disabled` は全体に効く無効化リストで、エントリは同名の組み込み
      // コマンドも隠す（`getDisabledSlashCommands`、config.ts:6121）。今回の変更はスキルコマンドについて
      // 作者が付けた名前（authoredName）での一致を追加するもので、全体の無効化を狭めてはならない。
      // したがって修飾なしの 'pdf' は組み込み /pdf とスキル rust:pdf の両方に効く。
      const service = await serviceFor(
        [
          createMockCommand('pdf', CommandKind.BUILT_IN),
          skillCommand('rust:pdf', 'pdf'),
        ],
        ['pdf'],
      );

      expect(commandNamed(service, 'pdf')).toBeUndefined();
      expect(commandNamed(service, 'rust:pdf')).toBeUndefined();
    });
  });

  // 【補足】後勝ちで同名コマンドが隠れた（shadowing）ときの診断ログを検証するグループ。
  // ユーザーが「なぜ自分のスキルが動かないのか」を調べられるよう、どれがどれに置き換わったかを warn で出す。
  describe('shadowing diagnostic', () => {
    beforeEach(() => {
      mocks.logger.warn.mockClear();
    });

    it('names the replacement when a later command shadows an earlier one', async () => {
      // The outcome is unchanged — FileCommandLoader loads last and still wins.
      // The log only names what happened to a command the user can no longer run.
      //
      // 日本語
      // 結果自体は従来と同じで、最後に読み込まれる FileCommandLoader のコマンドが勝つ。
      // ログは、ユーザーがもう実行できなくなったコマンドに何が起きたかを伝えるだけである。
      const service = await serviceFor([
        skillCommand('pdf', 'pdf'),
        createMockCommand('pdf', CommandKind.FILE),
      ]);

      expect(commandNamed(service, 'pdf')?.kind).toBe(CommandKind.FILE);
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        'Slash command "/pdf" from skill command "pdf" is replaced by ' +
          'file command "pdf"',
      );
    });

    it('does not warn when nothing is replaced', async () => {
      await serviceFor([
        createMockCommand('alpha', CommandKind.BUILT_IN),
        createMockCommand('beta', CommandKind.FILE),
      ]);

      expect(mocks.logger.warn).not.toHaveBeenCalled();
    });
  });
});
