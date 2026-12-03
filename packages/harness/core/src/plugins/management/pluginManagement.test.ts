/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pluginManagement.ts（`/plugins` スラッシュコマンドや `qwen plugins` CLI の
// サブコマンドと、Core の PluginManager とをつなぐ「コマンドアダプター」層）のテスト。
// この層の責務は、(1) 引数の解析、(2) 設定（LoadedSettings）を Core 用のアクセサーに変換して PluginManager に
// 処理を委ねること、(3) 結果を人間向けのメッセージ文字列や JSON に整形すること。
// 実際のインストール等は PluginManager.prototype の各メソッドを spyOn で差し替え、整形結果だけを検証する。
// マーケットプレイス操作（marketplaceOperations / marketplaceManager の一部）もモックしている。
import { BRAND_CLI_BIN } from '../../config/brand.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingScope, type LoadedSettings } from '@qwen-code/resource';
import type { Config } from '../../config/config.js';
import type { LoadedPlugin } from '../types.js';
import type { PluginValidationReport } from '../validation/validatePlugin.js';
import { PluginManager, PluginManagerError } from './pluginManager.js';
import {
  addConfiguredMarketplace,
  removeConfiguredMarketplace,
} from './marketplaceOperations.js';
import {
  listKnownMarketplaces,
  loadKnownMarketplacesConfig,
} from './marketplaceManager.js';
import {
  createCorePluginManager,
  createPluginSettingsAccessor,
} from './pluginManagerSettings.js';

// 【補足】マーケットプレイスの追加・削除はモックにし、コマンド層が正しい引数で呼ぶか・結果をどう整形するかだけを見る。
// marketplaceManager は本物を読み込みつつ、一覧系の 2 関数だけを差し替える（部分モック）。
vi.mock('./marketplaceOperations.js', () => ({
  addConfiguredMarketplace: vi.fn(),
  removeConfiguredMarketplace: vi.fn(),
}));
vi.mock('./marketplaceManager.js', async (original) => ({
  ...(await original<typeof import('./marketplaceManager.js')>()),
  listKnownMarketplaces: vi.fn(() => []),
  loadKnownMarketplacesConfig: vi.fn(() => ({})),
}));
import {
  addMarketplaceForCommand,
  disableAllPluginsForCommand,
  formatPluginMutationMessage,
  formatPluginValidationReport,
  getPluginCommandError,
  inferPluginErrorCode,
  installPluginForCommand,
  listMarketplacesForCommand,
  listPluginsForCommand,
  normalizePluginScope,
  parseBooleanFlag,
  parsePluginArgs,
  parseScopeFlag,
  removeMarketplaceForCommand,
  setPluginEnabledForCommand,
  uninstallPluginForCommand,
  updatePluginForCommand,
  validatePluginReportForCommand,
  PluginCommandError,
} from './pluginManagement.js';

// 【補足】テスト用設定の、スコープごとに保持する部分の型（必要な項目だけ）。
type ScopedSettings = {
  enabledPlugins?: Record<string, boolean>;
  extraKnownMarketplaces?: Record<string, unknown>;
};

