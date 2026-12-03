/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createEmptyLoadedSettings } from '../test-utils/config.js';
import { describe, expect, it, vi } from 'vitest';
import type {
  ManagedMcpResource,
  ManagedResourcesProvider,
} from './managedResources.js';
import {
  Config,
  MCPServerConfig,
  type ConfigParameters,
} from '../config/config.js';
import { stripScope, stripScopeFromServer } from './mcpServerScope.js';
import { PermissionManager } from '../permissions/manager/permission-manager.js';
import type { AskHandler } from '../permissions/manager/decision/index.js';
import type { ToolPermissionReason } from '../tools/tool-checkers/checker-reasons.js';
import type { SessionMcpManager } from '../mcp/sessionMcpManager/sessionMcpManager.js';
import { parseMcpToolName } from '../mcp/tools/mcp-names.js';

// 【補足】このファイルの役割: Config（config/config.ts）が持つ MCP（Model Context Protocol）サーバー設定の
// 「出どころ（source）」ごとの管理と、それに連動する権限チェックのテスト。MCP サーバーの出どころは 3 種類:
//   - disk: settings.json などの設定ファイル由来（setDiskMcpServers / getDiskMcpServers）
//   - dynamic: SDK やホストアプリが実行時に注入したもの（setDynamicMcpServers）。scope='dynamic' が付く
//   - managed（企業管理）: ManagedResourcesProvider が配信する組織管理のコネクタ。'enterprise_' 接頭辞の正規名
//     （canonical name）を持ち、元の名前（originalName、例: 'docs'）の同名の通常サーバーを覆い隠す（shadow）
// getMcpServers() はこれらを合成した「実効ビュー」を返す。
// MCP ツール名は 'mcp__<サーバー名>__<ツール名>' の形式で、権限ルールもこの名前で書く。

// 【補足】全テスト共通の Config 生成パラメータ。
const baseParams: ConfigParameters = {
  loadedSettings: createEmptyLoadedSettings(),
  cwd: '/tmp',
  embeddingModel: 'embedding',
  targetDir: '/tmp',
  debugMode: false,
  question: '',
  userMemory: '',
  sessionId: 'mcp-source-test',
  model: 'qwen-max',
};

