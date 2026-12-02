/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getExtensionManager, extensionToOutputString } from './utils.js';
import type { Extension, ExtensionManager } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: utils.ts の 2 つの共通関数のテスト。
// - getExtensionManager(): enable / disable / link / list / update / sources などの CLI コマンドが共通で使う
//   ExtensionManager を生成し、refreshCache() でインストール済み拡張機能を読み込んでから返す。
//   作業ディレクトリや、利用統計の送信可否・プロキシ設定（環境変数との優先順位を含む）が正しく渡るかを確認する。
// - extensionToOutputString(): `qwen extensions list` で使う拡張機能 1 件分の表示文字列を作る。
//   説明文の ANSI エスケープ除去、URL に埋め込まれた認証情報の伏せ字化、取得元（Origin）の表示などを確認する。

// 【補足】これらは vi.hoisted() を使わない普通の const だが、下の vi.mock ファクトリ内では
// mockImplementation のアロー関数の中（＝ new されたとき）でしか参照しないため、初期化前参照にならない。
const mockRefreshCache = vi.fn();
const mockExtensionManagerInstance = {
  refreshCache: mockRefreshCache,
};
const mockLoadSettings = vi.hoisted(() => vi.fn());

// 【補足】core の部分モック。ExtensionManager だけを「new されると常に同じ偽インスタンスを返す」モックに置き換え、
// resolveUsageStatisticsEnabled などの他の関数は本物を使う。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    ExtensionManager: vi
      .fn()
      .mockImplementation(() => mockExtensionManagerInstance),
  };
});

vi.mock('../../config/settings.js', () => ({
  SettingScope: {
    User: 'User',
    Workspace: 'Workspace',
    System: 'System',
    SystemDefaults: 'SystemDefaults',
  },
  loadSettings: mockLoadSettings,
}));

vi.mock('../../config/trustedFolders.js', () => ({
  isWorkspaceTrusted: vi.fn().mockReturnValue({ isTrusted: true }),
}));

// 【補足】同意確認関数はモック化し、ExtensionManager に渡されるだけで実際には呼ばれない。
vi.mock('./consent.js', () => ({
  requestConsentOrFail: vi.fn(),
  requestConsentNonInteractive: vi.fn(),
  requestChoicePluginNonInteractive: vi.fn(),
}));

