/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import {
  type ArenaManager,
  AgentStatus,
  ArenaSessionStatus,
} from '@qwen-code/qwen-code-core';
import { arenaCommand } from './arenaCommand.js';
import type {
  CommandContext,
  OpenDialogActionReturn,
  SlashCommand,
} from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { setLanguageAsync } from '../../i18n/index.js';
// 【補足】このファイルの役割: `/arena` スラッシュコマンド（arenaCommand.ts）のサブコマンドのテスト。
// Arena は同じタスクを複数のモデル（エージェント）に別々の git worktree（作業ツリーの複製）で並行して
// 解かせ、結果を比較して 1 つを採用する機能。サブコマンドは
//   start（開始）/ stop（停止ダイアログ）/ status（状況ダイアログ）/ select（結果の採用または破棄）。
// ここでは ArenaManager（実際の実行管理）を必要最小限のメソッドだけ持つモックにし、
// セッションの有無・状態ごとにエラー / ダイアログ / 確認 / 適用のどれを返すかを検証する。
// エージェント完了時の履歴カードは arenaCommand.agentComplete.test.ts で別途テストしている。

// 【補足】arenaCommand のサブコマンドを名前で取り出すヘルパー。action が無ければテストを失敗させる。
// 引数の型 'start' | 'stop' | 'status' | 'select' は文字列リテラルのユニオン型で、
// Java の enum のように取り得る値を制限する（ただし実体はただの文字列）。
function getArenaSubCommand(
  name: 'start' | 'stop' | 'status' | 'select',
): SlashCommand {
  const command = arenaCommand.subCommands?.find((item) => item.name === name);
  if (!command?.action) {
    throw new Error(`Arena subcommand "${name}" is missing an action`);
  }
  return command;
}

// 【補足】中国語に切り替えるテストがあるため、各テストの前と全テスト後に言語を英語に戻し、
// 他のテストの期待値（英語メッセージ）に影響しないようにする。
beforeEach(async () => {
  await setLanguageAsync('en');
});

afterAll(async () => {
  await setLanguageAsync('en');
});

// 【補足】言語を zh（中国語）にすると、説明文とよく出るエラーメッセージが翻訳されることを確認する。
// 翻訳漏れ（英語のまま表示される）を検出するためのテスト。
describe('arenaCommand localization', () => {
  it('localizes descriptions and common errors in zh', async () => {
    await setLanguageAsync('zh');

    expect(arenaCommand.description).toBe('管理 Arena 会话');
    expect(getArenaSubCommand('stop').description).toBe('停止当前 Arena 会话');

    const stopContext = createMockCommandContext({
      executionMode: 'interactive',
      services: {
        config: {
          getArenaManager: vi.fn(() => null),
        } as never,
      },
    });
    const stopResult = await getArenaSubCommand('stop').action!(
      stopContext,
      '',
    );

    expect(stopResult).toEqual({
      type: 'message',
      messageType: 'error',
      content: '未找到正在运行的 Arena 会话。',
    });

    const selectContext = createMockCommandContext({
      executionMode: 'interactive',
      services: {
        config: {
          getArenaManager: vi.fn(() => ({
            getSessionStatus: vi.fn(() => ArenaSessionStatus.RUNNING),
          })),
        } as never,
      },
    });
    const selectResult = await getArenaSubCommand('select').action!(
      selectContext,
      '',
    );

    expect(selectResult).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Arena 会话仍在运行中。请等待其完成，或先使用 /arena stop。',
    });
  });
});

// 【補足】シェル実行がツールサンドボックス（bwrap = bubblewrap による隔離）内で動いている場合、
// Arena は worktree の作成などができないため、すべてのサブコマンドが Arena の実行環境に触れる前に
// 拒否されること（getArenaManager や cleanupArenaRuntime が呼ばれないこと）を確認する。
describe('arenaCommand tool sandbox', () => {
  it.each(['start', 'stop', 'status', 'select'] as const)(
    'rejects %s before accessing an Arena runtime',
    async (name) => {
      const getArenaManager = vi.fn();
      const cleanupArenaRuntime = vi.fn();
      const context = createMockCommandContext({
        executionMode: 'interactive',
        services: {
          config: {
            getShellExecutionSandbox: () => ({ backend: 'bwrap' }),
            getArenaManager,
            cleanupArenaRuntime,
          } as never,
        },
      });
      expect(
        await getArenaSubCommand(name).action!(context, '--discard'),
      ).toEqual({
        type: 'message',
        messageType: 'error',
        content: 'Arena is unavailable in tool sandbox.',
      });
      expect(getArenaManager).not.toHaveBeenCalled();
      expect(cleanupArenaRuntime).not.toHaveBeenCalled();
    },
  );
});