describe('Config MCP source buckets', () => {
  // 【補足】mcpSettingsSourcesEnabled: 設定ファイル由来の MCP を使うか。false は「厳格モード（strict）」で、
  // 明示的に注入されたものだけを使う（SDK 組み込み時など）。既定は true。
  it('allows settings-backed sources by default and can disable them', () => {
    expect(new Config(baseParams).getMcpSettingsSourcesEnabled()).toBe(true);
    expect(
      new Config({
        ...baseParams,
        mcpSettingsSourcesEnabled: false,
      }).getMcpSettingsSourcesEnabled(),
    ).toBe(false);
  });

  // 【補足】disk と dynamic の和集合を返し、同名（shared）は dynamic が優先される。
  // dynamic 由来には scope='dynamic' が付き、disk 由来には付かない。
  it('getMcpServers returns the merged effective view (disk ∪ dynamic, dynamic wins)', () => {
    const config = new Config({
      ...baseParams,
      mcpServers: {
        'on-disk': new MCPServerConfig('disk-cmd'),
        shared: new MCPServerConfig('disk-shared'),
      },
    });

    config.setDynamicMcpServers({
      injected: new MCPServerConfig('dynamic-cmd'),
      shared: new MCPServerConfig('dynamic-shared'),
    });

    const merged = config.getMcpServers();
    expect(Object.keys(merged ?? {}).sort()).toEqual([
      'injected',
      'on-disk',
      'shared',
    ]);
    expect(merged?.['shared'].command).toBe('dynamic-shared');
    expect(merged?.['injected'].scope).toBe('dynamic');
    expect(merged?.['on-disk'].scope).toBeUndefined();
  });

  // 【補足】MCPServerConfig の型に無い追加フィールド（hostEndpoint、ゲートウェイ経由の接続先）が、
  // 出どころのタグ付け（scope 付与のためのコピー）で失われないことを確認する。
  // Object.assign で型定義外のプロパティを付け、Reflect.get で型を気にせず読み出している。
  it('preserves hostEndpoint across disk and dynamic source tagging', () => {
    const config = new Config({
      ...baseParams,
      mcpServers: {
        disk: Object.assign(
          {
            command: 'disk-command',
          },
          {
            hostEndpoint: 'https://gateway.example/mcp/disk',
          },
        ),
      },
    });
    config.setDynamicMcpServers({
      dynamic: Object.assign(
        {
          url: 'https://provider.example/mcp',
        },
        {
          hostEndpoint: 'https://gateway.example/mcp/dynamic',
        },
      ),
    });

    expect(Reflect.get(config.getMcpServers()!['disk'], 'hostEndpoint')).toBe(
      'https://gateway.example/mcp/disk',
    );
    expect(config.getMcpServers()?.['dynamic']).toMatchObject({
      hostEndpoint: 'https://gateway.example/mcp/dynamic',
      scope: 'dynamic',
    });
    expect(stripScope(config.getDynamicMcpServers())['dynamic']).toEqual({
      url: 'https://provider.example/mcp',
      hostEndpoint: 'https://gateway.example/mcp/dynamic',
    });
  });

  it('getDiskMcpServers / getDynamicMcpServers are independently addressable', () => {
    const config = new Config({
      ...baseParams,
      mcpServers: { disk: new MCPServerConfig('disk-cmd') },
    });
    config.setDynamicMcpServers({ dyn: new MCPServerConfig('dyn-cmd') });

    expect(Object.keys(config.getDiskMcpServers() ?? {})).toEqual(['disk']);
    expect(Object.keys(config.getDynamicMcpServers())).toEqual(['dyn']);
  });

  it('setDiskMcpServers leaves the dynamic bucket untouched', () => {
    const config = new Config(baseParams);
    config.setDynamicMcpServers({ keepme: new MCPServerConfig('keep') });

    config.setDiskMcpServers({ ondisk: new MCPServerConfig('odisk') });
    expect(Object.keys(config.getDynamicMcpServers())).toEqual(['keepme']);
    expect(Object.keys(config.getDiskMcpServers() ?? {})).toEqual(['ondisk']);
  });

  it('setDynamicMcpServers stamps scope="dynamic" on every entry', () => {
    const config = new Config(baseParams);
    config.setDynamicMcpServers({
      a: new MCPServerConfig('a'),
      b: new MCPServerConfig('b'),
    });
    const dyn = config.getDynamicMcpServers();
    expect(dyn['a'].scope).toBe('dynamic');
    expect(dyn['b'].scope).toBe('dynamic');
  });

  it('returns undefined from getMcpServers when both buckets are empty', () => {
    const config = new Config(baseParams);
    expect(config.getMcpServers()).toBeUndefined();
  });
});

