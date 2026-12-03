/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pluginEnableDisable.ts の setPluginEnabledOp() / disableAllPluginsOp()
// （プラグインの有効化・無効化を設定に書き込む処理）のテスト。主な観点:
//   1. 依存関係: 有効化時は依存先も有効化し、無効化時は有効な依存元があれば拒否する（一括無効化は例外）。
//   2. 企業管理（managed）ロック: 管理者が userCanDisable=false にしたプラグインは利用者が無効化できない。
//   3. プロセス間の可視性: 別プロセスが書き込んだロック情報も、キャッシュに惑わされず尊重する。
// 設定の読み書きは PluginSettingsAccessor インターフェース経由なので、メモリ上の record で代用している。
import { ENV_PLUGIN_CACHE_DIR } from "../../config/brand.js";

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  disableAllPluginsOp,
  setPluginEnabledOp,
  type PluginSettingsAccessor,
} from './pluginEnableDisable.js';
import * as installedPluginsManager from './installedPluginsManager.js';
import type { LoadedPlugin } from '../types.js';

// 【補足】テスト用 LoadedPlugin を作るヘルパー（ID は "name@source"、enabled で有効/無効を指定）。
function makePlugin(
  name: string,
  source: string,
  dependencies?: string[],
  enabled = true,
): LoadedPlugin {
  return {
    name,
    source,
    path: `/fake/path/${name}`,
    enabled,
    manifest: {
      name,
      version: '1.0.0',
      ...(dependencies ? { dependencies } : {}),
    },
  } as unknown as LoadedPlugin;
}

// 【補足】メモリ上の record（プラグイン ID → true/false）を背後に持つ PluginSettingsAccessor を作る。
// 本番では settings.json の enabledPlugins を読み書きする部分を、この簡易実装で置き換えている。
// テストでは戻り値の record を直接見て、何が書き込まれたかを検証する。
function createSettings(initial: Record<string, boolean> = {}): {
  accessor: PluginSettingsAccessor;
  record: Record<string, boolean>;
} {
  const record = { ...initial };
  const accessor: PluginSettingsAccessor = {
    getEnabledPlugins: () =>
      Object.entries(record)
        .filter(([, value]) => value === true)
        .map(([id]) => id),
    getDisabledPlugins: () =>
      Object.entries(record)
        .filter(([, value]) => value === false)
        .map(([id]) => id),
    getPluginsSettings: () => ({
      disabled: Object.entries(record)
        .filter(([, value]) => value === false)
        .map(([id]) => id),
    }),
    setPluginEnabled: (_scope, pluginId, enabled) => {
      record[pluginId] = enabled;
      return true;
    },
  };
  return { accessor, record };
}

