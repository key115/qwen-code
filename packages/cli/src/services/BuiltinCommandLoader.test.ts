/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: BuiltinCommandLoader.ts（組み込みスラッシュコマンド /status, /model, /mcp など
// を一覧にして返すローダー）の単体テスト。本番では packages/cli/src/ui/hooks/slashCommandProcessor.ts や
// packages/cli/src/nonInteractiveCliCommands.ts から CommandService に渡されて使われる。
// 【補足】各コマンドモジュールは vi.mock で軽量なダミーに差し替え、ローダーが
// 「どの条件でどのコマンドを登録/除外するか」（フォルダ信頼・LSP・ワークフロー・IDE 検出など）だけを検証する。
// vi.mock はファイル先頭へ巻き上げ（hoist）られるため、import 文より前に書いても後に書いても import 前に効く。
vi.mock('../ui/commands/aboutCommand.js', async () => {
  const { CommandKind } = await import('../ui/commands/types.js');
  return {
    aboutCommand: {
      name: 'status',
      altNames: ['about'],
      description: 'About the CLI',
      kind: CommandKind.BUILT_IN,
    },
  };
});

vi.mock('../ui/commands/approvalModeCommand.js', () => ({
  approvalModeCommand: {
    name: 'approval-mode',
    description: 'Approval mode command',
    kind: 'built-in',
  },
}));
vi.mock('../ui/commands/cdCommand.js', () => ({
  cdCommand: {
    name: 'cd',
    description: 'Change directory command',
    kind: 'built-in',
  },
}));

// 【補足】ideCommand は本番では IDE プロセスを検出する非同期ファクトリ関数なので、
// mockResolvedValue で「Promise を返す関数」としてモックし、呼ばれたかどうかを各テストで確認できるようにしている。
vi.mock('../ui/commands/ideCommand.js', async () => {
  const { CommandKind } = await import('../ui/commands/types.js');
  return {
    ideCommand: vi.fn().mockResolvedValue({
      name: 'ide',
      description: 'IDE command',
      kind: CommandKind.BUILT_IN,
    }),
  };
});
vi.mock('../ui/commands/restoreCommand.js', () => ({
  restoreCommand: vi.fn(),
}));
vi.mock('../ui/commands/trustCommand.js', async () => {
  const { CommandKind } = await import('../ui/commands/types.js');
  return {
    trustCommand: {
      name: 'trust',
      description: 'Trust command',
      kind: CommandKind.BUILT_IN,
    },
  };
});
vi.mock('../ui/commands/permissionsCommand.js', async () => {
  const { CommandKind } = await import('../ui/commands/types.js');
  return {
    permissionsCommand: {
      name: 'permissions',
      description: 'Manage permission rules',
      kind: CommandKind.BUILT_IN,
    },
  };
});

vi.mock('../ui/commands/hooksCommand.js', async () => {
  const { CommandKind } = await import('../ui/commands/types.js');
  return {
    hooksCommand: {
      name: 'hooks',
      description: 'Hooks command',
      kind: CommandKind.BUILT_IN,
    },
  };
});

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';
import { BuiltinCommandLoader } from './BuiltinCommandLoader.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { CommandKind } from '../ui/commands/types.js';

import { restoreCommand } from '../ui/commands/restoreCommand.js';
import { ideCommand } from '../ui/commands/ideCommand.js';