// 【補足】LoadedSettings の振る舞いを最小限まねたテスト用オブジェクトを作る。
// - merged: 全スコープを合成した設定（既定値 + 引数で上書き）。
// - scoped: スコープ（User / Project / Local）→ 設定 の Map。forScope() はここから返す。
// - setValue: 'a.b.c' や ['a','b','c'] のパスで値を書き込む（undefined なら削除）。vi.fn で包んであり、
//   「設定が書き換えられたか」を toHaveBeenCalledWith / not.toHaveBeenCalled で検査できる。
// - mutateScope / deleteValue: setValue に委譲する書き換え口。
// 最後の `as unknown as LoadedSettings & {...}` は、本物の型と互換がないテスト用オブジェクトを
// 強制的にその型として扱う二段キャスト（テスト専用のプロパティ setValue / scoped も型に足している）。
function createSettings(args?: {
  merged?: Record<string, unknown>;
  scoped?: Partial<Record<SettingScope, ScopedSettings>>;
}) {
  const scoped = new Map<SettingScope, ScopedSettings>(
    Object.entries(args?.scoped ?? {}).map(([scope, value]) => [
      scope as SettingScope,
      value,
    ]),
  );
  const setValue = vi.fn(
    (scope: SettingScope, path: string | readonly string[], next: unknown) => {
      const keys = typeof path === 'string' ? path.split('.') : [...path];
      const root = structuredClone(scoped.get(scope) ?? {}) as Record<
        string,
        unknown
      >;
      let container = root;
      for (const key of keys.slice(0, -1)) {
        const current = container[key];
        if (!current || typeof current !== 'object' || Array.isArray(current)) {
          container[key] = {};
        }
        container = container[key] as Record<string, unknown>;
      }
      const key = keys.at(-1);
      if (!key) return false;
      if (next === undefined) delete container[key];
      else container[key] = next;
      scoped.set(scope, root as ScopedSettings);
      return true;
    },
  );
  return {
    isTrusted: true,
    merged: {
      enabledPlugins: {},
      blockedMarketplaces: [],
      strictKnownMarketplaces: false,
      ...(args?.merged ?? {}),
    },
    forScope: (scope: SettingScope) => ({
      settings: scoped.get(scope) ?? {},
    }),
    setValue,
    deleteValue: (scope: SettingScope, path: readonly string[]) =>
      setValue(scope, path, undefined),
    mutateScope: (
      scope: SettingScope,
      mutation: (editor: {
        set: (path: readonly string[], value: unknown) => void;
        delete: (path: readonly string[]) => void;
      }) => void,
    ) => {
      mutation({
        set: (path, value) => {
          setValue(scope, path, value);
        },
        delete: (path) => {
          setValue(scope, path, undefined);
        },
      });
      return true;
    },
    scoped,
  } as unknown as LoadedSettings & {
    setValue: ReturnType<typeof vi.fn>;
    scoped: Map<SettingScope, ScopedSettings>;
  };
}

