/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, it, expect, vi } from 'vitest';
import { handleUninstall, uninstallCommand } from './uninstall.js';
import yargs from 'yargs';

// 【補足】このファイルの役割: uninstall.ts（`qwen extensions uninstall <name>`）のテスト。
// uninstall.ts は install.ts と同様に ExtensionManager を自前で new するため、core の ExtensionManager
// コンストラクタだけをモックに差し替え（他の core 関数は本物）、次を検証する:
// - 名前が必須であること（yargs の検証）
// - アンインストール確定後の後片付けの警告を stderr に出すこと
// - 利用統計の送信可否とプロキシ設定を、本物の resolve* 関数（core）で環境変数も考慮して決め、ExtensionManager に渡すこと
// install.test.ts では resolve* をモックして「経由すること」だけを確認しているのに対し、
// ここでは本物を使い、環境変数との優先順位まで含めた結果を確認している点が異なる。

// 【補足】vi.mock() のファクトリから参照するモックを vi.hoisted() で先に用意する。
const mockRefreshCache = vi.hoisted(() => vi.fn());
const mockUninstallExtension = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ warnings: [] }),
);
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());
const mockLoadSettings = vi.hoisted(() => vi.fn());

// 【補足】core の部分モック。ExtensionManager を「new されると偽オブジェクトを返す関数」に置き換える。
// vi.fn(() => ({...})) をコンストラクタとして new すると、返したオブジェクトがインスタンスとして使われる（JavaScript の仕様）。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    ExtensionManager: vi.fn(() => ({
      refreshCache: mockRefreshCache,
      uninstallExtension: mockUninstallExtension,
    })),
  };
});

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mockWriteStdoutLine,
  writeStderrLine: mockWriteStderrLine,
}));

vi.mock('../../config/settings.js', () => ({
  loadSettings: mockLoadSettings,
}));

vi.mock('../../config/trustedFolders.js', () => ({
  isWorkspaceTrusted: vi.fn(() => ({ isTrusted: true })),
}));

describe('extensions uninstall command', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRefreshCache.mockResolvedValue(undefined);
    mockUninstallExtension.mockResolvedValue({ warnings: [] });
    mockLoadSettings.mockReturnValue({ merged: {} });
  });

  it('should fail if no source is provided', () => {
    const validationParser = yargs([])
      .command(uninstallCommand)
      .fail(false)
      .locale('en');
    expect(() => validationParser.parse('uninstall')).toThrow(
      'Not enough non-option arguments: got 0, need at least 1',
    );
  });

  // 【補足】アンインストール自体は確定したが、設定（preferences）の後片付けに失敗した場合、
  // 成功メッセージに加えて警告を「コード: 内容」の形で stderr に出す。
  it('prints committed uninstall warnings', async () => {
    mockUninstallExtension.mockResolvedValueOnce({
      warnings: [
        {
          code: 'extension_preferences_cleanup_failed',
          error: 'cleanup failed',
        },
      ],
    });

    await handleUninstall({ name: 'test-extension' });

    expect(mockWriteStdoutLine).toHaveBeenCalledWith(
      'Extension "test-extension" successfully uninstalled.',
    );
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      'extension_preferences_cleanup_failed: cleanup failed',
    );
  });

  // 【補足】環境変数を一時的に削除した状態で、設定ファイルの値（利用統計オフ・プロキシ指定）がそのまま渡ることを確認。
  // 環境変数は saved に退避し、finally で必ず元に戻す（他テストやランナー環境を汚さないため）。
  it('forwards the resolved telemetry opt-out and proxy to the ExtensionManager', async () => {
    const { ExtensionManager } = await import('@qwen-code/qwen-code-core');
    mockLoadSettings.mockReturnValue({
      merged: {
        privacy: { usageStatisticsEnabled: false },
        proxy: 'http://settings-proxy:8080',
      },
    });
    // The real resolvers consult the ambient env; pin it out of the
    // assertion so the test decides the outcome, not the runner's env.
    // 本物の関数は実行環境の環境変数を参照する。
    // ランナーの環境で結果が変わらないよう、テストでその値を固定する。
    const envKeys = [
      'QWEN_USAGE_STATISTICS_ENABLED',
      'HTTPS_PROXY',
      'https_proxy',
      'HTTP_PROXY',
      'http_proxy',
    ];
    const saved = envKeys.map(
      (key) => [key, process.env[key]] as [string, string | undefined],
    );
    for (const key of envKeys) delete process.env[key];
    try {
      await handleUninstall({ name: 'test-extension' });

      expect(ExtensionManager).toHaveBeenCalledWith(
        expect.objectContaining({
          usageStatisticsEnabled: false,
          proxy: 'http://settings-proxy:8080',
        }),
      );
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  // 【補足】設定では利用統計オフ・プロキシなしだが、環境変数で利用統計オン・HTTPS_PROXY を与える。
  // 利用統計は環境変数が優先されて true、プロキシは設定が無いので環境変数にフォールバックして env-proxy になることを確認。
  it('resolves consent from the env term and the proxy from the env fallback at this call site', async () => {
    const { ExtensionManager } = await import('@qwen-code/qwen-code-core');
    // Settings alone would opt out and declare no proxy, so only the env terms
    // can produce the expected values: replacing the two resolver calls in
    // `uninstall.ts` with raw `settings.privacy?.usageStatisticsEnabled ??
    // true` / `settings.proxy` reads reds this case. The winners are opposite
    // on purpose — consent is env-then-settings, proxy settings-then-env.
    // 設定だけなら利用統計は無効、プロキシは未指定なので、期待値は環境変数を参照した場合だけ得られる。
    // uninstall.ts の2つの呼び出しを settings.privacy?.usageStatisticsEnabled ?? true と settings.proxy の直接参照にすると、このケースが失敗する。
    // 利用統計への同意は環境変数、設定の順で、プロキシは設定、環境変数の順と、意図的に優先順位が異なる。
    mockLoadSettings.mockReturnValue({
      merged: { privacy: { usageStatisticsEnabled: false } },
    });
    const envKeys = [
      'QWEN_USAGE_STATISTICS_ENABLED',
      'HTTPS_PROXY',
      'https_proxy',
      'HTTP_PROXY',
      'http_proxy',
    ];
    const saved = envKeys.map(
      (key) => [key, process.env[key]] as [string, string | undefined],
    );
    for (const key of envKeys) delete process.env[key];
    process.env['QWEN_USAGE_STATISTICS_ENABLED'] = 'true';
    process.env['HTTPS_PROXY'] = 'http://env-proxy:3128';
    try {
      await handleUninstall({ name: 'test-extension' });

      expect(ExtensionManager).toHaveBeenCalledWith(
        expect.objectContaining({
          usageStatisticsEnabled: true,
          proxy: 'http://env-proxy:3128',
        }),
      );
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