// 【補足】以下はテストで中身を見ないコマンド。空オブジェクトにして本物のモジュール読み込み（重い依存）を避ける。
// modelCommand のモックが 2 回宣言されているが、後勝ちで下の定義（description 付き）が使われる【推測】。
vi.mock('../ui/commands/authCommand.js', () => ({ authCommand: {} }));
vi.mock('../ui/commands/bugCommand.js', () => ({ bugCommand: {} }));
vi.mock('../ui/commands/clearCommand.js', () => ({ clearCommand: {} }));
vi.mock('../ui/commands/compressCommand.js', () => ({ compressCommand: {} }));
vi.mock('../ui/commands/docsCommand.js', () => ({ docsCommand: {} }));
vi.mock('../ui/commands/exportCommand.js', () => ({ exportCommand: {} }));
vi.mock('../ui/commands/editorCommand.js', () => ({ editorCommand: {} }));
vi.mock('../ui/commands/extensionsCommand.js', () => ({
  extensionsCommand: {},
}));
vi.mock('../ui/commands/helpCommand.js', () => ({ helpCommand: {} }));
vi.mock('../ui/commands/memoryCommand.js', () => ({ memoryCommand: {} }));
vi.mock('../ui/commands/insightCommand.js', () => ({ insightCommand: {} }));
vi.mock('../ui/commands/modelCommand.js', () => ({
  modelCommand: { name: 'model' },
}));
vi.mock('../ui/commands/quitCommand.js', () => ({
  quitCommand: {},
}));
vi.mock('../ui/commands/statsCommand.js', () => ({ statsCommand: {} }));
vi.mock('../ui/commands/themeCommand.js', () => ({ themeCommand: {} }));
vi.mock('../ui/commands/toolsCommand.js', () => ({ toolsCommand: {} }));
vi.mock('../ui/commands/mcpCommand.js', () => ({
  mcpCommand: {
    name: 'mcp',
    description: 'MCP command',
    kind: 'BUILT_IN',
  },
}));
vi.mock('../ui/commands/modelCommand.js', () => ({
  modelCommand: {
    name: 'model',
    description: 'Model command',
    kind: 'BUILT_IN',
  },
}));

