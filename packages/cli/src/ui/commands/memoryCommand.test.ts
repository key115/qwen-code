/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /memory コマンド（memoryCommand.ts）の単体テスト。
// /memory は引数なしならメモリ管理ダイアログを開き、次の 2 つの移行サブコマンドを持つ:
// - migrate-worktree <path>: 別の worktree（古いチェックアウト）のプロジェクトメモリを現在のプロジェクトへ移す。
//   移行計画（どのトピックファイルを追加・更新するか、衝突）を表示し、ユーザーが承認したときだけ適用する
// - migrate-team: チームメモリのメタデータ移行をバックグラウンドタスクとして予約する
// 移行計画の作成（prepareWorktreeMemoryMigration）とメモリ再読み込み（refreshMemoryInstruction）はモックにしている。
import type { Config } from '@qwen-code/qwen-code-core';
import { describe, expect, it, vi } from 'vitest';
import { memoryCommand } from './memoryCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';

// 【補足】vi.mock のファクトリから参照するモック関数を vi.hoisted() で先に作る。
// 分割代入 { prepareMigration, refreshMemory } で 2 つまとめて受け取っている。
const { prepareMigration, refreshMemory } = vi.hoisted(() => ({
  prepareMigration: vi.fn(),
  refreshMemory: vi.fn(),
}));

// 【補足】core のサブパス（モジュール単位）を直接モックする。cli は core を定義元モジュールから import する規約のため。
vi.mock('@qwen-code/qwen-code-core/memory/worktree-migration.js', () => ({
  prepareWorktreeMemoryMigration: prepareMigration,
}));
vi.mock('@qwen-code/qwen-code-core/memory/refresh.js', () => ({
  refreshMemoryInstruction: refreshMemory,
}));

