/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_CLI_BIN } from '../config/brand.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: headlessPluginInstall.ts の reconcilePluginsForStartup() の単体テスト。
// この関数は CLI 起動時に、settings で宣言されたマーケットプレイス（プラグイン配布元）を同期し、
// 「有効化されているが未インストールのプラグイン」を報告する。プラグイン本体は自動インストールしない
// （設定に書かれただけで外部コードを取得・実行しないためのセキュリティ上の設計）。
// 本番では plugins/management/pluginManager.ts から呼ばれる。
// 依存モジュール（プラグイン状態チェック、マーケットプレイス同期、ログ、ZIP キャッシュ等）はすべてモックにし、
// この関数の「結果の集計」と「進捗メッセージ」だけを検証する。

// 【補足】vi.hoisted() は vi.mock() と一緒にファイル先頭へ巻き上げられるため、モックのファクトリから
// 参照する関数はここで作っておく必要がある（通常の const だと初期化前参照になる）。

const mocks = vi.hoisted(() => ({
  checkEnabledPlugins: vi.fn(),
  reconcileMarketplaces: vi.fn(),
  emitSessionPhaseStarted: vi.fn(),
  emitSessionPhaseFinished: vi.fn(),
  runLoggerLog: vi.fn(),
  runLoggerWarn: vi.fn(),
}));

vi.mock('./pluginStartupCheck.js', () => ({
  checkEnabledPlugins: mocks.checkEnabledPlugins,
}));

vi.mock('./reconciler.js', () => ({
  reconcileMarketplaces: mocks.reconcileMarketplaces,
}));

vi.mock('../utils/diagnosticInterceptors.js', () => ({
  emitSessionPhaseStarted: mocks.emitSessionPhaseStarted,
  emitSessionPhaseFinished: mocks.emitSessionPhaseFinished,
}));

vi.mock('../utils/runLogger.js', () => ({
  runLogger: {
    log: mocks.runLoggerLog,
    warn: mocks.runLoggerWarn,
  },
}));

vi.mock('./management/marketplaceManager.js', () => ({
  clearMarketplacesCache: vi.fn(),
}));

// 【補足】ZIP キャッシュ機能は無効（isPluginZipCacheEnabled → false）にして、通常の経路だけを通す。
vi.mock('./zipCache.js', () => ({
  cleanupSessionPluginCache: vi.fn(),
  getZipCacheMarketplacesDir: vi.fn(() => '/tmp/marketplaces'),
  getZipCachePluginsDir: vi.fn(() => '/tmp/plugins'),
  isMarketplaceSourceSupportedByZipCache: vi.fn(() => true),
  isPluginZipCacheEnabled: vi.fn(() => false),
}));

vi.mock('./zipCacheAdapters.js', () => ({
  syncMarketplacesToZipCache: vi.fn(),
}));

import { reconcilePluginsForStartup } from './headlessPluginInstall.js';

describe('reconcilePluginsForStartup', () => {
  // 【補足】既定値: 未インストールのプラグインなし、マーケットプレイス同期も変化なし。
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkEnabledPlugins.mockResolvedValue([]);
    mocks.reconcileMarketplaces.mockResolvedValue({
      installed: [],
      updated: [],
      failed: [],
      skipped: [],
    });
  });

  // 【補足】未インストールのプラグインは missing として報告し（changed: false = 何もインストールしていない）、
  // スコープは getPluginScope が返したもの（'project'）を使い、`plugins install` コマンドの案内を進捗に出すこと。
  it('reports missing external plugins without installing them', async () => {
    mocks.checkEnabledPlugins.mockResolvedValue([
      { pluginId: 'demo@market', reason: 'not-installed' },
    ]);
    const onProgress = vi.fn();

    const result = await reconcilePluginsForStartup({
      declaredMarketplaces: {},
      enabledPluginIds: ['demo@market'],
      scope: 'user',
      projectPath: '/workspace/project',
      getPluginScope: () => 'project',
      onProgress,
    });

    expect(mocks.checkEnabledPlugins).toHaveBeenCalledWith(
      ['demo@market'],
      undefined,
      '/workspace/project',
    );
    expect(result).toEqual({
      changed: false,
      marketplaces: { installed: 0, updated: 0, failed: 0, skipped: 0 },
      plugins: {
        installed: [],
        failed: [],
        missing: [
          {
            pluginId: 'demo@market',
            scope: 'project',
            reason: 'not-installed',
          },
        ],
      },
    });
    expect(onProgress).toHaveBeenCalledWith(
      `Plugin "demo@market" is enabled for scope "project" but is not installed. Run \`${BRAND_CLI_BIN} plugins install demo@market --scope project\`.`,
    );
  });

  // 【補足】checkEnabledPlugins が何も報告しない（既定のモックは空配列）場合、missing は空のままであること。
  // 【推測】共有設定（プロジェクト設定）にだけ書かれた、利用者が対処できない有効化を誤って報告しないことの確認。
  it('keeps an empty missing result when shared settings intent is not actionable', async () => {
    const result = await reconcilePluginsForStartup({
      declaredMarketplaces: {},
      enabledPluginIds: ['orphan@project-market'],
      scope: 'project',
      projectPath: '/workspace/project',
    });

    expect(result.plugins.missing).toEqual([]);
  });

  // 【補足】宣言された取得元（git URL）が変わったマーケットプレイスを更新した場合、新規インストールとは区別して
  // updated として数え、「宣言された取得元に合わせた」旨をログと進捗に出すこと。
  // mockImplementation の中で options.onProgress を呼び、本物の reconcileMarketplaces の進捗通知を再現している。
  it('reports source-change reconciliation separately from marketplace installation', async () => {
    mocks.reconcileMarketplaces.mockImplementation(
      async (_declared, options) => {
        options.onProgress({
          type: 'installed',
          name: 'team-market',
          action: 'update',
        });
        return {
          installed: [],
          updated: ['team-market'],
          failed: [],
          skipped: [],
        };
      },
    );
    const onProgress = vi.fn();

    const result = await reconcilePluginsForStartup({
      declaredMarketplaces: {
        'team-market': {
          name: 'team-market',
          source: { source: 'git', url: 'https://example.com/new.git' },
        },
      },
      enabledPluginIds: [],
      scope: 'user',
      onProgress,
    });

    expect(result.marketplaces.updated).toBe(1);
    expect(mocks.runLoggerLog).toHaveBeenCalledWith(
      '[HeadlessInstall] Reconciled marketplace "team-market" to its declared source',
    );
    expect(onProgress).toHaveBeenCalledWith(
      'Reconciled marketplace "team-market" to its declared source',
    );
  });
});
