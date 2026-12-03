/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: migrateLegacyPluginIdentities.ts（旧形式のマーケットプレイス名の移行）のテスト。
// 背景: 昔はマーケットプレイス名に取得元文字列（例: "thedotmack/claude-mem"）をそのまま使っていたため、
// プラグイン ID が "claude-mem@thedotmack/claude-mem" のような形になっていた。これを正式名
// （"claude-mem@thedotmack"）に移行する際、settings 内の参照（enabledPlugins / pluginConfigs /
// extraKnownMarketplaces / blockedMarketplaces）も書き換える必要がある。
// 低レベル処理（別名の発見・インストール台帳の移行・登録一覧の確定）はモックし、settings の書き換えと
// 処理順序（台帳移行 → settings 書き換え → 登録一覧の確定）だけを検証する。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  commitLegacyMarketplaceAliases,
  discoverLegacyMarketplaceAliases,
  migrateInstalledPluginIds,
} from '../legacyPluginIdentityMigration.js';

import {
  SettingScope,
  type LoadedSettings,
  type Settings,
} from '@qwen-code/resource';
import { migrateLegacyPluginIdentities } from './migrateLegacyPluginIdentities.js';

// 【補足】本物のモジュールを読み込み（importOriginal）、副作用を伴う 3 関数だけをモックに差し替える部分モック。
vi.mock('../legacyPluginIdentityMigration.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../legacyPluginIdentityMigration.js')
    >();
  return {
    ...actual,
    discoverLegacyMarketplaceAliases: vi.fn(),
    migrateInstalledPluginIds: vi.fn(),
    commitLegacyMarketplaceAliases: vi.fn(),
  };
});

// 【補足】旧名 → 正式名の対応表（discoverLegacyMarketplaceAliases が返す想定の値）。
const aliases = {
  'thedotmack/claude-mem': 'thedotmack',
};

describe('migrateLegacyPluginIdentities', () => {
  // 【補足】既定では、別名が見つかり、台帳の移行・登録一覧の確定ともに成功するようにしておく。
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(discoverLegacyMarketplaceAliases).mockResolvedValue(aliases);
    vi.mocked(migrateInstalledPluginIds).mockReturnValue({
      changed: true,
      success: true,
    });
    vi.mocked(commitLegacyMarketplaceAliases).mockReturnValue({
      changed: true,
      success: true,
    });
  });

  // 【補足】settings 内の 4 種類の参照すべてで旧名が正式名へ置き換わり、無関係なエントリ（kept@market、
  // safe-market）は残ることを確認。最後に commitLegacyMarketplaceAliases（登録一覧のキー確定）が呼ばれる。
  // settings を先に書き換えてから登録一覧を確定することで、途中で失敗しても旧名から再試行できる【推測】。
  it('migrates every persisted settings reference before committing the marketplace key', async () => {
    const settings = createSettings({
      enabledPlugins: {
        'claude-mem@thedotmack/claude-mem': true,
        'kept@market': false,
      },
      pluginConfigs: {
        'claude-mem@thedotmack/claude-mem': {
          mcpServers: { server: { mode: 'compact' } },
        },
      },
      extraKnownMarketplaces: {
        'thedotmack/claude-mem': {
          source: 'thedotmack/claude-mem',
          type: 'github',
        },
      },
      blockedMarketplaces: ['safe-market', 'thedotmack/claude-mem'],
    });

    await expect(migrateLegacyPluginIdentities(settings)).resolves.toBe(true);

    expect(settings.merged.enabledPlugins).toEqual({
      'claude-mem@thedotmack': true,
      'kept@market': false,
    });
    expect(settings.merged.pluginConfigs).toEqual({
      'claude-mem@thedotmack': {
        mcpServers: { server: { mode: 'compact' } },
      },
    });
    expect(settings.merged.extraKnownMarketplaces).toEqual({
      thedotmack: {
        source: 'thedotmack/claude-mem',
        type: 'github',
      },
    });
    expect(settings.merged.blockedMarketplaces).toEqual([
      'safe-market',
      'thedotmack',
    ]);
    expect(commitLegacyMarketplaceAliases).toHaveBeenCalledWith(aliases);
  });

  // 【補足】旧名と正式名の両方のキーが既に存在して衝突した場合は、正式名側の値を優先して残す
  // （正式名側の方が新しい利用者の意思を表しているため）。旧名のキーは削除される。
  it('keeps canonical settings values when legacy and canonical keys collide', async () => {
    const settings = createSettings({
      enabledPlugins: {
        'claude-mem@thedotmack/claude-mem': true,
        'claude-mem@thedotmack': false,
      },
      pluginConfigs: {
        'claude-mem@thedotmack/claude-mem': {
          mcpServers: { server: { source: 'legacy' } },
        },
        'claude-mem@thedotmack': {
          mcpServers: { server: { source: 'canonical' } },
        },
      },
    });

    await migrateLegacyPluginIdentities(settings);

    expect(settings.merged.enabledPlugins).toEqual({
      'claude-mem@thedotmack': false,
    });
    expect(settings.merged.pluginConfigs).toEqual({
      'claude-mem@thedotmack': {
        mcpServers: { server: { source: 'canonical' } },
      },
    });
  });

  // 【補足】インストール台帳の移行に失敗したら、settings も書き換えず登録一覧も確定せず、例外を投げる。
  // 台帳だけ旧名・settings だけ新名、のような不整合状態を作らないための検証。
  it('does not rewrite settings or commit the marketplace if installed state cannot migrate', async () => {
    vi.mocked(migrateInstalledPluginIds).mockReturnValue({
      changed: false,
      success: false,
    });
    const settings = createSettings({
      enabledPlugins: {
        'claude-mem@thedotmack/claude-mem': true,
      },
    });

    await expect(migrateLegacyPluginIdentities(settings)).rejects.toThrow(
      'could not update installed plugin state',
    );
    expect(settings.merged.enabledPlugins).toEqual({
      'claude-mem@thedotmack/claude-mem': true,
    });
    expect(commitLegacyMarketplaceAliases).not.toHaveBeenCalled();
  });
});