describe('memoryCommand', () => {
  // 対話モードで引数なしならメモリダイアログを開くこと。
  it('opens the memory dialog in interactive mode', async () => {
    const context = createMockCommandContext({
      executionMode: 'interactive',
    });

    const result = await memoryCommand.action?.(context, '');

    expect(result).toEqual({
      type: 'dialog',
      dialog: 'memory',
    });
  });

  // 引数ヒントに 2 つの移行サブコマンドが表示されること。
  it('advertises both explicit migration subcommands', () => {
    expect(memoryCommand.argumentHint).toBe(
      '[migrate-team | migrate-worktree <path>]',
    );
  });

  // 【補足】ACP で migrate-worktree にパスが無ければ、移行計画を作る（＝モデルを呼ぶ）前に使い方を案内すること。
  it('asks for one path in ACP before calling the model', async () => {
    const context = createMockCommandContext({ executionMode: 'acp' });
    expect(
      await memoryCommand.action?.(context, 'migrate-worktree'),
    ).toMatchObject({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('/memory migrate-worktree <path>'),
    });
    expect(prepareMigration).not.toHaveBeenCalled();
  });

  // 【補足】表示した移行計画は、ユーザーが肯定的に確認した場合だけ適用すること（false / true の両方を検証）。
  // ポイント:
  // 1. 引用符付きのパス "/worktrees/old checkout"（空白を含む）が 1 つのパスとして解釈される
  // 2. 確認ダイアログ（confirmAction）には移行元・移行先・トピックファイル・衝突内容が表示される
  // 3. 確認の時点ではまだ apply されていない（confirmAction のモック内で検証）
  // 4. 承認時のみ apply とメモリ再読み込み（refreshMemory）が 1 回ずつ実行される
  it.each([false, true])(
    'applies the displayed plan only on affirmative confirmation (%s)',
    async (confirmed) => {
      prepareMigration.mockReset();
      refreshMemory.mockClear();
      const apply = vi.fn(async () => {});
      prepareMigration.mockResolvedValue({
        source: '/runtime/projects/-old/memory',
        target: '/runtime/projects/-current/memory',
        topics: [
          {
            filename: 'tests.md',
            summary: 'Record the test command',
            update: false,
          },
        ],
        conflicts: ['Kept the existing build command.'],
        apply,
      });
      const config = {
        isManagedMemoryAvailable: () => true,
        isTrustedFolder: () => true,
        isProvisionalWorkspace: () => false,
        getExecutionEnvironment: () => undefined,
      } as unknown as Config;
      const confirmAction = vi.fn(async () => {
        expect(apply).not.toHaveBeenCalled();
        return confirmed;
      });
      const signal = new AbortController().signal;
      const context = createMockCommandContext({
        executionMode: 'acp',
        services: { config },
        abortSignal: signal,
        confirmAction,
      });

      await memoryCommand.action?.(
        context,
        'migrate-worktree "/worktrees/old checkout"',
      );

      expect(prepareMigration).toHaveBeenCalledExactlyOnceWith(
        config,
        '/worktrees/old checkout',
        signal,
      );
      expect(confirmAction).toHaveBeenCalledExactlyOnceWith(
        'Apply these project memory changes?',
        expect.stringMatching(
          /\/runtime\/projects\/-old\/memory[\s\S]*\/runtime\/projects\/-current\/memory[\s\S]*tests\.md[\s\S]*Kept the existing build command/,
        ),
      );
      expect(apply).toHaveBeenCalledTimes(confirmed ? 1 : 0);
      expect(refreshMemory).toHaveBeenCalledTimes(confirmed ? 1 : 0);
    },
  );

  // 【補足】確認ハンドラ（confirmAction）が無い環境では、承認を得られないので移行を開始せず警告を返すこと。
  it('does not start migration in a prompt without a confirmation handler', async () => {
    prepareMigration.mockClear();
    const config = {
      isManagedMemoryAvailable: () => true,
      isTrustedFolder: () => true,
      isProvisionalWorkspace: () => false,
      getExecutionEnvironment: () => undefined,
    } as unknown as Config;
    const context = createMockCommandContext({
      executionMode: 'acp',
      services: { config },
      abortSignal: new AbortController().signal,
    });
    expect(
      await memoryCommand.action?.(context, 'migrate-worktree /old'),
    ).toMatchObject({
      type: 'message',
      messageType: 'warning',
    });
    expect(prepareMigration).not.toHaveBeenCalled();
  });

  // 変更が無い計画（topics が空）なら、承認を求めず、衝突の内容だけを表示すること。
  it('shows conflicts for a no-change result without requesting approval', async () => {
    const apply = vi.fn();
    prepareMigration.mockResolvedValue({
      topics: [],
      conflicts: ['The source conflicts with the current test command.'],
      apply,
    });
    const config = {
      isManagedMemoryAvailable: () => true,
      isTrustedFolder: () => true,
      isProvisionalWorkspace: () => false,
      getExecutionEnvironment: () => undefined,
    } as unknown as Config;
    const confirmAction = vi.fn();
    const context = createMockCommandContext({
      services: { config },
      abortSignal: new AbortController().signal,
      confirmAction,
    });
    expect(
      await memoryCommand.action?.(context, 'migrate-worktree /old'),
    ).toMatchObject({
      type: 'message',
      content: expect.stringContaining(
        'conflicts with the current test command',
      ),
    });
    expect(confirmAction).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  // 【補足】適用時に移行先が古くなっていた（ESTALE: 計画作成後に別の変更があった）場合、「Project memory conflict」として報告すること。
  // ACP では warning、対話モードでは error で返す。対話モードでは確認の前に計画（Update checks.md）を履歴に表示していることも確認する。
  it.each([
    ['acp', 'warning'],
    ['interactive', 'error'],
  ] as const)(
    'surfaces a stale target conflict in %s',
    async (executionMode, messageType) => {
      prepareMigration.mockResolvedValue({
        source: '/old/memory',
        target: '/project/memory',
        topics: [
          {
            filename: 'checks.md',
            summary: 'Update project checks.',
            update: true,
          },
        ],
        conflicts: [],
        apply: vi
          .fn()
          .mockRejectedValue(
            Object.assign(new Error('stale'), { code: 'ESTALE' }),
          ),
      });
      const confirmAction = vi.fn(async () => true);
      const context = createMockCommandContext({
        executionMode,
        services: {
          config: {
            isManagedMemoryAvailable: () => true,
            isTrustedFolder: () => true,
            isProvisionalWorkspace: () => false,
            getExecutionEnvironment: () => undefined,
          },
        },
        abortSignal: new AbortController().signal,
        confirmAction,
      });
      expect(
        await memoryCommand.action?.(context, 'migrate-worktree /old'),
      ).toMatchObject({
        type: 'message',
        messageType,
        content: expect.stringContaining('Project memory conflict'),
      });
      const addItem = vi.mocked(context.ui.addItem);
      if (executionMode === 'interactive') {
        expect(addItem).toHaveBeenCalledWith(
          { type: 'info', text: expect.stringContaining('Update checks.md') },
          expect.any(Number),
        );
        expect(addItem.mock.invocationCallOrder[0]).toBeLessThan(
          confirmAction.mock.invocationCallOrder[0]!,
        );
      } else {
        expect(addItem).not.toHaveBeenCalled();
      }
    },
  );

  // 【補足】チームメモリの移行は、明示的な migrate-team サブコマンドからだけ開始し、メモリマネージャーに予約すること。
  it('starts team migration only from the explicit subcommand', async () => {
    const scheduleMetadataMigration = vi.fn().mockResolvedValue({
      status: 'scheduled',
      taskId: 'migration-1',
    });
    const config = {
      getTeamMemoryEnabled: vi.fn().mockReturnValue(true),
      isTrustedFolder: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/project'),
      getMemoryManager: vi.fn().mockReturnValue({
        scheduleMetadataMigration,
      }),
    } as unknown as Config;
    const context = createMockCommandContext({
      executionMode: 'interactive',
      services: { config },
    });

    const result = await memoryCommand.action?.(context, 'migrate-team');

    expect(scheduleMetadataMigration).toHaveBeenCalledWith({
      projectRoot: '/project',
      scope: 'team',
      config,
    });
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'info',
    });
  });

  // チームメモリが無効、またはフォルダが未信頼なら、チーム移行を拒否すること。
  it.each([
    ['disabled team memory', false, true],
    ['an untrusted folder', true, false],
  ])('rejects team migration with %s', async (_label, enabled, trusted) => {
    const scheduleMetadataMigration = vi.fn();
    const config = {
      getTeamMemoryEnabled: vi.fn().mockReturnValue(enabled),
      isTrustedFolder: vi.fn().mockReturnValue(trusted),
      getMemoryManager: vi.fn().mockReturnValue({
        scheduleMetadataMigration,
      }),
    } as unknown as Config;
    const context = createMockCommandContext({
      executionMode: 'interactive',
      services: { config },
    });

    const result = await memoryCommand.action?.(context, 'migrate-team');

    expect(scheduleMetadataMigration).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'error',
    });
  });
});
