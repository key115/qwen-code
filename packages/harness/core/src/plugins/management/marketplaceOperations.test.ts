/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: marketplaceOperations.ts の addConfiguredMarketplace() /
// removeConfiguredMarketplace() のテスト。これらは「settings（設定ファイル）への宣言」と
// 「マーケットプレイスの実体（キャッシュ・登録一覧）」の両方を整合的に更新する上位操作。
// 実体側（marketplaceManager / installedPluginsManager / キャッシュ無効化 / 入力解析）はすべて vi.mock で
// モックし、settings がどう書き換わるか・どの下位関数がどの引数で呼ばれるかだけに注目して検証する。
import {
  LoadedSettings,
  SettingScope,
  type MergedSettings,
  type Settings,
} from '@qwen-code/resource';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseMarketplaceInput } from '../parseMarketplaceInput.js';
import { clearAllPluginCaches } from '../refresh.js';
import {
  getInstalledPluginsForMarketplace,
  invalidateInstalledPluginsCache,
} from './installedPluginsManager.js';
import {
  addMarketplaceSourceFromSource,
  loadKnownMarketplacesConfig,
  removeMarketplaceSource,
} from './marketplaceManager.js';
import {
  addConfiguredMarketplace,
  removeConfiguredMarketplace,
} from './marketplaceOperations.js';
import { PluginManager } from './pluginManager.js';
import { createCorePluginManager } from './pluginManagerSettings.js';

// 【補足】下位モジュールをすべてモックに差し替える。vi.mock はファイル先頭へ巻き上げられ、
// 上の import はモック版を受け取る。ファクトリで列挙した関数だけを持つ完全モック（他の export は存在しない）。
vi.mock('../parseMarketplaceInput.js', () => ({
  parseMarketplaceInput: vi.fn(),
}));
vi.mock('../refresh.js', () => ({ clearAllPluginCaches: vi.fn() }));
vi.mock('./installedPluginsManager.js', () => ({
  getInstalledPluginsForMarketplace: vi.fn(),
  invalidateInstalledPluginsCache: vi.fn(),
}));
vi.mock('./marketplaceManager.js', () => ({
  addMarketplaceSourceFromSource: vi.fn(),
  loadKnownMarketplacesConfig: vi.fn(),
  removeMarketplaceSource: vi.fn(),
}));

// 【補足】テスト共通の固定値。installedId はこのマーケットプレイス由来のプラグイン、excludedId はホスト製品が
// 管理する（PluginManager の除外対象になり得る）プラグイン、otherId は別マーケットプレイスのプラグイン。
// `as const` はリテラル型として固定する指定（source が string ではなく 'directory' 型になる）。
const marketplace = 'demo-market';
const localSource = { source: 'directory', path: '/absolute/market' } as const;
const declaration = { source: 'owner/repo', type: 'github' };
const installedId = `one@${marketplace}`;
const excludedId = `host-owned@${marketplace}`;
const otherId = 'one@another-market';

// 【補足】user / project / local の 3 スコープの設定を持つ LoadedSettings をメモリ上だけで作るヘルパー。
// 第 1 引数のオブジェクトは設定の読み込み・マージ処理の差し替え口で、ここでは何もしない実装を渡している
// （ファイル I/O を伴わず、settings.forScope(...).settings を直接検査できるようにするため）。
// structuredClone はオブジェクトの深いコピー（Java の deep clone 相当）。
function createSettings(
  user: Settings = {},
  project: Settings = {},
  local: Settings = {},
) {
  const file = (settings: Settings) => ({
    path: '',
    settings,
    originalSettings: structuredClone(settings),
  });
  return new LoadedSettings(
    {
      merge: () => ({}) as MergedSettings,
      runtimeValues: (settings) => settings,
      normalizeOriginal: () => {},
      resolveEnvironment: (settings) => settings,
      normalizeDisplaySettings: () => {},
      readFile: () => ({ settings: {}, originalSettings: {} }),
    },
    file(user),
    file(project),
    file(local),
    true,
  );
}

