/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import type { LoadedPlugin, PluginError } from '../types.js';
import type { InstalledPluginsState } from './installedPluginsManager.js';
import { buildPluginRuntimeItems } from './pluginRuntimeState.js';

// 【補足】このファイルの役割: pluginRuntimeState.ts の buildPluginRuntimeItems()（プラグイン管理 UI に
// 表示する行データを組み立てる純粋関数）を検証する。入力は
//   - installedState: ディスク上のインストール記録（スコープ user/project/local/managed ごとの記録）
//   - runtimePlugins: 現セッションで実際にロード済みのプラグイン
//   - enabledPlugins: 設定上の有効/無効
//   - pluginErrors: ロード時のエラー
// で、出力は 'plugin'（ロード済み）/'pending-plugin'（記録はあるが未ロード）/'mcp-server'/
// 'failed-plugin' の行の配列。主な検証観点:
// 1. スコープの優先順位 local > project > user。下位は shadowed（隠された）行として後ろに並ぶ
// 2. project/local の記録は、現在の作業ディレクトリ（cwd）が該当プロジェクト配下の場合だけ有効
// 3. needsReload（設定と実行状態の不一致）や pendingRemoval（記録が消えた）の判定
// 4. 製品側の除外・外部管理（managed）プラグイン・ブロック対象マーケットプレイスの非表示

// 【補足】ロード済みプラグインの偽データを作る。ID は「name@source」になる。
function createRuntimePlugin(name: string, source: string): LoadedPlugin {
  return {
    name,
    source,
    repository: source,
    path: `/plugins/${name}`,
    enabled: true,
    manifest: { name, version: '1.0.0' },
  } as LoadedPlugin;
}

function createState(
  plugins: InstalledPluginsState['plugins'],
): InstalledPluginsState {
  return { version: 2, plugins };
}

// 【補足】企業などが外部管理する managed スコープのインストール記録を作る。
// userVisible=false にするとユーザーに見せない記録になる。`as const` で 'managed' をリテラル型に固定している。
function createManagedInstallation(orgId: string, userVisible = true) {
  return {
    scope: 'managed' as const,
    installPath: `/plugins/${orgId}`,
    orgId,
    userVisible,
    userCanDisable: userVisible,
  };
}

// 【補足】既定値（空の入力・cwd='/workspace/project'）に、テストごとの差分 overrides を上書きして呼ぶヘルパー。
// `Partial<Parameters<typeof f>[0]>` は「関数 f の第 1 引数の型の、全プロパティを省略可能にした型」。
function build(
  overrides: Partial<Parameters<typeof buildPluginRuntimeItems>[0]> = {},
) {
  return buildPluginRuntimeItems({
    runtimePlugins: [],
    pluginErrors: [],
    enabledPlugins: {},
    installedState: createState({}),
    cwd: '/workspace/project',
    ...overrides,
  });
}

