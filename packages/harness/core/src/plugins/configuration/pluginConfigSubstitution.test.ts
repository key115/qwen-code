/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { describe, it, expect } from 'vitest';
import {
  applyPluginConfigsToMcpServers,
  applyPluginConfigsToPlugins,
  applyPluginVariablesToMcpServers,
  getPluginConfigKey,
  type PluginConfigsRoot,
} from './pluginConfigSubstitution.js';
import type { LoadedPlugin } from '../types.js';
import type { MCPServerConfig } from '../../config/config.js';

// 【補足】このファイルの役割: pluginConfigSubstitution.ts の単体テスト。
// プラグインが同梱する MCP サーバー設定（command / args / env / url / httpUrl / headers）に書かれた
// プレースホルダーが正しく置換されるかを検証する:
//   - `${user_config.KEY}` → ユーザーが settings.pluginConfigs に書いた値
//   - `${QWEN_PLUGIN_ROOT}`（互換名 `${CLAUDE_PLUGIN_ROOT}`）→ プラグインのインストール先パス
// 本番では plugins/management/sessionPluginRuntime.ts が MCP サーバー起動前に applyPluginConfigsToPlugins() を呼ぶ。
// 置換関数は plugin.mcpServers をその場で書き換える（戻り値ではなく引数のオブジェクトを変更する）ので、
// テストは呼び出し後に plugin.mcpServers を検査している。
// 冒頭の eslint-disable は、テストで `as any` を使って任意のフィールドを読むために lint の禁止を解除している。

// 【補足】テスト用の LoadedPlugin を作る。source が 'local' / 'flag' / 'builtin' 以外ならマーケットプレイス名とみなされる。
// path は '/fake/<name>' 固定なので、${QWEN_PLUGIN_ROOT} はこのパスに置換される。

function makePlugin(
  name: string,
  source: string,
  mcpServers?: Record<string, Partial<MCPServerConfig>>,
): LoadedPlugin {
  return {
    name,
    source,
    path: `/fake/${name}`,
    repository: source,
    enabled: true,
    manifest: { name, version: '1.0.0' },
    mcpServers: mcpServers as Record<string, MCPServerConfig> | undefined,
  } as unknown as LoadedPlugin;
}