// 【補足】依存関係と書き込みの基本動作のテスト群。
describe('pluginEnableDisable dependency handling', () => {
  // 【補足】製品固有のポリシー（除外ルール）を渡さない素の setPluginEnabledOp は、任意のプラグイン ID の
  // 有効/無効をそのまま書き込める（enabled=true / false の両方で確認するパラメータ化テスト）。
  it.each([true, false])(
    'writes arbitrary plugin settings without a product policy when enabled=%s',
    (enabled) => {
      const { accessor, record } = createSettings({
        'host-owned@host-market': !enabled,
      });

      const result = setPluginEnabledOp(
        'host-owned@host-market',
        enabled,
        accessor,
      );

      expect(result.ok).toBe(true);
      expect(record['host-owned@host-market']).toBe(enabled);
    },
  );

  // 【補足】consumer を有効化すると、無効だった依存先 dep も自動的に有効化される
  // （依存先が無効なままだと consumer が読み込み時に降格されてしまうため）。
  it('enables installed dependencies before enabling a plugin', () => {
    const { accessor, record } = createSettings({ 'dep@mp': false });
    const plugins = [
      makePlugin('consumer', 'mp', ['dep']),
      makePlugin('dep', 'mp', undefined, false),
    ];

    const result = setPluginEnabledOp('consumer@mp', true, accessor, {
      loadedPlugins: plugins,
      scope: 'user',
    });

    expect(result.ok).toBe(true);
    expect(record['dep@mp']).toBe(true);
    expect(record['consumer@mp']).toBe(true);
  });

  // 【補足】有効な consumer が依存している dep は無効化を拒否し、エラーに依存元の ID を含める。設定は変わらない。
  it('blocks disabling a plugin with enabled dependents', () => {
    const { accessor, record } = createSettings({
      'consumer@mp': true,
      'dep@mp': true,
    });
    const plugins = [
      makePlugin('consumer', 'mp', ['dep']),
      makePlugin('dep', 'mp'),
    ];

    const result = setPluginEnabledOp('dep@mp', false, accessor, {
      loadedPlugins: plugins,
      scope: 'user',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('consumer@mp');
    }
    expect(record['dep@mp']).toBe(true);
  });

  // 【補足】一括無効化では、すべて無効にするので依存元チェックで失敗させず、全件成功させる。
  it('allows bulk disable without dependency-order failures', () => {
    const { accessor, record } = createSettings();
    const plugins = [
      makePlugin('consumer', 'mp', ['dep']),
      makePlugin('dep', 'mp'),
    ];

    const results = disableAllPluginsOp(accessor, { loadedPlugins: plugins });

    expect(results.every((result) => result.ok)).toBe(true);
    expect(record['consumer@mp']).toBe(false);
    expect(record['dep@mp']).toBe(false);
  });
});

// 【補足】企業管理（managed スコープ）のプラグインに対するロックのテスト群。
// getPluginInstallationsFresh（ディスクから最新のインストール記録を読む関数）を spyOn で差し替え、
// 管理者が配布した記録（userVisible / userCanDisable などの属性付き）を直接与える。
describe('pluginEnableDisable enterprise (managed) lock', () => {
  const installationsSpy = vi.spyOn(
    installedPluginsManager,
    'getPluginInstallationsFresh',
  );

  beforeEach(() => {
    installationsSpy.mockReset();
  });

  afterEach(() => {
    installationsSpy.mockReset();
  });

  // 【補足】userCanDisable=false の管理対象は無効化を拒否し、「enterprise policy でブロック」のエラーを返す。
  it('refuses to disable a managed entry with userCanDisable=false', () => {
    const { accessor, record } = createSettings({
      'foo@qoder-enterprise-acme': true,
    });
    installationsSpy.mockReturnValue([
      {
        scope: 'managed',
        installPath: '/tmp/foo/1.0.0',
        version: '1.0.0',
        orgId: 'acme',
        userVisible: true,
        userCanDisable: false,
        fileHash: 'sha256:abc',
        fileSize: 1,
      },
    ]);

    const result = setPluginEnabledOp(
      'foo@qoder-enterprise-acme',
      false,
      accessor,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('is blocked by enterprise policy');
    }
    // Settings record must be untouched
    // 設定の記録には一切触れていないこと。
    expect(record['foo@qoder-enterprise-acme']).toBe(true);
  });

  // 【補足】userCanDisable が false 以外（ここでは true）なら、管理対象でも利用者が無効化できる。
  it('allows disabling a managed entry when userCanDisable !== false', () => {
    const { accessor } = createSettings({
      'foo@qoder-enterprise-acme': true,
    });
    installationsSpy.mockReturnValue([
      {
        scope: 'managed',
        installPath: '/tmp/foo/1.0.0',
        version: '1.0.0',
        orgId: 'acme',
        userVisible: true,
        userCanDisable: true,
        fileHash: 'sha256:abc',
        fileSize: 1,
      },
    ]);

    const result = setPluginEnabledOp(
      'foo@qoder-enterprise-acme',
      false,
      accessor,
    );

    expect(result.ok).toBe(true);
  });

  // 【補足】ロックは無効化だけを防ぐもので、有効化は妨げない。
  it('does not block enabling (the guard is disable-only)', () => {
    const { accessor } = createSettings({
      'foo@qoder-enterprise-acme': false,
    });
    installationsSpy.mockReturnValue([
      {
        scope: 'managed',
        installPath: '/tmp/foo/1.0.0',
        version: '1.0.0',
        orgId: 'acme',
        userVisible: true,
        userCanDisable: false,
        fileHash: 'sha256:abc',
        fileSize: 1,
      },
    ]);

    const result = setPluginEnabledOp(
      'foo@qoder-enterprise-acme',
      true,
      accessor,
    );

    expect(result.ok).toBe(true);
  });

  // 【補足】userVisible=false（利用者に見せない管理プラグイン）は、UI 上に無効化の操作手段がない前提なので、
  // userCanDisable=true でも無効化を拒否する。
  it('refuses to disable when userVisible=false even if userCanDisable=true (no UI affordance)', () => {
    const { accessor, record } = createSettings({
      'silent@qoder-enterprise-acme': true,
    });
    installationsSpy.mockReturnValue([
      {
        scope: 'managed',
        installPath: '/tmp/silent/1.0.0',
        version: '1.0.0',
        orgId: 'acme',
        userVisible: false,
        userCanDisable: true,
        fileHash: 'sha256:abc',
        fileSize: 1,
      },
    ]);

    const result = setPluginEnabledOp(
      'silent@qoder-enterprise-acme',
      false,
      accessor,
    );

    expect(result.ok).toBe(false);
    expect(record['silent@qoder-enterprise-acme']).toBe(true);
  });
});

describe('pluginEnableDisable enterprise lock — cross-process visibility', () => {

  // 【補足】ここでは spyOn を使わず、実ファイル（installed_plugins_v2.json）を一時ディレクトリに書いて検証する。
  const originalCacheDir = process.env[ENV_PLUGIN_CACHE_DIR];
  let workspace: string;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'enable-disable-'));
    mkdirSync(workspace, { recursive: true });
    process.env[ENV_PLUGIN_CACHE_DIR] = workspace;
    installedPluginsManager.invalidateInstalledPluginsCache();
  });

  afterEach(() => {
    installedPluginsManager.invalidateInstalledPluginsCache();
    if (originalCacheDir === undefined) {
      delete process.env[ENV_PLUGIN_CACHE_DIR];
    } else {
      process.env[ENV_PLUGIN_CACHE_DIR] = originalCacheDir;
    }
    rmSync(workspace, { recursive: true, force: true });
  });

  // 【補足】このプロセスが「ロックなし」の状態をキャッシュした後に、別プロセス（企業向け同期処理）が
  // ロック付きの記録を書き込んだケース。setPluginEnabledOp はキャッシュではなくディスクの最新状態
  // （getPluginInstallationsFresh）を見るので、ロックを正しく尊重して無効化を拒否できることを確認する。
  it('honours a managed lock this process has not cached yet', () => {
    const statePath = join(workspace, 'installed_plugins_v2.json');
    writeFileSync(statePath, JSON.stringify({ version: 2, plugins: {} }));

    // This process warms its cache while the plugin is not managed anywhere.
    // このプロセスは、プラグインがどこにも管理されていない状態でキャッシュを温める（読み込んでおく）。
    expect(
      installedPluginsManager.loadInstalledPluginsFromDisk().plugins,
    ).toEqual({});

    // Enterprise sync in another process pushes an admin-locked entry.
    // 別プロセスの企業向け同期処理が、管理者ロック付きのエントリを書き込む。
    writeFileSync(
      statePath,
      JSON.stringify({
        version: 2,
        plugins: {
          'foo@qoder-enterprise-acme': [
            {
              scope: 'managed',
              installPath: '/tmp/foo/1.0.0',
              version: '1.0.0',
              orgId: 'acme',
              userVisible: true,
              userCanDisable: false,
            },
          ],
        },
      }),
    );

    const { accessor, record } = createSettings({
      'foo@qoder-enterprise-acme': true,
    });
    const result = setPluginEnabledOp(
      'foo@qoder-enterprise-acme',
      false,
      accessor,
    );

    expect(result.ok).toBe(false);
    expect(record['foo@qoder-enterprise-acme']).toBe(true);
  });
});