// 【補足】コマンドアダプター（設定の受け渡しと結果の整形）のテスト群。
describe('plugin command adapter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】組み込み（builtin）プラグインの有効/無効切り替えは、config.getPluginManagerFactory() が返す
  // 製品固有の PluginManager の setBuiltinEnabled() で事前チェックされる。そこで拒否されたら
  // エラーを投げ、設定の書き込み（setValue）もプラグインの再読み込み（reloadPlugins）もしないこと。
  it('checks builtin writes through the product factory before changing settings or reloading', async () => {
    const settings = createSettings();
    const manager = createCorePluginManager(settings);
    const write = vi
      .spyOn(manager, 'setBuiltinEnabled')
      .mockReturnValueOnce({ ok: false, error: 'Excluded by the host' });
    const reloadPlugins = vi.fn();
    const plugin = {
      name: 'host-tool',
      source: 'builtin',
      isBuiltin: true,
    } as LoadedPlugin;
    const config = {
      getPlugins: () => [plugin],
      getPluginManagerFactory: () => () => manager,
      reloadPlugins,
    } as unknown as Config;
    await expect(
      setPluginEnabledForCommand({
        settings,
        config,
        plugin: 'host-tool',
        enabled: false,
      }),
    ).rejects.toThrow('Excluded by the host');
    expect(write).toHaveBeenCalledWith({
      pluginId: 'host-tool@builtin',
      enabled: false,
      loadedPlugins: [plugin],
    });
    expect(settings.setValue).not.toHaveBeenCalled();
    expect(reloadPlugins).not.toHaveBeenCalled();
  });

  // 【補足】組み込みプラグイン root を有効化すると依存先 host-owned@mp も有効化する必要があるが、
  // 製品側の ProductManager はそれを除外対象（isPluginExcluded）にしている。依存の書き込みも製品の
  // マネージャー経由で判定されるため、「unsupported in this runtime」で拒否され、設定は一切変わらない。
  // 除外判定を迂回して依存先だけ有効化されてしまう抜け道がないことの確認。
  it('keeps builtin dependency writes on the product manager path', async () => {
    class ProductManager extends PluginManager {
      protected override isPluginExcluded(id: string): boolean {
        return id === 'host-owned@mp' || super.isPluginExcluded(id);
      }
    }
    const settings = createSettings({
      merged: {
        enabledPlugins: { 'root@builtin': false, 'host-owned@mp': false },
      },
    });
    const plugins = [
      {
        name: 'root',
        source: 'builtin',
        isBuiltin: true,
        enabled: false,
        manifest: { name: 'root', dependencies: ['host-owned@mp'] },
      },
      {
        name: 'host-owned',
        source: 'mp',
        enabled: false,
        manifest: { name: 'host-owned' },
      },
    ] as LoadedPlugin[];
    const reloadPlugins = vi.fn();
    const config = {
      getPlugins: () => plugins,
      getPluginManagerFactory:
        () => (host: ConstructorParameters<typeof PluginManager>[0]) =>
          new ProductManager(host),
      reloadPlugins,
    } as unknown as Config;
    await expect(
      setPluginEnabledForCommand({
        settings,
        config,
        plugin: 'root',
        enabled: true,
      }),
    ).rejects.toThrow('unsupported in this runtime');
    expect(settings.setValue).not.toHaveBeenCalled();
    expect(reloadPlugins).not.toHaveBeenCalled();
  });

  // 【補足】組み込みプラグインはマーケットプレイスからインストールされたものではないので、通常のインストール済み
  // プラグイン用の PluginManager.setEnabled は使わず、user 設定の enabledPlugins に直接書き込む。
  // さらに実行中の MCP サーバー（プラグインが提供するツールサーバー）の停止/起動順序も検証する:
  //   - 無効化: stop（MCP 停止）→ reload（プラグイン再読み込み）→ skills（スキル再読み込み）
  //   - 有効化: reload → skills → start（MCP 起動）
  // events 配列に各処理の呼び出し順を記録して比較している。
  it.each([false, true])(
    'applies builtin enabled=%s without a marketplace installation',
    async (enabled) => {
      const plugin = {
        name: 'demo-builtin',
        source: 'builtin',
        repository: 'builtin',
        isBuiltin: true,
        enabled: !enabled,
        path: '/plugins/demo-builtin',
        manifest: { name: 'demo-builtin', version: '1' },
        mcpServers: { 'demo-builtin': { command: 'runtime' } },
      } as LoadedPlugin;
      const settings = createSettings({
        merged: { enabledPlugins: { 'demo-builtin@builtin': !enabled } },
      });
      const events: string[] = [];
      const stopPlugin = vi.fn(async () => {
        events.push('stop');
      });
      const startPlugin = vi.fn(async () => {
        events.push('start');
      });
      const reloadSkills = vi.fn(async () => {
        events.push('skills');
      });
      const config = {
        getPlugins: () => [plugin],
        getMcpClientManager: () => ({ stopPlugin, startPlugin }),
        reloadPlugins: vi.fn(async () => {
          events.push('reload');
          return { enabled: [{ ...plugin, enabled }], errors: [] };
        }),
        reloadSkills,
      } as unknown as Config;
      const installedToggle = vi.spyOn(PluginManager.prototype, 'setEnabled');
      await expect(
        setPluginEnabledForCommand({
          plugin: 'demo-builtin@builtin',
          enabled,
          settings,
          config,
        }),
      ).resolves.toContain(enabled ? 'enabled' : 'disabled');
      expect(installedToggle).not.toHaveBeenCalled();
      expect(settings.setValue).toHaveBeenCalledWith(
        SettingScope.User,
        ['enabledPlugins', 'demo-builtin@builtin'],
        enabled,
      );
      expect(events).toEqual(
        enabled ? ['reload', 'skills', 'start'] : ['stop', 'reload', 'skills'],
      );
      expect(enabled ? startPlugin : stopPlugin).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'demo-builtin',
          id: 'demo-builtin@builtin',
        }),
      );
    },
  );

  // 【補足】無効化時に MCP サーバーの停止が失敗したら、エラーを呼び出し元へ伝え、再読み込みもせず、
  // プラグインの enabled も true のまま残す（中途半端な状態にせず、利用者が再試行できるようにする）。
  it('reports a builtin MCP stop failure and keeps runtime state available for retry', async () => {
    const plugin = {
      name: 'demo-builtin',
      source: 'builtin',
      repository: 'builtin',
      isBuiltin: true,
      enabled: true,
      path: '/plugins/demo-builtin',
      manifest: { name: 'demo-builtin', version: '1' },
      mcpServers: { 'demo-builtin': { command: 'runtime' } },
    } as LoadedPlugin;
    const reloadPlugins = vi.fn();
    const config = {
      getPlugins: () => [plugin],
      reloadPlugins,
      getMcpClientManager: () => ({
        stopPlugin: vi.fn().mockRejectedValue(new Error('stop failed')),
      }),
    } as unknown as Config;
    await expect(
      setPluginEnabledForCommand({
        plugin: 'demo-builtin@builtin',
        enabled: false,
        settings: createSettings(),
        config,
      }),
    ).rejects.toThrow('stop failed');
    expect(reloadPlugins).not.toHaveBeenCalled();
    expect(plugin.enabled).toBe(true);
  });

  // 【補足】PluginCommandError は Core の構造化エラー（PluginError）を保持し、PluginManagerError の
  // サブクラスとして扱える。getPluginCommandError で元のエラーを取り出せ、inferPluginErrorCode で
  // 機械可読なエラーコード（ここでは plugin_manifest_invalid）に変換できることを確認する。
  it('keeps structured Core errors available to command callers', () => {
    const pluginError = {
      type: 'manifest-parse-error' as const,
      source: 'market',
      plugin: 'demo',
      manifestPath: '/demo/plugin.json',
      parseError: 'invalid manifest',
    };
    const error = new PluginCommandError(pluginError);

    expect(error).toBeInstanceOf(PluginManagerError);
    expect(getPluginCommandError(error)).toEqual(pluginError);
    expect(inferPluginErrorCode(error)).toBe('plugin_manifest_invalid');
  });

  // 【補足】createPluginSettingsAccessor() は LoadedSettings を Core 用の PluginSettingsAccessor に変換する。
  // Core 側は LoadedSettings（CLI の設定クラス）を直接知らずに、合成済み設定・スコープ別設定の取得と
  // 有効/無効の書き込みができる（依存方向を一方向に保つためのアダプター）。
  it('adapts merged and scoped settings without exposing LoadedSettings to Core', () => {
    const settings = createSettings({
      merged: {
        enabledPlugins: { 'demo@mp': true },
        blockedMarketplaces: ['Internal'],
        strictKnownMarketplaces: true,
      },
      scoped: {
        [SettingScope.Project]: {
          enabledPlugins: { 'project@mp': true },
          extraKnownMarketplaces: {
            mp: { source: { source: 'github', repo: 'owner/mp' } },
          },
        },
      },
    });
    const accessor = createPluginSettingsAccessor(settings);

    expect(accessor.getMergedSettings()).toEqual({
      enabledPlugins: { 'demo@mp': true },
      blockedMarketplaces: ['Internal'],
      strictKnownMarketplaces: true,
    });
    expect(accessor.getScopedEnabledPlugins('project')).toEqual({
      'project@mp': true,
    });
    expect(accessor.getScopedExtraKnownMarketplaces('project')).toEqual({
      mp: { source: { source: 'github', repo: 'owner/mp' } },
    });

    accessor.setPluginEnabled('local', 'local@mp', false);
    expect(settings.scoped.get(SettingScope.Local)?.enabledPlugins).toEqual({
      'local@mp': false,
    });
  });

  // 【補足】インストール処理自体は Core（PluginManager.install）が担い、コマンド層は結果を
  // 「installed successfully」＋注意書き（notices）のメッセージにまとめて返すだけであることを確認する。
  it('formats install results while Core owns installation', async () => {
    vi.spyOn(PluginManager.prototype, 'install').mockResolvedValue({
      pluginId: 'demo@mp',
      version: '1.2.3',
      installPath: '/plugins/demo',
      notices: [
        'Note: "demo@mp" is currently shadowed by organization-managed "demo@qoder-enterprise-acme". It will become active if the organization-managed plugin is removed.',
      ],
      runtimeReloadRequired: true,
    });

    const result = await installPluginForCommand({
      plugin: 'demo@mp',
      scope: 'user',
      settings: createSettings(),
    });

    expect(result).toEqual({
      message:
        'Plugin "demo@mp" installed successfully. Note: "demo@mp" is currently shadowed by organization-managed "demo@qoder-enterprise-acme". It will become active if the organization-managed plugin is removed.',
      runtimeReloadRequired: true,
      pluginId: 'demo@mp',
      version: '1.2.3',
      installPath: '/plugins/demo',
    });
  });

  // 【補足】アンインストール・更新・無効化・一括無効化それぞれの結果メッセージを検証する。
  // 例: 逆依存がある場合の警告、管理者ロックで飛ばした件数、再読み込みが必要な場合の「Run /plugins reload」の案内。
  it('formats uninstall, update, enable and disable-all results', async () => {
    vi.spyOn(PluginManager.prototype, 'uninstall').mockResolvedValue({
      pluginId: 'demo@mp',
      scope: 'user',
      fullyRemoved: false,
      reverseDependents: ['consumer@mp'],
      runtimeReloadRequired: true,
    });
    vi.spyOn(PluginManager.prototype, 'update').mockResolvedValue({
      pluginId: 'demo@mp',
      runtimeReloadRequired: true,
    });
    vi.spyOn(PluginManager.prototype, 'setEnabled').mockResolvedValue({
      pluginId: 'demo@mp',
      enabled: false,
      runtimeReloadRequired: true,
    });
    vi.spyOn(PluginManager.prototype, 'disableAll').mockResolvedValue({
      disabledCount: 2,
      skippedLocked: 1,
      runtimeReloadRequired: true,
    });
    const settings = createSettings();

    await expect(
      uninstallPluginForCommand({
        plugin: 'demo@mp',
        scope: 'user',
        settings,
      }),
    ).resolves.toMatchObject({
      message:
        'Plugin "demo@mp" removed from scope "user". Warning: required by consumer@mp.',
    });
    await expect(
      updatePluginForCommand({
        plugin: 'demo@mp',
        scope: 'user',
        settings,
      }),
    ).resolves.toBe(
      'Plugin "demo@mp" updated successfully. Run /plugins reload to apply.',
    );
    await expect(
      setPluginEnabledForCommand({
        plugin: 'demo@mp',
        enabled: false,
        settings,
      }),
    ).resolves.toBe('Plugin "demo@mp" disabled. Run /plugins reload to apply.');
    await expect(disableAllPluginsForCommand(settings)).resolves.toBe(
      'Disabled 2 plugin(s). Skipped 1 admin-enforced plugin(s). Run /plugins reload to apply.',
    );
  });

  // 【補足】インストールされていないのに設定だけ残っている（stale な）プラグインを無効化した場合は、
  // 実行中のプラグインには影響しないので、再読み込みの案内を付けない別メッセージになる。
  it('keeps stale-setting disable output distinct from runtime reload output', async () => {
    vi.spyOn(PluginManager.prototype, 'setEnabled').mockResolvedValue({
      pluginId: 'missing@mp',
      enabled: false,
      staleSettingDisabled: true,
      runtimeReloadRequired: false,
    });

    await expect(
      setPluginEnabledForCommand({
        plugin: 'missing@mp',
        enabled: false,
        settings: createSettings(),
      }),
    ).resolves.toBe('Stale plugin setting "missing@mp" disabled.');
  });

  // 【補足】一覧表示: 既定はテキスト形式（ID・バージョン・スコープ・状態）、json: true なら JSON 文字列。
  // available: true を付けると、マーケットプレイスで入手可能なプラグインも JSON に含まれる。
  it('formats text and JSON list results returned by Core', async () => {
    vi.spyOn(PluginManager.prototype, 'list').mockResolvedValue({
      installed: [
        {
          id: 'demo@mp',
          name: 'demo',
          source: 'demo@mp',
          version: '1.2.3',
          scope: 'project',
          enabled: true,
          canDisable: true,
          projectPath: '/workspace/project',
          installPath: '/demo',
        },
      ],
      available: [
        {
          pluginId: 'other@mp',
          name: 'other',
          marketplaceName: 'mp',
          source: './other',
        },
      ],
      staleSettings: [],
      warnings: [],
    });
    const settings = createSettings();

    await expect(listPluginsForCommand({ settings })).resolves.toBe(
      'demo@mp v1.2.3\n  Scope: project\n  Status: enabled',
    );
    const json = await listPluginsForCommand({
      settings,
      json: true,
      available: true,
    });
    expect(JSON.parse(json)).toEqual({
      installed: [
        expect.objectContaining({
          id: 'demo@mp',
          enabled: true,
          projectPath: '/workspace/project',
        }),
      ],
      available: [expect.objectContaining({ pluginId: 'other@mp' })],
    });
  });

  // 【補足】書き込み口（setValue / mutateScope）を持たない読み取り専用のスナップショットを渡した場合:
  //   - 書き込み系メソッドは「read-only」エラーを投げる。
  //   - 読み取りは問題なく動き、どのスコープで有効化されたか（ここでは project）も正しく判定できる。
  // 読み取り専用の場面（一覧表示など）でも設定の意図を失わないことの確認。
  it('preserves scoped plugin intent with a read-only SettingsService snapshot', () => {
    const settings = createSettings({
      merged: { enabledPlugins: { 'demo@mp': true } },
      scoped: {
        [SettingScope.Project]: { enabledPlugins: { 'demo@mp': true } },
      },
    });
    const snapshot = {
      isTrusted: true,
      merged: settings.merged,
      forScope: settings.forScope,
    };
    const manager = createCorePluginManager(snapshot);
    const accessor = createPluginSettingsAccessor(snapshot);
    expect(() =>
      accessor.setPluginEnabled('project', 'demo@mp', false),
    ).toThrow('read-only');
    expect(() =>
      accessor.patchScopedEnabledPlugins('project', { 'demo@mp': false }),
    ).toThrow('read-only');
    expect(
      manager.getStaleEnabledPluginSettings({ version: 2, plugins: {} }),
    ).toEqual([{ pluginId: 'demo@mp', scope: 'project' }]);
    expect(settings.setValue).not.toHaveBeenCalled();
  });

  // 【補足】プロジェクトの信頼（trust）状態による違いを検証する。信頼されていない（isTrusted=false）
  // プロジェクトでは、リポジトリに含まれる project スコープの設定（enabledPlugins や extraKnownMarketplaces）を
  // 無視する。悪意あるリポジトリを開いただけで任意のプラグインやマーケットプレイスが有効になるのを防ぐセキュリティ対策。
  // local スコープ（利用者個人の設定）は信頼状態に関係なく読まれ、元の設定データ自体は変更されない。
  it.each([false, true])(
    'respects project trust for raw snapshot layers: %s',
    (isTrusted) => {
      const settings = createSettings({
        merged: { enabledPlugins: { 'demo@mp': true } },
        scoped: {
          [SettingScope.User]: { enabledPlugins: { 'demo@mp': true } },
          [SettingScope.Project]: {
            enabledPlugins: { 'demo@mp': true },
            extraKnownMarketplaces: {
              projectMarket: {
                source: { source: 'directory', path: '/project/market' },
              },
            },
          },
          [SettingScope.Local]: { enabledPlugins: { 'local@mp': true } },
        },
      });
      const snapshot = {
        isTrusted,
        merged: settings.merged,
        forScope: settings.forScope,
      };
      const accessor = createPluginSettingsAccessor(snapshot);
      const manager = createCorePluginManager(snapshot);
      expect(
        manager.getStaleEnabledPluginSettings({ version: 2, plugins: {} }),
      ).toEqual([
        { pluginId: 'demo@mp', scope: isTrusted ? 'project' : 'user' },
      ]);
      expect(accessor.getScopedEnabledPlugins('project')).toEqual(
        isTrusted ? { 'demo@mp': true } : {},
      );
      expect(
        Object.keys(accessor.getScopedExtraKnownMarketplaces('project')),
      ).toEqual(isTrusted ? ['projectMarket'] : []);
      expect(accessor.getScopedEnabledPlugins('local')).toEqual({
        'local@mp': true,
      });
      expect(
        settings.forScope(SettingScope.Project).settings.enabledPlugins,
      ).toEqual({ 'demo@mp': true });
    },
  );

  // 【補足】設定にだけ残っている（stale な）プラグインは既定の一覧に表示せず、
  // インストール済みが無ければ「No plugins installed」の案内を出す。
  it('does not render settings-only plugin intent in the default list', async () => {
    vi.spyOn(PluginManager.prototype, 'list').mockResolvedValue({
      installed: [],
      staleSettings: [{ pluginId: 'foreign@unknown-market', scope: 'user' }],
      warnings: [],
    });

    await expect(
      listPluginsForCommand({ settings: createSettings() }),
    ).resolves.toBe(
      `No plugins installed. Use \`${BRAND_CLI_BIN} plugins install\` to install a plugin.`,
    );
  });

  // 【補足】プラグイン検証は Core（PluginManager.validate）に委ね、検証レポートの人間向け表示への整形は
  // CLI 側（formatPluginValidationReport）が担う、という役割分担の確認。
  it('delegates validation and keeps presentation in CLI', async () => {
    const report = {
      schemaVersion: 1,
      validator: { name: BRAND_CLI_BIN, version: 'test' },
      valid: true,
      target: { inputPath: '/plugins/demo', resolvedPath: '/plugins/demo' },
      plugin: { name: 'demo' },
      diagnostics: [],
      summary: { errorCount: 0, warningCount: 0, componentCount: 0 },
    } as PluginValidationReport;
    vi.spyOn(PluginManager.prototype, 'validate').mockResolvedValue(report);

    await expect(validatePluginReportForCommand('/plugins/demo')).resolves.toBe(
      report,
    );
    expect(formatPluginValidationReport(report)).toContain(
      'Plugin "demo" is valid and ready to install.',
    );
  });
});

