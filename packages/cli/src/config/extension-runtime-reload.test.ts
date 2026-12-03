/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  refreshExtensionContentRuntime,
  reloadPluginsRuntime,
} from './extension-runtime-reload.js';

// 【補足】このファイルの役割: extension-runtime-reload.ts の 2 つの関数の単体テスト。
// - reloadPluginsRuntime(): `/reload-plugins` コマンド（ui/commands/reload-plugins-command.ts）等から
//   呼ばれ、拡張機能を完全に読み直して、有効な拡張の件数サマリーを返す。
// - refreshExtensionContentRuntime(): 拡張の中身（スキル・エージェント・コマンド）だけが変わったときに
//   ui/hooks/slashCommandProcessor.ts 等から呼ばれ、各キャッシュを更新する。
// Config は巨大なクラスなので、テストで使うメソッドだけを持つオブジェクトを作り
// `as unknown as Config` で型を合わせている（TypeScript は構造的型付けだが、足りないメンバーが
// あると代入できないため、unknown を経由して強制的にキャストする）。

describe('reloadPluginsRuntime', () => {
  // 【補足】キャッシュ・ツール・スラッシュコマンドの更新がそれぞれ 1 回ずつ呼ばれ、
  // サマリーの各件数が有効な拡張の内容から正しく数えられることを確認する。
  // 例: hookCount は UserPromptSubmit 配下の hooks 配列の要素数（2）、
  // lspServerCount は config.lspServers のキー数（1）。
  it('refreshes extension runtime and returns active extension counts', async () => {
    const refreshCache = vi.fn();
    const refreshTools = vi.fn();
    const reloadCommands = vi.fn();
    const config = {
      isSafeMode: () => false,
      getExtensionManager: () => ({
        refreshCache,
        refreshTools,
      }),
      getActiveExtensions: () => [
        {
          commands: ['a', 'b'],
          skills: [{ name: 's1' }],
          agents: [{ name: 'a1' }, { name: 'a2' }],
          workflows: [
            { name: 'ext:w1' },
            { name: 'ext:w2' },
            { name: 'ext:w3' },
          ],
          hooks: {
            UserPromptSubmit: [
              {
                hooks: [
                  { type: 'command', command: 'echo one' },
                  { type: 'command', command: 'echo two' },
                ],
              },
            ],
          },
          mcpServers: {
            one: { command: 'node' },
          },
          config: {
            lspServers: {
              ts: {},
            },
          },
        },
      ],
    } as unknown as Config;

    const summary = await reloadPluginsRuntime({ config, reloadCommands });

    expect(refreshCache).toHaveBeenCalledOnce();
    expect(refreshTools).toHaveBeenCalledOnce();
    expect(reloadCommands).toHaveBeenCalledOnce();
    expect(summary).toEqual({
      extensionCount: 1,
      commandCount: 2,
      skillCount: 1,
      agentCount: 2,
      workflowCount: 3,
      hookCount: 2,
      mcpServerCount: 1,
      lspServerCount: 1,
    });
  });

  // 【補足】安全モードでは拡張を読み直さず、エラーで拒否する（何も更新されないことも確認）。
  it('rejects without refreshing extensions in safe mode', async () => {
    const refreshCache = vi.fn();
    const refreshTools = vi.fn();
    const reloadCommands = vi.fn();
    const config = {
      isSafeMode: () => true,
      getExtensionManager: () => ({
        refreshCache,
        refreshTools,
      }),
    } as unknown as Config;

    await expect(
      reloadPluginsRuntime({ config, reloadCommands }),
    ).rejects.toThrow('Extension reload is disabled in safe mode.');

    expect(refreshCache).not.toHaveBeenCalled();
    expect(refreshTools).not.toHaveBeenCalled();
    expect(reloadCommands).not.toHaveBeenCalled();
  });
});

