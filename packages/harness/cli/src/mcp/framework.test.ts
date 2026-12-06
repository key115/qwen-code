/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  pluginMcpRegistrations,
  type LoadedPlugin,
} from '@qwen-code/core';
import type { LoadedSettings } from '../config/settings.js';
import {
  collectDaemonUserMcpRegistrations,
  collectUserMcpRegistrations,
  collectUserPluginMcpRegistrations,
  userMcpServerKey,
} from './framework.js';

// 【補足】このファイルの役割: mcp/framework.ts の「プロセス全体で共有する MCP 接続プール」に
// 常時接続しておくユーザー単位サーバーの収集関数をテストする。
//   - collectUserMcpRegistrations: ユーザー設定（~/.qwen/settings.json）の mcpServers から登録情報を作る
//   - collectUserPluginMcpRegistrations: ユーザー単位で有効なプラグインが持つ MCP サーバーを登録情報にする
//   - collectDaemonUserMcpRegistrations: 上の 2 つを合わせたもの（デーモンのプール同期 poolSync.ts が使う）
// 重要なのは「セッションが同じサーバーを登録するときと同じキーになる」こと。キーが一致しないと
// プールの接続が共有されず、同じ MCP サーバーが二重に起動されてしまう。

// 【補足】プラグイン読み込み結果をテストごとに切り替えるための共有状態（vi.hoisted でモックより先に作る）。
// plugins に返したいプラグイン一覧、error に設定すると loadUserPlugins が例外を投げる。
// 【注意: 実装との差異】このモックは '../services/plugins/pluginManager.js' を対象にしているが、
// 現在の framework.ts は createCorePluginManager を '@qwen-code/core/plugin-management' から import しており、
// 対象パスのファイルも存在しない。そのためモックは効かず、手元で実行するとプラグイン関連の
// 3 テストが失敗した（プラグインが読み込まれない）。モック対象の更新が必要と思われる。
const pluginLoad = vi.hoisted(() => ({
  plugins: [] as unknown[],
  error: undefined as Error | undefined,
}));
vi.mock('../services/plugins/pluginManager.js', () => ({
  createCorePluginManager: () => ({
    loadUserPlugins: async () => {
      if (pluginLoad.error) throw pluginLoad.error;
      return { plugins: pluginLoad.plugins, errors: [] };
    },
  }),
}));

// 【補足】テスト用の最小限の LoadedSettings を作るヘルパー。user スコープと merged（全スコープ合成後）の
// 両方に同じ mcpServers を入れ、pluginConfigs（プラグインごとの設定値）は指定時だけ merged に追加する。
// `as unknown as LoadedSettings` は、一部のプロパティしか持たないオブジェクトを型チェックを迂回して渡すための二段キャスト。
function userSettings(
  mcpServers: Record<string, unknown> = {},
  pluginConfigs?: Record<string, unknown>,
): LoadedSettings {
  return {
    user: { settings: { mcpServers } },
    merged: { mcpServers, ...(pluginConfigs ? { pluginConfigs } : {}) },
  } as unknown as LoadedSettings;
}

// 【補足】マーケットプレイス（'market'）から入れた LoadedPlugin のダミーを作る。
// mcpServers を持たないプラグイン（スキルだけ提供する等）も作れるよう、undefined ならプロパティ自体を省く。
function plugin(
  name: string,
  mcpServers: Record<string, unknown> | undefined,
  enabled = true,
): LoadedPlugin {
  return {
    name,
    path: `/plugins/${name}`,
    source: 'market',
    repository: 'market',
    enabled,
    manifest: { name },
    ...(mcpServers ? { mcpServers } : {}),
  } as unknown as LoadedPlugin;
}

