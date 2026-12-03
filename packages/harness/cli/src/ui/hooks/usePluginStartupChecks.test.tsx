/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_CLI_BIN } from '@qwen-code/core';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Config } from '@qwen-code/core';
import {
  clearAllPluginCaches,
  invalidateInstalledPluginsCache,
} from '@qwen-code/core';
import { renderHook } from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';
import {
  AppEvent,
  appEvents,
  LONG_TRANSIENT_MESSAGE_DURATION_MS,
  TransientMessageType,
} from '../../utils/events.js';
import {
  createTestMergedSettings,
  type LoadedSettings,
} from '../../config/settings.js';
import { migrateLegacyPluginIdentities } from '@qwen-code/core/plugin-management';
import { usePluginStartupChecks } from './usePluginStartupChecks.js';

// 【補足】このファイルの役割: usePluginStartupChecks.ts（AppContainer.tsx から呼ばれる）の単体テスト。
// このフックは CLI 起動時に 1 回、プラグインのインストール状態を設定と突き合わせて修復（reconcile）し、
// 旧形式のプラグイン ID を移行し、終わった後に自動更新スケジューラーを起動する。
// 結果はユーザーへ一時メッセージ（AppEvent.TransientMessage）で通知される。
// 実際のネットワーク取得やファイル操作をしないよう、プラグイン管理 API はすべてモックにしている。

// 【補足】plugin-management モジュールのモックファクトリ内から参照するため vi.hoisted で先に作る。

const reconcileInstalledStateMock = vi.hoisted(() => vi.fn());
const startAutoUpdateMock = vi.hoisted(() => vi.fn());

// 【補足】キャッシュ無効化・スケジューラー停止・ログ出力をモック化し、呼び出されたかだけを観測する。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    invalidateInstalledPluginsCache: vi.fn(),
    clearAllPluginCaches: vi.fn(),
    stopAutoUpdateScheduler: vi.fn(),
    runLogger: {
      log: vi.fn(),
      warn: vi.fn(),
    },
  };
});

// 【補足】プラグインマネージャーを偽物にし、reconcileInstalledState（状態修復）と startAutoUpdate（自動更新開始）を
// テストから制御できるようにする。migrateLegacyPluginIdentities は既定で「移行なし（false）」。
vi.mock('@qwen-code/core/plugin-management', () => ({
  migrateLegacyPluginIdentities: vi.fn(async () => false),
  createCorePluginManager: vi.fn(() => ({
    reconcileInstalledState: reconcileInstalledStateMock,
    startAutoUpdate: startAutoUpdateMock,
  })),
}));

// 【補足】有効なプラグイン 'enabled@mp' と無効な 'disabled@mp' を持つ設定を作る（'名前@マーケットプレイス' 形式）。
function createSettings(): LoadedSettings {
  return {
    merged: createTestMergedSettings({
      enabledPlugins: {
        'enabled@mp': true,
        'disabled@mp': false,
      },
    }),
  } as LoadedSettings;
}