describe('BuiltinCommandLoader', () => {
  let mockConfig: Config;

  const restoreCommandMock = restoreCommand as Mock;

  afterEach(() => vi.unstubAllEnvs());

  // 【補足】各テストの前にモック呼び出し履歴をクリアし、ローダーが参照する Config のメソッドだけを持つ
  // 最小モックを作る。既定はフォルダ信頼 ON・LSP OFF・ワークフロー OFF。
  // `as unknown as Config` は一度 unknown を経由して任意の型へ変換する二段キャスト（部分的なモックを渡すための常套手段）。
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig = {
      getFolderTrust: vi.fn().mockReturnValue(true),
      getUseModelRouter: () => false,
      getDisableAllHooks: vi.fn().mockReturnValue(false),
      isManagedMemoryAvailable: vi.fn().mockReturnValue(true),
      isLspEnabled: vi.fn().mockReturnValue(false),
      isWorkflowsEnabled: vi.fn().mockReturnValue(false),
    } as unknown as Config;

    restoreCommandMock.mockReturnValue({
      name: 'restore',
      description: 'Restore command',
      kind: CommandKind.BUILT_IN,
    });
  });

  // 【補足】環境変数 DEV が未設定/false/true のどれでも、サブスクリプションアカウント用の
  // /upgrade と /logout が登録されることを検証する（開発モード限定にしていないことの回帰テスト）。
  // vi.stubEnv で変更した環境変数は afterEach の vi.unstubAllEnvs() で元に戻る。
  it.each([undefined, 'false', 'true'])(
    'registers subscription account commands when DEV=%s',
    async (dev) => {
      vi.stubEnv('DEV', false);
      if (dev === undefined) delete process.env['DEV'];
      else process.env['DEV'] = dev;
      const commands = await new BuiltinCommandLoader(mockConfig).loadCommands(
        new AbortController().signal,
      );
      expect(commands.map((command) => command.name)).toEqual(
        expect.arrayContaining(['upgrade', 'logout']),
      );
    },
  );

  // 【補足】/pr コマンドが対話（interactive）・ヘッドレス（non_interactive）・ACP（IDE 連携プロトコル）の
  // 全モードで使えるよう supportedModes に登録されていることを検証する。
  it('registers /pr for interactive, headless and ACP sessions', async () => {
    const commands = await new BuiltinCommandLoader(mockConfig).loadCommands(
      new AbortController().signal,
    );
    const pr = commands.find((command) => command.name === 'pr');
    expect(pr).toBeDefined();
    expect(pr?.supportedModes).toEqual(
      expect.arrayContaining(['interactive', 'non_interactive', 'acp']),
    );
  });

  // 【補足】以下 3 つ + 「execution environment」のテストは、ideCommand()（IDE プロセスの自動検出）を
  // 呼ぶ条件を検証する。サンドボックス内・非対話実行・実行環境（getExecutionEnvironment）ありの場合は
  // ローカルのプロセス探索が無意味/高コストなので呼ばず、/ide も登録しない。対話実行のときだけ呼ぶ。
  it('skips automatic IDE process detection in tool sandbox', async () => {
    const { ideCommand } = await import('../ui/commands/ideCommand.js');
    mockConfig.getShellExecutionSandbox = vi
      .fn()
      .mockReturnValue({ backend: 'bwrap' });
    const commands = await new BuiltinCommandLoader(mockConfig).loadCommands(
      new AbortController().signal,
    );
    expect(ideCommand).not.toHaveBeenCalled();
    expect(commands.some((command) => command.name === 'ide')).toBe(false);
  });

  it('does not probe local IDE processes for a non-interactive run', async () => {
    mockConfig.isInteractive = vi.fn().mockReturnValue(false);

    const commands = await new BuiltinCommandLoader(mockConfig).loadCommands(
      new AbortController().signal,
    );

    expect(ideCommand).not.toHaveBeenCalled();
    expect(commands.some((command) => command.name === 'ide')).toBe(false);
  });

  it('still builds the IDE command for an interactive run', async () => {
    mockConfig.isInteractive = vi.fn().mockReturnValue(true);

    const commands = await new BuiltinCommandLoader(mockConfig).loadCommands(
      new AbortController().signal,
    );

    expect(ideCommand).toHaveBeenCalledOnce();
    expect(commands.some((command) => command.name === 'ide')).toBe(true);
  });

  // 【補足】restoreCommand はファクトリ関数で、ローダーが Config を渡して 1 回だけ呼ぶことを検証する。
  it('should correctly pass the config object to restore command factory', async () => {
    const loader = new BuiltinCommandLoader(mockConfig);
    await loader.loadCommands(new AbortController().signal);

    // ideCommand is now a constant, no longer needs config
    // ideCommand は現在は定数になり、config を必要としなくなった。
    // 【注意: 実装との差異】実装では ideCommand は async ファクトリ関数（`await ideCommand()`）として呼ばれており、
    // 「定数」という説明は古い。ただし config を渡さない点は正しい。
    expect(restoreCommandMock).toHaveBeenCalledTimes(1);
    expect(restoreCommandMock).toHaveBeenCalledWith(mockConfig);
  });

  it('does not probe local IDE processes for an execution environment', async () => {
    mockConfig.getExecutionEnvironment = vi.fn().mockReturnValue({});
    const loader = new BuiltinCommandLoader(mockConfig);

    const commands = await loader.loadCommands(new AbortController().signal);

    expect(ideCommand).not.toHaveBeenCalled();
    expect(commands.some((command) => command.name === 'ide')).toBe(false);
  });

  // 【補足】ファクトリが null を返したコマンド（条件付きで無効なもの）は結果から除外され、
  // それ以外のコマンドは残ることを検証する。実装側は `.filter((cmd): cmd is SlashCommand => cmd !== null)` で除去。
  // 【補足】ここではモックの config.isInteractive が未定義なので `!== false` 判定で IDE 検出が実行され、/ide が登録される。
  it('should filter out null command definitions returned by factories', async () => {
    // ideCommand is now a constant SlashCommand
    // ideCommand は現在は定数の SlashCommand になっている。
    // 【注意: 実装との差異】実装では ideCommand は Promise を返すファクトリ関数として呼ばれる。
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);

    // The 'ide' command should be present.
    // 'ide' コマンドが存在するはず。
    const ideCmd = commands.find((c) => c.name === 'ide');
    expect(ideCmd).toBeDefined();

    // Other commands should still be present.
    // 他のコマンドも引き続き存在するはず。
    const statusCmd = commands.find((c) => c.name === 'status');
    expect(statusCmd).toBeDefined();
  });

  // 【補足】Config が null（未初期化）でもローダーが例外を出さず、ファクトリに null をそのまま渡すことを検証する。
  // 実装は `this.config?.xxx?.()` のようにオプショナルチェーンで null 安全に参照している。
  it('should handle a null config gracefully when calling factories', async () => {
    const loader = new BuiltinCommandLoader(null);
    await loader.loadCommands(new AbortController().signal);
    // ideCommand is now a constant, no longer needs config
    // ideCommand は現在は定数になり、config を必要としなくなった（上記と同様、実装はファクトリ関数）。
    expect(restoreCommandMock).toHaveBeenCalledTimes(1);
    expect(restoreCommandMock).toHaveBeenCalledWith(null);
  });

  // 【補足】代表的な組み込みコマンド（status/approval-mode/cd/ide/import-config/mcp/model/curator）が
  // 一覧に含まれ、種別が BUILT_IN であることを検証する。
  it('should return a list of all loaded commands', async () => {
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);

    const statusCmd = commands.find((c) => c.name === 'status');
    expect(statusCmd).toBeDefined();
    expect(statusCmd?.kind).toBe(CommandKind.BUILT_IN);

    const approvalModeCmd = commands.find((c) => c.name === 'approval-mode');
    expect(approvalModeCmd).toBeDefined();
    expect(approvalModeCmd?.kind).toBe(CommandKind.BUILT_IN);

    const cdCmd = commands.find((c) => c.name === 'cd');
    expect(cdCmd).toBeDefined();
    expect(cdCmd?.kind).toBe(CommandKind.BUILT_IN);

    const ideCmd = commands.find((c) => c.name === 'ide');
    expect(ideCmd).toBeDefined();

    const importConfigCmd = commands.find((c) => c.name === 'import-config');
    expect(importConfigCmd).toBeDefined();

    const mcpCmd = commands.find((c) => c.name === 'mcp');
    expect(mcpCmd).toBeDefined();

    const modelCmd = commands.find((c) => c.name === 'model');
    expect(modelCmd).toBeDefined();

    const curatorCmd = commands.find((c) => c.name === 'curator');
    expect(curatorCmd).toBeDefined();
  });

  // 【補足】/trust はフォルダ信頼機能（getFolderTrust）が有効なときだけ登録されることを、ON/OFF の 2 テストで検証。
  it('should include trust command when folder trust is enabled', async () => {
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);
    const trustCmd = commands.find((c) => c.name === 'trust');
    expect(trustCmd).toBeDefined();
  });

  it('should exclude trust command when folder trust is disabled', async () => {
    (mockConfig.getFolderTrust as Mock).mockReturnValue(false);
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);
    const trustCmd = commands.find((c) => c.name === 'trust');
    expect(trustCmd).toBeUndefined();
  });

  // 【補足】以下 4 テストは、条件なしで常に登録されるべきコマンド（/model, /fork, /advisor, /commit）の確認。
  // /commit は対話モード専用（supportedModes が ['interactive'] のみ）であることも確認している。
  it('should always include modelCommand', async () => {
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);
    const modelCmd = commands.find((c) => c.name === 'model');
    expect(modelCmd).toBeDefined();
    expect(modelCmd?.name).toBe('model');
  });

  it('should always register the /fork command', async () => {
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);
    const forkCmd = commands.find((c) => c.name === 'fork');
    expect(forkCmd).toBeDefined();
    expect(forkCmd?.kind).toBe(CommandKind.BUILT_IN);
  });

  it('should always register the /advisor command', async () => {
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);
    const advisorCmd = commands.find((c) => c.name === 'advisor');
    expect(advisorCmd).toBeDefined();
    expect(advisorCmd?.kind).toBe(CommandKind.BUILT_IN);
  });

  it('should always register the /commit command', async () => {
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);
    const commitCmd = commands.find((c) => c.name === 'commit');
    expect(commitCmd).toBeDefined();
    expect(commitCmd?.kind).toBe(CommandKind.BUILT_IN);
    expect(commitCmd?.supportedModes).toEqual(['interactive']);
  });

  // 【補足】/lsp は isLspEnabled()、/workflows は isWorkflowsEnabled() が true のときだけ登録されることを、
  // 同じテスト内で無効→有効と切り替えて検証する（ローダーは毎回新しく作るので設定変更が反映される）。
  it('should include lsp command only when LSP is enabled', async () => {
    const disabledLoader = new BuiltinCommandLoader(mockConfig);
    const disabledCommands = await disabledLoader.loadCommands(
      new AbortController().signal,
    );
    expect(disabledCommands.find((c) => c.name === 'lsp')).toBeUndefined();

    (mockConfig.isLspEnabled as Mock).mockReturnValue(true);
    const enabledLoader = new BuiltinCommandLoader(mockConfig);
    const enabledCommands = await enabledLoader.loadCommands(
      new AbortController().signal,
    );

    expect(enabledCommands.find((c) => c.name === 'lsp')).toBeDefined();
  });

  it('should include workflows command only when workflows are enabled', async () => {
    const disabledLoader = new BuiltinCommandLoader(mockConfig);
    const disabledCommands = await disabledLoader.loadCommands(
      new AbortController().signal,
    );
    expect(
      disabledCommands.find((c) => c.name === 'workflows'),
    ).toBeUndefined();

    (mockConfig.isWorkflowsEnabled as Mock).mockReturnValue(true);
    const enabledLoader = new BuiltinCommandLoader(mockConfig);
    const enabledCommands = await enabledLoader.loadCommands(
      new AbortController().signal,
    );

    expect(enabledCommands.find((c) => c.name === 'workflows')).toBeDefined();
  });

  // 【補足】ideCommand() が失敗（reject）しても、/ide だけが欠けて他の組み込みコマンドは全部読み込まれることを検証。
  // IDE 検出の失敗で CLI のコマンド全体が使えなくなるのを防ぐための回帰テスト。
  it('should still load all other commands when ideCommand() throws', async () => {
    // Simulate ideCommand() failure (e.g., platform-specific process detection fails)
    // ideCommand() の失敗をシミュレートする（例: プラットフォーム固有のプロセス検出が失敗した場合）。
    const { ideCommand: ideCommandMock } = await import(
      '../ui/commands/ideCommand.js'
    );
    (ideCommandMock as Mock).mockRejectedValueOnce(
      new Error('PowerShell not available'),
    );

    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);

    // IDE command should NOT be present
    // IDE コマンドは存在しないはず。
    const ideCmd = commands.find((c) => c.name === 'ide');
    expect(ideCmd).toBeUndefined();

    // But all other built-in commands should still be loaded
    // ただし、その他の組み込みコマンドはすべて読み込まれているはず。
    const modelCmd = commands.find((c) => c.name === 'model');
    expect(modelCmd).toBeDefined();

    const statusCmd = commands.find((c) => c.name === 'status');
    expect(statusCmd).toBeDefined();

    const mcpCmd = commands.find((c) => c.name === 'mcp');
    expect(mcpCmd).toBeDefined();
  });

  // 【補足】設定 disableAllHooks が true でも /hooks コマンド自体は登録されることを検証する。
  it('should always include hooks command regardless of disableAllHooks', async () => {
    // When disableAllHooks is false
    // disableAllHooks が false の場合
    const loader1 = new BuiltinCommandLoader(mockConfig);
    const commands1 = await loader1.loadCommands(new AbortController().signal);
    const hooksCmd1 = commands1.find((c) => c.name === 'hooks');
    expect(hooksCmd1).toBeDefined();

    // When disableAllHooks is true - hooks command should still be available
    // (it will show a disabled state page in the UI instead of hiding the command)
    //
    // 日本語
    // disableAllHooks が true の場合でも hooks コマンドは使えるべき
    // （コマンドを隠す代わりに、UI では「無効状態」のページを表示する）。
    (mockConfig.getDisableAllHooks as Mock).mockReturnValue(true);
    const loader2 = new BuiltinCommandLoader(mockConfig);
    const commands2 = await loader2.loadCommands(new AbortController().signal);
    const hooksCmd2 = commands2.find((c) => c.name === 'hooks');
    expect(hooksCmd2).toBeDefined();
  });

  // 【補足】プラグイン再読み込み用の /reload-plugins が組み込みコマンドとして登録されることを検証する。
  it('should register the /reload-plugins command', async () => {
    const loader = new BuiltinCommandLoader(mockConfig);
    const commands = await loader.loadCommands(new AbortController().signal);

    const command = commands.find((c) => c.name === 'reload-plugins');

    expect(command).toBeDefined();
    expect(command?.kind).toBe(CommandKind.BUILT_IN);
  });
});