// 【補足】`/arena start --models ...` で画像生成専用モデルを明示指定した場合はエラーにする
// （コードを書くタスクを解けないため）。
describe('arenaCommand start subcommand', () => {
  it('rejects image-only models passed explicitly', async () => {
    const context = createMockCommandContext({
      executionMode: 'interactive',
      services: {
        config: {
          getArenaManager: vi.fn(() => null),
          getContentGeneratorConfig: vi.fn(() => undefined),
          getModelsConfig: vi.fn(() => ({
            getAvailableModelsForAuthType: vi.fn(() => [
              {
                id: 'qwen-image-2.0',
                label: 'Qwen Image 2.0',
                imageOnly: true,
              },
              { id: 'qwen-plus', label: 'Qwen Plus' },
            ]),
          })),
        } as never,
      },
    });

    const result = await getArenaSubCommand('start').action!(
      context,
      '--models qwen-image-2.0,qwen-plus "build a feature"',
    );

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        "Image-only model 'qwen-image-2.0' cannot be used in an Arena session.",
    });
  });
});

// 【補足】`/arena stop` の検証。セッションが無ければエラー、実行中・完了済みなら停止ダイアログを開く。
describe('arenaCommand stop subcommand', () => {
  // 【補足】mockConfig はテストごとに getArenaManager の戻り値を差し替えるため、型を明示して let で保持する。
  // `ReturnType<typeof vi.fn>` は「vi.fn() が返すモック関数の型」。
  let mockContext: CommandContext;
  let mockConfig: {
    getArenaManager: ReturnType<typeof vi.fn>;
    setArenaManager: ReturnType<typeof vi.fn>;
    cleanupArenaRuntime: ReturnType<typeof vi.fn>;
    getAgentsSettings: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockConfig = {
      getArenaManager: vi.fn(() => null),
      setArenaManager: vi.fn(),
      cleanupArenaRuntime: vi.fn().mockResolvedValue(undefined),
      getAgentsSettings: vi.fn(() => ({})),
    };

    mockContext = createMockCommandContext({
      invocation: {
        raw: '/arena stop',
        name: 'arena',
        args: 'stop',
      },
      executionMode: 'interactive',
      services: {
        config: mockConfig as never,
      },
    });
  });

  it('returns an error when no arena session is running', async () => {
    const stopCommand = getArenaSubCommand('stop');
    const result = await stopCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'No running Arena session found.',
    });
  });

  it('opens stop dialog when a running session exists', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.RUNNING),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);

    const stopCommand = getArenaSubCommand('stop');
    const result = (await stopCommand.action!(
      mockContext,
      '',
    )) as OpenDialogActionReturn;

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'arena_stop',
    });
  });

  it('opens stop dialog when a completed session exists', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.COMPLETED),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);

    const stopCommand = getArenaSubCommand('stop');
    const result = (await stopCommand.action!(
      mockContext,
      '',
    )) as OpenDialogActionReturn;

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'arena_stop',
    });
  });
});

// 【補足】`/arena status` の検証。セッションが無ければエラー、実行中でも完了済みでも状況ダイアログを開く。
describe('arenaCommand status subcommand', () => {
  let mockContext: CommandContext;
  let mockConfig: {
    getArenaManager: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockConfig = {
      getArenaManager: vi.fn(() => null),
    };

    mockContext = createMockCommandContext({
      invocation: {
        raw: '/arena status',
        name: 'arena',
        args: 'status',
      },
      executionMode: 'interactive',
      services: {
        config: mockConfig as never,
      },
    });
  });

  it('returns an error when no arena session exists', async () => {
    const statusCommand = getArenaSubCommand('status');
    const result = await statusCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'No Arena session found. Start one with /arena start.',
    });
  });

  it('opens status dialog when a session exists', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.RUNNING),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);

    const statusCommand = getArenaSubCommand('status');
    const result = (await statusCommand.action!(
      mockContext,
      '',
    )) as OpenDialogActionReturn;

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'arena_status',
    });
  });

  it('opens status dialog for completed session', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.COMPLETED),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);

    const statusCommand = getArenaSubCommand('status');
    const result = (await statusCommand.action!(
      mockContext,
      '',
    )) as OpenDialogActionReturn;

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'arena_status',
    });
  });
});

