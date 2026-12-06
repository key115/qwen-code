/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: BuiltinCommandLoader（./BuiltinCommandLoader.ts）の単体テスト。
// 組み込みスラッシュコマンド（/about, /plan, /agents, /terminal-setup など）が、
// Config の状態（プランモード有効/無効、エージェント有効/無効、対話/非対話、ACP モード）に応じて
// 正しく含まれる・除外されることを検証する。
// 【補足】vi.mock(...) は vitest がファイル先頭へ自動的に巻き上げ（hoist）るため、import 文より前に書いても
// 後に書いても、テスト対象のモジュールが読み込まれる前にモックが効く。
// 各コマンド実装（../ui/commands/*Command.js）は重い依存（UI・コア機能）を持つので、
// name だけを持つ軽量なダミーオブジェクトに差し替え、「ローダーが一覧に入れるかどうか」だけを検証できるようにしている。
// 動的 import を使ったファクトリ（async () => { await import(...) }）は、CommandKind など本物の値を使いたい場合の書き方。
vi.mock('../ui/commands/profileCommand.js', async () => {
  const { CommandKind } = await import('../ui/commands/types.js');
  return {
    profileCommand: {
      name: 'profile',
      description: 'Profile command',
      kind: CommandKind.BUILT_IN,
    },
  };
});

vi.mock('../ui/commands/aboutCommand.js', async () => {
  const { CommandKind } = await import('../ui/commands/types.js');
  return {
    aboutCommand: {
      name: 'about',
      description: 'About the CLI',
      kind: CommandKind.BUILT_IN,
    },
  };
});

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  vi,
} from 'vitest';
import { BuiltinCommandLoader } from './BuiltinCommandLoader.js';
import { releaseNotesCommand } from '../ui/commands/releaseNotesCommand.js';
import * as appPluginRegistry from '../app-plugins/registry.js';
import { isNightly, type Config } from '@qwen-code/core';
import { CommandKind } from '../ui/commands/types.js';

// 【補足】@qwen-code/core は本物を読み込んだうえで（importOriginal）、isNightly だけを差し替える部分モック。
// isNightly はナイトリービルドかどうかでコマンド構成が変わり得るため、常に false（安定版）として固定する。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    isNightly: vi.fn().mockResolvedValue(false),
  };
});

vi.mock('../ui/commands/agentsCommand.js', () => ({
  agentsCommand: { name: 'agents' },
}));
vi.mock('../ui/commands/clearCommand.js', () => ({ clearCommand: {} }));
vi.mock('../ui/commands/newCommand.js', () => ({
  newCommand: { name: 'new' },
}));
vi.mock('../ui/commands/compressCommand.js', () => ({ compactCommand: {} }));
vi.mock('../ui/commands/corgiCommand.js', () => ({ corgiCommand: {} }));
vi.mock('../ui/commands/editorCommand.js', () => ({ editorCommand: {} }));
vi.mock('../ui/commands/effortCommand.js', () => ({
  effortCommand: { name: 'effort' },
}));
vi.mock('../ui/commands/exportCommand.js', () => ({
  exportCommand: { name: 'export' },
}));
vi.mock('../ui/commands/extensionsCommand.js', () => ({
  extensionsCommand: () => ({}),
}));
vi.mock('../ui/commands/helpCommand.js', () => ({ helpCommand: {} }));
vi.mock('../ui/commands/shortcutsCommand.js', () => ({
  shortcutsCommand: {},
}));
vi.mock('../ui/commands/memoryCommand.js', () => ({ memoryCommand: {} }));
vi.mock('../ui/commands/modelCommand.js', () => ({
  modelCommand: { name: 'model' },
}));
vi.mock('../ui/commands/contextWindowCommand.js', () => ({
  contextWindowCommand: { name: 'context-window' },
}));
vi.mock('../ui/commands/quitCommand.js', () => ({ quitCommand: {} }));
vi.mock('../ui/commands/continueCommand.js', () => ({
  continueCommand: {
    name: 'continue',
  },
}));
vi.mock('../ui/commands/resumeCommand.js', () => ({
  resumeCommand: {
    name: 'resume',
  },
}));
vi.mock('../ui/commands/renameCommand.js', () => ({
  renameCommand: {
    name: 'rename',
  },
}));
vi.mock('../ui/commands/rewindCommand.js', () => ({
  rewindCommand: {
    name: 'rewind',
    altNames: ['checkpoint'],
  },
}));
vi.mock('../ui/commands/statsCommand.js', () => ({ statsCommand: {} }));
vi.mock('../ui/commands/themeCommand.js', () => ({ themeCommand: {} }));
vi.mock('../ui/commands/toolsCommand.js', () => ({ toolsCommand: {} }));
vi.mock('../ui/commands/skillsCommand.js', () => ({
  skillsCommand: { name: 'skills' },
}));
vi.mock('../ui/commands/outputStyleCommand.js', () => ({
  outputStyleCommand: { name: 'output-style' },
}));
vi.mock('../ui/commands/tasksCommand.js', () => ({
  tasksCommand: { name: 'tasks' },
  workflowsCommand: { name: 'workflows' },
}));
vi.mock('../ui/commands/planCommand.js', async () => {
  const { CommandKind } = await import('../ui/commands/types.js');
  return {
    planCommand: {
      name: 'plan',
      description: 'Plan command',
      kind: CommandKind.BUILT_IN,
    },
  };
});