describe('configured marketplaces', () => {
  // 【補足】毎回モックを初期化し、登録一覧（known_marketplaces）に demo-market が既にある状態を用意する。
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(loadKnownMarketplacesConfig).mockReturnValue({
      [marketplace]: {
        source: localSource,
        installLocation: '/cache/market',
        lastUpdated: '2026-01-01T00:00:00.000Z',
      },
    });
  });

  // 【補足】it.each でスコープごとに同じテストを繰り返す（パラメータ化テスト。JUnit の @ParameterizedTest 相当）。
  // 各行は [スコープ名, SettingScope, ユーザー入力, settings に保存されるべき path]。検証内容:
  //   - project / local スコープでは、相対パス入力（./ や ..\）が前後の空白だけ除いて入力どおり保存される
  //     （チームで共有する設定にマシン固有の絶対パスを書かないため）。
  //   - user スコープでは、解決済みの絶対パス（localSource.path）が保存される。
  //   - いずれも addMarketplaceSourceFromSource に進捗コールバックが渡され、キャッシュがクリアされる。
  it.each([
    ['project', SettingScope.Project, ' ./市场 name ', './市场 name'],
    ['local', SettingScope.Local, '..\\市场 name', '..\\市场 name'],
    ['user', SettingScope.User, './市场 name', localSource.path],
  ] as const)(
    'persists the right source path in %s settings',
    async (scope, settingScope, input, path) => {
      vi.mocked(parseMarketplaceInput).mockResolvedValue(localSource);
      vi.mocked(addMarketplaceSourceFromSource).mockResolvedValue({
        name: marketplace,
        marketplace: { name: marketplace, plugins: [] },
        resolvedSource: localSource,
        alreadyMaterialized: true,
      });
      const settings = createSettings();
      const onProgress = vi.fn();

      await expect(
        addConfiguredMarketplace({
          settings,
          sourceInput: input,
          scope,
          onProgress,
        }),
      ).resolves.toEqual({ name: marketplace, alreadyMaterialized: true });

      expect(addMarketplaceSourceFromSource).toHaveBeenCalledWith(
        localSource,
        onProgress,
      );
      expect(
        settings.forScope(settingScope).settings.extraKnownMarketplaces,
      ).toEqual({
        [marketplace]: { source: { ...localSource, path } },
      });
      expect(clearAllPluginCaches).toHaveBeenCalledWith({
        clearOrphanExclusions: false,
      });
    },
  );

  // 【補足】user と project の両方で宣言されているとき、project の宣言だけを外す場合は「scope-only」削除になる:
  // 他スコープの宣言・有効化設定（enabledPlugins）は残し、実体（removeMarketplaceSource）は消さない。
  // keptCount はまだこのマーケットプレイスを使っているインストール数。
  it('removes only the selected declaration while the marketplace is declared elsewhere', async () => {
    vi.mocked(getInstalledPluginsForMarketplace).mockReturnValue({
      pluginIds: [installedId],
      orphanedPaths: [],
      installationCount: 1,
    });
    const settings = createSettings(
      { extraKnownMarketplaces: { [marketplace]: declaration } },
      {
        extraKnownMarketplaces: { [marketplace]: declaration },
        enabledPlugins: { [installedId]: true },
      },
    );

    await expect(
      removeConfiguredMarketplace({
        settings,
        name: marketplace,
        scope: 'project',
      }),
    ).resolves.toEqual({ kind: 'scope-only', scope: 'project', keptCount: 1 });

    expect(
      settings.project.settings.extraKnownMarketplaces?.[marketplace],
    ).toBeUndefined();
    expect(
      settings.user.settings.extraKnownMarketplaces?.[marketplace],
    ).toEqual(declaration);
    expect(settings.project.settings.enabledPlugins).toEqual({
      [installedId]: true,
    });
    expect(removeMarketplaceSource).not.toHaveBeenCalled();
    expect(invalidateInstalledPluginsCache).not.toHaveBeenCalled();
    expect(clearAllPluginCaches).toHaveBeenCalledWith({
      clearOrphanExclusions: false,
    });
  });

  // 【補足】スコープ未指定（全スコープ）または、宣言が user にしかない状態で user を指定した場合は完全削除になる:
  //   1. removeMarketplaceSource（実体の削除）が除外判定関数付きで呼ばれる。
  //   2. 全スコープの宣言が消え、全スコープの enabledPlugins からこのマーケットプレイスのプラグインが消える
  //      （別マーケットプレイスの otherId は残る）。
  //   3. インストール台帳キャッシュの無効化とプラグインキャッシュのクリアが行われる。
  // `...(cond && {...})` は条件が真のときだけプロパティを足す TypeScript/JS の慣用句（偽なら何も展開しない）。
  it.each([undefined, 'user'] as const)(
    'fully removes the marketplace for scope %s',
    async (scope) => {
      vi.mocked(removeMarketplaceSource).mockResolvedValue({
        removedPluginIds: [installedId],
        orphanedPaths: [],
        skippedCacheRemoval: true,
      });
      const settings = createSettings(
        {
          extraKnownMarketplaces: { [marketplace]: declaration },
          enabledPlugins: { [installedId]: true, [excludedId]: true },
        },
        {
          ...(scope === undefined && {
            extraKnownMarketplaces: { [marketplace]: declaration },
          }),
          enabledPlugins: { [installedId]: false, [otherId]: true },
        },
        { enabledPlugins: { [installedId]: true, [otherId]: false } },
      );

      await expect(
        removeConfiguredMarketplace({
          settings,
          name: marketplace,
          scope,
        }),
      ).resolves.toEqual({
        kind: 'removed',
        removedCount: 1,
        skippedCacheRemoval: true,
      });

      expect(removeMarketplaceSource).toHaveBeenCalledWith(
        marketplace,
        expect.any(Function),
      );
      expect(
        settings.user.settings.extraKnownMarketplaces?.[marketplace],
      ).toBeUndefined();
      expect(
        settings.project.settings.extraKnownMarketplaces?.[marketplace],
      ).toBeUndefined();
      expect(settings.user.settings.enabledPlugins).toEqual({});
      expect(settings.project.settings.enabledPlugins).toEqual({
        [otherId]: true,
      });
      expect(settings.local.settings.enabledPlugins).toEqual({
        [otherId]: false,
      });
      expect(clearAllPluginCaches).toHaveBeenCalledWith({
        clearOrphanExclusions: false,
      });
      expect(invalidateInstalledPluginsCache).toHaveBeenCalledOnce();
    },
  );

  // 【補足】PluginManager のサブクラスで isPluginExcluded() をオーバーライドし（ホスト製品の拡張を想定）、
  // 除外対象のプラグインは
  //   - enabledPlugins の設定から削除されず、
  //   - removeMarketplaceSource に渡される除外関数でも true になる（インストール記録も消されない）
  // ことを確認する。設定の掃除とインストール記録の掃除で、同じ除外ルールが一貫して使われることが目的。
  it('uses the manager exclusion for both installation cleanup and enabled settings', async () => {
    class ProductManager extends PluginManager {
      protected override isPluginExcluded(id: string): boolean {
        return (
          id === installedId || id === excludedId || super.isPluginExcluded(id)
        );
      }
    }
    const settings = createSettings({
      extraKnownMarketplaces: { [marketplace]: declaration },
      enabledPlugins: {
        [installedId]: true,
        [`ordinary@${marketplace}`]: true,
        [excludedId]: false,
      },
    });
    vi.mocked(removeMarketplaceSource).mockResolvedValueOnce({
      removedPluginIds: [`ordinary@${marketplace}`],
      orphanedPaths: [],
    });
    const manager = createCorePluginManager(settings, {
      factory: (host) => new ProductManager(host),
    });
    await manager.removeMarketplace({ settings, name: marketplace });
    expect(settings.user.settings.enabledPlugins).toEqual({
      [installedId]: true,
      [excludedId]: false,
    });
    const exclusion = vi.mocked(removeMarketplaceSource).mock.calls[0][1]!;
    expect(exclusion(installedId)).toBe(true);
    expect(exclusion(excludedId)).toBe(true);
    expect(exclusion(`ordinary@${marketplace}`)).toBe(false);
  });

  // 【補足】宣言のないスコープ（project）からの削除はエラーにし、実体削除もキャッシュクリアも行わない。
  it('rejects a scope that has no declaration', async () => {
    const settings = createSettings({
      extraKnownMarketplaces: { [marketplace]: declaration },
    });

    await expect(
      removeConfiguredMarketplace({
        settings,
        name: marketplace,
        scope: 'project',
      }),
    ).rejects.toThrow('is not declared in project settings');
    expect(removeMarketplaceSource).not.toHaveBeenCalled();
    expect(clearAllPluginCaches).not.toHaveBeenCalled();
  });
});
