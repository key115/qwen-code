/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { checkForUpdates } from './packageVersion.js';
import type { LoadedSettings } from '../../config/settings.js';

// 【補足】このファイルの役割: installation/update/packageVersion.ts の checkForUpdates() の単体テスト。
// npm 版 CLI の「更新あり」通知が、設定・開発モード・package.json の有無・レジストリ応答の
// 各条件で正しく null / UpdateObject を返すかを確認する。
// - 外部依存（@qwen-code/core の getPackageJson と、npm レジストリへ問い合わせる latest-version）は
//   すべてモックし、ネットワークやファイルシステムに触れずに分岐だけを検証する。
// - 「失敗しても例外を投げず null を返す」という仕様（更新確認で CLI 起動を止めない）も重点的に確認する。

// 【補足】vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られて import より先に実行される。
// そのため、ファクトリ内で参照するモック関数は vi.hoisted() で同じく先に作っておく必要がある
// （普通の const だと「初期化前の参照」エラーになる）。
const getPackageJson = vi.hoisted(() => vi.fn());
const runLogger = vi.hoisted(() => ({
  warn: vi.fn(),
}));
vi.mock('@qwen-code/core', () => ({
  getPackageJson,
  runLogger,
  BRAND_CLI_NAME: 'Qwen Code',
}));

// 【補足】latest-version は本体側で動的 import（await import('latest-version')）されるが、
// vi.mock は動的 import にも効くので、default エクスポートをモック関数に差し替えられる。
const latestVersion = vi.hoisted(() => vi.fn());
vi.mock('latest-version', () => ({
  default: latestVersion,
}));

describe('checkForUpdates', () => {
  let mockSettings: LoadedSettings;

  // 【補足】偽タイマー（fake timers）を使うのは、本体の withTimeout() が setTimeout で 2 秒の
  // タイムアウトを張るため。実タイマーのままだとテスト終了後もタイマーが残り得る。
  // mockSettings は「更新通知が有効」な最小限の設定で、各テストで必要に応じて書き換える。
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    // Clear DEV environment variable before each test
    // 各テストの前に DEV 環境変数を消去する。
    delete process.env['DEV'];

    mockSettings = {
      merged: {
        general: {
          enableAutoUpdateNotification: true,
        },
      },
    } as LoadedSettings;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('should return null if enableAutoUpdateNotification is false', async () => {
    mockSettings.merged.general.enableAutoUpdateNotification = false;
    const result = await checkForUpdates(mockSettings);
    expect(result).toBeNull();
    expect(getPackageJson).not.toHaveBeenCalled();
    expect(latestVersion).not.toHaveBeenCalled();
  });

  // 【補足】開発モード（npm run dev は DEV=true を設定）では、モックが更新ありを返す状態でも
  // package.json の読み込み自体が行われないこと（早期 return）を確認する。
  it('should return null when running from source (DEV=true)', async () => {
    process.env['DEV'] = 'true';
    getPackageJson.mockResolvedValue({
      name: 'test-package',
      version: '1.0.0',
    });
    latestVersion.mockResolvedValue('1.1.0');
    const result = await checkForUpdates(mockSettings);
    expect(result).toBeNull();
    expect(getPackageJson).not.toHaveBeenCalled();
    expect(latestVersion).not.toHaveBeenCalled();
  });

  it('should return null if package.json is missing', async () => {
    getPackageJson.mockResolvedValue(null);
    const result = await checkForUpdates(mockSettings);
    expect(result).toBeNull();
  });

  it('should return null if there is no update', async () => {
    getPackageJson.mockResolvedValue({
      name: 'test-package',
      version: '1.0.0',
    });
    latestVersion.mockResolvedValue('1.0.0');
    const result = await checkForUpdates(mockSettings);
    expect(result).toBeNull();
  });

  it('should return a message if a newer version is available', async () => {
    getPackageJson.mockResolvedValue({
      name: 'test-package',
      version: '1.0.0',
    });
    latestVersion.mockResolvedValue('1.1.0');

    const result = await checkForUpdates(mockSettings);
    expect(result?.message).toContain('1.0.0 → 1.1.0');
    expect(result?.update.current).toEqual('1.0.0');
    expect(result?.update.latest).toEqual('1.1.0');
    expect(result?.update.name).toEqual('test-package');
  });

  it('should return null if the latest version is the same as the current version', async () => {
    getPackageJson.mockResolvedValue({
      name: 'test-package',
      version: '1.0.0',
    });
    latestVersion.mockResolvedValue('1.0.0');
    const result = await checkForUpdates(mockSettings);
    expect(result).toBeNull();
  });

  // 【補足】本体は semver の大小比較ではなく「文字列として違うか」だけを見る。
  // そのため現在版（1.1.0）の方が新しくても、レジストリの版（1.0.0）と違えば更新ありになる。
  // この仕様（ダウングレード方向でも通知する）を固定するテスト。
  it('should return an update if the latest version differs from the current version', async () => {
    getPackageJson.mockResolvedValue({
      name: 'test-package',
      version: '1.1.0',
    });
    latestVersion.mockResolvedValue('1.0.0');
    const result = await checkForUpdates(mockSettings);
    expect(result?.message).toContain('1.1.0 → 1.0.0');
    expect(result?.update.latest).toBe('1.0.0');
  });

  // 【補足】レジストリ問い合わせの失敗（タイムアウト等）も、getPackageJson の失敗（次のテスト）も、
  // 本体の try/catch で握りつぶされて null になる。更新確認の失敗で CLI を止めないための仕様。
  it('should return null if latestVersion rejects', async () => {
    getPackageJson.mockResolvedValue({
      name: 'test-package',
      version: '1.0.0',
    });
    latestVersion.mockRejectedValue(new Error('Timeout'));

    const result = await checkForUpdates(mockSettings);
    expect(result).toBeNull();
  });

  it('should handle errors gracefully', async () => {
    getPackageJson.mockRejectedValue(new Error('test error'));
    const result = await checkForUpdates(mockSettings);
    expect(result).toBeNull();
  });

  // 【補足】プレリリース版（nightly / beta）を使っている場合でも、npm の latest dist-tag
  // （latestVersion(name) は既定で latest タグを引く）と比較して通知することを確認する。
  // 'v1.0.12-beta3' のように先頭 v 付きの版文字列もそのまま表示に使われる。
  describe('prerelease updates', () => {
    it('should notify from the latest dist-tag when current is nightly', async () => {
      getPackageJson.mockResolvedValue({
        name: 'test-package',
        version: '1.2.3-nightly.1',
      });

      latestVersion.mockResolvedValue('1.2.3');

      const result = await checkForUpdates(mockSettings);
      expect(result?.message).toContain('1.2.3-nightly.1 → 1.2.3');
      expect(result?.update.latest).toBe('1.2.3');
      expect(latestVersion).toHaveBeenCalledWith('test-package');
    });

    it('should notify from the latest dist-tag when current is beta', async () => {
      getPackageJson.mockResolvedValue({
        name: 'test-package',
        version: 'v1.0.12-beta3',
      });

      latestVersion.mockResolvedValue('1.0.11');

      const result = await checkForUpdates(mockSettings);
      expect(result?.message).toContain('v1.0.12-beta3 → 1.0.11');
      expect(result?.update.latest).toBe('1.0.11');
      expect(latestVersion).toHaveBeenCalledWith('test-package');
    });
  });
});
