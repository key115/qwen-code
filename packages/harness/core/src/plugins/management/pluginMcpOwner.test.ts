/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pluginMcpOwner.ts の toMcpPluginOwner()（LoadedPlugin から MCP サーバー登録用の
// 最小限の所有者情報 McpPluginOwner を取り出す変換）のテスト。
import { describe, expect, it } from 'vitest';
import type { LoadedPlugin } from '../types.js';
import { getLoadedPluginId } from './pluginDependencies.js';
import { toMcpPluginOwner } from './pluginMcpOwner.js';

// 【補足】MCP サーバーを 1 つ宣言した最小構成のテスト用プラグインを作る（overrides で一部を上書き可能）。
function plugin(overrides: Partial<LoadedPlugin> = {}): LoadedPlugin {
  return {
    name: 'demo',
    source: 'market',
    path: '/plugins/demo',
    mcpServers: { first: { url: 'https://mcp.example.com/mcp' } },
    ...overrides,
  } as LoadedPlugin;
}

describe('toMcpPluginOwner', () => {
  // 【補足】名前・パス・宣言された MCP サーバー・プラグイン ID（getLoadedPluginId と同じ規則）だけを持つ
  // オブジェクトに変換されること。toEqual なので余分なプロパティが含まれないことも確認している。
  it('projects the loader identity and the declared servers', () => {
    const loaded = plugin();

    expect(toMcpPluginOwner(loaded)).toEqual({
      name: 'demo',
      path: '/plugins/demo',
      mcpServers: { first: { url: 'https://mcp.example.com/mcp' } },
      id: getLoadedPluginId(loaded),
    });
  });

  // 【補足】MCP サーバーを持たないプラグインでも例外にならず、mcpServers が undefined の所有者情報になる。
  it('keeps a plugin without MCP servers valid for an owner', () => {
    const loaded = plugin({ mcpServers: undefined });

    expect(toMcpPluginOwner(loaded).mcpServers).toBeUndefined();
  });
});