// 【補足】テスト用の簡易 LoadedSettings。user スコープにだけ値を持ち、merged（全スコープを合成した設定）も
// user の内容をそのまま返す。mutateScope() は本物と同じ get/set/delete のインターフェースを持つ書き換え口で、
// 移行処理はこれを通して設定を変更する。スコープ名 'user' → 'User' のように先頭を大文字にして
// SettingScope の値へ対応させている。最後の `as LoadedSettings` は、必要なメソッドだけ実装した
// オブジェクトを型として扱うためのキャスト。
function createSettings(userSettings: Settings): LoadedSettings {
  const scoped = {
    [SettingScope.User]: structuredClone(userSettings),
    [SettingScope.Project]: {} as Settings,
    [SettingScope.Local]: {} as Settings,
  };

  return {
    get merged() {
      return scoped[SettingScope.User];
    },
    forScope(scope) {
      return {
        settings:
          scoped[
            (scope[0].toUpperCase() + scope.slice(1)) as keyof typeof scoped
          ],
      };
    },
    mutateScope(scope, mutation) {
      const root = scoped[
        (scope[0].toUpperCase() + scope.slice(1)) as keyof typeof scoped
      ] as Record<string, unknown>;
      mutation({
        get(path) {
          const keys = typeof path === 'string' ? path.split('.') : [...path];
          return keys.reduce<unknown>(
            (current, key) =>
              current && typeof current === 'object'
                ? (current as Record<string, unknown>)[key]
                : undefined,
            root,
          );
        },
        set(path, value) {
          const key = typeof path === 'string' ? path : path[0];
          if (!key) return false;
          root[key] = value;
          return true;
        },
        delete(path) {
          const key = typeof path === 'string' ? path : path[0];
          if (!key) return false;
          return delete root[key];
        },
        update() {
          throw new Error('Not used by this test');
        },
      });
      return true;
    },
  } as LoadedSettings;
}