// 【補足】企業管理（managed）MCP のスナップショット（reloadManagedMcpServers() で読み込んだ時点の一覧）の扱い。
describe('Config managed MCP snapshots', () => {
  const resource: ManagedMcpResource = {
    id: 'connector-a',
    name: 'enterprise_a',
    originalName: 'docs',
    displayName: 'Docs',
    sourceId: 'identity-a',
    config: { command: 'enterprise-docs' },
    userVisible: true,
    userCanDisable: true,
    disabled: false,
  };
  // 【補足】指定したリソース一覧を返すだけの ManagedResourcesProvider のモックを作るヘルパー。
  function provider(
    resources: readonly ManagedMcpResource[],
  ): ManagedResourcesProvider {
    return {
      readSkills: vi.fn(async () => []),
      readMcpServers: vi.fn(async () => resources),
      setSkillEnabled: vi.fn(async () => {}),
      setMcpServerEnabled: vi.fn(async () => {}),
    };
  }

  // 【補足】手順:
  //   1. 元の名前 'docs' を持つ企業コネクタが 2 つ（enterprise_a/b）配信されると、実効ビューから通常の 'docs' は隠れる。
  //      ただし disk/dynamic の各バケット自体からは削除しない。
  //   2. 権限の別名（alias）として、'enterprise_a' に対する権限ルールは元の名前 'docs' でも書けるようになる。
  //   3. 配信が取り下げられる（空になる）と、隠れていた通常の 'docs'（dynamic 優先）が復活し、別名も消える。
  it('suppresses ordinary original names without removing either source and restores them on withdrawal', async () => {
    const managed = provider([
      resource,
      { ...resource, id: 'connector-b', name: 'enterprise_b' },
    ]);
    const config = new Config({
      ...baseParams,
      managedResourcesProvider: managed,
      mcpServers: { docs: { command: 'disk-docs', disabled: true } },
    });
    config.setDynamicMcpServers({ docs: { command: 'dynamic-docs' } });
    await config.reloadManagedMcpServers();
    expect(Object.keys(config.getMcpServers()!)).toEqual([
      'enterprise_a',
      'enterprise_b',
    ]);
    expect(config.getDiskMcpServers()?.['docs'].disabled).toBe(true);
    expect(config.getDynamicMcpServers()['docs'].command).toBe('dynamic-docs');
    expect(config.getMcpServerPermissionAliases('enterprise_a')).toEqual([
      'enterprise_a',
      'docs',
    ]);
    vi.mocked(managed.readMcpServers).mockResolvedValue([]);
    await config.reloadManagedMcpServers();
    expect(config.getMcpServers()?.['docs'].command).toBe('dynamic-docs');
    expect(config.getMcpServerPermissionAliases('enterprise_a')).toEqual([
      'enterprise_a',
    ]);
  });

  // 【補足】厳格モード（mcpSettingsSourcesEnabled: false）では、環境から暗黙に得られる企業 MCP も読まない。
  it('does not read ambient enterprise MCP in strict mode', async () => {
    const managed = provider([resource]);
    const config = new Config({
      ...baseParams,
      managedResourcesProvider: managed,
      mcpSettingsSourcesEnabled: false,
    });
    config.setDynamicMcpServers({ explicit: { command: 'host-mcp' } });
    await config.reloadManagedMcpServers();
    expect(managed.readMcpServers).not.toHaveBeenCalled();
    expect(Object.keys(config.getMcpServers()!)).toEqual(['explicit']);
  });

  // 【補足】'enterprise_' で始まる名前は企業管理用に予約されており、dynamic で注入すると例外になる
  // （企業コネクタのなりすまし防止）。失敗時に既存の dynamic バケットが壊れないことも確認する。
  it('rejects reserved dynamic names without replacing the previous dynamic bucket', () => {
    const config = new Config(baseParams);
    config.setDynamicMcpServers({ keep: { command: 'keep' } });
    expect(() =>
      config.setDynamicMcpServers({ enterprise_forged: { command: 'fake' } }),
    ).toThrow();
    expect(Object.keys(config.getDynamicMcpServers())).toEqual(['keep']);
  });

  // 【補足】有効/無効の決まり方:
  //   - disabled: true かつ userCanDisable: true → ユーザーの無効化設定として扱い、無効
  //   - userCanDisable: false（ロック）→ ユーザー由来の disabled は無視して有効
  //   - ただし管理者がコネクタ設定（config.disabled）で無効化した場合は、ロック中でも無効
  it('applies persistent preference and lock policy without overriding administrative disable', async () => {
    const managed = provider([{ ...resource, disabled: true }]);
    const config = new Config({
      ...baseParams,
      managedResourcesProvider: managed,
    });
    await config.reloadManagedMcpServers();
    expect(config.isServerEnabled(resource.name)).toBe(false);
    vi.mocked(managed.readMcpServers).mockResolvedValue([
      { ...resource, disabled: true, userCanDisable: false },
    ]);
    await config.reloadManagedMcpServers();
    expect(config.isServerEnabled(resource.name)).toBe(true);
    vi.mocked(managed.readMcpServers).mockResolvedValue([
      {
        ...resource,
        userCanDisable: false,
        config: { command: 'docs', disabled: true },
      },
    ]);
    await config.reloadManagedMcpServers();
    expect(config.isServerEnabled(resource.name)).toBe(false);
  });

  // 【補足】除外ツール（excludeTools）に MCP ツールが含まれない場合は、高コストな別名解決を呼ばずに済ませる最適化の確認。
  it.each([{ excludeTools: [] }, { excludeTools: ['Read'] }])(
    'skips MCP alias lookups without MCP exclusions: $excludeTools',
    ({ excludeTools }) => {
      const config = new Config({ ...baseParams, excludeTools });
      const aliases = vi.spyOn(config, 'getMcpServerPermissionAliases');
      expect(
        config.getExcludeTools(
          undefined,
          new Set(['mcp__enterprise_a__search', 'Read']),
        ),
      ).toEqual(new Set(excludeTools));
      expect(aliases).not.toHaveBeenCalled();
    },
  );

  // 【補足】元の名前で書かれた除外ルール（mcp__docs__search）は、現在の対応関係に基づき正規名
  // （mcp__enterprise_a__search 等）にも展開される。配信が取り下げられると展開も消える。
  it('expands original-name catalog exclusions using the current managed mapping', async () => {
    const managed = provider([
      resource,
      { ...resource, id: 'connector-b', name: 'enterprise_b' },
    ]);
    const config = new Config({
      ...baseParams,
      managedResourcesProvider: managed,
      excludeTools: ['mcp__docs__search'],
    });
    await config.reloadManagedMcpServers();
    const names = new Set([
      'mcp__enterprise_a__search',
      'mcp__enterprise_b__search',
      'mcp__enterprise_a__read',
    ]);
    expect(config.getExcludeTools(undefined, names)).toEqual(
      new Set([
        'mcp__docs__search',
        'mcp__enterprise_a__search',
        'mcp__enterprise_b__search',
      ]),
    );
    vi.mocked(managed.readMcpServers).mockResolvedValue([]);
    await config.reloadManagedMcpServers();
    expect(config.getExcludeTools(undefined, names)).toEqual(
      new Set(['mcp__docs__search']),
    );
  });
});

