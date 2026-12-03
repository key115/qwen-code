/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: pluginStartupCheck.ts の起動時チェックを検証する。
// - findMissingPlugins(): 設定で有効なのに、この作業ディレクトリ（cwd）に未インストールのプラグインを探す
// - installSelectedPlugins(): 見つかったプラグインをインストールする
// 本番では plugins/headlessPluginInstall.ts（非対話モードの自動インストール）から呼ばれる。

// 【補足】モックの意図: インストール状態の確認・マーケットプレイス検索・実インストールをすべて偽物にし、
// ネットワークやファイルシステムを使わずに判定ロジックだけを確かめる。
// vi.hoisted() で作った関数は、ファイル先頭に巻き上げられる vi.mock() のファクトリからも参照できる。
const startupMocks = vi.hoisted(() => ({
  isPluginInstalled: vi.fn(),
  isPluginInstalledForCwd: vi.fn(),
  getPluginByIdCacheOnly: vi.fn(),
}));

vi.mock('./management/pluginInstallationHelpers.js', () => ({
  installResolvedPlugin: vi.fn(),
}));

vi.mock('./management/installedPluginsManager.js', () => ({
  isPluginInstalled: startupMocks.isPluginInstalled,
  isPluginInstalledForCwd: startupMocks.isPluginInstalledForCwd,
}));

vi.mock('./management/marketplaceManager.js', () => ({
  getPluginByIdCacheOnly: startupMocks.getPluginByIdCacheOnly,
}));

// 【補足】ログ出力もモックにして、どのレベル（log=info / warn）で記録されたかを検証できるようにする。
vi.mock('../utils/runLogger.js', () => ({
  runLogger: {
    log: vi.fn(),
    warn: vi.fn(),
  },
}));

import { runLogger } from '../utils/runLogger.js';
import { installResolvedPlugin } from './management/pluginInstallationHelpers.js';
import {
  findMissingPlugins,
  installSelectedPlugins,
} from './pluginStartupCheck.js';

describe('installSelectedPlugins', () => {
  // 【補足】既定は「未インストール」「マーケットプレイスに見つからない」「インストールは成功する」。
  beforeEach(() => {
    vi.clearAllMocks();
    startupMocks.isPluginInstalled.mockReturnValue(false);
    startupMocks.isPluginInstalledForCwd.mockReturnValue(false);
    startupMocks.getPluginByIdCacheOnly.mockResolvedValue(null);
    vi.mocked(installResolvedPlugin).mockResolvedValue({
      ok: true,
      pluginId: 'demo@market',
      installPath: '/plugins/demo',
      version: '1.0.0',
    });
  });

  // 【補足】起動時インストールは非同期なので、その間にユーザーがプラグインを無効化する可能性がある。
  // 実行直前に shouldInstall() で再確認し、false なら何もインストールしないことを確認する。
  it('re-checks desired state before an asynchronous startup install', async () => {
    const result = await installSelectedPlugins(['demo@market'], 'user', {
      shouldInstall: () => false,
    });

    expect(installResolvedPlugin).not.toHaveBeenCalled();
    expect(result).toEqual({ installed: [], failed: [] });
  });

  // 【補足】再確認で引き続き有効（true）なら、指定スコープ（'user'）でインストールされる。
  it('installs a plugin that is still enabled', async () => {
    const result = await installSelectedPlugins(['demo@market'], 'user', {
      shouldInstall: () => true,
    });

    expect(installResolvedPlugin).toHaveBeenCalledWith(
      'demo@market',
      'user',
      expect.objectContaining({}),
    );
    expect(result.installed).toEqual(['demo@market']);
  });

  // 【補足】プロジェクトスコープのインストールは作業ディレクトリごとに管理される。
  // 別プロジェクトに入っていても、現在の cwd では 'not-installed' として扱われることを確認する。
  it('treats an installation from another project as missing in this cwd', async () => {
    startupMocks.getPluginByIdCacheOnly.mockResolvedValue({
      entry: {
        name: 'demo',
        source: { source: 'github', repo: 'owner/demo' },
      },
      marketplaceName: 'market',
    });

    await expect(
      findMissingPlugins(['demo@market'], '/workspace/current'),
    ).resolves.toEqual([
      { pluginId: 'demo@market', reason: 'not-installed' },
    ]);
    expect(startupMocks.isPluginInstalledForCwd).toHaveBeenCalledWith(
      'demo@market',
      '/workspace/current',
    );
  });

  // 【補足】source がローカルパス（文字列）のプラグインはその場から読み込めるため、インストール不要。
  it('does not require installation for a local-path marketplace plugin', async () => {
    startupMocks.getPluginByIdCacheOnly.mockResolvedValue({
      entry: { name: 'demo', source: '/market/plugins/demo' },
      marketplaceName: 'market',
    });

    await expect(
      findMissingPlugins(['demo@market'], '/workspace/current'),
    ).resolves.toEqual([]);
  });

  // 【補足】共有設定に書かれていても、マーケットプレイスが見つからない（解決できない）プラグインは無視する。
  // チームメンバーの環境差でよくあることなので warn ではなく info（log）レベルで記録する。
  it('ignores unresolved shared settings intent and records it at info level', async () => {
    await expect(
      findMissingPlugins(['orphan@project-market'], '/workspace/current'),
    ).resolves.toEqual([]);
    expect(runLogger.log).toHaveBeenCalledWith(
      expect.stringContaining('Ignoring enabled plugin intent "orphan@project-market"'),
    );
    expect(runLogger.warn).not.toHaveBeenCalled();
  });

  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。%s に第 1 要素が入る。
  // '@local' のローカルプラグインや、企業向けマネージドマーケット（qoder-enterprise- / qoderwork-enterprise- 接頭辞）
  // のプラグインは通常のマーケットプレイス検索を行わず、種類に応じたログだけ残すことを確認する。
  it.each([
    ['local-plugin@local', 'local plugin intent'],
    ['managed@qoder-enterprise-acme', 'enterprise-managed plugin intent'],
    ['managed@qoderwork-enterprise-acme', 'enterprise-managed plugin intent'],
  ])('does not use ordinary marketplace lookup for %s', async (pluginId, logKind) => {
    await expect(
      findMissingPlugins([pluginId], '/workspace/current'),
    ).resolves.toEqual([]);
    expect(startupMocks.getPluginByIdCacheOnly).not.toHaveBeenCalled();
    expect(runLogger.log).toHaveBeenCalledWith(expect.stringContaining(logKind));
  });
});
