/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { McpPluginOwner } from './mcpServerConfig.js';
import { pluginMcpRegistrations } from './pluginMcpRegistrations.js';

// 【補足】このファイルの役割: ./pluginMcpRegistrations.ts を検証する。プラグインが宣言した
// MCP サーバーを、プロセス共有の MCP プール（McpManager）用の登録情報に変換する処理。
// 同じ設定なら常に同じプールキー（＝接続を共有）、設定やディレクトリが違えば別キーになること、
// 相対 cwd をプラグインディレクトリ基準で解決することなどを確認する。

// 【補足】プラグイン所有者（McpPluginOwner）のテスト用既定値。overrides で一部を差し替える。
const owner = (overrides: Partial<McpPluginOwner> = {}): McpPluginOwner => ({
  id: 'linear@market',
  name: 'linear',
  path: '/plugins/linear',
  mcpServers: { linear: { url: 'https://mcp.linear.app/mcp', headers: { a: '1', b: '2' } } },
  ...overrides,
});

// 【補足】先頭サーバーのプールキーを取り出すヘルパー。
const keyOf = (o: McpPluginOwner, rootsDir = '/fallback') =>
  pluginMcpRegistrations(o, rootsDir)[0].key;

describe('pluginMcpRegistrations', () => {
  // 【補足】各サーバー設定に plugin 情報を付与し、source は `plugin:<id>~<設定ハッシュ 8 桁>`、
  // rootsDir（MCP の roots として公開するディレクトリ）はプラグインディレクトリになること。
  it('stamps the plugin onto each server and roots it at the plugin directory', () => {
    expect(pluginMcpRegistrations(owner(), '/fallback')).toEqual([
      {
        key: {
          source: expect.stringMatching(/^plugin:linear@market~[0-9a-f]{8}$/),
          name: 'linear',
        },
        config: {
          url: 'https://mcp.linear.app/mcp',
          headers: { a: '1', b: '2' },
          plugin: { name: 'linear', path: '/plugins/linear', id: 'linear@market' },
        },
        rootsDir: '/plugins/linear',
      },
    ]);
  });

  // 【補足】プロパティの並び順が違っても同じキー（安定したシリアライズでハッシュしているため）。
  it('gives the same config the same key, whatever the property order', () => {
    const reordered = owner({
      mcpServers: { linear: { headers: { b: '2', a: '1' }, url: 'https://mcp.linear.app/mcp' } },
    });

    expect(keyOf(reordered)).toEqual(keyOf(owner()));
  });

  // 【補足】scope は実行時だけの情報なので、キー計算から除外する（プール側の扱いと合わせる）。
  it('ignores the runtime-only scope, as the pool does', () => {
    const scoped = owner({
      mcpServers: {
        linear: { url: 'https://mcp.linear.app/mcp', headers: { a: '1', b: '2' }, scope: 'user' },
      },
    });

    expect(keyOf(scoped)).toEqual(keyOf(owner()));
  });

  // 【補足】絶対パスの cwd はそのまま、相対パスはプラグインディレクトリ基準で解決する。
  it('resolves a relative cwd against the plugin directory', () => {
    const [absolute, relative] = pluginMcpRegistrations(
      owner({
        mcpServers: {
          absolute: { command: 'node', cwd: '/work' },
          relative: { command: 'node', cwd: 'work' },
        },
      }),
      '/fallback',
    );

    expect(absolute.config.cwd).toBe('/work');
    expect(relative.config.cwd).toBe('/plugins/linear/work');
  });

  // 【補足】設置場所や設定が違えば別キー。他人の接続を勝手に再利用・再接続しないため。
  it('gives another config or another directory its own key', () => {
    const base = keyOf(owner());

    expect(keyOf(owner({ path: '/repo/.qoder/plugins/linear' }))).not.toEqual(base);
    expect(
      keyOf(owner({ mcpServers: { linear: { url: 'https://other.example/mcp' } } })),
    ).not.toEqual(base);
  });

  // 【補足】プラグインにパスが無い場合は、第 2 引数の既定ディレクトリを rootsDir にする。
  it('roots a server at the default directory when the plugin has no path', () => {
    const [registration] = pluginMcpRegistrations(owner({ path: undefined as never }), '/cwd');

    expect(registration.rootsDir).toBe('/cwd');
  });

  it('is empty for a plugin without MCP servers', () => {
    expect(pluginMcpRegistrations(owner({ mcpServers: undefined }), '/cwd')).toEqual([]);
  });
});
