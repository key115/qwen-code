/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { CoreEvent, coreEvents, type Config } from '@qwen-code/core';
import { refreshActivePlugins } from './refreshActivePlugins.js';

// 【補足】このファイルの役割: refreshActivePlugins.ts の refreshActivePlugins()（実行中セッションでの
// プラグイン再読み込み: キャッシュ消去 → 再ロード → MCP サーバーの停止/起動 → エージェント等の再読み込み）
// を検証する。本番では /reload-plugins コマンド（cli/src/ui/commands/pluginsCommand.ts）や
// インストール直後の反映から呼ばれる。
// Config は必要なメソッドだけを持つ手書きのオブジェクトで代用し、`as unknown as Config` で型を合わせている
// （TypeScript では構造が合えば実クラスでなくても渡せるが、足りないメソッドがあるため二段キャストが必要）。

// 【補足】キャッシュ消去はファイルシステム等に触れるため何もしない偽関数にする。
vi.mock('../refresh.js', () => ({ clearAllPluginCaches: vi.fn() }));

describe('refreshActivePlugins', () => {
  // 【補足】再読み込み後のプラグインが提供するサブエージェント（old-agent → new-agent）が反映されることを、
  // エージェントレジストリがある場合（レジストリの reload を使う）と無い場合（config.reloadAgents を使う）
  // の両方で確認する。レジストリがあるのに config.reloadAgents が呼ばれたら例外で失敗させている。
  it.each([true, false])(
    'reloads agent resources from refreshed plugins (registry present: %s)',
    async (hasRegistry) => {
      let pluginAgents = ['old-agent'];
      let visibleAgents = ['old-agent'];
      const reloadAgents = async () => {
        visibleAgents = [...pluginAgents];
      };
      const config = {
        getEnabledPlugins: () => [],
        reloadPlugins: async () => {
          pluginAgents = ['new-agent'];
          return { enabled: [], errors: [] };
        },
        getMcpClientManager: () => undefined,
        getHookSystem: () => undefined,
        getAgentRegistry: () =>
          hasRegistry ? { reload: reloadAgents } : undefined,
        reloadAgents: hasRegistry
          ? async () => {
              throw new Error('Existing registry must own the reload');
            }
          : reloadAgents,
      } as unknown as Config;

      await refreshActivePlugins({ config, reason: 'sync-install' });

      expect(visibleAgents).toEqual(['new-agent']);
    },
  );
});

// 【補足】reloadPlugins の振る舞いだけ差し替えられる、最小構成の Config 偽物を作るヘルパー。
function configWithReload(
  reload: () => Promise<{ enabled: unknown[]; errors: unknown[] }>,
): Config {
  return {
    getEnabledPlugins: () => [],
    reloadPlugins: reload,
    getMcpClientManager: () => undefined,
    getHookSystem: () => undefined,
    getAgentRegistry: () => undefined,
    reloadAgents: async () => {},
    reloadSkills: async () => {},
  } as unknown as Config;
}

type PluginStub = {
  name: string;
  path: string;
  source: string;
  mcpServers: Record<string, unknown>;
};

// 【補足】再読み込み前後の有効プラグイン一覧と、MCP クライアント管理（startPlugin/stopPlugin）を
// 差し替えられる Config 偽物を作るヘルパー。MCP サーバーの差分起動/停止の検証に使う。
function pluginConfig(
  oldPlugins: PluginStub[],
  reloadedPlugins: PluginStub[],
  mcp: { startPlugin: ReturnType<typeof vi.fn>; stopPlugin: ReturnType<typeof vi.fn> },
): Config {
  return {
    getEnabledPlugins: () => oldPlugins,
    reloadPlugins: async () => ({ enabled: reloadedPlugins, errors: [] }),
    getMcpClientManager: () => mcp,
    getHookSystem: () => undefined,
    getAgentRegistry: () => undefined,
    reloadAgents: async () => {},
    reloadSkills: async () => {},
  } as unknown as Config;
}

// 【補足】describe 名「MCP 刷新」= MCP の更新処理。プラグインが持つ MCP サーバーの扱いを検証する。
describe('refreshActivePlugins MCP 刷新', () => {
  // 【補足】startPlugin は永遠に解決しない Promise を返すが、refreshActivePlugins は完了する。
  // MCP サーバーへの接続を待たずに（waitForConnections: false）戻ることで、遅いサーバーがあっても
  // 再読み込み操作全体がブロックされないことを確認する。
  it('does not wait for plugin MCP connections', async () => {
    const startPlugin = vi.fn(() => new Promise<void>(() => {}));
    const stopPlugin = vi.fn(async () => {});
    const plugin: PluginStub = {
      name: 'slow',
      path: '/plugins/slow',
      source: 'market',
      mcpServers: { slow: { command: 'npx' } },
    };

    await expect(
      refreshActivePlugins({
        config: pluginConfig([], [plugin], { startPlugin, stopPlugin }),
        reason: 'sync-install',
      }),
    ).resolves.toBeDefined();

    expect(startPlugin).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'slow' }),
      { waitForConnections: false },
    );
  });

  // 【補足】mcpServers のキー順序が変わっただけ（中身は同じ）なら停止も再起動もしない。
  // 本体はキー順に依存しない比較（json-stable-stringify）で差分を判定している。
  it('does not restart a plugin whose MCP config is unchanged but reordered', async () => {
    const startPlugin = vi.fn(async () => {});
    const stopPlugin = vi.fn(async () => {});
    const oldPlugin: PluginStub = {
      name: 'stable',
      path: '/plugins/stable',
      source: 'market',
      mcpServers: {
        alpha: { command: 'node', args: ['a.js'] },
        beta: { command: 'node', args: ['b.js'] },
      },
    };
    const reloaded: PluginStub = {
      ...oldPlugin,
      mcpServers: {
        beta: { command: 'node', args: ['b.js'] },
        alpha: { command: 'node', args: ['a.js'] },
      },
    };

    await refreshActivePlugins({
      config: pluginConfig([oldPlugin], [reloaded], {
        startPlugin,
        stopPlugin,
      }),
      reason: 'reload-command',
    });

    expect(startPlugin).not.toHaveBeenCalled();
    expect(stopPlugin).not.toHaveBeenCalled();
  });
});