// 【補足】遅延読み込み（mcpLazyLoad: true）時の MCP ツール呼び出しの権限チェック。
// 遅延読み込みでは LLM は 'mcp_call' という汎用ツールに対象ツール名を渡して呼ぶので、権限チェックは
// その toolName 引数を見て allow/deny/ask ルールを照合する。ここでは「正規名のルール」と
// 「元の名前のルール」が両方あるときの優先順位を検証する（原則: deny ＞ ask ＞ allow、名前の種類によらない）。
describe('Config lazy MCP global permission chain', () => {
  const resource: ManagedMcpResource = {
    id: 'connector-a',
    name: 'enterprise_a',
    originalName: 'docs',
    displayName: 'Docs',
    sourceId: 'identity-a',
    config: { command: 'enterprise-docs' },
    userVisible: true,
    userCanDisable: true,
    disabled: false,
  };
  const target = 'mcp__enterprise_a__echo';
  const otherTarget = 'mcp__enterprise_b__echo';

  // 【補足】テスト環境を組み立てるヘルパー:
  //   1. 企業 MCP を配信するモック provider と、通常の MCP 'ordinary' を持つ Config を作る
  //   2. 権限ルール（allow/deny は CLI 引数相当、ask はユーザー設定相当）を設定する
  //   3. SessionMcpManager をモックし、'echo' ツールが存在するサーバーのものだけ「遅延発見済み」と返す
  //   4. check(name) で mcp_call 経由の権限チェックを実行できるようにして返す
  // 同じ PermissionManager（グローバルなルール表）を複数セッションで共有できる点もテスト対象。
  async function setup(
    manager: PermissionManager,
    resources: readonly ManagedMcpResource[],
    rules: { allow: string[]; deny?: string[]; ask?: string[] },
  ) {
    const managed: ManagedResourcesProvider = {
      readSkills: vi.fn(async () => []),
      readMcpServers: vi.fn(async () => resources),
      setSkillEnabled: vi.fn(async () => {}),
      setMcpServerEnabled: vi.fn(async () => {}),
    };
    const config = new Config({
      ...baseParams,
      sessionId: resources[0]?.sourceId ?? 'ordinary-mcp-session',
      permissionManager: manager,
      managedResourcesProvider: managed,
      allowedTools: rules.allow,
      disallowedTools: rules.deny,
      mcpServers: { ordinary: { command: 'ordinary-docs' } },
      mcpLazyLoad: true,
    });
    await config.reloadManagedMcpServers();
    config.initPermission();
    const permission = config.permission!;
    if (rules.ask) {
      permission.setRules({
        allow: { cliArg: rules.allow },
        deny: { cliArg: rules.deny ?? [] },
        ask: { userSettings: rules.ask },
      });
    }
    permission.setSessionMcpManager({
      getLazyDiscoveredMcpToolByQualifiedName: (name: string) => {
        const parsed = parseMcpToolName(name);
        return parsed.serverName &&
          parsed.toolName === 'echo' &&
          config.getMcpServers()?.[parsed.serverName]
          ? { qualifiedName: name }
          : undefined;
      },
      onToolListChange: () => () => {},
      getInjectedMcpTools: () => ({ tools: [] }),
    } as unknown as SessionMcpManager);
    return {
      config,
      managed,
      permission,
      check: (name = target) =>
        permission.check({
          toolName: 'mcp_call',
          input: { toolName: name, arguments: {} },
          toolUseId: `lazy-${name}`,
        }),
    };
  }

  it.each(['mcp__docs__echo', 'mcp__docs__*'])(
    // 【補足】元の名前での deny は、正規名での allow や ask より優先され、同じ元の名前を持つ両方のコネクタに効く。
    // 問い合わせハンドラ（ask）も呼ばれない。
    'original-name deny %s overrides canonical allow for both same-name connectors',
    async (rule) => {
      const manager = new PermissionManager();
      manager.initialize();
      const s = await setup(
        manager,
        [resource, { ...resource, id: 'connector-b', name: 'enterprise_b' }],
        {
          allow: [target, otherTarget],
          deny: [rule],
          ask: ['mcp__docs__*'],
        },
      );
      const handler = vi.fn<AskHandler<ToolPermissionReason>>(async () => ({
        kind: 'approved',
      }));
      s.permission.setAskHandler(handler);
      try {
        expect((await s.check()).kind).toBe('deny');
        expect((await s.check(otherTarget)).kind).toBe('deny');
        expect(handler).not.toHaveBeenCalled();
      } finally {
        await s.config.dispose();
        manager.dispose();
      }
    },
  );

  it.each(['mcp__docs__echo', 'mcp__docs__*'])(
    // 【補足】元の名前での ask は正規名での allow より優先され、ユーザーへの確認が 1 回行われる。
    // 確認メッセージには正規名（mcp__enterprise_a__echo）が表示され、ユーザーが実際の対象を判断できる。
    'original-name ask %s overrides canonical allow and identifies the canonical target',
    async (rule) => {
      const manager = new PermissionManager();
      manager.initialize();
      const s = await setup(manager, [resource], {
        allow: [target],
        ask: [rule],
      });
      const handler = vi.fn<AskHandler<ToolPermissionReason>>(async () => ({
        kind: 'approved',
      }));
      s.permission.setAskHandler(handler);
      try {
        expect((await s.check()).kind).toBe('allow');
        expect(handler).toHaveBeenCalledOnce();
        expect(handler.mock.calls[0][0].toolCheckResult).toMatchObject({
          kind: 'ask',
          reason: { message: expect.stringContaining(target) },
        });
      } finally {
        await s.config.dispose();
        manager.dispose();
      }
    },
  );

  it.each(['deny', 'ask'] as const)(
    // 【補足】逆に、元の名前での allow があっても、正規名での deny / ask が優先される。
    // `[behavior]: [target]` は計算されたプロパティ名（キーを変数で指定する構文）。
    'canonical %s still overrides original-name allow',
    async (behavior) => {
      const manager = new PermissionManager();
      manager.initialize();
      const s = await setup(manager, [resource], {
        allow: ['mcp__docs__*'],
        [behavior]: [target],
      });
      const handler = vi.fn<AskHandler<ToolPermissionReason>>(async () => ({
        kind: 'approved',
      }));
      s.permission.setAskHandler(handler);
      try {
        expect((await s.check()).kind).toBe(
          behavior === 'deny' ? 'deny' : 'allow',
        );
        expect(handler).toHaveBeenCalledTimes(behavior === 'deny' ? 0 : 1);
      } finally {
        await s.config.dispose();
        manager.dispose();
      }
    },
  );

  // 【補足】同じ PermissionManager を共有する 2 セッション a/b で、元の名前の対応がセッションごとに異なる
  // （a は 'docs'、b は 'search'）場合、各セッションの対応で判定されることを確認する。
  it('reads each session mapping independently from the same global checker table', async () => {
    const manager = new PermissionManager();
    manager.initialize();
    const rules = { allow: [target], deny: ['mcp__docs__*'] };
    const a = await setup(manager, [resource], rules);
    const b = await setup(
      manager,
      [{ ...resource, originalName: 'search', sourceId: 'identity-b' }],
      rules,
    );
    try {
      expect((await a.check()).kind).toBe('deny');
      expect((await b.check()).kind).toBe('allow');
      expect((await a.check()).kind).toBe('deny');
    } finally {
      await a.config.dispose();
      await b.config.dispose();
      manager.dispose();
    }
  });

  // 【補足】enterprise_a への許可は、同じ元の名前を持つ enterprise_b には波及しない（b は確認が求められ、拒否される）。
  // 確認時の提案（suggestions）は b の正規名でのルールになっていることも確認する。
  it('does not expand one canonical connector grant to another with the same original name', async () => {
    const manager = new PermissionManager();
    manager.initialize();
    const s = await setup(
      manager,
      [resource, { ...resource, id: 'connector-b', name: 'enterprise_b' }],
      { allow: [target] },
    );
    const handler = vi.fn<AskHandler<ToolPermissionReason>>(async () => ({
      kind: 'rejected',
    }));
    s.permission.setAskHandler(handler);
    try {
      expect((await s.check()).kind).toBe('allow');
      expect(handler).not.toHaveBeenCalled();
      expect((await s.check(otherTarget)).kind).toBe('deny');
      expect(handler).toHaveBeenCalledOnce();
      expect(handler.mock.calls[0][0].toolCheckResult).toMatchObject({
        kind: 'ask',
        suggestions: [
          expect.objectContaining({ rules: [{ toolName: otherTarget }] }),
          expect.objectContaining({
            rules: [{ toolName: 'mcp__enterprise_b__*' }],
          }),
        ],
      });
    } finally {
      await s.config.dispose();
      manager.dispose();
    }
  });

  // 【補足】再読み込み後は新しい対応関係で判定し、取り下げられたコネクタは拒否される。
  // 通常の MCP（ordinary）の判定は一切影響を受けない。
  it('uses reloaded mappings and refuses withdrawn targets without affecting ordinary MCP', async () => {
    const manager = new PermissionManager();
    manager.initialize();
    const s = await setup(manager, [resource], {
      allow: ['mcp__*'],
      deny: ['mcp__docs__*'],
    });
    try {
      expect((await s.check()).kind).toBe('deny');
      vi.mocked(s.managed.readMcpServers).mockResolvedValue([
        { ...resource, name: 'enterprise_c', originalName: 'search' },
      ]);
      await s.config.reloadManagedMcpServers();
      expect((await s.check()).kind).toBe('deny');
      expect((await s.check('mcp__enterprise_c__echo')).kind).toBe('allow');
      expect((await s.check('mcp__ordinary__echo')).kind).toBe('allow');
      vi.mocked(s.managed.readMcpServers).mockResolvedValue([]);
      await s.config.reloadManagedMcpServers();
      expect((await s.check('mcp__enterprise_c__echo')).kind).toBe('deny');
      expect((await s.check('mcp__ordinary__echo')).kind).toBe('allow');
    } finally {
      await s.config.dispose();
      manager.dispose();
    }
  });
});