describe('collectUserMcpRegistrations', () => {
  // 【補足】disabled: true のサーバーだけ除外され、disabled: false や未指定は登録されることを確認。
  // 無効なサーバーまで常時接続すると、使われない子プロセスやソケットを無駄に抱えるため。
  // キーの name は設定ファイル上のサーバー名そのものになる。
  it('keeps enabled user servers warm and skips disabled ones', () => {
    const settings = {
      user: {
        settings: {
          mcpServers: {
            github: { url: 'https://example.com/github' },
            off: { command: 'node', disabled: true },
            explicit: { command: 'node', disabled: false },
          },
        },
      },
    } as unknown as LoadedSettings;

    const registrations = collectUserMcpRegistrations(settings);

    expect(registrations.map((r) => r.key)).toEqual([
      userMcpServerKey('github'),
      userMcpServerKey('explicit'),
    ]);
    expect(registrations.map((r) => r.key.name)).toEqual([
      'github',
      'explicit',
    ]);
  });
});

describe('collectUserPluginMcpRegistrations', () => {
  // 【補足】有効で mcpServers を持つプラグイン（linear）だけが登録され、無効なもの（off）と
  // MCP サーバーを持たないもの（skills-only）は除外されることを確認する。
  // source は 'plugin:<名前>@<マーケット>~<設定のハッシュ 8 桁>' 形式で、設定が違えば別キーになる。
  // config にはどのプラグイン由来かを示す plugin 情報が付き、rootsDir はプラグインのディレクトリ。
  it('registers enabled user plugins the way a session starts them', async () => {
    pluginLoad.error = undefined;
    pluginLoad.plugins = [
      plugin('linear', { linear: { url: 'https://mcp.linear.app/mcp' } }),
      plugin('off', { off: { command: 'node' } }, false),
      plugin('skills-only', undefined),
    ];

    const registrations = await collectUserPluginMcpRegistrations(userSettings());

    expect(registrations).toEqual([
      {
        key: {
          source: expect.stringMatching(/^plugin:linear@market~[0-9a-f]{8}$/),
          name: 'linear',
        },
        config: {
          url: 'https://mcp.linear.app/mcp',
          plugin: { name: 'linear', path: '/plugins/linear', id: 'linear@market' },
        },
        rootsDir: '/plugins/linear',
      },
    ]);
    // The same key a session registers for this plugin.
    // セッションがこのプラグインを登録するときと同じキー。
    // 【補足】セッション側が使う core の pluginMcpRegistrations() で作ったキーと比較する。
    // 第 2 引数（'/elsewhere'）の作業ディレクトリが違ってもキーは同じ＝プールを共有できる、という意味も含む。
    expect(registrations[0].key).toEqual(
      pluginMcpRegistrations(
        {
          id: 'linear@market',
          name: 'linear',
          path: '/plugins/linear',
          mcpServers: { linear: { url: 'https://mcp.linear.app/mcp' } },
        },
        '/elsewhere',
      )[0].key,
    );
  });
});

describe('collectDaemonUserMcpRegistrations', () => {
  // 【補足】デーモン用は「ユーザー設定のサーバー → プラグインのサーバー」の順で連結した一覧を返す。
  it('combines user settings servers with user plugin servers', async () => {
    pluginLoad.error = undefined;
    pluginLoad.plugins = [plugin('linear', { linear: { url: 'https://x' } })];

    const registrations = await collectDaemonUserMcpRegistrations(
      userSettings({ github: { url: 'https://github' } }),
    );

    expect(registrations?.map((r) => r.key)).toEqual([
      userMcpServerKey('github'),
      {
        source: expect.stringMatching(/^plugin:linear@market~/),
        name: 'linear',
      },
    ]);
  });

  // 【補足】プラグインの読み込みに失敗したら（例: installed_plugins.json の破損）、空配列ではなく
  // undefined を返す。空配列だと「サーバーが 0 件になった」と解釈されてプール上の接続を
  // 全部切断しかねないので、undefined で「今回は同期をスキップせよ」と区別して伝える。
  it('is undefined when plugins cannot be loaded, so a sync can be skipped', async () => {
    pluginLoad.error = new Error('installed_plugins.json is corrupt');

    await expect(
      collectDaemonUserMcpRegistrations(userSettings({ github: { url: 'x' } })),
    ).resolves.toBeUndefined();
  });
});