// 【補足】describe 名「去重作用域」= 重複実行防止（dedup）の適用範囲。
// 同時に呼ばれた再読み込みを 1 回にまとめる仕組みが、Config（セッション）単位で効くことを検証する。
describe('refreshActivePlugins 去重作用域', () => {
  // 【補足】テスト名の意味:「同一 Config への同時の再読み込みは 1 回の実行を共有する」。
  // gate（手動で解決する Promise）で reload を止めておき、その間に 2 回呼ぶ。reload は 1 回だけ実行され、
  // 2 つの呼び出しは同じ結果オブジェクトを受け取る。`let release!:` の `!` は「後で必ず代入される」
  // とコンパイラに伝える確定代入アサーション。
  it('同一 Config 的并发刷新共享一次执行', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reload = vi.fn(async () => {
      await gate;
      return { enabled: [], errors: [] };
    });
    const config = configWithReload(reload);

    const both = Promise.all([
      refreshActivePlugins({ config, reason: 'reload-command' }),
      refreshActivePlugins({ config, reason: 'reload-command' }),
    ]);
    release();
    const [first, second] = await both;

    expect(reload).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
  });

  // 【補足】テスト名の意味:「異なる Config の同時再読み込みはそれぞれ実行され、互いの結果を横取りしない」。
  it('不同 Config 的并发刷新各自执行，互不吞结果', async () => {
    // 回归模块级单槽去重：会话 B 曾直接拿到会话 A 的 promise——B 的 Config 一次都没
    // 重载，回包却是成功 + A 的插件清单。
    // （日本語訳）モジュール全体で 1 枠だけ持つ重複排除だった頃の回帰テスト: セッション B が
    // セッション A の Promise をそのまま受け取ってしまい、B の Config は一度も再読み込みされないのに、
    // 応答は「成功 + A のプラグイン一覧」になっていた。
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reloadA = vi.fn(async () => {
      await gate;
      return { enabled: [{ name: 'a' }], errors: [] };
    });
    const reloadB = vi.fn(async () => {
      await gate;
      return { enabled: [{ name: 'b' }], errors: [] };
    });
    const configA = configWithReload(reloadA);
    const configB = configWithReload(reloadB);

    const both = Promise.all([
      refreshActivePlugins({ config: configA, reason: 'reload-command' }),
      refreshActivePlugins({ config: configB, reason: 'reload-command' }),
    ]);
    release();
    const [resultA, resultB] = await both;

    expect(reloadA).toHaveBeenCalledTimes(1);
    expect(reloadB).toHaveBeenCalledTimes(1);
    expect(resultA.enabled.map((p) => p.name)).toEqual(['a']);
    expect(resultB.enabled.map((p) => p.name)).toEqual(['b']);
  });

  // 【補足】テスト名の意味:「実行中の再読み込みが完了した後は、同じ Config で再度再読み込みできる」。
  // 重複排除用の記録が完了後に解除されないと、2 回目が古い結果を返してしまう。
  it('在途刷新结算后同 Config 可再次刷新', async () => {
    const reload = vi.fn(async () => ({ enabled: [], errors: [] }));
    const config = configWithReload(reload);
    await refreshActivePlugins({ config, reason: 'sync-install' });
    await refreshActivePlugins({ config, reason: 'sync-install' });
    expect(reload).toHaveBeenCalledTimes(2);
  });
});

// 【補足】再読み込みが失敗した場合、例外は呼び出し元へそのまま投げ直し（握りつぶさない）、
// さらにそのセッション宛てに HookDiagnosticsChanged イベント（failed: true）を通知して UI が診断表示できるようにする。
// finally でイベント購読を解除し、他のテストに影響を残さない。
it('reports plugin refresh failure to the owning session without swallowing it', async () => {
  const error = new Error('read failed');
  const config = configWithReload(async () => {
    throw error;
  });
  config.getSessionId = () => 'failed-refresh-session';
  const listener = vi.fn();
  const unsubscribe = coreEvents.onSessionEvent(
    CoreEvent.HookDiagnosticsChanged,
    'failed-refresh-session',
    listener,
  );
  try {
    await expect(
      refreshActivePlugins({ config, reason: 'reload-command' }),
    ).rejects.toBe(error);
    expect(listener).toHaveBeenCalledWith({
      sessionId: 'failed-refresh-session',
      failed: true,
    });
  } finally {
    unsubscribe();
  }
});