describe('buildPluginRuntimeItems', () => {
  const cwd = resolve('/workspace/当前项目 with spaces');
  const otherProject = resolve('/workspace/other');
  const pluginId = 'presentation@local';
  // 【補足】共通の記録: user スコープ、他プロジェクトの local と project、現プロジェクト（cwd）の project。
  // cwd に日本語・空白を含めて、パス比較が文字種に左右されないことも兼ねて確認している。
  const installations: InstalledPluginsState['plugins'][string] = [
    { scope: 'user', installPath: '/plugins/presentation' },
    {
      scope: 'local',
      projectPath: otherProject,
      installPath: '/plugins/presentation',
    },
    {
      scope: 'project',
      projectPath: otherProject,
      installPath: '/plugins/presentation',
    },
    {
      scope: 'project',
      projectPath: cwd,
      installPath: '/plugins/presentation',
    },
  ];

  // 【補足】記録の並び順を 3 通りに変えても、結果は「現プロジェクトの project 行（先頭）＋
  // user の shadowed 行」になる（他プロジェクトの記録は出ない）。順序に依存しない判定であることの確認。
  // 最後の toHaveLength(4) は、関数が入力配列を並べ替えなど破壊的に変更していないことの確認。
  it.each(
    [
      installations,
      [...installations].reverse(),
      [
        installations[1]!,
        installations[2]!,
        installations[3]!,
        installations[0]!,
      ],
    ].map((entries) => [entries]),
  )(
    'shows the current project installation first and keeps other applicable scopes as shadowed rows regardless of record order',
    (entries) => {
      const items = build({
        cwd,
        runtimePlugins: [createRuntimePlugin('presentation', 'local')],
        enabledPlugins: { [pluginId]: true },
        installedState: createState({ [pluginId]: entries }),
      });

      expect(items).toEqual([
        expect.objectContaining({
          type: 'plugin',
          installScope: 'project',
          needsReload: false,
        }),
        expect.objectContaining({
          type: 'plugin',
          installScope: 'user',
          shadowed: true,
          shadowedBy: 'project',
        }),
      ]);
      expect(items[0]).not.toHaveProperty('pendingRemoval');
      expect(entries).toHaveLength(4);
    },
  );

  // 【補足】現プロジェクトに local の記録が加わると、local が最優先になり project・user は shadowed になる。
  it('prefers local over project and user installations in the current project', () => {
    const items = build({
      cwd,
      runtimePlugins: [createRuntimePlugin('presentation', 'local')],
      enabledPlugins: { [pluginId]: true },
      installedState: createState({
        [pluginId]: [
          ...installations,
          { scope: 'local', projectPath: cwd, installPath: '/plugins/local' },
        ],
      }),
    });

    expect(items).toEqual([
      expect.objectContaining({ type: 'plugin', installScope: 'local' }),
      expect.objectContaining({
        type: 'plugin',
        installScope: 'project',
        shadowed: true,
        shadowedBy: 'local',
      }),
      expect.objectContaining({
        type: 'plugin',
        installScope: 'user',
        shadowed: true,
        shadowedBy: 'local',
      }),
    ]);
  });

  // 【補足】ランタイムにロードされていない（無効な）場合は 'pending-plugin' 行になり、
  // 次回読み込みで状態が変わるため needsReload=true。shadowed の関係は同じく維持される。
  it('shows the selected pending installation first and keeps other applicable scopes as shadowed pending rows', () => {
    expect(
      build({
        cwd,
        enabledPlugins: { [pluginId]: false },
        installedState: createState({ [pluginId]: installations }),
      }),
    ).toEqual([
      expect.objectContaining({
        type: 'pending-plugin',
        scope: 'project',
        isEnabled: false,
        needsReload: true,
      }),
      expect.objectContaining({
        type: 'pending-plugin',
        scope: 'user',
        isEnabled: false,
        needsReload: true,
        shadowed: true,
        shadowedBy: 'project',
      }),
    ]);
  });

  // 【補足】段階的に記録を減らして確認する:
  // 1. 現プロジェクトの project 記録を消す → user 記録で表示（削除待ちではない）
  // 2. user 記録も消す（他プロジェクト分しか残らない）→ ロード済みなら pendingRemoval=true
  // 3. さらにランタイムにも無ければ何も表示しない
  it('falls back to user after removing project, then marks removal only without an applicable installation', () => {
    const runtimePlugins = [createRuntimePlugin('presentation', 'local')];
    const remaining = installations.filter(
      (entry) => entry.projectPath !== cwd,
    );
    const options = {
      cwd,
      runtimePlugins,
      enabledPlugins: { [pluginId]: true },
    };
    const items = build({
      ...options,
      installedState: createState({ [pluginId]: remaining }),
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      type: 'plugin',
      installScope: 'user',
      needsReload: false,
    });
    expect(items[0]).not.toHaveProperty('pendingRemoval');

    const installedState = createState({
      [pluginId]: remaining.filter((entry) => entry.scope !== 'user'),
    });
    expect(build({ ...options, installedState })).toEqual([
      expect.objectContaining({
        type: 'plugin',
        pendingRemoval: true,
        needsReload: true,
      }),
    ]);
    expect(build({ ...options, installedState, runtimePlugins: [] })).toEqual(
      [],
    );
  });

  // 【補足】project 記録は、プロジェクトのルート直下だけでなくサブディレクトリから起動した場合も有効。
  it.each([cwd, resolve(cwd, 'nested')])(
    'keeps project installations visible from %s',
    (currentDirectory) => {
      expect(
        build({
          cwd: currentDirectory,
          enabledPlugins: { [pluginId]: true },
          installedState: createState({ [pluginId]: [installations[3]!] }),
        }),
      ).toEqual([
        expect.objectContaining({ type: 'pending-plugin', scope: 'project' }),
      ]);
    },
  );

  // 【補足】'/workspace/a' と '/workspace/a-other' のように文字列の前方一致だけで判定すると誤る。
  // パス区切り単位で判定し、別プロジェクトを配下とみなさないことを確認する。
  it('does not match another project sharing a path prefix', () => {
    expect(
      build({
        cwd: `${cwd}-other`,
        enabledPlugins: { [pluginId]: true },
        installedState: createState({ [pluginId]: [installations[3]!] }),
      }),
    ).toEqual([]);
  });

  // 【補足】プラグインが持つ MCP サーバーは、選ばれたスコープの行の直後に 1 行だけ子として表示される
  // （shadowed 側には重複して出さない）。設定で無効なのにロード済みなら needsReload=true、MCP は 'disabled'。
  it('keeps one MCP row and an enabled-state reload marker under the selected scope', () => {
    const plugin = createRuntimePlugin('presentation', 'local');
    plugin.mcpServers = { office: { command: 'node', args: ['office.js'] } };
    const items = build({
      cwd,
      runtimePlugins: [plugin],
      enabledPlugins: { [pluginId]: false },
      installedState: createState({ [pluginId]: installations }),
    });
    expect(items).toEqual([
      expect.objectContaining({
        type: 'plugin',
        installScope: 'project',
        isEnabled: false,
        needsReload: true,
      }),
      expect.objectContaining({
        type: 'mcp-server',
        name: 'office',
        parentScope: 'project',
        status: 'disabled',
      }),
      expect.objectContaining({
        type: 'plugin',
        installScope: 'user',
        shadowed: true,
        shadowedBy: 'project',
      }),
    ]);
  });

  // 【補足】MCP の状態は有効フラグから推測せず、実際の接続状態 mcpServerStatuses を表示する。
  // 状態情報の無いサーバー（sheets）は 'pending'（接続待ち）。
  it('reports live MCP status instead of deriving it from the enabled flag', () => {
    const plugin = createRuntimePlugin('presentation', 'local');
    plugin.mcpServers = {
      office: { command: 'node', args: ['office.js'] },
      browser: { command: 'node', args: ['browser.js'] },
      sheets: { command: 'node', args: ['sheets.js'] },
    };
    const items = build({
      cwd,
      runtimePlugins: [plugin],
      enabledPlugins: { [pluginId]: true },
      installedState: createState({ [pluginId]: installations }),
      mcpServerStatuses: new Map([
        ['office', 'failed'],
        ['browser', 'connected'],
      ]),
    });
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'mcp-server', name: 'office', status: 'failed' }),
        expect.objectContaining({ type: 'mcp-server', name: 'browser', status: 'connected' }),
        expect.objectContaining({ type: 'mcp-server', name: 'sheets', status: 'pending' }),
      ]),
    );
  });

  // 【補足】プラグインが無効なら、MCP の実状態が connected でも 'disabled' と表示する（無効化が優先）。
  it('keeps MCP servers disabled when their plugin is disabled', () => {
    const plugin = createRuntimePlugin('presentation', 'local');
    plugin.mcpServers = { office: { command: 'node', args: ['office.js'] } };
    const items = build({
      cwd,
      runtimePlugins: [plugin],
      enabledPlugins: { [pluginId]: false },
      installedState: createState({ [pluginId]: installations }),
      mcpServerStatuses: new Map([['office', 'connected']]),
    });
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'mcp-server', name: 'office', status: 'disabled' }),
      ]),
    );
  });

  // 【補足】同名でもマーケットプレイスが違えば別プラグイン（ID が別）として扱い、互いに shadow しない。
  it('keeps plugins with the same name from different marketplaces separate', () => {
    const items = build({
      cwd,
      runtimePlugins: [
        createRuntimePlugin('presentation', 'local'),
        createRuntimePlugin('presentation', 'market'),
      ],
      enabledPlugins: { [pluginId]: true, 'presentation@market': true },
      installedState: createState({
        [pluginId]: installations,
        'presentation@market': [
          { scope: 'user', installPath: '/plugins/market' },
        ],
      }),
    });
    expect(items).toHaveLength(3);
    expect(items).toEqual([
      expect.objectContaining({
        marketplace: 'local',
        installScope: 'project',
      }),
      expect.objectContaining({
        marketplace: 'local',
        installScope: 'user',
        shadowed: true,
        shadowedBy: 'project',
      }),
      expect.objectContaining({ marketplace: 'market', installScope: 'user' }),
    ]);
  });

  // 【補足】組み込み（built-in）プラグインはインストール記録が無くても正常な有効プラグインとして表示する。
  it('shows a built-in plugin without an installation record as active', () => {
    const plugin = createRuntimePlugin('demo-builtin', 'builtin');
    plugin.isBuiltin = true;

    expect(build({ runtimePlugins: [plugin] })).toEqual([
      expect.objectContaining({
        type: 'plugin',
        name: 'demo-builtin',
        installScope: 'builtin',
        isEnabled: true,
        pendingRemoval: false,
        needsReload: false,
      }),
    ]);
  });

  // 【補足】通常のマーケットプレイス由来でロード済みなのに記録が無い → アンインストール済みで、
  // 次回読み込みで消える（pendingRemoval=true, needsReload=true）。
  it('still marks an installed plugin removed from disk as pending removal', () => {
    expect(
      build({
        runtimePlugins: [createRuntimePlugin('regular', 'marketplace')],
      }),
    ).toEqual([
      expect.objectContaining({
        type: 'plugin',
        pendingRemoval: true,
        needsReload: true,
      }),
    ]);
  });

  // 【補足】起動フラグ（コマンドライン引数）で直接読み込んだプラグインは記録が無くても削除待ちにしない。
  it('does not require installation records for flag-loaded plugins', () => {
    expect(
      build({ runtimePlugins: [createRuntimePlugin('local-plugin', 'flag')] }),
    ).toEqual([
      expect.objectContaining({
        type: 'plugin',
        installScope: 'flag',
        pendingRemoval: false,
        needsReload: false,
      }),
    ]);
  });

  // 【補足】製品（ホスト）側が渡す除外判定 isPluginExcluded で除外された ID は、記録だけ（未ロード）でも表示しない。
  it('hides disk-only plugins selected by the supplied product exclusion', () => {
    const items = build({
      isPluginExcluded: (id) => id === 'host-scan@host-market',
      enabledPlugins: {
        'ordinary@host-market': true,
        'host-scan@host-market': true,
        'regular@openai': true,
      },
      installedState: createState({
        'ordinary@host-market': [
          { scope: 'user', installPath: '/plugins/ordinary' },
        ],
        'host-scan@host-market': [
          { scope: 'user', installPath: '/plugins/host-scan' },
        ],
        'regular@openai': [{ scope: 'user', installPath: '/plugins/regular' }],
      }),
    });

    expect(items.map((item) => item.name)).toEqual(['ordinary', 'regular']);
    expect(items[0]?.type).toBe('pending-plugin');
  });

  // 【補足】ロード済み（記録なし）のプラグインも同じ除外判定で非表示になる。
  it('hides runtime-only plugins selected by the supplied product exclusion', () => {
    const items = build({
      isPluginExcluded: (id) => id === 'host-context@host-market',
      runtimePlugins: [
        createRuntimePlugin('host-context', 'host-market'),
        createRuntimePlugin('regular', 'openai'),
      ],
    });

    expect(items.map((item) => item.name)).toEqual(['regular']);
  });

  // 【補足】外部管理（managed）のプラグインは、製品側が additionalPluginStates で状態を明示的に渡したもの
  // だけを表示する。渡されていない 'hidden' は表示されない。
  it('renders only externally managed plugins explicitly supplied by the product', () => {
    const organizationId = 'test-org';
    const marketplace = `external-${organizationId}`;
    const items = build({
      additionalPluginStates: new Map([[`visible@${marketplace}`, { enabled: true, canToggle: true }]]),
      installedState: createState({
        [`visible@${marketplace}`]: [
          createManagedInstallation(organizationId),
        ],
        [`hidden@${marketplace}`]: [
          createManagedInstallation(organizationId, false),
        ],
      }),
      runtimePlugins: [
        createRuntimePlugin('visible', marketplace),
        createRuntimePlugin('hidden', marketplace),
      ],
    });

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      type: 'plugin',
      name: 'visible',
      installScope: 'managed',
    });
    expect(items[0]).not.toHaveProperty('pendingRemoval');
  });

  // 【補足】製品側の状態情報が無い managed 記録（別組織のものなど）は表示しない。
  it('hides externally managed installations without product state', () => {
    const marketplace = 'external-other-org';
    const items = build({
      installedState: createState({
        [`foreign@${marketplace}`]: [
          createManagedInstallation('other-org'),
        ],
      }),
      runtimePlugins: [createRuntimePlugin('foreign', marketplace)],
    });

    expect(items).toEqual([]);
  });

  // 【補足】同じ ID に managed 記録と通常のインストール記録が混在する場合、通常の記録は普通に表示される
  // （managed があるせいで消えたり削除待ちになったりしない）。3 つのスコープそれぞれで確認する。
  it.each(['user', 'project', 'local'] as const)(
    'keeps the ordinary %s installation visible alongside a managed record',
    (scope) => {
      const id = 'mixed@external-other-org';
      const items = build({
        cwd,
        enabledPlugins: { [id]: true },
        installedState: createState({
          [id]: [
            createManagedInstallation('other-org'),
            { scope, installPath: '/plugins/mixed', projectPath: cwd },
          ],
        }),
        runtimePlugins: [createRuntimePlugin('mixed', 'external-other-org')],
      });

      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        type: 'plugin',
        name: 'mixed',
        installScope: scope,
        isEnabled: true,
      });
      expect(items[0]).not.toHaveProperty('pendingRemoval');
    },
  );

  // 【補足】混在ケースで通常の記録が無効なら、'pending-plugin' として表示される。
  it('keeps a disabled ordinary installation pending alongside a managed record', () => {
    const id = 'mixed@external-other-org';
    const items = build({
      enabledPlugins: { [id]: false },
      installedState: createState({
        [id]: [
          createManagedInstallation('other-org'),
          { scope: 'user', installPath: '/plugins/mixed' },
        ],
      }),
    });

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      type: 'pending-plugin',
      name: 'mixed',
      scope: 'user',
      isEnabled: false,
    });
  });

  // 【補足】混在ケースでも、他プロジェクトの project 記録は現 cwd では表示しない。
  it('does not expose another project installation alongside a managed record', () => {
    const id = 'mixed@external-other-org';
    expect(
      build({
        cwd,
        enabledPlugins: { [id]: true },
        installedState: createState({
          [id]: [
            createManagedInstallation('other-org'),
            {
              scope: 'project',
              installPath: '/plugins/mixed',
              projectPath: otherProject,
            },
          ],
        }),
      }),
    ).toEqual([]);
  });

  // 【補足】エラー行（failed-plugin）も、製品側の除外対象やポリシーでブロックされたマーケットプレイスの
  // ものは表示しない（ユーザーが対処できないエラーを見せないため）。
  it('hides failed plugin rows from blocked marketplaces', () => {
    const pluginErrors: PluginError[] = [
      {
        type: 'plugin-not-found',
        source: 'host-market',
        pluginId: 'host-scan@host-market',
        marketplace: 'host-market',
      },
      {
        type: 'generic-error',
        source: 'custom-blocked',
        plugin: 'custom',
        error: 'boom',
      },
    ];

    expect(
      build({
        pluginErrors,
        blockedMarketplaces: ['custom-blocked'],
        isPluginExcluded: (id) => id === 'host-scan@host-market',
      }),
    ).toEqual([]);
  });

  // 【補足】エラーを生成した側が付けたプラグイン名（canonical-plugin）でエラーをまとめ、
  // マーケットプレイス名にはエラーの source（'sync'）を使って 1 行の failed-plugin にする。
  it('groups producer-formatted failures under the canonical plugin name', () => {
    const error: PluginError = {
      type: 'generic-error',
      source: 'sync',
      plugin: 'canonical-plugin',
      pluginId: 'canonical-plugin',
      error: 'manifest.name does not match the configured plugin name',
    };

    expect(build({ pluginErrors: [error] })).toEqual([
      expect.objectContaining({
        type: 'failed-plugin',
        name: 'canonical-plugin',
        marketplace: 'sync',
        errorCount: 1,
        errors: [error],
      }),
    ]);
  });
});
