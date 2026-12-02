/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  refreshExtensionRuntime,
  type ExtensionRuntimeRefreshConfig,
} from './extension-runtime-refresh.js';

// 【補足】このファイルの役割: extension-runtime-refresh.ts の refreshExtensionRuntime() の単体テスト。
// 拡張機能の有効化/インストール等の後に実行中セッションへ変更を反映する処理について、
//   - 再読み込みの順序（MCP → LSP → スキル/サブエージェント/フック（並列）→ 階層メモリ）
//   - どの失敗を呼び出し元へ投げ、どの失敗を握りつぶして続行するか
// を検証する。本番の呼び出し元は extensionManager.ts の refreshTools()。
// Config は巨大なクラスなので、必要なメソッドだけを持つオブジェクトを
// `as unknown as ExtensionRuntimeRefreshConfig` で型変換して渡している
// （Java のモックライブラリ無しで匿名実装を作るのに近い。`as unknown as` は型チェックを意図的に迂回する二段キャスト）。

describe('refreshExtensionRuntime', () => {
  // 【補足】Config が無い（undefined）環境では何もせず正常終了することを確認する。
  it('returns early without config', async () => {
    await expect(refreshExtensionRuntime(undefined)).resolves.not.toThrow();
  });

  // 【補足】正常系: すべての構成要素が 1 回ずつ再読み込みされ、呼び出し順序が仕様どおりであることを確認する。
  // 各モックが order 配列に名前を積むことで、非同期処理の実行順を記録している。
  it('refreshes existing extension runtime components', async () => {
    const order: string[] = [];
    const reinitializeMcpServers = vi.fn(async () => {
      order.push('mcp');
    });
    const reinitializeLsp = vi.fn(async () => {
      order.push('lsp');
      return undefined;
    });
    const refreshSkills = vi.fn(async () => {
      order.push('skills');
    });
    const refreshSubagents = vi.fn(async () => {
      order.push('subagents');
    });
    const reloadHooks = vi.fn(async () => {
      order.push('hooks');
    });
    const refreshHierarchicalMemory = vi.fn(async () => {
      order.push('memory');
    });
    const settingsMcpServers = { server: { command: 'cmd' } };

    const config = {
      getSettingsMcpServers: () => settingsMcpServers,
      reinitializeMcpServers,
      reinitializeLsp,
      getSkillManager: () => ({ refreshCache: refreshSkills }),
      getSubagentManager: () => ({ refreshCache: refreshSubagents }),
      getHookSystem: () => ({ reload: reloadHooks }),
      refreshHierarchicalMemory,
    } as unknown as ExtensionRuntimeRefreshConfig;

    await refreshExtensionRuntime(config);

    expect(reinitializeMcpServers).toHaveBeenCalledOnce();
    expect(reinitializeMcpServers).toHaveBeenCalledWith(settingsMcpServers);
    expect(reinitializeLsp).toHaveBeenCalledOnce();
    expect(refreshSkills).toHaveBeenCalledOnce();
    expect(refreshSubagents).toHaveBeenCalledOnce();
    expect(reloadHooks).toHaveBeenCalledOnce();
    expect(refreshHierarchicalMemory).toHaveBeenCalledOnce();
    // MCP and LSP must settle first, then skills/subagents/hooks in parallel, memory last.
    // MCP と LSP が先に完了し、次にスキル/サブエージェント/フックが並列に、最後にメモリが実行されなければならない。
    // 【補足】並列部分は順序が保証されないため、arrayContaining で「3 つが含まれること」だけを確認している。
    expect(order[0]).toBe('mcp');
    expect(order[1]).toBe('lsp');
    expect(order.slice(2, 5)).toEqual(
      expect.arrayContaining(['skills', 'subagents', 'hooks']),
    );
    expect(order[5]).toBe('memory');
  });

  // 【補足】MCP 再初期化の失敗は即座に呼び出し元へ伝播し、後続の再読み込み（スキル等）は一切実行されないことを確認する。
  // MCP ツールが使えないことはユーザーに見える問題なので、握りつぶさない設計。
  it('propagates MCP reconcile failures', async () => {
    const reinitializeMcpServers = vi
      .fn()
      .mockRejectedValue(new Error('mcp failed'));
    const refreshSkills = vi.fn();
    const refreshSubagents = vi.fn();
    const reloadHooks = vi.fn();
    const refreshHierarchicalMemory = vi.fn();

    const config = {
      getSettingsMcpServers: () => undefined,
      reinitializeMcpServers,
      getSkillManager: () => ({ refreshCache: refreshSkills }),
      getSubagentManager: () => ({ refreshCache: refreshSubagents }),
      getHookSystem: () => ({ reload: reloadHooks }),
      refreshHierarchicalMemory,
    } as unknown as ExtensionRuntimeRefreshConfig;

    await expect(refreshExtensionRuntime(config)).rejects.toThrow('mcp failed');

    expect(reinitializeMcpServers).toHaveBeenCalledOnce();
    expect(refreshSkills).not.toHaveBeenCalled();
    expect(refreshSubagents).not.toHaveBeenCalled();
    expect(reloadHooks).not.toHaveBeenCalled();
    expect(refreshHierarchicalMemory).not.toHaveBeenCalled();
  });

  // 【補足】LSP 再初期化が例外ではなく「一部サーバー（clangd）が失敗」という結果を返した場合、
  // 他の再読み込みはすべて実行したうえで、最後に失敗サーバー名を含むエラーを投げることを確認する。
  it('propagates LSP partial failures', async () => {
    const reinitializeMcpServers = vi.fn();
    const refreshSkills = vi.fn();
    const refreshSubagents = vi.fn();
    const reloadHooks = vi.fn();
    const refreshHierarchicalMemory = vi.fn();

    const config = {
      getSettingsMcpServers: () => undefined,
      reinitializeMcpServers,
      reinitializeLsp: vi.fn().mockResolvedValue({
        reconcile: {
          added: [],
          removed: [],
          restarted: [],
          unchanged: [],
          failed: ['clangd'],
        },
        skipped: [],
      }),
      getSkillManager: () => ({ refreshCache: refreshSkills }),
      getSubagentManager: () => ({ refreshCache: refreshSubagents }),
      getHookSystem: () => ({ reload: reloadHooks }),
      refreshHierarchicalMemory,
    } as unknown as ExtensionRuntimeRefreshConfig;

    await expect(refreshExtensionRuntime(config)).rejects.toThrow(
      'LSP reload partially failed: clangd',
    );

    expect(reinitializeMcpServers).toHaveBeenCalledOnce();
    expect(refreshSkills).toHaveBeenCalledOnce();
    expect(refreshSubagents).toHaveBeenCalledOnce();
    expect(reloadHooks).toHaveBeenCalledOnce();
    expect(refreshHierarchicalMemory).toHaveBeenCalledOnce();
  });

  // 【補足】LSP 再初期化が例外を投げても後続の処理は止まらず、すべて実行した後で LSP のエラーを投げ直すことを確認する。
  it('continues refresh legs when LSP reload throws', async () => {
    const reinitializeMcpServers = vi.fn();
    const refreshSkills = vi.fn();
    const refreshSubagents = vi.fn();
    const reloadHooks = vi.fn();
    const refreshHierarchicalMemory = vi.fn();

    const config = {
      getSettingsMcpServers: () => undefined,
      reinitializeMcpServers,
      reinitializeLsp: vi.fn().mockRejectedValue(new Error('lsp failed')),
      getSkillManager: () => ({ refreshCache: refreshSkills }),
      getSubagentManager: () => ({ refreshCache: refreshSubagents }),
      getHookSystem: () => ({ reload: reloadHooks }),
      refreshHierarchicalMemory,
    } as unknown as ExtensionRuntimeRefreshConfig;

    await expect(refreshExtensionRuntime(config)).rejects.toThrow('lsp failed');

    expect(reinitializeMcpServers).toHaveBeenCalledOnce();
    expect(refreshSkills).toHaveBeenCalledOnce();
    expect(refreshSubagents).toHaveBeenCalledOnce();
    expect(reloadHooks).toHaveBeenCalledOnce();
    expect(refreshHierarchicalMemory).toHaveBeenCalledOnce();
  });

  // 【補足】スキルの refreshCache が reject しても（ベストエフォート扱いなので）他の処理は続行され、
  // 関数全体は正常に resolve する（例外を投げない）ことを確認する。
  it('continues when a refreshCache leg rejects', async () => {
    const reinitializeMcpServers = vi.fn();
    const refreshSkills = vi.fn().mockRejectedValue(new Error('skills failed'));
    const refreshSubagents = vi.fn();
    const reloadHooks = vi.fn();
    const refreshHierarchicalMemory = vi.fn();

    const config = {
      getSettingsMcpServers: () => undefined,
      reinitializeMcpServers,
      getSkillManager: () => ({ refreshCache: refreshSkills }),
      getSubagentManager: () => ({ refreshCache: refreshSubagents }),
      getHookSystem: () => ({ reload: reloadHooks }),
      refreshHierarchicalMemory,
    } as unknown as ExtensionRuntimeRefreshConfig;

    await expect(refreshExtensionRuntime(config)).resolves.toBeUndefined();

    expect(reinitializeMcpServers).toHaveBeenCalledOnce();
    expect(refreshSkills).toHaveBeenCalledOnce();
    expect(refreshSubagents).toHaveBeenCalledOnce();
    expect(reloadHooks).toHaveBeenCalledOnce();
    expect(refreshHierarchicalMemory).toHaveBeenCalledOnce();
  });

  // 【補足】フック再読み込みの失敗は、スキル等と違い最終的に呼び出し元へ投げられる。
  // ただし投げるのは他の処理（メモリ再読み込み含む）がすべて完了した後であることを確認する。
  it('propagates hook reload failures after other refresh legs settle', async () => {
    const reinitializeMcpServers = vi.fn();
    const refreshSkills = vi.fn();
    const refreshSubagents = vi.fn();
    const reloadHooks = vi.fn().mockRejectedValue(new Error('hooks failed'));
    const refreshHierarchicalMemory = vi.fn();

    const config = {
      getSettingsMcpServers: () => undefined,
      reinitializeMcpServers,
      getSkillManager: () => ({ refreshCache: refreshSkills }),
      getSubagentManager: () => ({ refreshCache: refreshSubagents }),
      getHookSystem: () => ({ reload: reloadHooks }),
      refreshHierarchicalMemory,
    } as unknown as ExtensionRuntimeRefreshConfig;

    await expect(refreshExtensionRuntime(config)).rejects.toThrow(
      'hooks failed',
    );

    expect(reinitializeMcpServers).toHaveBeenCalledOnce();
    expect(refreshSkills).toHaveBeenCalledOnce();
    expect(refreshSubagents).toHaveBeenCalledOnce();
    expect(reloadHooks).toHaveBeenCalledOnce();
    expect(refreshHierarchicalMemory).toHaveBeenCalledOnce();
  });

  // 【補足】フックと LSP の両方が失敗した場合、2 つのエラーを AggregateError（複数エラーをまとめる組み込みエラー型）
  // にまとめて投げることを確認する。toMatchObject でメッセージと errors 配列の形だけを検証している。
  it('aggregates hook and LSP reload failures', async () => {
    const reinitializeMcpServers = vi.fn();
    const refreshSkills = vi.fn();
    const refreshSubagents = vi.fn();
    const reloadHooks = vi.fn().mockRejectedValue(new Error('hooks failed'));
    const refreshHierarchicalMemory = vi.fn();

    const config = {
      getSettingsMcpServers: () => undefined,
      reinitializeMcpServers,
      reinitializeLsp: vi.fn().mockRejectedValue(new Error('lsp failed')),
      getSkillManager: () => ({ refreshCache: refreshSkills }),
      getSubagentManager: () => ({ refreshCache: refreshSubagents }),
      getHookSystem: () => ({ reload: reloadHooks }),
      refreshHierarchicalMemory,
    } as unknown as ExtensionRuntimeRefreshConfig;

    await expect(refreshExtensionRuntime(config)).rejects.toMatchObject({
      message: 'Extension runtime refresh had multiple failures',
      errors: [expect.any(Error), expect.any(Error)],
    });

    expect(reinitializeMcpServers).toHaveBeenCalledOnce();
    expect(refreshSkills).toHaveBeenCalledOnce();
    expect(refreshSubagents).toHaveBeenCalledOnce();
    expect(reloadHooks).toHaveBeenCalledOnce();
    expect(refreshHierarchicalMemory).toHaveBeenCalledOnce();
  });

  // 【補足】階層メモリの再読み込み失敗は握りつぶされ、関数は正常終了することを確認する。
  // 呼び出し側は既に拡張機能の状態を変更済みなので、メモリ更新失敗で状態遷移を巻き戻さないための仕様。
  it('resolves when refreshHierarchicalMemory throws', async () => {
    const reinitializeMcpServers = vi.fn();
    const refreshSkills = vi.fn();
    const refreshSubagents = vi.fn();
    const reloadHooks = vi.fn();

    const config = {
      getSettingsMcpServers: () => undefined,
      reinitializeMcpServers,
      getSkillManager: () => ({ refreshCache: refreshSkills }),
      getSubagentManager: () => ({ refreshCache: refreshSubagents }),
      getHookSystem: () => ({ reload: reloadHooks }),
      refreshHierarchicalMemory: vi
        .fn()
        .mockRejectedValue(new Error('memory failed')),
    } as unknown as ExtensionRuntimeRefreshConfig;

    await expect(refreshExtensionRuntime(config)).resolves.toBeUndefined();

    expect(reinitializeMcpServers).toHaveBeenCalledOnce();
    expect(refreshSkills).toHaveBeenCalledOnce();
    expect(refreshSubagents).toHaveBeenCalledOnce();
    expect(reloadHooks).toHaveBeenCalledOnce();
  });
});