describe('refreshExtensionContentRuntime', () => {
  // 【補足】拡張キャッシュ、スキル、サブエージェント、スラッシュコマンドの 4 つがすべて更新されることを確認。
  it('refreshes extension cache, skills, agents, and slash commands', async () => {
    const refreshCache = vi.fn();
    const refreshSkillCache = vi.fn();
    const refreshSubagentCache = vi.fn();
    const reloadCommands = vi.fn();
    const config = {
      isSafeMode: () => false,
      getExtensionManager: () => ({ refreshCache }),
      getSkillManager: () => ({ refreshCache: refreshSkillCache }),
      getSubagentManager: () => ({ refreshCache: refreshSubagentCache }),
    } as unknown as Config;

    await refreshExtensionContentRuntime({ config, reloadCommands });

    expect(refreshCache).toHaveBeenCalledOnce();
    expect(refreshSkillCache).toHaveBeenCalledOnce();
    expect(refreshSubagentCache).toHaveBeenCalledOnce();
    expect(reloadCommands).toHaveBeenCalledOnce();
  });

  // 【補足】mockRejectedValue で一部の更新を失敗させる。失敗しても残りの更新は最後まで実行し、
  // 最後にエラーメッセージを '; ' で連結して 1 つのエラーとして報告することを確認する
  // （1 つの失敗で他の内容が古いまま残るのを防ぐ）。
  it('continues refreshing content before reporting refresh failures', async () => {
    const refreshCache = vi.fn().mockRejectedValue(new Error('cache failed'));
    const refreshSkillCache = vi
      .fn()
      .mockRejectedValue(new Error('skills failed'));
    const refreshSubagentCache = vi.fn();
    const reloadCommands = vi.fn();
    const config = {
      isSafeMode: () => false,
      getExtensionManager: () => ({ refreshCache }),
      getSkillManager: () => ({ refreshCache: refreshSkillCache }),
      getSubagentManager: () => ({ refreshCache: refreshSubagentCache }),
    } as unknown as Config;

    await expect(
      refreshExtensionContentRuntime({ config, reloadCommands }),
    ).rejects.toThrow('cache failed; skills failed');

    expect(refreshCache).toHaveBeenCalledOnce();
    expect(refreshSkillCache).toHaveBeenCalledOnce();
    expect(refreshSubagentCache).toHaveBeenCalledOnce();
    expect(reloadCommands).toHaveBeenCalledOnce();
  });

  // 【補足】getSubagentManager() が undefined を返す（未初期化）場合でも例外にならず、他の更新を続ける。
  it('continues refreshing content when subagent manager is not initialized', async () => {
    const refreshCache = vi.fn();
    const refreshSkillCache = vi.fn();
    const reloadCommands = vi.fn();
    const config = {
      isSafeMode: () => false,
      getExtensionManager: () => ({ refreshCache }),
      getSkillManager: () => ({ refreshCache: refreshSkillCache }),
      getSubagentManager: () => undefined,
    } as unknown as Config;

    await expect(
      refreshExtensionContentRuntime({ config, reloadCommands }),
    ).resolves.toBeUndefined();

    expect(refreshCache).toHaveBeenCalledOnce();
    expect(refreshSkillCache).toHaveBeenCalledOnce();
    expect(reloadCommands).toHaveBeenCalledOnce();
  });

  // 【補足】安全モードでは、こちらは拒否ではなく何もせずに正常終了する（自動実行の経路なのでエラーにしない）。
  it('skips content refresh in safe mode', async () => {
    const refreshCache = vi.fn();
    const reloadCommands = vi.fn();
    const config = {
      isSafeMode: () => true,
      getExtensionManager: () => ({ refreshCache }),
    } as unknown as Config;

    await expect(
      refreshExtensionContentRuntime({ config, reloadCommands }),
    ).resolves.toBeUndefined();

    expect(refreshCache).not.toHaveBeenCalled();
    expect(reloadCommands).not.toHaveBeenCalled();
  });
});