describe('usePluginStartupChecks', () => {
  // 【補足】既定では「マーケットプレイスが 1 件更新され、変更あり（changed: true）」の結果を返す。
  beforeEach(() => {
    reconcileInstalledStateMock.mockReset();
    vi.mocked(migrateLegacyPluginIdentities).mockResolvedValue(false);
    reconcileInstalledStateMock.mockResolvedValue({
      changed: true,
      marketplaces: { installed: 0, updated: 1, failed: 0, skipped: 0 },
      plugins: { installed: [], failed: [], missing: [] },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】変更があった場合: プラグインキャッシュを破棄し、needsRefresh=true になり、
  // 「/plugins reload で反映してください」という成功メッセージを長めの表示時間で出すこと。
  it('shows plugin refresh success as a long transient message', async () => {
    const emitSpy = vi.spyOn(appEvents, 'emit');
    const settings = createSettings();

    const { result, unmount } = await renderHook(() =>
      usePluginStartupChecks({
        config: {} as Config,
        settings,
        isTrusted: true,
      }),
    );

    await waitFor(() => {
      expect(result.current.needsRefresh).toBe(true);
    });

    expect(invalidateInstalledPluginsCache).toHaveBeenCalled();
    expect(clearAllPluginCaches).toHaveBeenCalledWith({
      clearOrphanExclusions: false,
    });
    expect(reconcileInstalledStateMock).toHaveBeenCalledWith({
      includeProjectMarketplaces: true,
      onProgress: expect.any(Function),
    });
    expect(emitSpy).toHaveBeenCalledWith(AppEvent.TransientMessage, {
      id: 'plugins-startup-updated',
      message: 'Plugin configuration updated. Run /plugins reload to apply.',
      type: TransientMessageType.Success,
      durationMs: LONG_TRANSIENT_MESSAGE_DURATION_MS,
    });

    unmount();
  });

  // 【補足】再インストールが無くても、旧形式 ID の移行が発生したらリロードが必要（needsRefresh=true）になること。
  it('requests a reload when legacy identities migrate without reinstalling', async () => {
    vi.mocked(migrateLegacyPluginIdentities).mockResolvedValue(true);
    reconcileInstalledStateMock.mockResolvedValue({
      changed: false,
      marketplaces: { installed: 0, updated: 0, failed: 0, skipped: 0 },
      plugins: { installed: [], failed: [], missing: [] },
    });

    const { result, unmount } = await renderHook(() =>
      usePluginStartupChecks({
        config: {} as Config,
        settings: createSettings(),
        isTrusted: true,
      }),
    );

    await waitFor(() => {
      expect(result.current.needsRefresh).toBe(true);
    });
    expect(invalidateInstalledPluginsCache).toHaveBeenCalled();
    expect(clearAllPluginCaches).toHaveBeenCalled();

    unmount();
  });

  // 【補足】自動更新は状態修復の完了後に開始されること（同時に走るとプラグインファイルを取り合う恐れがあるため）。
  // reconcile のモック実装内で「まだ startAutoUpdate が呼ばれていない」ことを検査して順序を確認している。
  it('starts the auto-update scheduler after the reconcile settles', async () => {
    let reconcileDone = false;
    reconcileInstalledStateMock.mockImplementation(async () => {
      expect(startAutoUpdateMock).not.toHaveBeenCalled();
      reconcileDone = true;
      return {
        changed: false,
        marketplaces: { installed: 0, updated: 0, failed: 0, skipped: 0 },
        plugins: { installed: [], failed: [], missing: [] },
      };
    });

    const { unmount } = await renderHook(() =>
      usePluginStartupChecks({
        config: {} as Config,
        settings: createSettings(),
        isTrusted: true,
      }),
    );

    await waitFor(() => {
      expect(startAutoUpdateMock).toHaveBeenCalledTimes(1);
    });
    expect(reconcileDone).toBe(true);
    expect(startAutoUpdateMock.mock.calls[0][0]).toMatchObject({
      enabled: true,
    });

    unmount();
  });

  // 【補足】有効化されているのに未インストールのプラグインが 1 件の場合、スコープ（project 等）付きの
  // 具体的なインストールコマンドを警告メッセージで案内すること。
  it('shows a scoped install command for a missing external plugin', async () => {
    const emitSpy = vi.spyOn(appEvents, 'emit');
    reconcileInstalledStateMock.mockResolvedValue({
      changed: false,
      marketplaces: { installed: 0, updated: 0, failed: 0, skipped: 0 },
      plugins: {
        installed: [],
        failed: [],
        missing: [
          {
            pluginId: 'enabled@mp',
            scope: 'project',
            reason: 'not-installed',
          },
        ],
      },
    });

    const { unmount } = await renderHook(() =>
      usePluginStartupChecks({
        config: {} as Config,
        settings: createSettings(),
        isTrusted: true,
      }),
    );

    await waitFor(() => {
      expect(emitSpy).toHaveBeenCalledWith(AppEvent.TransientMessage, {
        id: 'plugins-not-installed',
        message:
          `Plugin "enabled@mp" is enabled for scope "project" but is not installed. Run \`${BRAND_CLI_BIN} plugins install enabled@mp --scope project\`.`,
        type: TransientMessageType.Warning,
        durationMs: LONG_TRANSIENT_MESSAGE_DURATION_MS,
      });
    });

    unmount();
  });

  // 【補足】未インストールが複数ある場合は、1 件ずつ出さず 1 行に要約すること。
  // expect.objectContaining は指定したプロパティだけを部分一致で検証するマッチャー。
  it('summarizes multiple actionable missing installations in one line', async () => {
    const emitSpy = vi.spyOn(appEvents, 'emit');
    reconcileInstalledStateMock.mockResolvedValue({
      changed: false,
      marketplaces: { installed: 0, updated: 0, failed: 0, skipped: 0 },
      plugins: {
        installed: [],
        failed: [],
        missing: [
          { pluginId: 'a@mp', scope: 'user', reason: 'not-installed' },
          { pluginId: 'b@mp', scope: 'project', reason: 'not-installed' },
        ],
      },
    });

    const { unmount } = await renderHook(() =>
      usePluginStartupChecks({
        config: {} as Config,
        settings: createSettings(),
        isTrusted: true,
      }),
    );

    await waitFor(() => {
      expect(emitSpy).toHaveBeenCalledWith(
        AppEvent.TransientMessage,
        expect.objectContaining({
          id: 'plugins-not-installed',
          message:
            '2 enabled plugins are not installed. Run /plugins to install them.',
        }),
      );
    });

    unmount();
  });
});