vi.mock('../ui/commands/goalCommand.js', async () => {
  const { CommandKind } = await import('../ui/commands/types.js');
  return {
    goalCommand: {
      name: 'goal',
      description: 'Goal command',
      kind: CommandKind.BUILT_IN,
    },
  };
});

vi.mock('../ui/commands/mcpCommand.js', () => ({
  mcpCommand: {
    name: 'mcp',
    description: 'MCP command',
    kind: 'BUILT_IN',
  },
}));

describe('BuiltinCommandLoader', () => {
  // 【補足】/release-notes は製品プラグインに依存せず、対話/非対話どちらのモードでも登録されることを確認する。
  // autoExecute（Enter で即実行）・isSafeConcurrent（他処理と並行実行可）・hideInput（入力を履歴に出さない）の
  // フラグと、オブジェクトが本物の releaseNotesCommand と同一参照（toBe）であることも検証する。
  // 【補足】mockConfig は下の `let` 宣言より前に参照しているが、it のコールバックは beforeEach の後に実行されるので問題ない。
  it('registers release-notes without a product plugin in every mode', async () => {
    for (const interactive of [true, false]) {
      const config = { ...mockConfig, isInteractive: () => interactive } as Config;
      const commands = await new BuiltinCommandLoader(config).loadCommands(
        new AbortController().signal,
      );
      expect(commands.filter((command) => command.name === 'release-notes')).toEqual([
        expect.objectContaining({
          kind: CommandKind.BUILT_IN,
          autoExecute: true,
          isSafeConcurrent: true,
          hideInput: true,
        }),
      ]);
      expect(commands.find((command) => command.name === 'release-notes')).toBe(
        releaseNotesCommand,
      );
    }
  });
  let mockConfig: Config;

  // 【補足】ローダーが参照する Config のメソッドだけを持つ最小限のモックを毎回作り直す。
  // `as unknown as Config` は「本物の Config 型とは形が違うが、テストでは Config として扱う」ための二段キャスト
  // （Java のダウンキャストと違い、実行時のチェックは一切行われない）。
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig = {
      getFolderTrust: vi.fn().mockReturnValue(true),
      isPlanEnabled: vi.fn().mockReturnValue(true),
      getEnableExtensionReloading: () => false,
      getEnableHooks: () => false,
      isSkillsSupportEnabled: vi.fn().mockReturnValue(true),
      isAgentsEnabled: vi.fn().mockReturnValue(false),
      isWorkflowsEnabled: vi.fn().mockReturnValue(true),
      isInteractive: vi.fn().mockReturnValue(true),
      getAcpMode: vi.fn().mockReturnValue(false),
      getMcpEnabled: vi.fn().mockReturnValue(true),
      getDebugMode: vi.fn().mockReturnValue(false),
      getSkillManager: vi.fn().mockReturnValue({
        getAllSkills: vi.fn().mockReturnValue([]),
        isAdminEnabled: vi.fn().mockReturnValue(true),
      }),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        authType: 'other',
      }),
    } as unknown as Config;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】組み込みローダーはアプリプラグイン（../app-plugins/registry.js）のコマンドを読まないことを確認する。
  // プラグイン由来のコマンドは別のローダーが担当するため、ここで getAppPlugins が呼ばれると二重登録の原因になる。
  it('returns only host declarations without reading plugin commands', async () => {
    const readPlugins = vi.spyOn(appPluginRegistry, 'getAppPlugins')
      .mockReturnValue(undefined);
    try {
      const commands = await new BuiltinCommandLoader(mockConfig).loadCommands(new AbortController().signal);
      expect(commands.some((command) => command.name === 'plugin-only')).toBe(false);
      expect(readPlugins).not.toHaveBeenCalled();
    } finally {
      readPlugins.mockRestore();
    }
  });

  it('should include workflows command by default', async () => {
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);

    expect(commands.find((c) => c.name === 'workflows')).toBeDefined();
  });

  it('should filter out null command definitions returned by factories', async () => {
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);

    const renameCmd = commands.find((c) => c.name === 'rename');
    expect(renameCmd).toBeDefined();

    // Other commands should still be present.
    // 他のコマンドも引き続き存在するはず。
    const aboutCmd = commands.find((c) => c.name === 'about');
    expect(aboutCmd).toBeDefined();
  });

  // 【補足】config が null でも例外にならず、対話モード前提の /terminal-setup は含まれないことを確認する。
  it('should handle a null config gracefully when loading commands', async () => {
    const loader = new BuiltinCommandLoader(null);
    const commands = await loader.loadCommands(new AbortController().signal);
    expect(commands.find((c) => c.name === 'terminal-setup')).toBeUndefined();
  });

  // 【補足】/terminal-setup はローカルのターミナルを設定するコマンドなので、
  // (1) 対話モード → 含まれる、(2) 非対話（ヘッドレス）→ 除外、(3) 対話でも ACP モード（IDE 等から接続）→ 除外、
  // の 3 パターンを順に検証する。
  it('should expose terminal setup only in the local interactive catalog', async () => {
    const commands = await new BuiltinCommandLoader(mockConfig).loadCommands(
      new AbortController().signal,
    );
    expect(commands.find((c) => c.name === 'terminal-setup')).toBeDefined();

    (mockConfig.isInteractive as Mock).mockReturnValue(false);
    const headlessCommands = await new BuiltinCommandLoader(
      mockConfig,
    ).loadCommands(new AbortController().signal);
    expect(
      headlessCommands.find((c) => c.name === 'terminal-setup'),
    ).toBeUndefined();

    (mockConfig.isInteractive as Mock).mockReturnValue(true);
    (mockConfig.getAcpMode as Mock).mockReturnValue(true);
    const acpCommands = await new BuiltinCommandLoader(mockConfig).loadCommands(
      new AbortController().signal,
    );
    expect(acpCommands.find((c) => c.name === 'terminal-setup')).toBeUndefined();
  });

  it('should return a list of all loaded commands', async () => {
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);

    const aboutCmd = commands.find((c) => c.name === 'about');
    expect(aboutCmd).toBeDefined();
    expect(aboutCmd?.kind).toBe(CommandKind.BUILT_IN);

    expect(commands.find((c) => c.name === 'output-style')).toBeDefined();

    const mcpCmd = commands.find((c) => c.name === 'mcp');
    expect(mcpCmd).toBeDefined();

    const renameCmd = commands.find((c) => c.name === 'rename');
    expect(renameCmd).toBeDefined();

  });

  // 【補足】/login・/logout は製品側（プラグイン）が提供するので、組み込みには含まれないことを確認する。
  it('leaves login and logout to the product', async () => {
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);

    expect(commands.find((c) => c.name === 'login')).toBeUndefined();
    expect(commands.find((c) => c.name === 'logout')).toBeUndefined();
  });

  it('should include export command', async () => {
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);

    const exportCmd = commands.find((c) => c.name === 'export');
    expect(exportCmd).toBeDefined();
  });

  it('should include rename command', async () => {
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);

    const renameCmd = commands.find((c) => c.name === 'rename');
    expect(renameCmd).toBeDefined();
  });

  it('should include new command', async () => {
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);

    const newCmd = commands.find((c) => c.name === 'new');
    expect(newCmd).toBeDefined();
  });

  it('should include review command', async () => {
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);

    const reviewCmd = commands.find((c) => c.name === 'review');
    expect(reviewCmd).toBeDefined();
  });

  // 【補足】/permissions は以前 /policies と呼ばれていたコマンド（実装は policiesCommand.ts）。
  // モックしていないので本物の定義が使われ、名前が 'permissions' であることを確認している。
  it('should include permissions command (formerly policies)', async () => {
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);
    const permissionsCmd = commands.find((c) => c.name === 'permissions');
    expect(permissionsCmd).toBeDefined();
  });

  // 【補足】ここから下は Config のフラグ（isAgentsEnabled / isPlanEnabled）でコマンドの有無が切り替わることの検証。
  it('should include agents command when agents are enabled', async () => {
    mockConfig.isAgentsEnabled = vi.fn().mockReturnValue(true);
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);
    const agentsCmd = commands.find((c) => c.name === 'agents');
    expect(agentsCmd).toBeDefined();
  });

  it('should include plan command when plan mode is enabled', async () => {
    (mockConfig.isPlanEnabled as Mock).mockReturnValue(true);
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);
    const planCmd = commands.find((c) => c.name === 'plan');
    expect(planCmd).toBeDefined();
  });

  it('should include goal command unconditionally', async () => {
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);
    const goalCmd = commands.find((c) => c.name === 'goal');
    expect(goalCmd).toBeDefined();
  });

  it('should exclude plan command when plan mode is disabled', async () => {
    (mockConfig.isPlanEnabled as Mock).mockReturnValue(false);
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);
    const planCmd = commands.find((c) => c.name === 'plan');
    expect(planCmd).toBeUndefined();
  });

  it('should exclude agents command when agents are disabled', async () => {
    mockConfig.isAgentsEnabled = vi.fn().mockReturnValue(false);
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);
    const agentsCmd = commands.find((c) => c.name === 'agents');
    expect(agentsCmd).toBeUndefined();
  });

  it('leaves remote-env registration to product plugins', async () => {
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);
    const remoteEnvCmd = commands.find((c) => c.name === 'remote-env');
    expect(remoteEnvCmd).toBeUndefined();
  });

  it('should include context-window command', async () => {
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);
    const contextWindowCmd = commands.find((c) => c.name === 'context-window');
    expect(contextWindowCmd).toBeDefined();
  });

  // 【補足】旧来の /chat や /resume のサブコマンドは廃止され、チェックポイントへの巻き戻しは
  // /rewind（別名 /checkpoint）に移ったことを確認する。
  describe('resume command', () => {
    it('should not expose legacy resume subcommands and should register rewind', async () => {
      vi.mocked(isNightly).mockResolvedValue(false);
      const loader = new BuiltinCommandLoader(mockConfig);
      const commands = await loader.loadCommands(new AbortController().signal);

      const chatCmd = commands.find((c) => c.name === 'chat');
      expect(chatCmd).toBeUndefined();

      const resumeCmd = commands.find((c) => c.name === 'resume');
      expect(resumeCmd?.subCommands).toBeUndefined();

      const rewindCmd = commands.find((c) => c.name === 'rewind');
      expect(rewindCmd).toBeDefined();
    });
  });
});