// 【補足】`/arena select` の検証。採用できるのは完了済みのセッションで、成功したエージェントがいる場合だけ。
// 引数なしなら選択ダイアログ、モデル名を指定すればそのエージェントの変更を直接ワークスペースに適用し、
// `--discard` なら確認を経て全結果を破棄する。
describe('arenaCommand select subcommand', () => {
  let mockContext: CommandContext;
  let mockConfig: {
    getArenaManager: ReturnType<typeof vi.fn>;
    setArenaManager: ReturnType<typeof vi.fn>;
    cleanupArenaRuntime: ReturnType<typeof vi.fn>;
    getAgentsSettings: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockConfig = {
      getArenaManager: vi.fn(() => null),
      setArenaManager: vi.fn(),
      cleanupArenaRuntime: vi.fn().mockResolvedValue(undefined),
      getAgentsSettings: vi.fn(() => ({})),
    };

    mockContext = createMockCommandContext({
      invocation: {
        raw: '/arena select',
        name: 'arena',
        args: 'select',
      },
      executionMode: 'interactive',
      services: {
        config: mockConfig as never,
      },
    });
  });

  it('returns error when no arena session exists', async () => {
    const selectCommand = getArenaSubCommand('select');
    const result = await selectCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'No Arena session found. Start one with /arena start.',
    });
  });

  it('returns error when arena is still running', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.RUNNING),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);

    const selectCommand = getArenaSubCommand('select');
    const result = await selectCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        'Arena session is still running. Wait for it to complete or use /arena stop first.',
    });
  });

  // 【補足】全エージェントが失敗（またはキャンセル）していれば、選べる結果がないのでエラーにする。
  it('returns error when all agents failed', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.COMPLETED),
      getAgentStates: vi.fn(() => [
        {
          agentId: 'agent-1',
          status: AgentStatus.FAILED,
          model: { modelId: 'model-1' },
        },
      ]),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);

    const selectCommand = getArenaSubCommand('select');
    const result = await selectCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content:
        'No successful agent results to select from. All agents failed or were cancelled.\n' +
        'Use /arena stop to end the session.',
    });
  });

  it('opens dialog when no args provided and agents have results', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.COMPLETED),
      getAgentStates: vi.fn(() => [
        {
          agentId: 'agent-1',
          status: AgentStatus.COMPLETED,
          model: { modelId: 'model-1' },
        },
        {
          agentId: 'agent-2',
          status: AgentStatus.COMPLETED,
          model: { modelId: 'model-2' },
        },
      ]),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);

    const selectCommand = getArenaSubCommand('select');
    const result = await selectCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'arena_select',
    });
  });

  // 【補足】モデル名を指定すると、該当エージェント（agent-1）の結果を適用し、Arena の実行環境を片付ける。
  it('applies changes directly when model name is provided', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.COMPLETED),
      getAgentStates: vi.fn(() => [
        {
          agentId: 'agent-1',
          status: AgentStatus.COMPLETED,
          model: { modelId: 'gpt-4o', displayName: 'gpt-4o' },
        },
        {
          agentId: 'agent-2',
          status: AgentStatus.COMPLETED,
          model: { modelId: 'claude-sonnet', displayName: 'claude-sonnet' },
        },
      ]),
      applyAgentResult: vi.fn().mockResolvedValue({ success: true }),
      cleanup: vi.fn().mockResolvedValue(undefined),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);

    const selectCommand = getArenaSubCommand('select');
    const result = await selectCommand.action!(mockContext, 'gpt-4o');

    expect(mockManager.applyAgentResult).toHaveBeenCalledWith('agent-1');
    expect(mockConfig.cleanupArenaRuntime).toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Applied changes from gpt-4o to workspace. Arena session complete.',
    });
  });

  // 【補足】指定したモデル名のエージェントが見つからなければエラー。
  it('returns error when specified model not found', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.COMPLETED),
      getAgentStates: vi.fn(() => [
        {
          agentId: 'agent-1',
          status: AgentStatus.COMPLETED,
          model: { modelId: 'gpt-4o', displayName: 'gpt-4o' },
        },
      ]),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);

    const selectCommand = getArenaSubCommand('select');
    const result = await selectCommand.action!(mockContext, 'nonexistent');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'No idle agent found matching "nonexistent".',
    });
  });

  // 【補足】`--discard` は破壊的な操作なので、まず確認（confirm_action）を返す。
  // ユーザーが承認すると、元のコマンドが overwriteConfirmed = true の状態で再実行される。
  it('asks for confirmation when --discard flag is used', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.COMPLETED),
      getAgentStates: vi.fn(() => [
        {
          agentId: 'agent-1',
          status: AgentStatus.COMPLETED,
          model: { modelId: 'gpt-4o' },
        },
      ]),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);

    const selectCommand = getArenaSubCommand('select');
    const result = await selectCommand.action!(mockContext, '--discard');

    expect(result).toEqual({
      type: 'confirm_action',
      prompt: 'Discard all Arena results and clean up worktrees?',
      originalInvocation: { raw: '/arena select' },
    });
  });

  // 【補足】確認済み（overwriteConfirmed = true）で `--discard` を実行すると、全結果と worktree を片付ける。
  it('discards results after --discard confirmation', async () => {
    const mockManager = {
      getSessionStatus: vi.fn(() => ArenaSessionStatus.COMPLETED),
      getAgentStates: vi.fn(() => [
        {
          agentId: 'agent-1',
          status: AgentStatus.COMPLETED,
          model: { modelId: 'gpt-4o' },
        },
      ]),
      cleanup: vi.fn().mockResolvedValue(undefined),
    } as unknown as ArenaManager;
    mockConfig.getArenaManager = vi.fn(() => mockManager);
    mockContext.overwriteConfirmed = true;

    const selectCommand = getArenaSubCommand('select');
    const result = await selectCommand.action!(mockContext, '--discard');

    expect(mockConfig.cleanupArenaRuntime).toHaveBeenCalled();
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'Arena results discarded. All worktrees cleaned up.',
    });
  });
});