// 【補足】stripScope()（config/mcpServerScope.ts）: 内部用の scope フィールドを取り除いたコピーを返す。
// 設定の保存や外部への受け渡しの前に使う【推測】。
describe('stripScope', () => {
  it('removes the scope field without mutating the input or other fields', () => {
    const tagged = {
      a: { command: 'a', scope: 'project' } as MCPServerConfig,
      b: { command: 'b', scope: 'dynamic' } as MCPServerConfig,
    };

    const stripped = stripScope(tagged);
    expect(stripped['a']).toEqual({ command: 'a' });
    expect(stripped['b']).toEqual({ command: 'b' });
    // input untouched
    // 入力は変更されていない（イミュータブルに処理している）
    expect(tagged['a'].scope).toBe('project');
  });

  it('stripScopeFromServer is a no-op when scope is absent', () => {
    const cfg = { command: 'a' } as MCPServerConfig;
    // 【補足】scope が無ければコピーせず同じオブジェクトを返す（toBe は参照の同一性）。
    expect(stripScopeFromServer(cfg)).toBe(cfg);
  });
});


// 【補足】企業管理 MCP の「対象を絞った再読み込み（targeted refresh）」と、並行して要求された再読み込みの順序制御のテスト。
// reloadManagedMcpServers() のオプション:
//   - managedTargets: 変更通知を受けたリソースだけを再読み込みする
//   - serverNames: 指定したサーバー名だけを再読み込みする
// 戻り値は影響を受けた名前（正規名と元の名前）の一覧で、呼び出し側はこれを使って該当サーバーだけ再接続する【推測】。
// identity generation はログイン中のアカウントの世代で、変わったら旧アカウントのリソースを全て捨てる必要がある。
describe('managed MCP targeted refresh and ordering', () => {
  const a: ManagedMcpResource = {
    id: 'a', name: 'enterprise_a', sourceId: 'org-user-a', originalName: 'docs', displayName: 'Docs',
    config: { command: 'v1' }, userVisible: true, userCanDisable: true, disabled: false,
  };
  const b = { ...a, id: 'b', name: 'enterprise_b', sourceId: 'org-user-b', originalName: 'search' };
  // 【補足】setRead() で provider の読み込み結果を、generation() でアカウント世代を、テスト途中に差し替えられる環境を作る。
  function setup(initial: readonly ManagedMcpResource[] = [a, b]) {
    let generation = 'org-user:1';
    let read = async () => initial;
    const provider: ManagedResourcesProvider = {
      getIdentityGeneration: () => generation, readSkills: async () => [], readMcpServers: () => read(),
      setMcpServerEnabled: async () => {}, setSkillEnabled: async () => {},
    };
    const config = new Config({ ...baseParams, managedResourcesProvider: provider, mcpServers: { docs: { command: 'ordinary' } } });
    return { config, setRead: (next: typeof read) => { read = next; }, generation: (next: string) => { generation = next; } };
  }
  // 【補足】外部から解放できる待ち合わせ（barrier）。非同期処理を途中で止めて、並行実行の順序を制御するのに使う。
  function barrier() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => { release = resolve; });
    return { promise, release };
  }

  // 【補足】アカウント世代が変わった後は、対象を絞った再読み込みでも旧アカウントのリソース（a も b も）を全て捨てる。
  // 他人のアカウントのコネクタが残ると情報漏えいにつながるため。隠れていた通常の 'search' は復活する。
  it('discards every previous-identity resource on a targeted refresh', async () => {
    const s = setup();
    s.config.setDiskMcpServers({ docs: { command: 'ordinary-docs' }, search: { command: 'ordinary-search' } });
    await s.config.reloadManagedMcpServers();
    s.generation('org-other-user:2');
    const nextA = { ...a, sourceId: 'org-other-user-a', config: { command: 'new-account' } };
    s.setRead(async () => [nextA]);
    const scope = await s.config.reloadManagedMcpServers({ managedTargets: [nextA] });
    expect(scope).toEqual(expect.arrayContaining([a.name, b.name, 'docs', 'search']));
    expect(s.config.getManagedMcpServers()).toEqual([nextA]);
    expect(s.config.getMcpServers()?.['search'].command).toBe('ordinary-search');
    expect(s.config.getMcpServerPermissionAliases(b.name)).toEqual([b.name]);
    await s.config.dispose();
  });

  // 【補足】a と b の両方がサーバー側で変わっていても、serverNames で a を指定した再読み込みでは a だけを更新し、
  // b（設定・別名とも）は古い状態のまま残す。
  it('updates only A and its permission aliases when independent A and B both change', async () => {
    const s = setup();
    await s.config.reloadManagedMcpServers();
    s.setRead(async () => [{ ...a, config: { command: 'v2' } }, { ...b, config: { command: 'v2' }, disabled: true, originalName: 'renamed' }]);
    const targets = await s.config.reloadManagedMcpServers({ serverNames: [a.name] });
    expect(targets).toEqual([a.name, a.originalName]);
    expect(s.config.getManagedMcpServer(a.name)?.config.command).toBe('v2');
    expect(s.config.getManagedMcpServer(b.name)).toBe(b);
    expect(s.config.getMcpServerPermissionAliases(b.name)).toEqual([b.name, b.originalName]);
    await s.config.dispose();
  });

  // 【補足】未登録だったリソースの追加と取り下げを扱えること、取り下げで通常の 'docs' が復活すること、
  // そして変化が無いセッションでは何もしない（beforeReload コールバックも呼ばず空配列を返す）ことを確認する。
  it('supports unseen additions and withdrawal, restores ordinary names, and skips unrelated sessions', async () => {
    const s = setup([]);
    await s.config.reloadManagedMcpServers();
    s.setRead(async () => [a]);
    expect(await s.config.reloadManagedMcpServers({ managedTargets: [a] })).toEqual([a.name, a.originalName]);
    expect(s.config.getMcpServers()?.['docs']).toBeUndefined();
    s.setRead(async () => []);
    expect(await s.config.reloadManagedMcpServers({ managedTargets: [a] })).toEqual([a.name, a.originalName]);
    expect(s.config.getMcpServers()?.['docs'].command).toBe('ordinary');
    const untouched = vi.fn(async () => {});
    expect(await s.config.reloadManagedMcpServers({ managedTargets: [a], beforeReload: untouched })).toEqual([]);
    expect(untouched).not.toHaveBeenCalled();
    await s.config.dispose();
  });

  // 【補足】a が取り下げられても、同じ元の名前 'docs' を持つ別の企業コネクタ（other）が残っていれば、
  // 通常の 'docs' は隠れたまま。
  it('keeps ordinary MCP shadowed when another enterprise item still covers the same name', async () => {
    const other = { ...b, originalName: 'docs' };
    const s = setup([a, other]); await s.config.reloadManagedMcpServers();
    s.setRead(async () => [other]);
    expect(await s.config.reloadManagedMcpServers({ managedTargets: [a] })).toEqual([a.name, 'docs', b.name]);
    expect(s.config.getMcpServers()?.['docs']).toBeUndefined();
    expect(s.config.getManagedMcpServer(b.name)).toBe(other);
    await s.config.dispose();
  });

  // 【補足】再読み込みが実行中に次の再読み込みが要求された場合、前の処理が終わるまで次の読み込みを開始しない（直列化）。
  // 手順: 1 回目の読み込みを barrier で止める → 2 回目を要求 → 読み込み回数が 1 のままであることを確認 →
  // 1 回目を解放 → 最終的に後勝ちの値（v3）になっていること。並行に書き込むと古い結果で上書きされる恐れがあるため。
  it('queues candidate reads until the previous refresh actually finishes', async () => {
    const s = setup(); await s.config.reloadManagedMcpServers();
    const entered = barrier(); const blocked = barrier(); let reads = 0;
    s.setRead(async () => { reads++; if (reads === 1) { entered.release(); await blocked.promise; return [{ ...a, config: { command: 'v2' } }]; } return [{ ...a, config: { command: 'v3' } }]; });
    const first = s.config.reloadManagedMcpServers({ managedTargets: [a] }); await entered.promise;
    const second = s.config.reloadManagedMcpServers({ serverNames: [a.name] });
    await Promise.resolve(); expect(reads).toBe(1);
    blocked.release(); await Promise.all([first, second]);
    expect(s.config.getManagedMcpServer(a.name)?.config.command).toBe('v3');
    await s.config.dispose();
  });

  // 【補足】読み込み中にアカウント世代が変わった場合、その結果は反映せず IDENTITY_CHANGED で reject する。
  // さらに、その失敗が後続の再読み込みを壊さない（毒しない）ことも確認する。
  it('does not commit an in-flight stale identity or poison subsequent refreshes', async () => {
    const s = setup(); await s.config.reloadManagedMcpServers();
    const entered = barrier(); const blocked = barrier();
    s.setRead(async () => { entered.release(); await blocked.promise; return [{ ...a, config: { command: 'stale' } }]; });
    const first = s.config.reloadManagedMcpServers({ managedTargets: [a] }); await entered.promise;
    s.generation('org-user:2'); blocked.release();
    await expect(first).rejects.toMatchObject({ code: 'IDENTITY_CHANGED' });
    expect(s.config.getManagedMcpServer(a.name)).toBe(a);
    s.setRead(async () => []); await s.config.reloadManagedMcpServers();
    expect(s.config.getManagedMcpServers()).toEqual([]);
    await s.config.dispose();
  });
});