// 【補足】NODE_ENV によって isDevelopment（../installation/source.js）の値が変わり得るため、
// vi.resetModules() でモジュールキャッシュを捨て、各テスト内で `await import(...)` し直して
// その時点の環境変数でモジュールを評価させる（静的 import ではファイル読み込み時に一度しか評価されない）。
describe('BuiltinCommandLoader command set', () => {
  let mockConfig: Config;

  beforeEach(() => {
    vi.resetModules();
    mockConfig = {
      getFolderTrust: vi.fn().mockReturnValue(false),
      isPlanEnabled: vi.fn().mockReturnValue(true),
      getFileCheckpointingEnabled: () => true,
      getEnableExtensionReloading: () => false,
      getEnableHooks: () => false,
      isSkillsSupportEnabled: vi.fn().mockReturnValue(true),
      isAgentsEnabled: vi.fn().mockReturnValue(false),
      isWorkflowsEnabled: vi.fn().mockReturnValue(true),
      getMcpEnabled: vi.fn().mockReturnValue(true),
      getDebugMode: vi.fn().mockReturnValue(false),
      getSkillManager: vi.fn().mockReturnValue({
        getAllSkills: vi.fn().mockReturnValue([]),
        isAdminEnabled: vi.fn().mockReturnValue(true),
      }),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        authType: 'other',
      }),
    } as unknown as Config;
  });

  it('should include profile command when isDevelopment is false', async () => {
    process.env['NODE_ENV'] = 'production';
    const { BuiltinCommandLoader } = await import('./BuiltinCommandLoader.js');
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);
    const profileCmd = commands.find((c) => c.name === 'profile');
    expect(profileCmd).toBeDefined();
  });

  it('should include profile command when isDevelopment is true', async () => {
    process.env['NODE_ENV'] = 'development';
    const { BuiltinCommandLoader } = await import('./BuiltinCommandLoader.js');
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);
    const profileCmd = commands.find((c) => c.name === 'profile');
    expect(profileCmd).toBeDefined();
  });

  it('should include continue and keep resume free of checkpoint subcommands', async () => {
    const { BuiltinCommandLoader } = await import('./BuiltinCommandLoader.js');
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);
    const resumeCmd = commands.find((c) => c.name === 'resume');
    expect(resumeCmd?.subCommands).toBeUndefined();
    const continueCmd = commands.find((c) => c.name === 'continue');
    expect(continueCmd).toBeDefined();
  });
});