// 【補足】コマンド引数の解析ヘルパーのテスト群。
describe('plugin command parsing', () => {
  // 【補足】スコープ未指定は 'user'、--scope / --json などのフラグを取り出して残りの引数（rest）と分ける。
  it('normalizes scope and extracts command flags', () => {
    expect(normalizePluginScope(undefined)).toBe('user');
    expect(parseScopeFlag(['demo', '--scope', 'project'])).toEqual({
      scope: 'project',
      rest: ['demo'],
    });
    expect(parseBooleanFlag(['demo', '--json'], ['--json'])).toEqual({
      enabled: true,
      rest: ['demo'],
    });
    expect(parsePluginArgs('install demo')).toEqual(['install', 'demo']);
  });

  // 【補足】'managed' は管理者専用のスコープなので、利用者がコマンドで指定することはできない。
  it('rejects unsupported scopes', () => {
    expect(() => normalizePluginScope('managed')).toThrow(
      'Valid scopes: user, project, local',
    );
  });

  // 【補足】実行中の状態に影響する変更（runtimeReloadRequired: true）のときだけ再読み込みの案内を付ける。
  it('adds the reload hint only for runtime mutations', () => {
    expect(
      formatPluginMutationMessage({
        message: 'Installed.',
        runtimeReloadRequired: true,
      }),
    ).toBe('Installed. Run /plugins reload to apply.');
    expect(
      formatPluginMutationMessage({
        message: 'Already current.',
        runtimeReloadRequired: false,
      }),
    ).toBe('Already current.');
  });
});