describe('pluginConfigSubstitution', () => {
  // 【補足】settings.pluginConfigs を引くときのキーの決め方。ローカル系はプラグイン名そのまま、
  // マーケットプレイス由来は「名前@マーケットプレイス名」になる。
  describe('getPluginConfigKey', () => {
    it('returns bare name for local plugins', () => {
      const plugin = makePlugin('my-plugin', 'local');
      expect(getPluginConfigKey(plugin)).toBe('my-plugin');
    });

    it('returns bare name for flag plugins', () => {
      const plugin = makePlugin('my-plugin', 'flag');
      expect(getPluginConfigKey(plugin)).toBe('my-plugin');
    });

    it('returns bare name for builtin plugins', () => {
      const plugin = makePlugin('my-plugin', 'builtin');
      expect(getPluginConfigKey(plugin)).toBe('my-plugin');
    });

    it('returns name@marketplace for marketplace plugins', () => {
      const plugin = makePlugin('my-plugin', 'my-marketplace');
      expect(getPluginConfigKey(plugin)).toBe('my-plugin@my-marketplace');
    });
  });

  // 【補足】1 つのプラグインの MCP サーバー設定に `${user_config.*}` を適用する処理の検証。
  // 設定の形: { <プラグインキー>: { mcpServers: { <サーバー名>: { <KEY>: 値 } } } }
  describe('applyPluginConfigsToMcpServers', () => {
    it('is a no-op when plugin has no mcpServers', () => {
      const plugin = makePlugin('p', 'local');
      const configs: PluginConfigsRoot = {
        p: { mcpServers: { srv: { TOKEN: 'abc' } } },
      };
      applyPluginConfigsToMcpServers(plugin, configs);
      expect(plugin.mcpServers).toBeUndefined();
    });

    it('is a no-op when pluginConfigs is undefined', () => {
      const plugin = makePlugin('p', 'local', {
        srv: { command: '${user_config.CMD}' } as Partial<MCPServerConfig>,
      });
      applyPluginConfigsToMcpServers(plugin, undefined);
      expect((plugin.mcpServers!['srv'] as any).command).toBe(
        '${user_config.CMD}',
      );
    });

    it('is a no-op when no matching config entry exists', () => {
      const plugin = makePlugin('p', 'local', {
        srv: { command: '${user_config.CMD}' } as Partial<MCPServerConfig>,
      });
      const configs: PluginConfigsRoot = {
        'other-plugin': { mcpServers: { srv: { CMD: 'run' } } },
      };
      applyPluginConfigsToMcpServers(plugin, configs);
      expect((plugin.mcpServers!['srv'] as any).command).toBe(
        '${user_config.CMD}',
      );
    });

    it('substitutes ${user_config.*} in command field', () => {
      const plugin = makePlugin('p', 'local', {
        srv: { command: '${user_config.CMD}' } as Partial<MCPServerConfig>,
      });
      const configs: PluginConfigsRoot = {
        p: { mcpServers: { srv: { CMD: '/usr/bin/node' } } },
      };
      applyPluginConfigsToMcpServers(plugin, configs);
      expect((plugin.mcpServers!['srv'] as any).command).toBe('/usr/bin/node');
    });

    // 【補足】第 3 引数で追加の置換対象フィールド（hostEndpoint）を指定できること。
    // MCPServerConfig の型に無いフィールドなので Object.assign で付け、Reflect.get で読み出している。
    it('substitutes variables in hostEndpoint without renaming the field', () => {
      const plugin = makePlugin('p', 'local', {
        srv: Object.assign({ command: 'node' }, {
          hostEndpoint:
            'https://${user_config.HOST}/mcp/${user_config.CONNECTION}',
        }),
      });
      const configs: PluginConfigsRoot = {
        p: {
          mcpServers: {
            srv: { HOST: 'gateway.example', CONNECTION: 'one' },
          },
        },
      };

      applyPluginConfigsToMcpServers(plugin, configs, ['hostEndpoint']);

      expect(Reflect.get(plugin.mcpServers!['srv'], 'hostEndpoint')).toBe(
        'https://gateway.example/mcp/one',
      );
    });

    it('substitutes ${user_config.*} in args array', () => {
      const plugin = makePlugin('p', 'local', {
        srv: {
          command: 'node',
          args: ['--token', '${user_config.TOKEN}', '--verbose'],
        } as Partial<MCPServerConfig>,
      });
      const configs: PluginConfigsRoot = {
        p: { mcpServers: { srv: { TOKEN: 'secret123' } } },
      };
      applyPluginConfigsToMcpServers(plugin, configs);
      const srv = plugin.mcpServers!['srv'] as any;
      expect(srv.args).toEqual(['--token', 'secret123', '--verbose']);
    });

    it('substitutes ${user_config.*} in env values', () => {
      const plugin = makePlugin('p', 'local', {
        srv: {
          command: 'node',
          env: {
            API_KEY: '${user_config.KEY}',
            PATH: '/usr/bin',
          },
        } as Partial<MCPServerConfig>,
      });
      const configs: PluginConfigsRoot = {
        p: { mcpServers: { srv: { KEY: 'my-api-key' } } },
      };
      applyPluginConfigsToMcpServers(plugin, configs);
      const srv = plugin.mcpServers!['srv'] as any;
      expect(srv.env).toEqual({
        API_KEY: 'my-api-key',
        PATH: '/usr/bin',
      });
    });

    it('substitutes ${user_config.*} in url field', () => {
      const plugin = makePlugin('p', 'local', {
        srv: {
          url: 'https://${user_config.HOST}/api',
        } as Partial<MCPServerConfig>,
      });
      const configs: PluginConfigsRoot = {
        p: { mcpServers: { srv: { HOST: 'example.com' } } },
      };
      applyPluginConfigsToMcpServers(plugin, configs);
      expect((plugin.mcpServers!['srv'] as any).url).toBe(
        'https://example.com/api',
      );
    });

    it('substitutes ${user_config.*} in httpUrl field', () => {
      const plugin = makePlugin('p', 'local', {
        srv: {
          httpUrl: 'http://${user_config.HOST}:${user_config.PORT}/mcp',
        } as Partial<MCPServerConfig>,
      });
      const configs: PluginConfigsRoot = {
        p: { mcpServers: { srv: { HOST: 'localhost', PORT: 8080 } } },
      };
      applyPluginConfigsToMcpServers(plugin, configs);
      expect((plugin.mcpServers!['srv'] as any).httpUrl).toBe(
        'http://localhost:8080/mcp',
      );
    });

    it('substitutes ${user_config.*} in headers values', () => {
      const plugin = makePlugin('p', 'local', {
        srv: {
          url: 'https://api.example.com',
          headers: {
            Authorization: 'Bearer ${user_config.TOKEN}',
            'X-Custom': 'static-value',
          },
        } as Partial<MCPServerConfig>,
      });
      const configs: PluginConfigsRoot = {
        p: { mcpServers: { srv: { TOKEN: 'jwt-token-here' } } },
      };
      applyPluginConfigsToMcpServers(plugin, configs);
      const srv = plugin.mcpServers!['srv'] as any;
      expect(srv.headers).toEqual({
        Authorization: 'Bearer jwt-token-here',
        'X-Custom': 'static-value',
      });
    });

    // 【補足】設定値が配列のときは空白区切りで連結した 1 つの文字列として埋め込まれる（args の要素数は増えない）。
    it('joins array config values with spaces for substitution', () => {
      const plugin = makePlugin('p', 'local', {
        srv: {
          command: 'node',
          args: ['${user_config.FLAGS}'],
        } as Partial<MCPServerConfig>,
      });
      const configs: PluginConfigsRoot = {
        p: { mcpServers: { srv: { FLAGS: ['--verbose', '--debug'] } } },
      };
      applyPluginConfigsToMcpServers(plugin, configs);
      const srv = plugin.mcpServers!['srv'] as any;
      expect(srv.args).toEqual(['--verbose --debug']);
    });

    it('leaves original string when config key is missing (error tolerance)', () => {
      const plugin = makePlugin('p', 'local', {
        srv: {
          command: '${user_config.MISSING_KEY}',
        } as Partial<MCPServerConfig>,
      });
      const configs: PluginConfigsRoot = {
        p: { mcpServers: { srv: { OTHER: 'value' } } },
      };
      applyPluginConfigsToMcpServers(plugin, configs);
      // Should not crash, leaves original placeholder
      // 例外にならず、元のプレースホルダーがそのまま残ること
      expect((plugin.mcpServers!['srv'] as any).command).toBe(
        '${user_config.MISSING_KEY}',
      );
    });

    it('does not modify strings without ${user_config.*} placeholders', () => {
      const plugin = makePlugin('p', 'local', {
        srv: {
          command: '/usr/bin/node',
          args: ['server.js', '--port=3000'],
          env: { NODE_ENV: 'production' },
        } as Partial<MCPServerConfig>,
      });
      const configs: PluginConfigsRoot = {
        p: { mcpServers: { srv: { FOO: 'bar' } } },
      };
      applyPluginConfigsToMcpServers(plugin, configs);
      const srv = plugin.mcpServers!['srv'] as any;
      expect(srv.command).toBe('/usr/bin/node');
      expect(srv.args).toEqual(['server.js', '--port=3000']);
      expect(srv.env).toEqual({ NODE_ENV: 'production' });
    });

    // 【補足】マーケットプレイス由来のプラグインでも、正式キー（名前@マーケット）が無ければ名前だけのキーで探すこと。
    it('supports fallback lookup by bare name for marketplace plugins', () => {
      const plugin = makePlugin('my-plugin', 'my-marketplace', {
        srv: {
          command: '${user_config.CMD}',
        } as Partial<MCPServerConfig>,
      });
      // Config is keyed by bare name (not canonical "my-plugin@my-marketplace")
      // 設定のキーはプラグイン名だけ（正式な "my-plugin@my-marketplace" ではない）
      const configs: PluginConfigsRoot = {
        'my-plugin': { mcpServers: { srv: { CMD: '/opt/bin/tool' } } },
      };
      applyPluginConfigsToMcpServers(plugin, configs);
      expect((plugin.mcpServers!['srv'] as any).command).toBe('/opt/bin/tool');
    });

    // 【補足】両方のキーがある場合は正式キーの値を優先すること。
    it('prefers canonical key over bare name fallback', () => {
      const plugin = makePlugin('my-plugin', 'my-marketplace', {
        srv: {
          command: '${user_config.CMD}',
        } as Partial<MCPServerConfig>,
      });
      const configs: PluginConfigsRoot = {
        'my-plugin@my-marketplace': {
          mcpServers: { srv: { CMD: '/canonical/path' } },
        },
        'my-plugin': {
          mcpServers: { srv: { CMD: '/fallback/path' } },
        },
      };
      applyPluginConfigsToMcpServers(plugin, configs);
      expect((plugin.mcpServers!['srv'] as any).command).toBe(
        '/canonical/path',
      );
    });

    it('handles multiple servers independently', () => {
      const plugin = makePlugin('p', 'local', {
        srv1: {
          command: '${user_config.CMD1}',
        } as Partial<MCPServerConfig>,
        srv2: {
          command: '${user_config.CMD2}',
        } as Partial<MCPServerConfig>,
      });
      const configs: PluginConfigsRoot = {
        p: {
          mcpServers: {
            srv1: { CMD1: 'binary1' },
            srv2: { CMD2: 'binary2' },
          },
        },
      };
      applyPluginConfigsToMcpServers(plugin, configs);
      expect((plugin.mcpServers!['srv1'] as any).command).toBe('binary1');
      expect((plugin.mcpServers!['srv2'] as any).command).toBe('binary2');
    });
  });

  // 【補足】プラグイン一覧全体に置換を適用する入口関数（本番で呼ばれるのはこれ）の検証。
  describe('applyPluginConfigsToPlugins', () => {
    it('is a no-op when pluginConfigs is undefined', () => {
      const plugin = makePlugin('p', 'local', {
        srv: { command: '${user_config.X}' } as Partial<MCPServerConfig>,
      });
      applyPluginConfigsToPlugins([plugin], undefined);
      expect((plugin.mcpServers!['srv'] as any).command).toBe(
        '${user_config.X}',
      );
    });

    it('applies substitution to all plugins in the list', () => {
      const p1 = makePlugin('p1', 'local', {
        srv: { command: '${user_config.CMD}' } as Partial<MCPServerConfig>,
      });
      const p2 = makePlugin('p2', 'local', {
        srv: { url: '${user_config.URL}' } as Partial<MCPServerConfig>,
      });
      const configs: PluginConfigsRoot = {
        p1: { mcpServers: { srv: { CMD: '/bin/tool' } } },
        p2: { mcpServers: { srv: { URL: 'https://api.test' } } },
      };
      applyPluginConfigsToPlugins([p1, p2], configs);
      expect((p1.mcpServers!['srv'] as any).command).toBe('/bin/tool');
      expect((p2.mcpServers!['srv'] as any).url).toBe('https://api.test');
    });

    it('substitutes plugin path vars even when pluginConfigs is undefined', () => {
      const plugin = makePlugin('p', 'local', {
        srv: {
          command: '${QWEN_PLUGIN_ROOT}/server.js',
        } as Partial<MCPServerConfig>,
      });
      // No pluginConfigs at all — user_config substitution is skipped, but
      // plugin path variables must still be resolved (regression guard).
      //
      // 日本語
      // pluginConfigs がまったく無い場合 — user_config の置換は省略されるが、
      // プラグインパス変数は必ず解決されなければならない（回帰防止）。
      applyPluginConfigsToPlugins([plugin], undefined);
      expect((plugin.mcpServers!['srv'] as any).command).toBe(
        '/fake/p/server.js',
      );
    });
  });

  // 【補足】プラグインパス変数（${QWEN_PLUGIN_ROOT} 等）だけを置換する処理の検証。
  // 全ての文字列フィールド（command/args/env/url/httpUrl/headers）が対象であること、
  // Claude Code 向けプラグインとの互換のため ${CLAUDE_PLUGIN_ROOT} も同じく置換されることを確認する。
  describe('applyPluginVariablesToMcpServers', () => {
    it('is a no-op when plugin has no mcpServers', () => {
      const plugin = makePlugin('p', 'local');
      applyPluginVariablesToMcpServers(plugin);
      expect(plugin.mcpServers).toBeUndefined();
    });

    it('substitutes ${QWEN_PLUGIN_ROOT} across all string fields', () => {
      const plugin = makePlugin('p', 'local', {
        srv: {
          command: '${QWEN_PLUGIN_ROOT}/bin/server',
          args: ['--config', '${QWEN_PLUGIN_ROOT}/cfg.json'],
          env: { ROOT: '${QWEN_PLUGIN_ROOT}', STATIC: 'x' },
          url: 'file://${QWEN_PLUGIN_ROOT}/sock',
          httpUrl: 'http://localhost/${QWEN_PLUGIN_ROOT}',
          headers: { 'X-Root': '${QWEN_PLUGIN_ROOT}', 'X-Static': 'y' },
        } as Partial<MCPServerConfig>,
      });
      applyPluginVariablesToMcpServers(plugin);
      const srv = plugin.mcpServers!['srv'] as any;
      expect(srv.command).toBe('/fake/p/bin/server');
      expect(srv.args).toEqual(['--config', '/fake/p/cfg.json']);
      expect(srv.env).toEqual({ ROOT: '/fake/p', STATIC: 'x' });
      expect(srv.url).toBe('file:///fake/p/sock');
      expect(srv.httpUrl).toBe('http://localhost//fake/p');
      expect(srv.headers).toEqual({ 'X-Root': '/fake/p', 'X-Static': 'y' });
    });

    it('substitutes ${CLAUDE_PLUGIN_ROOT} alias for upstream plugins', () => {
      const plugin = makePlugin('p', 'local', {
        srv: {
          command: '${CLAUDE_PLUGIN_ROOT}/server.js',
        } as Partial<MCPServerConfig>,
      });
      applyPluginVariablesToMcpServers(plugin);
      expect((plugin.mcpServers!['srv'] as any).command).toBe(
        '/fake/p/server.js',
      );
    });
  });
});