describe('getExtensionManager', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRefreshCache.mockResolvedValue(undefined);
    mockLoadSettings.mockReturnValue({ merged: {} });
  });

  it('should return an ExtensionManager instance', async () => {
    const manager = await getExtensionManager();

    expect(manager).toBeDefined();
    expect(manager).toBe(mockExtensionManagerInstance);
  });

  it('should call refreshCache on the ExtensionManager', async () => {
    await getExtensionManager();

    expect(mockRefreshCache).toHaveBeenCalled();
  });

  // 【補足】モック化された ExtensionManager コンストラクタの呼び出し引数を調べ、workspaceDir が process.cwd() であることを確認。
  // 動的 import で取得した ExtensionManager は vi.mock で置き換えたモック関数そのもの。
  it('should use current working directory as workspace', async () => {
    const { ExtensionManager } = await import('@qwen-code/qwen-code-core');

    await getExtensionManager();

    expect(ExtensionManager).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceDir: process.cwd(),
      }),
    );
  });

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
      await getExtensionManager();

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

  it('resolves consent from the env term and the proxy from the env fallback at this call site', async () => {
    const { ExtensionManager } = await import('@qwen-code/qwen-code-core');
    // Settings alone would opt out and declare no proxy, so only the env terms
    // can produce the expected values: replacing the two resolver calls in
    // `utils.ts` with raw `settings.privacy?.usageStatisticsEnabled ?? true` /
    // `settings.proxy` reads reds this case, which is what re-opens the
    // `QwenLogger.getInstance` gate for enable/disable/link/update. The
    // winners are opposite on purpose — consent is env-then-settings, proxy
    // settings-then-env.
    // 設定だけなら利用統計は無効、プロキシは未指定なので、環境変数を参照しないと期待値を得られない。
    // utils.ts の2つの呼び出しを settings.privacy?.usageStatisticsEnabled ?? true と settings.proxy の直接参照に置き換えると、このケースが失敗する。
    // その変更は enable、disable、link、update で QwenLogger.getInstance が呼ばれる条件も再び満たしてしまう。
    // 利用統計への同意は環境変数、設定の順、プロキシは設定、環境変数の順で、優先順位の違いは意図したもの。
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
      await getExtensionManager();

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

// 【補足】表示用文字列の生成テスト。ExtensionManager は isEnabled（有効かどうか）だけを持つ偽オブジェクトで、
// `as unknown as ExtensionManager` で型を合わせている（必要なメソッドだけを持つスタブ）。
// createMockExtension() は既定値に overrides をスプレッドで上書きして Extension オブジェクトを作るヘルパー。
// 第 4 引数 inline が true なら先頭の状態アイコン（✓/✗）を省く。
describe('extensionToOutputString', () => {
  const mockIsEnabled = vi.fn();
  const mockExtensionManager = {
    isEnabled: mockIsEnabled,
  } as unknown as ExtensionManager;

  const createMockExtension = (overrides = {}): Extension => ({
    id: 'test-ext-id',
    name: 'test-extension',
    version: '1.0.0',
    isActive: true,
    path: '/path/to/extension',
    contextFiles: [],
    config: { name: 'test-extension', version: '1.0.0' },
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsEnabled.mockReturnValue(true);
  });

  it('should include status icon when inline is false', () => {
    const extension = createMockExtension();
    const result = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace',
      false,
    );

    // Should contain either ✓ or ✗ (with ANSI color codes)
    // ANSI の色指定を含む ✓ か ✗ のどちらかが表示される。
    expect(result).toMatch(/test-extension/);
    expect(result).toContain('(1.0.0)');
  });

  it('should exclude status icon when inline is true', () => {
    const extension = createMockExtension();
    const result = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace',
      true,
    );

    // Should start with extension name (after stripping potential whitespace)
    // 前後の空白を取り除けば、拡張機能の名前で始まるはず。
    expect(result.trim()).toMatch(/^test-extension/);
  });

  it('should default inline to false', () => {
    const extension = createMockExtension();
    const resultWithoutInline = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace',
    );
    const resultWithInlineFalse = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace',
      false,
    );

    expect(resultWithoutInline).toEqual(resultWithInlineFalse);
  });

  it('should include description when present', () => {
    const extension = createMockExtension({
      config: {
        name: 'test-extension',
        version: '1.0.0',
        description: 'A helpful test extension',
      },
    });
    const result = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace',
    );

    expect(result).toContain('Description:');
    expect(result).toContain('A helpful test extension');
  });

  it('should strip ANSI escape codes from description', () => {
    const extension = createMockExtension({
      config: {
        name: 'test-extension',
        version: '1.0.0',
        description: '\x1b[31mMalicious\x1b[0m description',
      },
    });
    const result = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace',
    );

    expect(result).toContain('Malicious description');
    expect(result).not.toContain('\x1b[31m');
  });

  // 【補足】設定ファイル由来の説明が文字列でない場合は、例外にせず Description 行ごと出力しない。
  it('should handle non-string description gracefully', () => {
    const extension = createMockExtension({
      config: {
        name: 'test-extension',
        version: '1.0.0',
        description: 42,
      },
    });
    const result = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace',
    );

    expect(result).not.toContain('Description:');
  });

  it('should not include description line when absent', () => {
    const extension = createMockExtension();
    const result = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace',
    );

    expect(result).not.toContain('Description:');
  });

  // 【補足】https://user:token@... のように URL にユーザー名・トークンが含まれていると、
  // 一覧表示やログから資格情報が漏れるため、***REDACTED*** に置き換えて表示することを確認（セキュリティ対策）。
  it('should redact URL credentials in install source output', () => {
    const extension = createMockExtension({
      installMetadata: {
        type: 'git',
        source: 'https://user:token@example.com/owner/repo.git',
      },
    });

    const result = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace',
      true,
    );

    expect(result).toContain(
      'https://***REDACTED***@example.com/owner/repo.git',
    );
    expect(result).not.toContain('user');
    expect(result).not.toContain('token');
  });

  // 【補足】installMetadata.originSource（どの形式の拡張機能として取り込んだか）が Origin 行に表示されることを確認。
  it('should display the native Agent Plugins origin', () => {
    const extension = createMockExtension({
      installMetadata: {
        type: 'local',
        source: '/path/to/portable-plugin',
        originSource: 'AgentPlugins',
      },
    });

    const result = extensionToOutputString(
      extension,
      mockExtensionManager,
      '/workspace',
    );

    expect(result).toContain('Origin: AgentPlugins');
  });
});