// 【補足】CLI 側に残っているマーケットプレイス系コマンドのメッセージ整形のテスト群。
describe('marketplace commands retained in CLI', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】既に取り込み済み（alreadyMaterialized）のマーケットプレイスを追加した場合のメッセージ。
  it('reports an existing marketplace declaration in the requested scope', async () => {
    vi.mocked(addConfiguredMarketplace).mockResolvedValue({
      name: 'team-market',
      alreadyMaterialized: true,
    });
    const args = {
      settings: createSettings(),
      sourceInput: './market',
      scope: 'project' as const,
    };

    await expect(addMarketplaceForCommand(args)).resolves.toBe(
      'Marketplace "team-market" already exists. Declared in project settings.',
    );
    expect(addConfiguredMarketplace).toHaveBeenCalledWith(args);
  });

  // 【補足】1 つのスコープの宣言だけ外した（scope-only）場合、他で宣言が残るのでプラグインは残した旨を伝える。
  // また removeConfiguredMarketplace には製品の除外判定関数（isPluginExcluded）が渡されることも確認する。
  it('reports retained plugins after removing a single scope declaration', async () => {
    vi.mocked(removeConfiguredMarketplace).mockResolvedValue({
      kind: 'scope-only',
      scope: 'project',
      keptCount: 1,
    });
    const args = {
      settings: createSettings(),
      name: 'team-market',
      scope: 'project' as const,
    };

    await expect(removeMarketplaceForCommand(args)).resolves.toBe(
      'Marketplace "team-market" removed from project settings. It is still declared elsewhere, so 1 installed plugin was kept. Run /plugins reload to apply.',
    );
    expect(removeConfiguredMarketplace).toHaveBeenCalledWith({
      ...args,
      isPluginExcluded: expect.any(Function),
    });
  });

  // 【補足】完全削除した場合は、アンインストールした件数とキャッシュを孤児扱いにした旨を伝える。
  it('reports uninstall impact when removing a marketplace', async () => {
    vi.mocked(removeConfiguredMarketplace).mockResolvedValue({
      kind: 'removed',
      removedCount: 2,
      skippedCacheRemoval: false,
    });

    await expect(
      removeMarketplaceForCommand({
        settings: createSettings(),
        name: 'team-market',
      }),
    ).resolves.toBe(
      'Marketplace "team-market" removed. Uninstalled 2 installed plugins from it; plugin caches were marked orphaned. Run /plugins reload to apply.',
    );
  });

  // 【補足】ポリシーでブロックされたマーケットプレイス（blockedMarketplaces）は一覧に出さない。
  // 'BLOCKED' と大文字で指定しても 'blocked' が除外されるので、名前の比較は大文字小文字を区別しない。
  it('filters blocked marketplaces from list output', () => {
    vi.mocked(listKnownMarketplaces).mockReturnValue(['visible', 'blocked']);
    vi.mocked(loadKnownMarketplacesConfig).mockReturnValue({
      visible: {
        source: { source: 'directory', path: '/visible' },
        installLocation: '/cache/visible',
        lastUpdated: '2026-01-01T00:00:00.000Z',
      },
      blocked: {
        source: { source: 'directory', path: '/blocked' },
        installLocation: '/cache/blocked',
        lastUpdated: '2026-01-01T00:00:00.000Z',
      },
    });
    const settings = createSettings({
      merged: { blockedMarketplaces: ['BLOCKED'] },
    });

    expect(listMarketplacesForCommand(settings.merged)).toContain('visible');
    expect(listMarketplacesForCommand(settings.merged)).not.toContain(
      'blocked\n',
    );
  });
});
